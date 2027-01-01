/**
 * SQL Dialect Abstraction Layer
 *
 * Provides a unified interface for dialect-specific SQL generation.
 * Implementing a new dialect (MySQL, SQL Server, etc.) requires
 * implementing this interface.
 */
import { type VectorMetric } from "../../backend/types";
import { type JsonScalar, type JsonValue } from "../../core/types";
import { type RelevanceSortSource, type ValueType } from "../ast";
import { type JsonPointer } from "../json-pointer";
import { type SqlFragment } from "../sql-fragment";
import { type FulltextStrategy } from "./fulltext-strategy";

/**
 * Supported SQL dialects.
 */
export type SqlDialect = "sqlite" | "postgres";

/** The operator a keyset cursor compares a numeric relevance key with. */
export type RelevanceCursorKeyOperator = "=" | ">" | "<";

/**
 * A transaction-local engine setting a dialect asks for: the parameter name
 * and the value to give it for one TypeGraph unit.
 */
export type DialectTransactionSetting = Readonly<{
  name: string;
  value: string;
}>;

/**
 * Strategy for compiling standard (non-recursive, non-set-op) queries.
 */
export type DialectStandardQueryStrategy = "cte_project";

/**
 * Strategy for compiling recursive queries.
 */
export type DialectRecursiveQueryStrategy = "recursive_cte";

/**
 * Strategy for handling vector predicates.
 */
export type DialectVectorPredicateStrategy = "native" | "unsupported";

/**
 * Capability and strategy profile for a SQL dialect.
 */
export type DialectCapabilities = Readonly<{
  /**
   * Standard query compilation strategy.
   */
  standardQueryStrategy: DialectStandardQueryStrategy;

  /**
   * Recursive query compilation strategy.
   */
  recursiveQueryStrategy: DialectRecursiveQueryStrategy;

  /**
   * Whether intermediate traversal CTEs should be materialized.
   */
  materializeIntermediateTraversalCtes: boolean;

  /**
   * When true, emit an explicit `NOT MATERIALIZED` hint on non-materialized
   * CTEs so the planner can inline them and see their row statistics. PostgreSQL
   * otherwise defaults to materializing any CTE referenced more than once,
   * which makes its planner opaque to the inner statistics. SQLite ignores
   * CTE materialization hints entirely.
   */
  emitNotMaterializedHint: boolean;

  /**
   * Whether a traversal must pin its frontier ahead of the edge table with
   * `CROSS JOIN`, because the engine reads FROM order as a join-order directive
   * rather than costing the orderings itself.
   *
   * Set for engines whose planner has no useful statistics for the driving
   * relation and can therefore choose to enumerate candidate edges instead —
   * once per frontier row. Two traversal shapes need the pin: a recursive term,
   * whose driving relation is the worktable, and an identity-expanded step,
   * which reaches the edge through `COALESCE` over an outer join and so exposes
   * no direct frontier-to-edge equality. Every other traversal joins on the
   * frontier's own columns and is left to the planner.
   */
  forceRecursiveWorktableOuterJoinOrder: boolean;

  /**
   * Strategy for vector predicate support.
   */
  vectorPredicateStrategy: DialectVectorPredicateStrategy;

  /**
   * Fallback metrics for vector predicates when a compile has no configured
   * `VectorStrategy`. With a strategy, its `capabilities.metrics` is authoritative.
   */
  vectorMetrics: readonly VectorMetric[];

  /**
   * Whether the dialect supports fulltext MATCH predicates.
   */
  supportsFulltext: boolean;

  /** Maximum recursive stages, historical identity reconstructions, and combined subgraph plans in batchOnce. */
  maxRecursiveBatchPlans?: number;

  /**
   * Whether every index over a text column is kept in byte order, the order
   * {@link DialectAdapter.binaryText} imposes, so a byte-order bound is an
   * index range on any text index. SQLite is. PostgreSQL keeps text indexes in
   * the database collation, so a byte-order bound is an index range only on an
   * index declared `COLLATE "C"`; a read that wants one must check the catalog
   * for it (see the graph id listing).
   */
  textIndexOrderIsBinary: boolean;

  /**
   * Whether the engine's text (and the strings inside its JSON) can hold a
   * NUL character. SQLite's can; PostgreSQL's `text` and `jsonb` cannot, and
   * binding one is a database error, so a value carrying one (a forged
   * cursor's) is refused before it is bound.
   */
  textAdmitsNul: boolean;

  /**
   * Whether the engine reads an integral JSON number as a 64-bit integer.
   * SQLite's `json_extract` does: `10 ** 17 + 16`, which JavaScript writes as
   * `100000000000000020`, reads back as that integer, not as the double the
   * row holds, and compares greater than it. A JavaScript number past
   * `Number.MAX_SAFE_INTEGER` then cannot carry the value a row's key sorts
   * by, so a cursor positioned there is refused rather than issued
   * (`requireCursorKeyCarriedExactly`). PostgreSQL compares a number property
   * as the double the row holds.
   */
  jsonIntegersReadAsInt64: boolean;

  /**
   * Whether every read inside one interactive transaction sees one snapshot
   * whatever isolation level was requested, so a multi-statement read needs no
   * evidence beyond running inside the transaction. SQLite does: its readers
   * see the database as of the transaction's first read. PostgreSQL does not:
   * the default `read committed` takes a fresh snapshot per statement, so the
   * effective isolation level has to be observed on the session that runs the
   * reads (see the graph storage inventory).
   */
  transactionReadsShareOneSnapshot: boolean;
}>;

/**
 * Shape of a list-valued `IN` parameter, resolved at compile time.
 */
export type InListParameterOptions = Readonly<{
  /** Whether the predicate is `notIn` rather than `in`. */
  negated: boolean;
  /**
   * The value type the left operand was compiled for. `undefined` when the
   * schema declares nothing usable, in which case the comparison is textual.
   */
  elementType: ValueType | undefined;
}>;

/**
 * Adapter interface for SQL dialect differences.
 *
 * Each method generates a dialect-specific `SqlFragment` for a common operation.
 * All methods return database-independent `SqlFragment` values that can be composed
 * together and rendered by a backend adapter.
 */
export interface DialectAdapter {
  /**
   * Types a value compared with a date as the dialect's date type, where the
   * engine cannot infer it: a `$scalar()` or `in` / `notIn` subquery that
   * projects a date literal or parameter (bound as its canonical ISO-8601
   * text). Compared directly, such a value takes its type from the other
   * side; projected by a subquery it has none, and PostgreSQL types it as
   * `text`, so comparing it with a `timestamptz` date property fails. The
   * compiler applies it only to a value compared with a date, never to a date
   * a query merely projects. SQLite compares dates as text and returns the
   * value unchanged.
   */
  readonly dateValue: (this: void, value: SqlFragment) => SqlFragment;
  /**
   * Whether a stored wall-time column holds an instant the engine orders by
   * time against the canonical text TypeGraph binds. PostgreSQL stores a
   * `timestamptz`, which is one unless it is infinite. SQLite stores text,
   * which orders by time only when it is the canonical form. A false answer
   * means the statement must not decide on the value, not that it is invalid.
   */
  readonly isOrderedWallTime: (this: void, column: SqlFragment) => SqlFragment;
  /**
   * A finite stored wall time as the canonical text TypeGraph binds, for a
   * statement that writes it to a text column or returns it.
   */
  readonly wallTimeText: (this: void, column: SqlFragment) => SqlFragment;
  /** Converts strict finite decimal text to a number, returning SQL NULL otherwise. */
  readonly safeNumericConversion: (
    this: void,
    expression: SqlFragment,
  ) => SqlFragment;
  /** Token for an unlimited result bound when OFFSET requires a LIMIT. */
  unboundedLimit(): SqlFragment;
  /**
   * The dialect name this adapter handles.
   */
  readonly name: SqlDialect;

  /**
   * Dialect capabilities and strategy selection used by query compilers.
   */
  readonly capabilities: DialectCapabilities;

  /**
   * Applies the dialect's binary/code-point text collation to an expression.
   * SQLite's default BINARY collation already has this order; PostgreSQL must
   * force `COLLATE "C"` so database locale cannot change deterministic graph
   * labels or query tie-breaks.
   */
  readonly binaryText: (this: void, expression: SqlFragment) => SqlFragment;

  /**
   * How a keyset cursor carries a numeric relevance sort key (a full-text
   * rank, a vector distance, a fused hybrid score) so that comparing it back
   * against the key is exact. `select` renders the key as text, the text the
   * cursor stores: text survives every driver and the JSON a
   * `store.batchOnce()` envelope carries rows in, where a number would be
   * printed again. `bind` turns that text into the value the cursor's
   * comparison binds, or `undefined` for text this dialect never renders or
   * a value its key type cannot hold, which the cursor then refuses before
   * the database sees it.
   *
   * Every member takes the key's source, because a key is compared in the
   * type its source computes on that engine. PostgreSQL sorts a full-text
   * rank in the type its strategy computes it in, the type the strategy's
   * top-k cut ordered: a custom strategy's `numeric` or `bigint` rank holds
   * values a double cannot tell apart. Its cursor compares the pair (the
   * rank as a double, the rank as a `numeric` unless the rank is a float),
   * an order that matches the rank's own for every numeric type: a float
   * rank is told apart by its double, and any other rank is exact as a
   * `numeric` and ordered by it wherever its doubles tie. PostgreSQL
   * compares a distance as `double precision` (`value`); a float's text is
   * the shortest text that reads back as the same value at the default
   * `extra_float_digits` of 1 or above (below it the key renders text the
   * cursor refuses). The fused hybrid score is the `numeric` it is
   * computed in, whose text is exact and whose range holds every score valid
   * fusion options produce (a double does not: weights near the largest
   * double overflow it). An untyped parameter compared with a key takes the
   * key's type. SQLite's keys are
   * REAL, but for a custom full-text strategy's INTEGER rank, which renders
   * as its own text and is compared as that INTEGER; a REAL renders as its
   * exact binary text
   * (`sqliteExactDoubleText`: an integral significand and a power of two,
   * computed with exact REAL arithmetic), an infinity as `Inf` / `-Inf`,
   * and binds the double that text denotes (`parseExactDoubleText`),
   * relying on none of the engine's decimal conversions: the SQLite libSQL
   * ships (3.45.1) renders a REAL with 15 significant digits in
   * `CAST(x AS TEXT)` and in JSON, and SQLite does not promise that any
   * `printf` rendering reads back as the same double.
   */
  readonly relevanceCursorKey: Readonly<{
    /**
     * The value of a numeric relevance key that the statement sorts by and a
     * cursor carries and compares, in one SQL type per dialect and source.
     * PostgreSQL keeps a full-text rank in its strategy's type, casts a
     * distance to `double precision` and a fused score to `numeric`;
     * SQLite's keys are REAL already.
     */
    value: (
      this: void,
      expression: SqlFragment,
      source: Exclude<RelevanceSortSource, "hybrid_node_id">,
    ) => SqlFragment;
    /**
     * The text of a non-NULL {@link value}; a NULL key is carried as NULL by
     * the shared compiler and never reaches this.
     */
    select: (
      this: void,
      expression: SqlFragment,
      source: Exclude<RelevanceSortSource, "hybrid_node_id">,
    ) => SqlFragment;
    bind: (
      this: void,
      text: string,
      source: Exclude<RelevanceSortSource, "hybrid_node_id">,
    ) => string | number | undefined;
    /**
     * The cursor's comparison of a numeric key's {@link value} with a value
     * {@link bind} returned, in the order the statement sorts the key by.
     * The bound value is a parameter, or a literal where no driver binds it
     * (SQLite's infinities). The hybrid node-id key is text and never
     * reaches this: the shared compiler compares it with a text parameter.
     */
    compare: (
      this: void,
      expression: SqlFragment,
      source: Exclude<RelevanceSortSource, "hybrid_node_id">,
      operator: RelevanceCursorKeyOperator,
      bound: string | number,
    ) => SqlFragment;
  }>;

  /**
   * The companion value a `store.batchOnce()` page carries beside each of its
   * keyset keys, so the page's cursor reads back exactly the double the
   * statement computed, as a page read alone does: the key's exact binary
   * text (`sqliteExactDoubleText`) where the value the engine returns is a
   * REAL, and NULL for any other value. It follows the runtime value, not
   * the key's declared type: a property typed as a union of a string and a
   * number, or of unknown type, holds a REAL as surely as one declared a
   * number. The SQLite libSQL ships (3.45.1) renders a REAL inside JSON with
   * 15 significant digits, which puts two nearly equal keys at one cursor
   * position, and no decimal text SQLite renders is guaranteed to read back
   * as the same double. PostgreSQL's JSON renders a number as its own
   * shortest exact text, so its companion is always NULL. The cursor reads a
   * text back with `parseExactDoubleText`.
   */
  readonly batchExactDouble: (
    this: void,
    expression: SqlFragment,
  ) => SqlFragment;

  /**
   * How a full-text, vector or hybrid statement's cursor carries a key over a
   * property declared a number exactly, or refuses at the page that would
   * issue one it cannot. `exactText` renders the text of the value the
   * statement sorts the key by, where a JavaScript number may not be that
   * value: PostgreSQL's `numeric`, as its own exact decimal text, and
   * SQLite's INTEGER, as its text. A SQLite REAL is a double, which a
   * JavaScript number carries exactly, and renders NULL. `carries` says
   * whether a cursor holding `value`, the key as the row returned it, binds
   * exactly the key whose exact text is `exactText`. PostgreSQL binds a number
   * as its shortest decimal text and compares it as a `numeric`, so the two
   * decimals must be one value; SQLite binds the number's double, so the
   * INTEGER must equal that double. A stored `9223372036854775807` reads
   * back as `2 ** 63`, which neither carries.
   */
  readonly numberCursorKey: Readonly<{
    exactText: (this: void, expression: SqlFragment) => SqlFragment;
    carries: (this: void, value: number, exactText: string) => boolean;
  }>;

  /**
   * Builds the dialect's planner-statistics refresh for a temporary table.
   * Returns undefined when the engine plans temporary tables well enough
   * without an explicit refresh.
   */
  readonly analyzeTemporaryTable: (
    this: void,
    table: SqlFragment,
  ) => SqlFragment | undefined;

  /**
   * The dialect's transaction-local working-memory setting for
   * sort/hash-heavy iterative rounds: PostgreSQL's `work_mem`. Returns
   * undefined when the engine has no per-operation memory budget to raise
   * (SQLite). The caller applies it for its own unit only, restoring the
   * prior value before it returns when the unit runs on a transaction
   * TypeGraph does not own, and validates the value's shape first.
   */
  readonly transactionWorkingMemory: (
    this: void,
    workingMemory: string,
  ) => DialectTransactionSetting | undefined;

  /**
   * Aggregates an ordered derived-table row set into one JSON array value.
   *
   * `columns` are the public columns to retain; `orderColumn` is an internal
   * ordinal and must not appear in the JSON objects. This is the token-level
   * dialect seam used by one-statement batches: PostgreSQL can convert a whole
   * record to JSON, while SQLite must spell every `json_object` key.
   */
  readonly orderedRowsJsonArray: (
    this: void,
    rowAlias: string,
    columns: readonly string[],
    orderColumn: string,
  ) => SqlFragment;

  /** Returns one payload row per partition, preserving the ordinal within each JSON array. */
  readonly partitionedRowsJsonArrays?: (
    this: void,
    rowAlias: string,
    columns: readonly string[],
    orderColumn: string,
    partitionColumn: string,
  ) => SqlFragment;

  /**
   * Aggregates scalar values into an ordered JSON array.
   *
   * A filter admits only rows for which SQL evaluates it to TRUE; FALSE and
   * NULL are excluded. Admitted NULL values remain array elements, and an
   * empty input produces an empty array.
   */
  readonly orderedScalarJsonArray: (
    this: void,
    options: Readonly<{
      value: SqlFragment;
      valueType: ValueType;
      orderBy: readonly SqlFragment[];
      filter: SqlFragment | undefined;
    }>,
  ) => SqlFragment;

  /** Aggregates flat named scalar values into ordered JSON object rows. */
  readonly orderedRecordJsonArray: (
    this: void,
    options: Readonly<{
      fields: readonly Readonly<{
        name: string;
        value: SqlFragment;
        valueType: ValueType;
      }>[];
      orderBy: readonly SqlFragment[];
      filter: SqlFragment | undefined;
    }>,
  ) => SqlFragment;

  // ============================================================
  // JSON Path Operations
  // ============================================================

  /**
   * Converts a JSON pointer to dialect-specific path syntax.
   *
   * @example
   * SQLite: "$.name" or "$[0].value"
   * PostgreSQL: ARRAY['name'] or ARRAY['0', 'value']
   */
  readonly compilePath: (this: void, pointer: JsonPointer) => SqlFragment;

  /**
   * Extracts a JSON value at a path (returns JSON type).
   *
   * @example
   * SQLite: json_extract(column, '$.path')
   * PostgreSQL: column #> ARRAY['path']
   */
  readonly jsonExtract: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts a JSON value at a path as text.
   *
   * @example
   * SQLite: json_extract(column, '$.path')
   * PostgreSQL: column #>> ARRAY['path']
   */
  readonly jsonExtractText: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts a JSON value at a path and casts to numeric.
   *
   * @example
   * SQLite: json_extract(column, '$.path')
   * PostgreSQL: (column #>> ARRAY['path'])::numeric
   */
  readonly jsonExtractNumber: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts a JSON value at a path as an IEEE 754 double.
   *
   * Unlike {@link jsonExtractNumber} — whose PostgreSQL form casts to
   * `numeric` and therefore computes in exact decimal — this member
   * guarantees binary double arithmetic on every dialect, so accumulated
   * results (e.g. graph traversal weights) are backend-identical.
   *
   * @example
   * SQLite: CAST(json_extract(column, '$.path') AS REAL)
   * PostgreSQL: (column #>> ARRAY['path'])::double precision
   */
  readonly jsonExtractDouble: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts a JSON value at a path and casts to boolean.
   *
   * @example
   * SQLite: json_extract(column, '$.path')
   * PostgreSQL: (column #>> ARRAY['path'])::boolean
   */
  readonly jsonExtractBoolean: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts a JSON value at a path and casts to timestamp.
   *
   * @example
   * SQLite: json_extract(column, '$.path')
   * PostgreSQL: (column #>> ARRAY['path'])::timestamptz
   */
  readonly jsonExtractDate: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  // ============================================================
  // JSON Array Operations
  // ============================================================

  /**
   * Returns the length of a JSON array.
   *
   * @example
   * SQLite: json_array_length(column)
   * PostgreSQL: jsonb_array_length(column)
   */
  readonly jsonArrayLength: (this: void, column: SqlFragment) => SqlFragment;

  /**
   * Checks if a JSON array contains a specific value.
   *
   * @example
   * SQLite: EXISTS (SELECT 1 FROM json_each(column) WHERE value = ?)
   * PostgreSQL: column @> '[value]'::jsonb
   */
  readonly jsonArrayContains: (
    this: void,
    column: SqlFragment,
    value: unknown,
  ) => SqlFragment;

  /**
   * Checks whether a JSON array contains a value supplied by another SQL
   * expression. Unlike {@link jsonArrayContains}, the value is never encoded
   * as a JSON literal, so field references and correlated outer references
   * retain their row-by-row meaning.
   */
  readonly jsonArrayContainsExpression?: (
    this: void,
    column: SqlFragment,
    value: SqlFragment,
    valueType: ValueType,
  ) => SqlFragment;

  /** Emits a row-value comparison for compatible lexicographic cursor keys. */
  readonly rowValueComparison?: (
    this: void,
    operator: ">" | "<",
    left: readonly SqlFragment[],
    right: readonly SqlFragment[],
  ) => SqlFragment;

  /**
   * Checks if a JSON array contains all specified values.
   *
   * @example
   * SQLite: Multiple EXISTS subqueries ANDed
   * PostgreSQL: column @> '[values]'::jsonb
   */
  readonly jsonArrayContainsAll: (
    this: void,
    column: SqlFragment,
    values: readonly unknown[],
  ) => SqlFragment;

  /**
   * Checks if a JSON array contains any of the specified values.
   *
   * @example
   * SQLite: Multiple EXISTS subqueries ORed
   * PostgreSQL: Multiple @> checks ORed
   */
  readonly jsonArrayContainsAny: (
    this: void,
    column: SqlFragment,
    values: readonly unknown[],
  ) => SqlFragment;

  // ============================================================
  // JSON Object Operations
  // ============================================================

  /**
   * Checks if a JSON object has a key at a path.
   *
   * @example
   * SQLite: json_type(column, '$.path') IS NOT NULL
   * PostgreSQL: column #> ARRAY['path'] IS NOT NULL
   */
  readonly jsonHasPath: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Checks if a JSON value at a path is absent or the JSON `null` literal —
   * i.e. carries no usable value.
   *
   * The check is type-based (`json_type` / `jsonb_typeof`): a JSON *string*
   * `"null"` is a string, not null. Never evaluates to SQL NULL — a missing
   * path yields TRUE — so the predicate composes safely under NOT/OR.
   *
   * @example
   * SQLite: COALESCE(json_type(column, '$.path') = 'null', 1)
   * PostgreSQL: COALESCE(jsonb_typeof(column #> path) = 'null', TRUE)
   */
  readonly jsonPathIsNull: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Checks if a JSON value at a path is present and not the JSON `null`
   * literal. Exact negation of {@link jsonPathIsNull}: type-based, and
   * never SQL NULL — a missing path yields FALSE.
   */
  readonly jsonPathIsNotNull: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Compares one JSON scalar by exact JSON type and value. Unlike text
   * extraction this preserves the distinction between strings, numbers,
   * booleans, and the JSON `null` literal without introducing a separate
   * per-dialect structural-comparison strategy.
   */
  readonly jsonScalarPathEquals: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
    value: JsonScalar,
  ) => SqlFragment;

  /**
   * Checks if the JSON value at a path exists and is a JSON number.
   *
   * Never evaluates to SQL NULL: a missing path yields FALSE, so the
   * predicate can be negated safely inside audit-style WHERE clauses.
   *
   * @example
   * SQLite: json_type(column, '$.path') IN ('integer', 'real')
   * PostgreSQL: jsonb_typeof(column #> path) = 'number'
   */
  readonly jsonPathIsNumber: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Replaces top-level JSON object properties while preserving explicit JSON
   * null values. This is the token-level dialect seam used by set-based node
   * mutation; callers validate the patch against the node schema before SQL
   * compilation.
   */
  readonly jsonSetProperties: (
    this: void,
    column: SqlFragment,
    patch: Readonly<Record<string, JsonValue>>,
    unsetProperties?: readonly string[],
  ) => SqlFragment;

  // ============================================================
  // Comparison Operations
  // ============================================================

  /**
   * Null-safe equality: `TRUE` when both sides are equal OR both are NULL.
   * Unlike `=`, a NULL on either side does not yield NULL/unknown.
   *
   * PostgreSQL cannot seek an index with this comparison. Where one side is
   * known to be present, `=` matches the same rows and can.
   *
   * @example
   * SQLite: left IS right
   * PostgreSQL: left IS NOT DISTINCT FROM right
   */
  readonly nullSafeEquals: (
    this: void,
    left: SqlFragment,
    right: SqlFragment,
  ) => SqlFragment;

  /**
   * Tests scalar membership in a literal list. Dialects may choose a packed
   * representation to keep the statement's bound-parameter count constant.
   *
   * @example
   * SQLite: left IN (SELECT value FROM json_each(?))
   * PostgreSQL: left IN ($1, $2, ...)
   */
  readonly inList: (
    this: void,
    left: SqlFragment,
    values: readonly unknown[],
    negated: boolean,
  ) => SqlFragment;

  /**
   * Tests scalar membership in a list supplied as a SINGLE bound parameter —
   * the `field.in(param("ids"))` form.
   *
   * The emitted SQL must not depend on how many elements the list holds, so a
   * prepared statement compiles once and serves every arity from the same
   * cached template. Both bundled dialects therefore unpack a JSON-encoded
   * array (produced by {@link DialectAdapter.packListValue}) into a one-column
   * relation instead of emitting one placeholder per element.
   *
   * `elementType` is the value type the left operand was compiled for, so a
   * dialect that extracts JSON as text can cast the unpacked elements to the
   * same type; `undefined` means text.
   *
   * @example
   * SQLite: left IN (SELECT value FROM json_each(?))
   * PostgreSQL: left IN (SELECT e.value::numeric FROM jsonb_array_elements_text($1::jsonb) AS e(value))
   */
  readonly inListParameter: (
    this: void,
    left: SqlFragment,
    packedValues: SqlFragment,
    options: InListParameterOptions,
  ) => SqlFragment;

  /**
   * Packs the scalar list bound to an `in()`/`notIn()` parameter into the
   * single driver value {@link DialectAdapter.inListParameter} unpacks.
   * Elements arrive as plain JavaScript scalars and must be bound with the
   * same rules a literal of that type would be (SQLite booleans as 0/1, dates
   * as ISO text), so the parameterized and literal forms match row for row.
   *
   * Every element is guaranteed to match the compiled element type, and to be
   * a finite number when that type is numeric: `PreparedQuery` validates the
   * binding before it reaches this method. Implementations therefore do not
   * need to normalize or reject anything — and must not paper over a mismatch,
   * since doing so is what would let one dialect quietly disagree with
   * another.
   */
  readonly packListValue: (this: void, values: readonly unknown[]) => unknown;

  // ============================================================
  // String Operations
  // ============================================================

  /**
   * Case-sensitive LIKE comparison, with backslash as the escape character.
   *
   * @example
   * SQLite: column GLOB <pattern translated to GLOB> (SQLite's LIKE ignores
   * ASCII case)
   * PostgreSQL: column LIKE pattern ESCAPE '\'
   */
  readonly like: (
    this: void,
    column: SqlFragment,
    pattern: SqlFragment,
  ) => SqlFragment;

  /**
   * Case-insensitive LIKE comparison. Case folding is the engine's: SQLite's
   * built-in `LOWER()` folds ASCII only (unless the ICU extension is loaded),
   * and PostgreSQL folds per the database's `LC_CTYPE`.
   *
   * @example
   * SQLite: LOWER(column) LIKE LOWER(pattern)
   * PostgreSQL: column ILIKE pattern
   */
  readonly ilike: (
    this: void,
    column: SqlFragment,
    pattern: SqlFragment | string,
  ) => SqlFragment;

  // ============================================================
  // Set Operations
  // ============================================================

  /**
   * Wraps a single operand of a compound SELECT (UNION/INTERSECT/EXCEPT) so it
   * is a valid compound member for this dialect. The inner `SqlFragment` is a complete
   * leaf SELECT (which may carry its own WITH clause) or an already-combined
   * nested compound.
   *
   * @example
   * SQLite: SELECT * FROM (inner)   // parenthesized operands are forbidden,
   *                                 // but a WITH may live in a FROM-subquery
   * PostgreSQL: (inner)
   */
  readonly wrapSetOperationOperand: (
    this: void,
    inner: SqlFragment,
  ) => SqlFragment;

  // ============================================================
  // Recursive CTE Path Operations
  // ============================================================

  /**
   * Creates the initial path value for cycle detection.
   *
   * A token may hold any character, so a dialect whose path is a delimited
   * string escapes each token (see `SQLITE_PATH_TOKEN_ESCAPES`) and
   * `normalizePath` decodes it; the same escaped token must reach
   * `extendPath` and `cycleCheck`.
   *
   * @example
   * SQLite: '|' || esc(id) || '|'
   * PostgreSQL: ARRAY[id]
   */
  readonly initializePath: (this: void, nodeId: SqlFragment) => SqlFragment;

  /** Creates a JSON array of text scalar expressions, preserving delimiters verbatim. */
  readonly textJsonArray: (
    this: void,
    values: readonly SqlFragment[],
  ) => SqlFragment;

  /** Appends text scalar expressions to a JSON array. */
  readonly appendTextJsonArray: (
    this: void,
    array: SqlFragment,
    values: readonly SqlFragment[],
  ) => SqlFragment;

  /**
   * Extends a path with a new node ID.
   *
   * @example
   * SQLite: path || esc(id) || '|'
   * PostgreSQL: path || id
   */
  readonly extendPath: (
    this: void,
    currentPath: SqlFragment,
    nodeId: SqlFragment,
  ) => SqlFragment;

  /**
   * Checks if a node ID is NOT already in the path (for cycle prevention).
   * Returns a condition that is TRUE if there is no cycle.
   *
   * @example
   * SQLite: INSTR(path, '|' || esc(id) || '|') = 0
   * PostgreSQL: id != ALL(path)
   */
  readonly cycleCheck: (
    this: void,
    nodeId: SqlFragment,
    path: SqlFragment,
  ) => SqlFragment;

  // ============================================================
  // Value Binding & Literals
  // ============================================================

  /**
   * Converts a value for SQL binding.
   * SQLite doesn't support booleans directly, so they must be converted to 0/1.
   *
   * @example
   * SQLite: true → 1, false → 0
   * PostgreSQL: true → true (unchanged)
   */
  readonly bindValue: (this: void, value: unknown) => unknown;

  /**
   * Returns a boolean literal for use in static SQL contexts (DDL, etc).
   *
   * @example
   * SQLite: sql.raw("1") or sql.raw("0")
   * PostgreSQL: sql.raw("TRUE") or sql.raw("FALSE")
   */
  readonly booleanLiteral: (this: void, value: boolean) => SqlFragment;

  /**
   * Returns a boolean literal as a raw string for DDL generation.
   *
   * @example
   * SQLite: "1" or "0"
   * PostgreSQL: "TRUE" or "FALSE"
   */
  readonly booleanLiteralString: (this: void, value: boolean) => string;

  /**
   * Quotes an identifier (table name, column name, alias) with proper escaping.
   *
   * @example
   * SQLite: "name" → "\"name\"", "foo\"bar" → "\"foo\"\"bar\""
   * PostgreSQL: "name" → "\"name\"", "foo\"bar" → "\"foo\"\"bar\""
   */
  readonly quoteIdentifier: (this: void, name: string) => string;

  // ============================================================
  // Vector Operations
  // ============================================================

  /**
   * Whether this dialect supports vector similarity predicates
   * (`field.similarTo(...)`) at compile time. The vector predicate pass
   * checks this before reaching for the backend's {@link VectorStrategy};
   * the strategy owns the actual distance SQL (`distanceExpression`), so
   * no per-dialect distance/format method lives on the dialect anymore.
   */
  readonly supportsVectors: boolean;

  // ============================================================
  // Fulltext Operations
  // ============================================================

  /**
   * Pluggable fulltext implementation for this dialect. `undefined` when
   * the dialect does not support fulltext. The query compiler checks
   * `capabilities.supportsFulltext` before reaching for this and throws
   * if a fulltext predicate runs against a dialect without a strategy.
   */
  readonly fulltext: FulltextStrategy | undefined;
}

/**
 * Operations only the bundled dialects provide, consumed by backend code that
 * obtains its adapter from `getDialect()`. They are not part of the public
 * {@link DialectAdapter} contract, so a third-party adapter need not implement
 * them.
 */
type BuiltinDialectMembers = Readonly<{
  /**
   * Gives a text expression the collation TypeGraph declares its key columns
   * with, so a `DISTINCT`, `GROUP BY` or comparison over a projected id tells
   * ids apart exactly as the primary key does, whatever collation the
   * projection carried. SQLite forces `BINARY`: an explicit collation on a
   * projected column (`id COLLATE NOCASE`) would otherwise decide its
   * `DISTINCT`. PostgreSQL forces the database's default collation, which is
   * always deterministic, so its equality is byte equality; unlike the
   * `COLLATE "C"` of {@link DialectAdapter.binaryText}, it is the collation of
   * the key indexes themselves, so comparing the result with an indexed key
   * column stays an index condition.
   */
  keyText: (this: void, expression: SqlFragment) => SqlFragment;

  /**
   * Builds `WITH name AS <hint>(body)` for a CTE whose rows the statement must
   * compute once although the engine may code more than one reference to it.
   * SQLite codes a row-value `IN (subquery)` that drives a prefix of an index
   * twice, once to walk the index and once to test the whole row value, and
   * evaluates an inlined subquery once per coding; it forces `MATERIALIZED`,
   * so the CTE is computed once into an ephemeral table both codings read.
   * PostgreSQL emits `NOT MATERIALIZED`, which inlines the CTE as the subquery
   * it would otherwise be written as, so the plan is the subquery's plan and
   * is costed from the statistics of what the subquery reads.
   */
  singleEvaluationCte: (
    this: void,
    name: SqlFragment,
    body: SqlFragment,
  ) => SqlFragment;

  /**
   * A query of two text columns, one row per pair, over a JSON array of
   * `[text, text]` pairs bound as one parameter: the same rows as a `VALUES`
   * list of the pairs, whatever their number. The caller packs only text JSON
   * carries unchanged, and bounds the size of `packedPairs`.
   */
  textPairRows: (this: void, packedPairs: string) => SqlFragment;

  /**
   * Whether the document a JSON column holds contains one of `values` as a
   * string, at any depth; a key does not count. False for NULL. `values` is one
   * list bound as one parameter (see {@link DialectAdapter.packListValue}), so
   * the cost of a row does not depend on its length.
   */
  jsonHoldsAnyString: (
    this: void,
    column: SqlFragment,
    values: SqlFragment,
  ) => SqlFragment;

  /**
   * Whether the text in `column` contains one of `values` as a substring,
   * compared exactly. `values` is one list bound as one parameter (see
   * {@link DialectAdapter.packListValue}).
   */
  textContainsAny: (
    this: void,
    column: SqlFragment,
    values: SqlFragment,
  ) => SqlFragment;

  /**
   * Extracts the same value as {@link DialectAdapter.jsonExtractDate}, in a
   * form the engine accepts in an index. The declared index and every query
   * that should use it must both be built from this one expression.
   *
   * SQLite: the same expression. PostgreSQL: its text-to-`timestamptz` cast
   * depends on the session time zone, so it is not allowed in an index; this
   * builds the instant from the parts of the text instead. It reads every
   * ISO-8601 date and time with an explicit offset as the cast does, and fails
   * with a database error on any other text (a date alone, a time without an
   * offset), whose instant the text does not determine.
   */
  jsonExtractIndexableDate: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * Extracts the same number as {@link DialectAdapter.jsonExtractNumber}, and
   * NULL from a stored value that is not a number. Every kind shares one
   * table, so an index evaluates its expression on another kind's property of
   * the same name too, and must not fail there. The declared index and every
   * query that should use it must both be built from this one expression.
   *
   * SQLite: the same expression, which cannot fail. PostgreSQL: the cast, made
   * only when the stored JSON value is a number.
   */
  jsonExtractIndexableNumber: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /** {@link jsonExtractIndexableNumber} for a boolean. */
  jsonExtractIndexableBoolean: (
    this: void,
    column: SqlFragment,
    pointer: JsonPointer,
  ) => SqlFragment;

  /**
   * How often the indexable extraction of a value type has changed its SQL
   * since a release first built indexes from it; a type that is absent has
   * never changed. An index built from an earlier expression no longer serves
   * the queries, so the recorded signature of an index covers the revision of
   * every type it reads. Raise the number whenever the SQL changes.
   */
  indexExpressionRevisions: Readonly<Partial<Record<ValueType, number>>>;

  /**
   * Whether an index built from {@link jsonExtractIndexableDate} must be
   * limited to the rows of its own kind. Every kind shares one table, so an
   * expression that can fail would otherwise be evaluated on another kind's
   * property of the same name and refuse that kind's writes.
   */
  indexableDateCanFail: boolean;
}>;

/** Bundled dialects must support every operation consumed by the batch compiler. */
export type BuiltinDialectAdapter = DialectAdapter &
  Required<Pick<DialectAdapter, "partitionedRowsJsonArrays">> &
  BuiltinDialectMembers;
