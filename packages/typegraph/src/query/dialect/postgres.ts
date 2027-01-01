/**
 * PostgreSQL Dialect Adapter
 *
 * Implements dialect-specific SQL generation for PostgreSQL databases.
 * Uses PostgreSQL's native JSONB operators for JSON operations.
 */
import {
  assertPortableScalarValueType,
  type PortableCountDistinctValueType,
} from "../aggregate-value-types";
import { type ValueType } from "../ast";
import { type JsonPointer, parseJsonPointer } from "../json-pointer";
import { sql, type SqlFragment } from "../sql-fragment";
import { applyAggregateFilter } from "./aggregate-filter";
import { tsvectorStrategy } from "./fulltext-strategy";
import { likeEscapeClause } from "./like-escape";
import {
  decimalTextsDenoteOneValue,
  DOUBLE_OVERFLOW_BOUNDARY,
  isRepresentableNumericText,
  parseRepresentableDouble,
} from "./numeric-conversion";
import {
  getSqlDialectProfile,
  inlineSqlStringLiteral,
  packSqlListValue,
} from "./profile";
import { type BuiltinDialectAdapter } from "./types";

const SCALAR_SQL_TYPES: Readonly<
  Record<PortableCountDistinctValueType, string>
> = {
  boolean: "boolean",
  date: "timestamptz",
  number: "numeric",
  string: "text",
};

/** An instant in the form of `Date#toJSON()`: UTC, to the millisecond. */
function canonicalInstantText(value: SqlFragment): SqlFragment {
  return sql`to_char(CAST(${value} AS timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** The canonical text a store writes, with every digit replaced by `0`. */
const CANONICAL_INSTANT_MASK = "0000-00-00T00:00:00.000Z";

/**
 * An ISO-8601 date and time with an explicit offset, in the offsets (below 16
 * hours) PostgreSQL's own cast accepts. Written without a backslash or a
 * question mark, so neither `standard_conforming_strings` nor a driver's
 * placeholder syntax can change it.
 */
const OFFSET_INSTANT_PATTERN =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ]([01][0-9]|2[0-3]):[0-9]{2}(:([0-5][0-9]|60)([.][0-9]+){0,1}){0,1}([Zz]|[+-](0[0-9]|1[0-5])(:{0,1}[0-5][0-9]){0,1})$";

/**
 * The instant a stored date's text denotes, computed only with functions
 * PostgreSQL marks immutable, so an index can hold it. See
 * `jsonExtractIndexableDate`.
 *
 * The first branch reads the canonical text every store write produces; the
 * second, text an older release could store: any offset, any precision. A
 * fraction is rounded to a microsecond as the cast rounds it. The last branch
 * always fails (it is NULL for a missing value): leaving such a row out of the
 * index, or giving it a guessed instant, would change query results silently.
 */
function immutableInstant(text: SqlFragment): SqlFragment {
  const part = (start: number, length: number): SqlFragment =>
    sql.raw(`, ${start}, ${length})`);
  const integer = (start: number, length: number): SqlFragment =>
    sql`substr(${text}${part(start, length)}::integer`;
  const toTheMinute = sql`${integer(1, 4)}, ${integer(6, 2)}, ${integer(9, 2)}, ${integer(12, 2)}, ${integer(15, 2)}`;
  const offset = sql`replace(substring(${text} from '[+-][0-9:]+$'), ':', '')`;
  return sql`CASE WHEN translate(${text}, '0123456789', '0000000000') = ${sql.raw(`'${CANONICAL_INSTANT_MASK}'`)} THEN make_timestamp(${toTheMinute}, substr(${text}${part(18, 6)}::double precision) AT TIME ZONE 'UTC' WHEN ${text} ~ ${sql.raw(`'${OFFSET_INSTANT_PATTERN}'`)} THEN (make_timestamp(${toTheMinute}, coalesce(substring(${text} from '[.][0-9]+')::double precision, 0)) + make_interval(secs => coalesce(substring(${text} from '^.{16}:([0-9]{2})')::integer, 0)) - make_interval(hours => coalesce(left(${offset}, 3)::integer, 0), mins => coalesce((left(${offset}, 1) || '0' || substr(${offset}, 4))::integer, 0))) AT TIME ZONE 'UTC' ELSE to_timestamp(('an indexed date needs an explicit UTC offset, got: ' || ${text})::double precision) END`;
}

/** Gives expression membership a concrete PostgreSQL JSON scalar type. */
function postgresJsonScalar(
  value: SqlFragment,
  valueType: ValueType,
): SqlFragment {
  switch (valueType) {
    case "boolean": {
      return sql`CAST(${value} AS boolean)`;
    }
    case "date": {
      // Date arrays are serialized with Date#toJSON(), whose UTC millisecond
      // form differs from PostgreSQL's ordinary timestamptz text rendering.
      return canonicalInstantText(value);
    }
    case "number": {
      return sql`CAST(${value} AS numeric)`;
    }
    case "string": {
      return sql`CAST(${value} AS text)`;
    }
    case "array":
    case "embedding":
    case "object":
    case "unknown": {
      throw new Error(
        `JSON array expression membership requires a scalar element type, got ${valueType}`,
      );
    }
  }
}

function buildTextJsonArray(values: readonly SqlFragment[]): SqlFragment {
  return sql`jsonb_build_array(${sql.join(
    values.map((value) => sql`CAST(${value} AS text)`),
    sql`, `,
  )})`;
}

// Exact round-to-nearest boundaries for IEEE-754 binary64. Keeping these as
// decimal NUMERIC literals lets PostgreSQL decide whether a text value can be
// converted before a DOUBLE PRECISION cast has a chance to throw.
const DOUBLE_ZERO_ROUNDING_BOUNDARY = `${5n ** 1075n}e-1075`;

/**
 * Escapes a string for use in a PostgreSQL string literal, independent of
 * server configuration.
 *
 * A plain `'…'` literal is only safe when the value contains no backslash:
 * under the legacy `standard_conforming_strings = off` setting, backslashes
 * act as escape characters inside regular literals, so a value ending in
 * `\` could swallow the closing quote and change how the statement parses.
 * Values containing a backslash therefore use the `E'…'` form — where
 * backslash is an escape character under BOTH settings — with backslashes
 * and quotes doubled. Backslash-free values keep the plain form so the
 * emitted SQL text (which callers rely on being identical across clauses)
 * is unchanged for the common case.
 */
/**
 * Converts a JSON pointer to PostgreSQL's text array path.
 *
 * Uses raw SQL (non-parameterized) to ensure the same expression text
 * is generated when the same field is used in multiple clauses (SELECT, GROUP BY).
 * Pointers usually come from schema definitions, but some (e.g. a weighted
 * traversal's `weightProperty`) are runtime strings — safe either way
 * because the shared PostgreSQL literal renderer escapes independently of server
 * configuration.
 *
 * @example
 * "/name" → ARRAY['name']
 * "/items/0" → ARRAY['items', '0']
 * "/a/b/c" → ARRAY['a', 'b', 'c']
 */
function toPostgresPath(pointer: JsonPointer): SqlFragment {
  if (!pointer || pointer === "" || pointer === "/") {
    return sql.raw("ARRAY[]::text[]");
  }

  const segments = parseJsonPointer(pointer);
  if (segments.length === 0) {
    return sql.raw("ARRAY[]::text[]");
  }

  // Use raw SQL for path segments to ensure identical SQL text
  // when the same field is used in multiple clauses (e.g., SELECT and GROUP BY)
  const escapedSegments = segments
    .map((segment) => inlineSqlStringLiteral(segment, "postgres"))
    .join(", ");
  return sql.raw(`ARRAY[${escapedSegments}]`);
}

/**
 * The cast that turns a text element of a list-valued `IN` parameter into the
 * type its left operand was extracted as. Mirrors the `jsonExtract*` casts:
 * `jsonExtractNumber` yields numeric, `jsonExtractBoolean` boolean,
 * `jsonExtractDate` timestamptz, and everything else stays text.
 */
function postgresElementCast(elementType: ValueType | undefined): SqlFragment {
  switch (elementType) {
    case "number": {
      return sql.raw("::numeric");
    }
    case "boolean": {
      return sql.raw("::boolean");
    }
    case "date": {
      return sql.raw("::timestamptz");
    }
    // `jsonExtractText` leaves these as text, so the elements must stay text
    // too. The compiler rejects array/object/embedding before reaching here.
    case "string":
    case "array":
    case "object":
    case "embedding":
    case "unknown":
    case undefined: {
      return sql.empty();
    }
  }
}

/**
 * PostgreSQL dialect adapter implementation.
 */
/**
 * The text the cursor key of a relevance value renders as when the session's
 * float output is not exact (`extra_float_digits` below 1): text no double
 * renders as, so the cursor refuses it.
 */
const INEXACT_FLOAT_OUTPUT = "inexact float output";

/** The non-finite `double precision` values, as PostgreSQL renders them. */
const POSTGRES_SPECIAL_DOUBLES: ReadonlySet<string> = new Set([
  "NaN",
  "Infinity",
  "-Infinity",
]);

/**
 * The text of a float `expression`: exact only at `extra_float_digits` >= 1
 * (the default), so below it the key renders text the cursor refuses, rather
 * than a rounded value that would skip or repeat nearly tied rows.
 */
function exactFloatText(expression: SqlFragment): SqlFragment {
  return sql`CASE WHEN current_setting('extra_float_digits')::integer >= 1 THEN CAST(${expression} AS TEXT) ELSE ${INEXACT_FLOAT_OUTPUT} END`;
}

/**
 * Whether a full-text rank is a float (`real` or `double precision`), which
 * its value as a double tells apart from every other value of its type. A
 * rank whose type is a domain is classified by the type the domain is over:
 * `pg_typeof` names the domain itself, while unary `+` resolves its operand's
 * domain (nested ones included) to the base type and returns that type, as
 * it does for every numeric type.
 */
function isFloatRank(rank: SqlFragment): SqlFragment {
  return sql`pg_typeof(+(${rank})) IN ('real'::regtype, 'double precision'::regtype)`;
}

/**
 * The pair a cursor compares a full-text rank as, for `value` the rank
 * itself or a bound value of it: a float rank as (its double, 0), any other
 * rank as (0, its `numeric`). A custom strategy's rank may be any numeric
 * type, and no one type both holds every such rank exactly and reads a
 * float's text back as the same float (a float's `numeric` cast keeps 6 or
 * 15 significant digits). Each member is exact for the ranks it orders, so
 * the pair orders as the rank's own type does, and a row's rank is cast
 * only to the type of its own member: a `numeric` rank past the double
 * range is never cast to a double, which would abort the statement.
 */
function fulltextRankComparisonKey(
  rank: SqlFragment,
  value: SqlFragment,
): SqlFragment {
  const isFloat = isFloatRank(rank);
  return sql`ROW(CASE WHEN ${isFloat} THEN CAST(${value} AS DOUBLE PRECISION) ELSE CAST(0 AS DOUBLE PRECISION) END, CASE WHEN ${isFloat} THEN CAST(0 AS NUMERIC) ELSE CAST(${value} AS NUMERIC) END)`;
}

/**
 * `extracted`, evaluated only where the JSON value at `pointer` has the given
 * type, and NULL elsewhere. `CASE` is what keeps a failing cast from running:
 * the order of `AND` operands is not guaranteed.
 */
function whenStoredAs(
  jsonType: "number" | "boolean",
  column: SqlFragment,
  pointer: JsonPointer,
  extracted: SqlFragment,
): SqlFragment {
  return sql`CASE WHEN jsonb_typeof(${column} #> ${toPostgresPath(pointer)}) = ${sql.raw(`'${jsonType}'`)} THEN ${extracted} END`;
}

export const postgresDialect: BuiltinDialectAdapter = {
  dateValue(value) {
    return sql`CAST(${value} AS ${sql.raw(SCALAR_SQL_TYPES.date)})`;
  },

  isOrderedWallTime(column) {
    return sql`isfinite(CAST(${column} AS timestamptz))`;
  },

  wallTimeText(column) {
    return canonicalInstantText(column);
  },

  safeNumericConversion(expression) {
    const trimmed = sql`btrim(${expression}, ${" \t\r\n"})`;
    const exact = sql`CAST(${trimmed} AS NUMERIC)`;
    const converted = sql`CAST(${trimmed} AS DOUBLE PRECISION)`;
    const signedZero = sql`CASE WHEN left(${trimmed}, 1) = '-' THEN CAST('-0' AS DOUBLE PRECISION) ELSE CAST('0' AS DOUBLE PRECISION) END`;
    return sql`CASE WHEN length(${trimmed}) <= 400 AND ${trimmed} ~ '^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]{1,3})?$' THEN CASE WHEN abs(${exact}) >= ${sql.raw(DOUBLE_OVERFLOW_BOUNDARY)}::numeric THEN NULL WHEN abs(${exact}) <= ${sql.raw(DOUBLE_ZERO_ROUNDING_BOUNDARY)}::numeric THEN ${signedZero} ELSE ${converted} END ELSE NULL END`;
  },
  name: "postgres",
  capabilities: {
    standardQueryStrategy: "cte_project",
    recursiveQueryStrategy: "recursive_cte",
    materializeIntermediateTraversalCtes: false,
    emitNotMaterializedHint: true,
    forceRecursiveWorktableOuterJoinOrder: false,
    vectorPredicateStrategy: "native",
    vectorMetrics: ["cosine", "l2", "inner_product"] as const,
    supportsFulltext: true,
    // Issue #833 measured ~32 MB of planner memory for 25 independent roots,
    // versus ~700 MB at 500. Compatible roots consume only one plan slot.
    // Fluent recursion measured ~25/100/531 MiB at 25/100/500 stages (#839).
    // One allowance covers all recursive plans, including identity reconstruction.
    maxRecursiveBatchPlans: 25,
    textIndexOrderIsBinary: false,
    textAdmitsNul: false,
    jsonIntegersReadAsInt64: false,
    transactionReadsShareOneSnapshot: false,
  },

  binaryText(expression) {
    return sql`${expression} COLLATE "C"`;
  },

  relevanceCursorKey: {
    // A full-text rank sorts in the type its strategy computes it in, the
    // type the strategy's top-k cut ordered: a custom strategy's `numeric` or
    // `bigint` rank holds values a double cannot tell apart. A distance is
    // compared as `double precision`, so its bound text has one type whose
    // range `bind` can check before the database sees it. The fused score
    // stays the `numeric` it is computed in: a double cannot hold every
    // score valid fusion options produce, and would round apart scores
    // `execute()` orders apart.
    value: (expression, source) => {
      switch (source) {
        case "fulltext_rank": {
          return expression;
        }
        case "vector_distance": {
          return sql`CAST(${expression} AS DOUBLE PRECISION)`;
        }
        case "hybrid_score": {
          return sql`CAST(${expression} AS NUMERIC)`;
        }
      }
    },
    // `numeric` text is exact. A float rank renders as the text of its
    // double (widening a `real` is exact), the value its comparison reads
    // the bound text as (`fulltextRankComparisonKey`); any other rank as the
    // text of its exact `numeric`.
    select: (expression, source) => {
      switch (source) {
        case "fulltext_rank": {
          return sql`CASE WHEN ${isFloatRank(expression)} THEN ${exactFloatText(sql`CAST(${expression} AS DOUBLE PRECISION)`)} ELSE CAST(CAST(${expression} AS NUMERIC) AS TEXT) END`;
        }
        case "vector_distance": {
          return exactFloatText(expression);
        }
        case "hybrid_score": {
          return sql`CAST(${expression} AS TEXT)`;
        }
      }
    },
    // The text of a value of the key's type: any other text, or a value out
    // of its range, would be a database error, not a refused cursor. A
    // full-text rank's bound text is cast to both a double and a `numeric`
    // (PostgreSQL folds both arms of the comparison's CASE at plan time), so
    // it must be text both read: a custom `numeric` rank past the double
    // range is carried by no cursor, and issuing one is refused.
    bind: (text, source) => {
      const isDouble =
        POSTGRES_SPECIAL_DOUBLES.has(text) ||
        parseRepresentableDouble(text) !== undefined;
      switch (source) {
        case "fulltext_rank": {
          return (
              isDouble &&
                (POSTGRES_SPECIAL_DOUBLES.has(text) ||
                  isRepresentableNumericText(text))
            ) ?
              text
            : undefined;
        }
        case "vector_distance": {
          return isDouble ? text : undefined;
        }
        case "hybrid_score": {
          return isRepresentableNumericText(text) ? text : undefined;
        }
      }
    },
    compare: (expression, source, operator, bound) =>
      source === "fulltext_rank" ?
        sql`${fulltextRankComparisonKey(expression, expression)} ${sql.raw(operator)} ${fulltextRankComparisonKey(expression, sql`${bound}`)}`
      : sql`${expression} ${sql.raw(operator)} ${bound}`,
  },

  // PostgreSQL's JSON renders a number as its own shortest exact text, so the
  // batch envelope carries every key exactly without a companion column.
  batchExactDouble: () => sql`NULL`,

  numberCursorKey: {
    exactText: (expression) => sql`CAST(${expression} AS text)`,
    // Every driver binds a number as its shortest decimal text, which the
    // comparison reads as a `numeric`.
    carries: (value, exactText) =>
      decimalTextsDenoteOneValue(String(value), exactText),
  },

  keyText(expression) {
    return sql`${expression} COLLATE "default"`;
  },

  singleEvaluationCte(name, body) {
    return sql`WITH ${name} AS NOT MATERIALIZED (${body})`;
  },

  textPairRows(packedPairs) {
    return sql`SELECT pair.value ->> 0, pair.value ->> 1 FROM jsonb_array_elements(${packedPairs}::jsonb) AS pair(value)`;
  },

  jsonHoldsAnyString(column, values) {
    // In a select list, not in FROM: a function scan stores its rows first.
    return sql`EXISTS (SELECT 1 FROM (SELECT jsonb_path_query(${column}, '$.**') AS value) AS held WHERE held.value IN (SELECT jsonb_array_elements(${values}::jsonb)))`;
  },

  textContainsAny(column, values) {
    return sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${values}::jsonb) AS sought(value) WHERE strpos(${column}, sought.value) > 0)`;
  },

  analyzeTemporaryTable(table) {
    return sql`ANALYZE ${table}`;
  },

  transactionWorkingMemory(workingMemory) {
    return { name: "work_mem", value: workingMemory };
  },

  orderedRowsJsonArray(rowAlias, _columns, orderColumn) {
    const row = sql.identifier(rowAlias);
    const order = sql`${row}.${sql.identifier(orderColumn)}`;
    return sql`(SELECT COALESCE(jsonb_agg(to_jsonb(${row}) - ${orderColumn} ORDER BY ${order}), '[]'::jsonb) FROM ${row})`;
  },

  partitionedRowsJsonArrays(rowAlias, _columns, orderColumn, partitionColumn) {
    const row = sql.identifier(rowAlias);
    const order = sql`${row}.${sql.identifier(orderColumn)}`;
    return sql`SELECT jsonb_agg(to_jsonb(${row}) - ${orderColumn} ORDER BY ${order}) AS payload FROM ${row} GROUP BY ${row}.${sql.identifier(partitionColumn)}`;
  },

  orderedScalarJsonArray({ filter, orderBy, value, valueType }) {
    assertPortableScalarValueType(valueType, "COLLECT");
    // Bind-only operands have no SQL context from which PostgreSQL can infer a type.
    const typedValue = sql`CAST(${value} AS ${sql.raw(SCALAR_SQL_TYPES[valueType])})`;
    const aggregate = sql`jsonb_agg(to_jsonb(${typedValue}) ORDER BY ${sql.join(orderBy, sql`, `)})`;
    const filteredAggregate = applyAggregateFilter(aggregate, filter);
    return sql`COALESCE(${filteredAggregate}, '[]'::jsonb)`;
  },

  orderedRecordJsonArray({ fields, filter, orderBy }) {
    const parts = Array.from(
      { length: Math.ceil(fields.length / 40) },
      (_, index) => {
        const chunk = fields.slice(index * 40, (index + 1) * 40);
        const pairs = chunk.flatMap((field) => {
          assertPortableScalarValueType(
            field.valueType,
            "COLLECT record field",
          );
          return [
            sql`CAST(${field.name} AS text)`,
            sql`CAST(${field.value} AS ${sql.raw(SCALAR_SQL_TYPES[field.valueType])})`,
          ];
        });
        return sql`jsonb_build_object(${sql.join(pairs, sql`, `)})`;
      },
    );
    const record = sql.join(parts, sql` || `);
    const aggregate = sql`jsonb_agg(${record} ORDER BY ${sql.join(orderBy, sql`, `)})`;
    return sql`COALESCE(${applyAggregateFilter(aggregate, filter)}, '[]'::jsonb)`;
  },

  // ============================================================
  // JSON Path Operations
  // ============================================================

  compilePath(pointer) {
    return toPostgresPath(pointer);
  },

  jsonExtract(column, pointer) {
    // #> returns JSONB value at path
    const path = toPostgresPath(pointer);
    return sql`${column} #> ${path}`;
  },

  jsonExtractText(column, pointer) {
    // #>> returns text value at path
    const path = toPostgresPath(pointer);
    return sql`${column} #>> ${path}`;
  },

  jsonExtractNumber(column, pointer) {
    // Extract as text then cast to numeric
    const path = toPostgresPath(pointer);
    return sql`(${column} #>> ${path})::numeric`;
  },

  jsonExtractDouble(column, pointer) {
    // float8, not ::numeric — decimal arithmetic would diverge from
    // SQLite's binary doubles when values accumulate.
    const path = toPostgresPath(pointer);
    return sql`(${column} #>> ${path})::double precision`;
  },

  jsonExtractBoolean(column, pointer) {
    // Extract as text then cast to boolean
    const path = toPostgresPath(pointer);
    return sql`(${column} #>> ${path})::boolean`;
  },

  jsonExtractDate(column, pointer) {
    // Extract as text then cast to timestamptz
    const path = toPostgresPath(pointer);
    return sql`(${column} #>> ${path})::timestamptz`;
  },

  jsonExtractIndexableDate(column, pointer) {
    return immutableInstant(sql`(${column} #>> ${toPostgresPath(pointer)})`);
  },

  jsonExtractIndexableNumber(column, pointer) {
    return whenStoredAs(
      "number",
      column,
      pointer,
      postgresDialect.jsonExtractNumber(column, pointer),
    );
  },

  jsonExtractIndexableBoolean(column, pointer) {
    return whenStoredAs(
      "boolean",
      column,
      pointer,
      postgresDialect.jsonExtractBoolean(column, pointer),
    );
  },

  // 1: the guard of `whenStoredAs`. Releases up to 0.77 indexed the bare cast.
  indexExpressionRevisions: { number: 1, boolean: 1 },

  indexableDateCanFail: true,

  // ============================================================
  // JSON Array Operations
  // ============================================================

  jsonArrayLength(column) {
    return sql`jsonb_array_length(${column})`;
  },

  jsonArrayContains(column, value) {
    // @> checks if left contains right
    const jsonValue = JSON.stringify([value]);
    return sql`${column} @> ${jsonValue}::jsonb`;
  },

  jsonArrayContainsExpression(column, value, valueType) {
    const scalar = postgresJsonScalar(value, valueType);
    return sql`CASE WHEN jsonb_typeof(${column}) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(${column}) AS tg_element(value) WHERE tg_element.value = to_jsonb(${scalar})) ELSE FALSE END`;
  },

  rowValueComparison(operator, left, right) {
    return sql`(${sql.join(left, sql`, `)}) ${sql.raw(operator)} (${sql.join(right, sql`, `)})`;
  },

  jsonArrayContainsAll(column, values) {
    if (values.length === 0) {
      return sql.raw("1=1");
    }

    // @> with full array checks all values
    const jsonValue = JSON.stringify(values);
    return sql`${column} @> ${jsonValue}::jsonb`;
  },

  jsonArrayContainsAny(column, values) {
    if (values.length === 0) {
      return sql.raw("1=0");
    }

    // Check each value with @> and OR them together
    // PostgreSQL doesn't have a native "overlaps" for jsonb arrays
    const conditions = values.map((value) => {
      const jsonValue = JSON.stringify([value]);
      return sql`${column} @> ${jsonValue}::jsonb`;
    });
    return sql`(${sql.join(conditions, sql` OR `)})`;
  },

  // ============================================================
  // JSON Object Operations
  // ============================================================

  jsonHasPath(column, pointer) {
    const path = toPostgresPath(pointer);
    return sql`${column} #> ${path} IS NOT NULL`;
  },

  jsonPathIsNull(column, pointer) {
    const path = toPostgresPath(pointer);
    // Type-based, not the `#>> path = 'null'` text comparison this used to
    // be: `#>>` renders a JSON null as SQL NULL (making the old form
    // three-valued, so `.pathIsNull()` silently missed stored JSON nulls) and
    // renders the JSON *string* "null" as the same text 'null' (falsely
    // matching it). jsonb_typeof distinguishes both, and COALESCE maps a
    // missing path to TRUE, keeping the predicate two-valued.
    return sql`COALESCE(jsonb_typeof(${column} #> ${path}) = 'null', TRUE)`;
  },

  jsonPathIsNumber(column, pointer) {
    const path = toPostgresPath(pointer);
    // jsonb_typeof returns NULL for a missing path; COALESCE keeps the
    // predicate two-valued so negations don't silently drop rows.
    return sql`COALESCE(jsonb_typeof(${column} #> ${path}) = 'number', FALSE)`;
  },

  jsonPathIsNotNull(column, pointer) {
    const path = toPostgresPath(pointer);
    // Mirror image of jsonPathIsNull; COALESCE maps a missing path to FALSE.
    return sql`COALESCE(jsonb_typeof(${column} #> ${path}) <> 'null', FALSE)`;
  },

  jsonScalarPathEquals(column, pointer, value) {
    const path = toPostgresPath(pointer);
    return sql`${column} #> ${path} = CAST(${JSON.stringify(value)} AS jsonb)`;
  },

  jsonSetProperties(column, patch, unsetProperties = []) {
    const withReplacements =
      Object.keys(patch).length === 0 ?
        column
      : sql`${column} || ${JSON.stringify(patch)}::jsonb`;
    if (unsetProperties.length === 0) return withReplacements;
    const properties = unsetProperties.map((property) => sql`${property}`);
    return sql`(${withReplacements}) - ARRAY[${sql.join(properties, sql`, `)}]::text[]`;
  },

  // ============================================================
  // Comparison Operations
  // ============================================================

  nullSafeEquals(left, right) {
    return sql`${left} IS NOT DISTINCT FROM ${right}`;
  },

  inList(left, values, negated) {
    const operator = negated ? sql.raw("NOT IN") : sql.raw("IN");
    const placeholders = values.map((value) => sql`${value}`);
    return sql`${left} ${operator} (${sql.join(placeholders, sql`, `)})`;
  },

  inListParameter(left, packedValues, { negated, elementType }) {
    const operator = negated ? sql.raw("NOT IN") : sql.raw("IN");
    // One placeholder for the whole list: the binding is JSON text, cast to
    // jsonb and expanded into a one-column relation, so arity never reaches
    // the SQL text. Elements arrive as text (`jsonb_array_elements_text`) and
    // are cast to whatever type the left operand was extracted as, mirroring
    // the jsonExtract* casts above.
    const element = sql`in_list_element.value${postgresElementCast(elementType)}`;
    return sql`${left} ${operator} (SELECT ${element} FROM jsonb_array_elements_text(${packedValues}::jsonb) AS in_list_element(value))`;
  },

  packListValue(values) {
    return packSqlListValue(values, "postgres");
  },

  // ============================================================
  // String Operations
  // ============================================================

  like(column, pattern) {
    return sql`${column} LIKE ${pattern} ${likeEscapeClause}`;
  },

  ilike(column, pattern) {
    // PostgreSQL has native ILIKE operator. Declaring backslash as the escape
    // character is a no-op (it is the LIKE default) but keeps the emitted SQL
    // identical in intent to SQLite, which has no default escape character.
    return sql`${column} ILIKE ${pattern} ${likeEscapeClause}`;
  },

  // ============================================================
  // Set Operations
  // ============================================================

  wrapSetOperationOperand(inner) {
    // PostgreSQL allows a complete SELECT (incl. its own WITH) as a
    // parenthesized compound operand.
    return sql`(${inner})`;
  },

  // ============================================================
  // Recursive CTE Path Operations
  // ============================================================

  textJsonArray: buildTextJsonArray,

  appendTextJsonArray(array, values) {
    return sql`(${array} || ${buildTextJsonArray(values)})`;
  },

  initializePath(nodeId) {
    // PostgreSQL uses text arrays: ARRAY[id]
    return sql`ARRAY[${nodeId}]`;
  },

  extendPath(currentPath, nodeId) {
    // Array concatenation: path || id
    return sql`${currentPath} || ${nodeId}`;
  },

  cycleCheck(nodeId, path) {
    // Check that id is NOT in array path
    // Returns TRUE if no cycle (id not in array)
    return sql`${nodeId} != ALL(${path})`;
  },

  // ============================================================
  // Value Binding & Literals
  // ============================================================

  bindValue(value) {
    return getSqlDialectProfile("postgres").bindValue(value);
  },

  unboundedLimit() {
    return sql.raw("ALL");
  },

  booleanLiteral(value) {
    return sql.raw(
      getSqlDialectProfile("postgres").booleanLiteralString(value),
    );
  },

  booleanLiteralString(value) {
    return getSqlDialectProfile("postgres").booleanLiteralString(value);
  },

  quoteIdentifier(name) {
    // PostgreSQL uses double quotes, escape embedded quotes by doubling
    return `"${name.replaceAll('"', '""')}"`;
  },

  // ============================================================
  // Vector Operations
  // ============================================================

  // Compile-time gate for `field.similarTo(...)`; the active
  // `VectorStrategy` (pgvector) owns the distance SQL.
  supportsVectors: true,

  // ============================================================
  // Fulltext Operations
  // ============================================================

  fulltext: tsvectorStrategy,
};
