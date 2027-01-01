/**
 * SQLite Dialect Adapter
 *
 * Implements dialect-specific SQL generation for SQLite databases.
 * Uses SQLite's JSON1 extension for JSON operations.
 */
import {
  SQLITE_PATH_DELIMITER,
  SQLITE_PATH_TOKEN_ESCAPES,
} from "../../constants";
import {
  isJsonPointerArrayIndexSegment,
  type JsonPointer,
  parseJsonPointer,
} from "../json-pointer";
import { sql, type SqlFragment } from "../sql-fragment";
import { applyAggregateFilter } from "./aggregate-filter";
import {
  NEGATIVE_INFINITY_TEXT,
  parseExactDoubleText,
  POSITIVE_INFINITY_TEXT,
  sqliteExactDoubleText,
} from "./exact-double-text";
import { fts5Strategy } from "./fulltext-strategy";
import { likeEscapeClause, sqliteGlobFromLikePattern } from "./like-escape";
import {
  DOUBLE_OVERFLOW_BOUNDARY,
  MAXIMUM_FINITE_DOUBLE_INTEGER,
  MAXIMUM_FINITE_DOUBLE_TEXT,
} from "./numeric-conversion";
import { getSqlDialectProfile, packSqlListValue } from "./profile";
import { type BuiltinDialectAdapter } from "./types";

function buildRowsJsonObject(
  rowAlias: string,
  columns: readonly string[],
): SqlFragment {
  const row = sql.identifier(rowAlias);
  const objectParts = Array.from(
    { length: Math.ceil(columns.length / JSON_OBJECT_PAIRS_PER_CALL) },
    (_, index) => {
      const slice = columns.slice(
        index * JSON_OBJECT_PAIRS_PER_CALL,
        (index + 1) * JSON_OBJECT_PAIRS_PER_CALL,
      );
      const pairs = slice.flatMap((column) => [
        sql`${column}`,
        sql`${row}.${sql.identifier(column)}`,
      ]);
      return sql`json_object(${sql.join(pairs, sql`, `)})`;
    },
  );
  return mergeJsonObjects(objectParts);
}

/**
 * Escapes a string for use in a SQLite string literal.
 * SQLite uses single quotes and escapes embedded single quotes by doubling them.
 */
function escapeSqliteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const PATH_DELIMITER = sql.raw(escapeSqliteLiteral(SQLITE_PATH_DELIMITER));

/**
 * Escapes a recursive path token so it cannot contain the path delimiter: a
 * node id like `x|y` would otherwise read as two tokens, so the delimited
 * cycle check would match `y` and `path` output would split the id.
 * `parseSqlitePath` reverses it.
 */
function encodePathToken(token: SqlFragment): SqlFragment {
  let encoded = token;
  for (const escape of SQLITE_PATH_TOKEN_ESCAPES) {
    encoded = sql`replace(${encoded}, ${sql.raw(escapeSqliteLiteral(escape.raw))}, ${sql.raw(escapeSqliteLiteral(escape.encoded))})`;
  }
  return encoded;
}

/**
 * Converts a JSON pointer to SQLite's JSON path syntax.
 *
 * @example
 * "/name" → "$.\"name\""
 * "/items/0" → "$.\"items\"[0]"
 * "/a/b/c" → "$.\"a\".\"b\".\"c\""
 */
function toSqlitePath(pointer: JsonPointer): string {
  if (!pointer || pointer === "" || pointer === "/") {
    return "$";
  }

  const segments = parseJsonPointer(pointer);
  const parts: string[] = ["$"];

  for (const segment of segments) {
    if (isJsonPointerArrayIndexSegment(segment)) {
      parts.push(`[${segment}]`);
    } else {
      // Quote the key to handle special characters
      parts.push(`.${JSON.stringify(segment)}`);
    }
  }

  return parts.join("");
}

/**
 * Returns a JSON path for an object property, even when the property name is a
 * numeric string. `toSqlitePath()` interprets numeric pointer segments as
 * array indexes, which is correct for query pointers but not for the
 * top-level object keys accepted by set-based patches.
 */
function toSqliteObjectPropertyPath(property: string): string {
  return `$.${JSON.stringify(property)}`;
}

// SQLite builds before 3.48 default to 127 function arguments. Each json_set
// replacement consumes a path/value pair in addition to the input document, so
// compose bounded calls instead of making schema breadth an engine-version
// dependency.
const JSON_SET_REPLACEMENTS_PER_CALL = 50;
const JSON_OBJECT_PAIRS_PER_CALL = 40;

function mergeJsonObjects(parts: readonly SqlFragment[]): SqlFragment {
  const [first, ...rest] = parts;
  if (first === undefined) return sql`json('{}')`;
  if (rest.length === 0) return first;
  return sql`json_patch(${first}, ${mergeJsonObjects(rest)})`;
}

/**
 * SQLite dialect adapter implementation.
 */
/**
 * The text `sqliteExactDoubleText` renders a REAL infinity as, and the
 * literal SQLite reads as that infinity (a decimal past the largest double).
 */
const SQLITE_INFINITY_LITERALS: ReadonlyMap<string, string> = new Map([
  [POSITIVE_INFINITY_TEXT, "9e999"],
  [NEGATIVE_INFINITY_TEXT, "-9e999"],
]);

/** Nonzero decimal integer text without a sign or leading zero, up to 19 digits. */
const SQLITE_INTEGER_TEXT = /^-?[1-9]\d{0,18}$/;
/** The text SQLite renders an INTEGER as: `0`, or nonzero digits with an optional `-`. */
const SQLITE_INTEGER_KEY_TEXT = /^(?:0|-?[1-9]\d{0,18})$/;
const SQLITE_INTEGER_MINIMUM = -(2n ** 63n);
const SQLITE_INTEGER_MAXIMUM = 2n ** 63n - 1n;

/**
 * Whether `text` is the text SQLite renders a nonzero INTEGER as and reads
 * back, written as a literal, as that INTEGER: within a 64-bit integer, its
 * minimum included (SQLite reads the negated literal
 * `-9223372036854775808` as that INTEGER). A zero renders as the exact
 * double text `0`, which compares equal to it.
 */
function isSqliteIntegerLiteral(text: string): boolean {
  if (!SQLITE_INTEGER_TEXT.test(text)) return false;
  const value = BigInt(text);
  return value >= SQLITE_INTEGER_MINIMUM && value <= SQLITE_INTEGER_MAXIMUM;
}

export const sqliteDialect: BuiltinDialectAdapter = {
  dateValue(value) {
    return value;
  },

  isOrderedWallTime(column) {
    return sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) = ${column}`;
  },

  wallTimeText(column) {
    return column;
  },

  safeNumericConversion(expression) {
    const trimmed = sql`trim(${expression})`;
    const wrapped = sql`'[' || ${trimmed} || ']'`;
    const exponentPosition = sql`instr(lower(${trimmed}), 'e')`;
    const exponent = sql`substr(${trimmed}, ${exponentPosition} + 1)`;
    const exponentDigits = sql`CASE WHEN substr(${exponent}, 1, 1) IN ('+', '-') THEN substr(${exponent}, 2) ELSE ${exponent} END`;
    const converted = sql`CAST(${trimmed} AS REAL)`;
    // Linux libSQL can parse decimal text between the exact maximum and the
    // binary64 overflow boundary as Infinity even though round-to-nearest must
    // produce Number.MAX_VALUE. Classify that narrow interval from the decimal
    // text so the fallback does not depend on another floating-point parse.
    const unsigned = sql`CASE WHEN substr(${trimmed}, 1, 1) = '-' THEN substr(${trimmed}, 2) ELSE ${trimmed} END`;
    const unsignedExponentPosition = sql`instr(lower(${unsigned}), 'e')`;
    const mantissa = sql`CASE WHEN ${unsignedExponentPosition} = 0 THEN ${unsigned} ELSE substr(${unsigned}, 1, ${unsignedExponentPosition} - 1) END`;
    const explicitExponent = sql`CASE WHEN ${unsignedExponentPosition} = 0 THEN 0 ELSE CAST(substr(${unsigned}, ${unsignedExponentPosition} + 1) AS INTEGER) END`;
    const decimalPosition = sql`instr(${mantissa}, '.')`;
    const integerDigits = sql`CASE WHEN ${decimalPosition} = 0 THEN length(${mantissa}) ELSE ${decimalPosition} - 1 END`;
    const digits = sql`replace(${mantissa}, '.', '')`;
    const significantDigits = sql`ltrim(${digits}, '0')`;
    const magnitudeExponent = sql`${explicitExponent} + ${integerDigits} - 1 - (length(${digits}) - length(${significantDigits}))`;
    const boundaryDigits = sql`substr(${significantDigits} || printf('%0309d', 0), 1, 309)`;
    const belowOverflowBoundary = sql`${significantDigits} = '' OR ${magnitudeExponent} < 308 OR (${magnitudeExponent} = 308 AND ${boundaryDigits} < ${DOUBLE_OVERFLOW_BOUNDARY})`;
    const roundsToMaximum = sql`${magnitudeExponent} = 308 AND ${boundaryDigits} >= ${MAXIMUM_FINITE_DOUBLE_INTEGER} AND ${boundaryDigits} < ${DOUBLE_OVERFLOW_BOUNDARY}`;
    const maximumFinite = sql`CAST(${MAXIMUM_FINITE_DOUBLE_TEXT} AS REAL)`;
    const signedMaximum = sql`CASE WHEN substr(${trimmed}, 1, 1) = '-' THEN -${maximumFinite} ELSE ${maximumFinite} END`;
    const finiteConversion = sql`CASE WHEN NOT (${belowOverflowBoundary}) THEN NULL WHEN abs(${converted}) <= ${maximumFinite} THEN ${converted} WHEN ${roundsToMaximum} THEN ${signedMaximum} ELSE NULL END`;
    return sql`CASE WHEN length(${trimmed}) <= 400 AND json_valid(${wrapped}) THEN CASE WHEN json_array_length(${wrapped}) = 1 AND json_type(${wrapped}, '$[0]') IN ('integer', 'real') AND (${exponentPosition} = 0 OR length(${exponentDigits}) BETWEEN 1 AND 3) THEN ${finiteConversion} ELSE NULL END ELSE NULL END`;
  },
  name: "sqlite",
  capabilities: {
    standardQueryStrategy: "cte_project",
    recursiveQueryStrategy: "recursive_cte",
    materializeIntermediateTraversalCtes: true,
    emitNotMaterializedHint: false,
    forceRecursiveWorktableOuterJoinOrder: true,
    vectorPredicateStrategy: "native",
    vectorMetrics: ["cosine", "l2"] as const,
    supportsFulltext: true,
    textIndexOrderIsBinary: true,
    textAdmitsNul: true,
    jsonIntegersReadAsInt64: true,
    transactionReadsShareOneSnapshot: true,
  },

  binaryText(expression) {
    return expression;
  },

  relevanceCursorKey: {
    value: (expression) => expression,
    // The key's exact binary text (`sqliteExactDoubleText`), which reads
    // back as the very double the statement computed: no decimal rendering
    // SQLite offers is guaranteed to. An infinity (an L2 distance or a fused
    // score past the largest double) renders as `Inf` / `-Inf`. No driver
    // binds an infinite parameter, so that text stays the bound value and
    // `compare` writes it as a literal SQLite reads as the infinity. An
    // INTEGER key (a custom full-text strategy's rank) renders as its own
    // text, which SQLite writes exactly, and is compared as that INTEGER:
    // as a double, 2^53 and 2^53 + 1 would be one key.
    select: (expression) =>
      sql`CASE WHEN typeof(${expression}) = 'integer' THEN CAST(${expression} AS TEXT) ELSE ${sqliteExactDoubleText(expression)} END`,
    bind: (text) => {
      if (SQLITE_INFINITY_LITERALS.has(text)) return text;
      if (isSqliteIntegerLiteral(text)) return text;
      return parseExactDoubleText(text);
    },
    compare: (expression, _source, operator, bound) => {
      const literal =
        typeof bound === "string" ?
          isSqliteIntegerLiteral(bound) ? bound
          : SQLITE_INFINITY_LITERALS.get(bound)
        : undefined;
      const operand = literal === undefined ? sql`${bound}` : sql.raw(literal);
      return sql`${expression} ${sql.raw(operator)} ${operand}`;
    },
  },

  batchExactDouble: (expression) =>
    sql`CASE WHEN typeof(${expression}) = 'real' THEN ${sqliteExactDoubleText(expression)} END`,

  numberCursorKey: {
    exactText: (expression) =>
      sql`CASE WHEN typeof(${expression}) = 'integer' THEN CAST(${expression} AS TEXT) END`,
    // A driver binds a number as its double, which SQLite compares with an
    // INTEGER exactly.
    // `exactText` is INTEGER text, zero included.
    carries: (value, exactText) =>
      Number.isInteger(value) &&
      SQLITE_INTEGER_KEY_TEXT.test(exactText) &&
      BigInt(value) === BigInt(exactText),
  },

  keyText(expression) {
    return sql`${expression} COLLATE BINARY`;
  },

  singleEvaluationCte(name, body) {
    return sql`WITH ${name} AS MATERIALIZED (${body})`;
  },

  textPairRows(packedPairs) {
    return sql`SELECT json_extract(pair.value, '$[0]'), json_extract(pair.value, '$[1]') FROM json_each(${packedPairs}) AS pair`;
  },

  jsonHoldsAnyString(column, values) {
    return sql`EXISTS (SELECT 1 FROM json_tree(${column}) AS held WHERE held.type = 'text' AND held.atom IN (SELECT value FROM json_each(${values})))`;
  },

  textContainsAny(column, values) {
    return sql`EXISTS (SELECT 1 FROM json_each(${values}) AS sought WHERE instr(${column}, sought.value) > 0)`;
  },

  analyzeTemporaryTable(): undefined {
    return;
  },

  transactionWorkingMemory(): undefined {
    // SQLite has no per-transaction working-memory budget to raise.
    return;
  },

  orderedRowsJsonArray(rowAlias, columns, orderColumn) {
    const row = sql.identifier(rowAlias);
    const object = buildRowsJsonObject(rowAlias, columns);
    return sql`COALESCE((SELECT json_group_array(json(batch_json)) FROM (SELECT ${object} AS batch_json FROM ${row} ORDER BY ${row}.${sql.identifier(orderColumn)})), json('[]'))`;
  },

  partitionedRowsJsonArrays(rowAlias, columns, orderColumn, partitionColumn) {
    const row = sql.identifier(rowAlias);
    const object = buildRowsJsonObject(rowAlias, columns);
    // Preserve JSON objects even on SQLite 3.44, whose aggregate ORDER BY
    // loses JSON subtypes. Match orderedRecordJsonArray's text assembly.
    return sql`SELECT json('[' || group_concat(${object} ORDER BY ${row}.${sql.identifier(orderColumn)}) || ']') AS payload FROM ${row} GROUP BY ${row}.${sql.identifier(partitionColumn)}`;
  },

  orderedScalarJsonArray({ filter, orderBy, value, valueType }) {
    void valueType;
    const aggregate = sql`json_group_array(${value} ORDER BY ${sql.join(orderBy, sql`, `)})`;
    const filteredAggregate = applyAggregateFilter(aggregate, filter);
    return sql`COALESCE(${filteredAggregate}, json('[]'))`;
  },

  orderedRecordJsonArray({ fields, filter, orderBy }) {
    // json_patch treats null fields as deletion. Splice bounded JSON objects
    // by removing only their outer braces; bound names remain JSON-escaped.
    const chunks: SqlFragment[] = [];
    for (
      let index = 0;
      index < fields.length;
      index += JSON_OBJECT_PAIRS_PER_CALL
    ) {
      const chunk = fields.slice(index, index + JSON_OBJECT_PAIRS_PER_CALL);
      const pairs = chunk.flatMap((field) => [sql`${field.name}`, field.value]);
      const object = sql`json_object(${sql.join(pairs, sql`, `)})`;
      chunks.push(sql`substr(${object}, 2, length(${object}) - 2)`);
    }
    const record = sql`json('{' || ${sql.join(chunks, sql` || ',' || `)} || '}')`;
    // SQLite versions before 3.45 lose the JSON subtype through aggregate
    // ORDER BY, so json_group_array would quote each record as a string.
    const aggregate = sql`group_concat(${record} ORDER BY ${sql.join(orderBy, sql`, `)})`;
    return sql`json('[' || COALESCE(${applyAggregateFilter(aggregate, filter)}, '') || ']')`;
  },

  // ============================================================
  // JSON Path Operations
  // ============================================================

  compilePath(pointer) {
    // Use raw SQL to ensure the path is a literal, which allows expression
    // indexes on json_extract(...) to be used by the query planner.
    return sql.raw(escapeSqliteLiteral(toSqlitePath(pointer)));
  },

  jsonExtract(column, pointer) {
    const path = toSqlitePath(pointer);
    return sql`json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))})`;
  },

  jsonExtractText(column, pointer) {
    // SQLite's json_extract returns the native JSON type, which works
    // for text comparisons. For explicit text, we use the same function.
    const path = toSqlitePath(pointer);
    return sql`json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))})`;
  },

  jsonExtractNumber(column, pointer) {
    // SQLite json_extract returns numbers natively when the value is numeric
    const path = toSqlitePath(pointer);
    return sql`json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))})`;
  },

  jsonExtractDouble(column, pointer) {
    // json_extract yields INTEGER for an integer-valued JSON number, and
    // INTEGER arithmetic is exact 64-bit: SUM over such values raises
    // "integer overflow" where a double would simply grow. The cast makes
    // every extracted number REAL; NULL stays NULL.
    const path = toSqlitePath(pointer);
    return sql`CAST(json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))}) AS REAL)`;
  },

  jsonExtractBoolean(column, pointer) {
    // SQLite json_extract returns 0/1 for boolean values
    const path = toSqlitePath(pointer);
    return sql`json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))})`;
  },

  jsonExtractDate(column, pointer) {
    // SQLite stores dates as ISO strings, json_extract returns them as text
    const path = toSqlitePath(pointer);
    return sql`json_extract(${column}, ${sql.raw(escapeSqliteLiteral(path))})`;
  },

  jsonExtractIndexableDate(column, pointer) {
    return sqliteDialect.jsonExtractDate(column, pointer);
  },

  jsonExtractIndexableNumber(column, pointer) {
    return sqliteDialect.jsonExtractNumber(column, pointer);
  },

  jsonExtractIndexableBoolean(column, pointer) {
    return sqliteDialect.jsonExtractBoolean(column, pointer);
  },

  indexExpressionRevisions: {},

  indexableDateCanFail: false,

  // ============================================================
  // JSON Array Operations
  // ============================================================

  jsonArrayLength(column) {
    return sql`json_array_length(${column})`;
  },

  jsonArrayContains(column, value) {
    return sql`EXISTS (SELECT 1 FROM json_each(${column}) WHERE json_each.value = ${value})`;
  },

  jsonArrayContainsExpression(column, value) {
    return sql`CASE WHEN json_valid(${column}) THEN CASE WHEN json_type(${column}) = 'array' THEN EXISTS (SELECT 1 FROM json_each(${column}) WHERE json_each.value = ${value}) ELSE FALSE END ELSE FALSE END`;
  },

  rowValueComparison(operator, left, right) {
    return sql`(${sql.join(left, sql`, `)}) ${sql.raw(operator)} (${sql.join(right, sql`, `)})`;
  },

  jsonArrayContainsAll(column, values) {
    if (values.length === 0) {
      return sql.raw("1=1");
    }
    const packedValues = JSON.stringify(values);
    return sql`
      NOT EXISTS (
            SELECT 1 FROM json_each(${packedValues}) AS tg_required
            WHERE NOT EXISTS (
              SELECT 1 FROM json_each(${column}) AS tg_actual
              WHERE tg_actual.value = tg_required.value
            )
          )
    `;
  },

  jsonArrayContainsAny(column, values) {
    if (values.length === 0) {
      return sql.raw("1=0");
    }
    const packedValues = JSON.stringify(values);
    return sql`
      EXISTS (
            SELECT 1
            FROM json_each(${column}) AS tg_actual
            JOIN json_each(${packedValues}) AS tg_wanted
              ON tg_actual.value = tg_wanted.value
          )
    `;
  },

  // ============================================================
  // JSON Object Operations
  // ============================================================

  jsonHasPath(column, pointer) {
    const path = toSqlitePath(pointer);
    return sql`json_type(${column}, ${sql.raw(escapeSqliteLiteral(path))}) IS NOT NULL`;
  },

  jsonPathIsNull(column, pointer) {
    const path = toSqlitePath(pointer);
    const pathSql = sql.raw(escapeSqliteLiteral(path));
    return sql`COALESCE(json_type(${column}, ${pathSql}) = 'null', 1)`;
  },

  jsonPathIsNumber(column, pointer) {
    const path = toSqlitePath(pointer);
    const pathSql = sql.raw(escapeSqliteLiteral(path));
    // json_type returns NULL for a missing path; COALESCE keeps the
    // predicate two-valued so negations don't silently drop rows.
    return sql`COALESCE(json_type(${column}, ${pathSql}) IN ('integer', 'real'), 0)`;
  },

  jsonPathIsNotNull(column, pointer) {
    const path = toSqlitePath(pointer);
    const pathSql = sql.raw(escapeSqliteLiteral(path));
    return sql`COALESCE(json_type(${column}, ${pathSql}) <> 'null', 0)`;
  },

  jsonScalarPathEquals(column, pointer, value) {
    const path = toSqlitePath(pointer);
    const pathSql = sql.raw(escapeSqliteLiteral(path));
    if (value === null) {
      return sql`json_type(${column}, ${pathSql}) = 'null'`;
    }
    if (typeof value === "boolean") {
      return sql`json_type(${column}, ${pathSql}) IN ('true', 'false') AND json_extract(${column}, ${pathSql}) = ${value ? 1 : 0}`;
    }
    if (typeof value === "number") {
      return sql`json_type(${column}, ${pathSql}) IN ('integer', 'real') AND json_extract(${column}, ${pathSql}) = ${value}`;
    }
    return sql`json_type(${column}, ${pathSql}) = 'text' AND json_extract(${column}, ${pathSql}) = ${value}`;
  },

  jsonSetProperties(column, patch, unsetProperties = []) {
    const entries = Object.entries(patch);
    let patchedColumn = column;
    for (
      let offset = 0;
      offset < entries.length;
      offset += JSON_SET_REPLACEMENTS_PER_CALL
    ) {
      const replacements = entries
        .slice(offset, offset + JSON_SET_REPLACEMENTS_PER_CALL)
        .flatMap(([property, value]) => [
          sql.raw(escapeSqliteLiteral(toSqliteObjectPropertyPath(property))),
          sql`json(${JSON.stringify(value)})`,
        ]);
      patchedColumn = sql`json_set(${patchedColumn}, ${sql.join(replacements, sql`, `)})`;
    }
    if (unsetProperties.length === 0) return patchedColumn;
    const removalPaths = unsetProperties.map((property) =>
      sql.raw(escapeSqliteLiteral(toSqliteObjectPropertyPath(property))),
    );
    return sql`json_remove(${patchedColumn}, ${sql.join(removalPaths, sql`, `)})`;
  },

  // ============================================================
  // Comparison Operations
  // ============================================================

  nullSafeEquals(left, right) {
    // SQLite's IS operator is null-safe equality (equivalent to = for
    // non-null operands, TRUE when both sides are NULL).
    return sql`${left} IS ${right}`;
  },

  inList(left, values, negated) {
    const operator = negated ? sql.raw("NOT IN") : sql.raw("IN");
    const packedValues = JSON.stringify(values);
    return sql`${left} ${operator} (SELECT value FROM json_each(${packedValues}))`;
  },

  inListParameter(left, packedValues, { negated }) {
    const operator = negated ? sql.raw("NOT IN") : sql.raw("IN");
    // Same packed shape as the literal `inList` above, with the JSON text
    // supplied by the caller's binding instead of baked in. SQLite's dynamic
    // typing makes `json_each.value` compare correctly against every extracted
    // column type, so the element type needs no cast here.
    return sql`${left} ${operator} (SELECT value FROM json_each(${packedValues}))`;
  },

  packListValue(values) {
    return packSqlListValue(values, "sqlite");
  },

  // ============================================================
  // String Operations
  // ============================================================

  like(column, pattern) {
    // SQLite's LIKE ignores ASCII case; GLOB is case-sensitive, so the same
    // pattern, translated to GLOB syntax, gives PostgreSQL's LIKE semantics.
    return sql`${column} GLOB ${sqliteGlobFromLikePattern(pattern)}`;
  },

  ilike(column, pattern) {
    // LOWER() on both sides makes the match case-insensitive. SQLite's
    // built-in LOWER() folds ASCII only (unless the ICU extension is loaded);
    // that limit is documented, not emulated. SQLite has no default LIKE
    // escape character, so declare backslash explicitly to honor the escaping
    // the compiler applies to the pattern (parity with Postgres).
    return sql`LOWER(${column}) LIKE LOWER(${pattern}) ${likeEscapeClause}`;
  },

  // ============================================================
  // Set Operations
  // ============================================================

  wrapSetOperationOperand(inner) {
    // SQLite forbids parenthesized compound operands, but a FROM-subquery may
    // carry its own WITH clause, so wrap each operand as a subquery.
    return sql`SELECT * FROM (${inner})`;
  },

  // ============================================================
  // Recursive CTE Path Operations
  // ============================================================

  textJsonArray(values) {
    return sql`json_array(${sql.join(values, sql`, `)})`;
  },

  appendTextJsonArray(array, values) {
    const arguments_ = values.flatMap((value) => [sql`'$[#]'`, value]);
    return sql`json_insert(${array}, ${sql.join(arguments_, sql`, `)})`;
  },

  initializePath(nodeId) {
    return sql`${PATH_DELIMITER} || ${encodePathToken(nodeId)} || ${PATH_DELIMITER}`;
  },

  extendPath(currentPath, nodeId) {
    return sql`${currentPath} || ${encodePathToken(nodeId)} || ${PATH_DELIMITER}`;
  },

  cycleCheck(nodeId, path) {
    // TRUE when the delimited token is absent from the path, i.e. no cycle.
    return sql`INSTR(${path}, ${PATH_DELIMITER} || ${encodePathToken(nodeId)} || ${PATH_DELIMITER}) = 0`;
  },

  // ============================================================
  // Value Binding & Literals
  // ============================================================

  bindValue(value) {
    return getSqlDialectProfile("sqlite").bindValue(value);
  },

  unboundedLimit() {
    return sql.raw("-1");
  },

  booleanLiteral(value) {
    return sql.raw(getSqlDialectProfile("sqlite").booleanLiteralString(value));
  },

  booleanLiteralString(value) {
    return getSqlDialectProfile("sqlite").booleanLiteralString(value);
  },

  quoteIdentifier(name) {
    // SQLite uses double quotes (or backticks), escape embedded quotes by doubling
    return `"${name.replaceAll('"', '""')}"`;
  },

  // ============================================================
  // Vector Operations
  // ============================================================

  // Compile-time gate for `field.similarTo(...)`; the active
  // `VectorStrategy` (sqlite-vec / libSQL-native) owns the distance SQL.
  supportsVectors: true,

  // ============================================================
  // Fulltext Operations
  // ============================================================

  fulltext: fts5Strategy,
};
