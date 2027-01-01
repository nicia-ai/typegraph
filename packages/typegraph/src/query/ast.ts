/**
 * Query AST types.
 *
 * Defines the abstract syntax tree for TypeGraph queries.
 * This portable representation can be compiled to SQL (today)
 * or other query languages (Cypher, SPARQL) in the future.
 */
import {
  type KindEntity,
  type NullCheckOp,
  type TemporalMode,
} from "../core/types";
import { type RowMembership } from "../registry/row-membership";
import { type Assert, type Equal } from "../utils/type-assert";
import { type AliasExpansionAxis } from "./builder/alias-expansion";
import { type DatabaseExpression } from "./expressions";
import { type JsonPointer } from "./json-pointer";

// ============================================================
// Predicate Expressions
// ============================================================

/**
 * A field reference in a predicate.
 */
export type FieldRef<
  Value = unknown,
  Alias extends string = string,
  Path extends readonly string[] = readonly string[],
  PropertyPath extends readonly string[] = readonly string[],
> = Readonly<{
  __type: "field_ref";
  alias: Alias;
  path: Path; // ["props", "name"] or ["id"]
  jsonPointer?: JsonPointer | undefined; // JSON Pointer into props
  valueType?: ValueType | undefined;
  elementType?: ValueType | undefined;
  /** Whether this field can be absent in the current query row. */
  nullable?: boolean | undefined;
  /** @internal Carries the public value type without affecting the AST. */
  readonly __value?: {
    bivarianceHack(value: Value): void;
  }["bivarianceHack"];
  /** @internal Carries the public property path without affecting the AST. */
  readonly __propertyPath?: PropertyPath | undefined;
}>;

/**
 * A literal value in a predicate.
 */
export type LiteralValue = Readonly<{
  __type: "literal";
  value: string | number | boolean;
  valueType?: ValueType | undefined;
}>;

/**
 * A parameter reference for prepared queries.
 *
 * Used in place of a literal value to create parameterized queries
 * that can be executed multiple times with different bindings.
 */
export type ParameterRef = Readonly<{
  __type: "parameter";
  name: string;
  valueType?: ValueType | undefined;
}>;

/**
 * Supported value types for predicates.
 */
export type ValueType =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "array"
  | "object"
  | "embedding"
  | "unknown";

/**
 * Comparison operators.
 */
export type ComparisonOp =
  "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "notIn";

/**
 * String operators.
 */
export type StringOp =
  "contains" | "startsWith" | "endsWith" | "like" | "ilike";

/**
 * A comparison predicate.
 */
export type ComparisonPredicate = Readonly<{
  __type: "comparison";
  op: ComparisonOp;
  left: FieldRef;
  right: FieldRef | LiteralValue | LiteralValue[] | ParameterRef;
}>;

/** A lexicographic comparison between equally sized scalar field/value tuples. */
export type TupleComparisonPredicate = Readonly<{
  __type: "tuple_comparison";
  op: "gt" | "lt";
  fields: readonly [FieldRef, ...FieldRef[]];
  values: readonly [LiteralValue, ...LiteralValue[]];
}>;

/**
 * Which per-match value a relevance sort key reads:
 * - `fulltext_rank`: the full-text engine's native rank (higher is better)
 * - `vector_distance`: the vector distance (lower is better)
 * - `hybrid_score`: the reciprocal-rank-fusion score of both legs
 * - `hybrid_node_id`: the matched node's id, the hybrid tiebreak
 */
export type RelevanceSortSource =
  "fulltext_rank" | "vector_distance" | "hybrid_score" | "hybrid_node_id";

/** The relevance sort keys whose value is a number a cursor carries as text. */
export type NumericRelevanceSortSource = Exclude<
  RelevanceSortSource,
  "hybrid_node_id"
>;

/**
 * Compares a completed match row's value of one relevance sort key with the
 * value a keyset cursor carries for it. Cursor pagination builds it, into the
 * completed-match predicate of a full-text, vector or hybrid statement only:
 * the value is computed by that statement's relevance relations and means
 * nothing anywhere else. `value` is the key as the database returned it (see
 * `DialectAdapter.relevanceCursorKey`) and is bound unchanged, so the
 * comparison is exact.
 */
export type RelevanceComparisonPredicate =
  | Readonly<{
      __type: "relevance_comparison";
      source: RelevanceSortSource;
      op: "eq" | "gt" | "lt";
      value: string | number;
    }>
  | Readonly<{
      __type: "relevance_comparison";
      source: RelevanceSortSource;
      /** A key a cursor carries as NULL (a cosine distance to a zero embedding). */
      op: "isNull" | "isNotNull";
    }>;

/**
 * A string predicate.
 */
export type StringPredicate = Readonly<{
  __type: "string_op";
  op: StringOp;
  field: FieldRef;
  pattern: string | ParameterRef;
}>;

/**
 * A null check predicate.
 */
export type NullPredicate = Readonly<{
  __type: "null_check";
  op: NullCheckOp;
  field: FieldRef;
}>;

/**
 * A between predicate.
 */
export type BetweenPredicate = Readonly<{
  __type: "between";
  field: FieldRef;
  lower: LiteralValue | ParameterRef;
  upper: LiteralValue | ParameterRef;
}>;

// ============================================================
// Array Predicates
// ============================================================

/**
 * Array operators.
 */
export type ArrayOp =
  | "contains" // Array contains a single value
  | "containsAll" // Array contains all specified values
  | "containsAny" // Array contains any of the specified values (overlaps)
  | "isEmpty" // Array is empty
  | "isNotEmpty" // Array is not empty
  | "lengthEq" // Array length equals
  | "lengthGt" // Array length greater than
  | "lengthGte" // Array length greater than or equal
  | "lengthLt" // Array length less than
  | "lengthLte"; // Array length less than or equal

/**
 * An array predicate.
 */
export type ArrayPredicate = Readonly<{
  __type: "array_op";
  op: ArrayOp;
  field: FieldRef;
  values?: readonly LiteralValue[]; // For contains/containsAll/containsAny
  length?: number; // For length comparisons
}>;

// ============================================================
// Object/JSON Predicates
// ============================================================

/**
 * Object operators.
 */
export type ObjectOp =
  | "hasKey" // Object has a specific key at root level
  | "hasPath" // Object has a nested path
  | "pathEquals" // Value at path equals
  | "pathContains" // Value at path contains (for nested arrays)
  | "pathIsNull" // Value at path is null
  | "pathIsNotNull"; // Value at path is not null

/**
 * An object/JSON predicate.
 */
export type ObjectPredicate = Readonly<{
  __type: "object_op";
  op: ObjectOp;
  field: FieldRef;
  pointer: JsonPointer; // Relative JSON Pointer
  value?: LiteralValue; // For pathEquals, pathContains
  valueType?: ValueType;
  elementType?: ValueType;
}>;

/**
 * Logical AND predicate.
 */
export type AndPredicate = Readonly<{
  __type: "and";
  predicates: readonly PredicateExpression[];
}>;

/**
 * Logical OR predicate.
 */
export type OrPredicate = Readonly<{
  __type: "or";
  predicates: readonly PredicateExpression[];
}>;

/**
 * Logical NOT predicate.
 */
export type NotPredicate = Readonly<{
  __type: "not";
  predicate: PredicateExpression;
}>;

/** A typed Boolean database expression used as a SQL predicate. */
export type DatabaseExpressionPredicate = Readonly<{
  __type: "database_expression_predicate";
  expression: DatabaseExpression<boolean | undefined>;
}>;

/**
 * An aggregate comparison predicate (for HAVING clauses).
 */
export type AggregateComparisonPredicate = Readonly<{
  __type: "aggregate_comparison";
  op: ComparisonOp;
  aggregate: AggregateExpr;
  value: LiteralValue;
}>;

// ============================================================
// Subquery Predicates
// ============================================================

/**
 * An EXISTS subquery predicate.
 * Tests whether the subquery returns any rows.
 */
export type ExistsSubquery = Readonly<{
  __type: "exists";
  subquery: QueryAst;
  negated: boolean; // for NOT EXISTS
}>;

/**
 * An IN subquery predicate.
 * Tests whether a field value is in the subquery results.
 */
export type InSubquery = Readonly<{
  __type: "in_subquery";
  field: FieldRef;
  subquery: QueryAst;
  negated: boolean; // for NOT IN
}>;

// ============================================================
// Vector Predicates
// ============================================================

/**
 * Vector similarity metric types.
 */
export type VectorMetricType = "cosine" | "l2" | "inner_product";

/**
 * A vector similarity predicate.
 * Finds nodes with embeddings similar to the query embedding.
 *
 * This predicate affects query execution by:
 * - Joining with the embeddings table
 * - Adding ORDER BY distance (ascending)
 * - Applying LIMIT (top k results)
 * - Optionally filtering by minimum score
 */
export type VectorSimilarityPredicate = Readonly<{
  __type: "vector_similarity";
  /** The embedding field reference */
  field: FieldRef;
  /** The query embedding to compare against */
  queryEmbedding: readonly number[];
  /**
   * Similarity metric. Omitted when the caller didn't pass one — the compiler
   * then uses the field's DECLARED `embedding()` metric (resolved per kind),
   * falling back to "cosine" only when no declaration is available.
   */
  metric?: VectorMetricType;
  /** Maximum number of results to return */
  limit: number;
  /** Optional minimum similarity score (0-1 for cosine) */
  minScore?: number;
  /**
   * Retrieve each kind's candidates via the engine's native ANN structure
   * instead of an exact distance scan (see `SimilarToOptions.approximate`).
   */
  approximate?: boolean;
}>;

// ============================================================
// Fulltext Predicates
// ============================================================

import type { FulltextQueryMode } from "../backend/types";

/**
 * A fulltext MATCH predicate.
 *
 * Finds nodes whose combined searchable content matches the query. Affects
 * query execution by joining with the fulltext table, adding an ORDER BY
 * on relevance rank (descending), and applying a LIMIT (top k).
 */
export type FulltextMatchPredicate = Readonly<{
  __type: "fulltext_match";
  /**
   * Reserved for forward compatibility with per-field fulltext dispatch.
   * Today only `field.alias` is consumed: the MATCH always targets the
   * combined `content` column, so `field.path` is a synthetic
   * `["$fulltext"]` marker rather than a real props path. Future
   * strategies (per-field indexes, `setweight()`-style boosts) can use
   * the full `FieldRef` without breaking the AST shape.
   */
  field: FieldRef;
  /** The user-supplied query string. */
  query: string;
  /** Parse mode for the query string. Default: "websearch". */
  mode: FulltextQueryMode;
  /** Language override for query parsing. */
  language?: string;
  /** Maximum number of results to return. */
  limit: number;
  /** Minimum relevance to include (backend-native units). */
  minScore?: number;
}>;

/**
 * Fusion options for hybrid (vector + fulltext) queries.
 *
 * Shared between:
 * - Query-builder path: `QueryBuilder.fuseWith()` stores this on `QueryAst`.
 * - Store path: `store.search.hybrid(kind, { fusion })` accepts the same shape.
 *
 * Only applied when the query contains both a vector and a fulltext
 * predicate. Defaults (when omitted): RRF with k=60 and equal weights.
 */
export type HybridFusionOptions = Readonly<{
  /** RRF is the only currently supported fusion method. */
  method?: "rrf";
  /** RRF constant. The classic value is 60. */
  k?: number;
  /** Per-source weights. Default: { vector: 1, fulltext: 1 }. */
  weights?: Readonly<{
    vector?: number;
    fulltext?: number;
  }>;
}>;

/**
 * Classic RRF constant. Shared by the store-level JS fusion in
 * `store.search.hybrid` and the SQL emitter — keep both paths reading
 * the same number so their top-k never drifts on ties.
 */
export const DEFAULT_RRF_K = 60;

/** Default per-source RRF weight when none is supplied. */
export const DEFAULT_RRF_WEIGHT = 1;

/**
 * All predicate expression types.
 */
export type PredicateExpression =
  | ComparisonPredicate
  | TupleComparisonPredicate
  | StringPredicate
  | NullPredicate
  | BetweenPredicate
  | ArrayPredicate
  | ObjectPredicate
  | AndPredicate
  | OrPredicate
  | NotPredicate
  | AggregateComparisonPredicate
  | ExistsSubquery
  | InSubquery
  | VectorSimilarityPredicate
  | FulltextMatchPredicate
  | RelevanceComparisonPredicate
  | DatabaseExpressionPredicate;

// ============================================================
// Query Start
// ============================================================

/**
 * The starting point of a query (the FROM clause).
 */
export type QueryStart = Readonly<{
  alias: string;
  kinds: readonly string[]; // Expanded per `expansion` (subclasses/narrower)
  /**
   * Which expansion axis produced `kinds` — see
   * `src/query/builder/alias-expansion.ts`. Diagnostic only: error details and
   * suggestions report it, but no compilation or execution decision may read
   * it. `kinds` is the resolved decision; a later recursive stage re-roots on a
   * traversal alias and labels it `"exact"` whatever axis resolved that alias.
   */
  expansion: AliasExpansionAxis;
}>;

// ============================================================
// Traversals
// ============================================================

/**
 * Direction of edge traversal.
 */
export type TraversalDirection = "out" | "in";

/**
 * Traversal ontology expansion behavior.
 *
 * - `"none"` — follow only the exact edge kind specified
 * - `"implying"` — also follow edge kinds that imply the specified kind (subClassOf)
 * - `"inverse"` — also follow the ontological inverse edge kind (inverseOf)
 * - `"all"` — follow both implying and inverse expansions
 */
export type TraversalExpansion = "none" | "implying" | "inverse" | "all";

/**
 * Cycle handling policy for recursive traversals.
 */
export type RecursiveCyclePolicy = "prevent" | "allow";

/**
 * Variable-length traversal specification for recursive graph traversals.
 */
export type VariableLengthSpec = Readonly<{
  /** Minimum number of hops before including results (default: 1) */
  minDepth: number;
  /** Maximum number of hops (-1 = unlimited, default: -1) */
  maxDepth: number;
  /**
   * Walk to the end of every path with no hop ceiling: termination rests on
   * cycle prevention, so it requires `cyclePolicy: "prevent"`, and it is
   * mutually exclusive with a stated `maxDepth` (leave it at -1).
   */
  exhaustive?: boolean;
  /**
   * Cycle handling mode.
   *
   * - "prevent": Track visited nodes per path and reject revisits
   * - "allow": Skip cycle checks (faster, may revisit nodes)
   */
  cyclePolicy: RecursiveCyclePolicy;
  /** Optional column alias for projected traversal path array */
  pathAlias?: string;
  /** Qualified paths include alternating node and edge references. */
  pathFormat?: "qualified";
  /** Optional column alias for projected traversal depth */
  depthAlias?: string;
  /** Stop expanding a matching node, optionally omitting that node from results. */
  stopExpansion?: Readonly<{
    expression: PredicateExpression;
    emitStopNode: boolean;
  }>;
}>;

/**
 * A traversal step in the query.
 */
export type Traversal = Readonly<{
  edgeAlias: string;
  edgeKinds: readonly string[]; // Expanded via ontology based on traversal expand mode
  /**
   * Edge kinds traversed in the opposite direction.
   *
   * Populated when query options request inverse/symmetric expansion.
   */
  inverseEdgeKinds?: readonly string[];
  direction: TraversalDirection;
  nodeAlias: string;
  nodeKinds: readonly string[];
  joinFromAlias: string;
  joinEdgeField: "from_id" | "to_id";
  /** If true, use LEFT JOIN instead of INNER JOIN (optional match) */
  optional: boolean;
  /** Expand this hop through coordinate-visible Operational Identity members. */
  includeIdentityMembers?: boolean;
  /** Variable-length traversal configuration (for recursive CTEs) */
  variableLength?: VariableLengthSpec;
  /**
   * Present on a composition navigation (`parts()` / `wholes()`): each walked
   * edge kind's composition membership rule. The traversal's edges are then
   * read by ownership — a `"openRows"` kind's row binds only while open, an
   * `"allRows"` kind's for its whole life — at the read's instant, rather
   * than by the read's validity window.
   */
  compositionMembership?: readonly Readonly<{
    edgeKind: string;
    membership: "allRows" | "openRows";
  }>[];
}>;

// Spelled inline above so the public `Traversal` type names no unexported
// symbol; pinned here so it cannot drift from the rule's own type.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _compositionMembershipMatchesRowMembership = Assert<
  Equal<
    NonNullable<Traversal["compositionMembership"]>[number]["membership"],
    RowMembership
  >
>;

/**
 * Returns the full set of edge kind names for a traversal, merging
 * forward and inverse kinds with deduplication.
 */
export function mergeEdgeKinds(traversal: Traversal): readonly string[] {
  const inverse = traversal.inverseEdgeKinds;
  if (inverse === undefined || inverse.length === 0) return traversal.edgeKinds;

  return [
    ...traversal.edgeKinds,
    ...inverse.filter((kind) => !traversal.edgeKinds.includes(kind)),
  ];
}

// ============================================================
// Aggregations
// ============================================================

/**
 * Supported aggregate functions.
 */
export type AggregateFunction =
  "count" | "countDistinct" | "sum" | "avg" | "min" | "max";

/**
 * An aggregate expression.
 */
export type AggregateExpr<
  Function extends AggregateFunction = AggregateFunction,
  Field extends FieldRef = FieldRef,
> = Readonly<{
  __type: "aggregate";
  function: Function;
  field: Field;
  /** Aggregates only the rows this predicate on the field's alias holds for. */
  filter?: PredicateExpression;
}>;

/**
 * A GROUP BY specification.
 */
export type GroupBySpec = Readonly<{
  fields: readonly (DatabaseExpression | FieldRef)[];
}>;

// ============================================================
// Projections
// ============================================================

/**
 * A projected field in the SELECT clause.
 * Can be either a direct field reference or an aggregate expression.
 */
export type ProjectedField = Readonly<{
  outputName: string;
  source: AggregateExpr | DatabaseExpression | FieldRef;
  /** Override the CTE alias for this field (used for edge fields in node CTEs) */
  cteAlias?: string;
  /**
   * Set on the companion of a hidden keyset column of a `store.batchOnce()`
   * page: the column is projected as `DialectAdapter.batchExactDouble`
   * renders the source, the exact binary text of a REAL value and NULL for
   * any other, so the batch envelope carries a double key exactly whatever
   * the key's declared type.
   */
  batchExactDouble?: true;
}>;

/**
 * The projection (SELECT) clause.
 */
export type Projection = Readonly<{
  fields: readonly ProjectedField[];
}>;

/**
 * A selectively projected field for optimized queries.
 *
 * Used when the select callback only accesses specific fields,
 * allowing the compiler to generate optimized SQL that fetches
 * only those fields instead of the full props blob.
 */
export type SelectiveField = Readonly<{
  /** The alias (node or edge) this field belongs to */
  alias: string;
  /** The field name (e.g., "email", "name", "id") */
  field: string;
  /** The output column name in the result (e.g., "p_email") */
  outputName: string;
  /** True if this is a system field (id, kind, etc.), false for props */
  isSystemField: boolean;
  /**
   * Optional value type for props fields.
   *
   * When present, the compiler can use type-aware JSON extraction
   * (e.g. numeric/date casts) to better match predicate compilation
   * and enable expression index coverage.
   */
  valueType?: ValueType | undefined;
}>;

// ============================================================
// Ordering
// ============================================================

/**
 * Null ordering preference.
 */
export type NullOrdering = "first" | "last";

/**
 * Sort direction.
 */
export type SortDirection = "asc" | "desc";

/**
 * An ordering specification.
 */
export type OrderSpec = Readonly<{
  field: DatabaseExpression | FieldRef;
  direction: SortDirection;
  nulls?: NullOrdering;
}>;

/**
 * An ordering specification for aggregate queries.
 *
 * Unlike {@link OrderSpec}, this references a projected SELECT-list output
 * column by name rather than a `FieldRef` into a source table/CTE. Aggregate
 * query projections always assign an output alias to every grouped field
 * and aggregate expression (via `.aggregate({ outputName: ... })`), so
 * ordering by that alias works uniformly for both — and both SQLite and
 * PostgreSQL allow `ORDER BY` to reference a SELECT-list alias directly, so
 * no re-derivation of the underlying expression (and no dialect seam) is
 * needed.
 */
export type AggregateOrderSpec = Readonly<{
  outputName: string;
  direction: SortDirection;
  nulls?: NullOrdering;
}>;

// ============================================================
// Node Predicate
// ============================================================

/**
 * A predicate applied to a specific node or edge alias.
 */
export type NodePredicate = Readonly<{
  targetAlias: string;
  /** Whether this predicate targets a node or edge. Defaults to "node". */
  targetType?: KindEntity;
  expression: PredicateExpression;
}>;

// ============================================================
// Temporal Options
// ============================================================

/**
 * Temporal query options.
 */
export type TemporalOptions = Readonly<{
  mode: TemporalMode;
  asOf?: string;
}>;

// ============================================================
// Query AST
// ============================================================

/**
 * The complete query AST.
 */
export type QueryAst = Readonly<{
  /** Runtime identity for validating expression and outer-reference scope. */
  expressionScope?: symbol;
  /** The graph ID this query is for (used for subqueries) */
  graphId?: string;
  start: QueryStart;
  traversals: readonly Traversal[];
  predicates: readonly NodePredicate[];
  /** Filters completed match rows, after expansion/candidate generation and before grouping/ranges. */
  resultPredicate?: PredicateExpression;
  projection: Projection;
  temporalMode: TemporalOptions;
  /** Recorded/system-time timestamp for recorded-pinned reads. */
  recordedAsOf?: string;
  orderBy?: readonly OrderSpec[];
  /**
   * Select the rows of a full-text, vector or hybrid statement in exactly the
   * reverse of its selection order (`describeSelectionOrder`): every relevance
   * key, `orderBy` term and row-identity tiebreak flipped. A backward cursor
   * page reads the rows before its cursor, nearest first, this way. Only a
   * relevance-ordered statement can honor it; the compiler refuses it on any
   * other.
   */
  reverseSelectionOrder?: true;
  limit?: number;
  offset?: number;
  /** GROUP BY specification for aggregate queries */
  groupBy?: GroupBySpec;
  /** HAVING clause - predicates applied after GROUP BY */
  having?: PredicateExpression;
  /**
   * ORDER BY specification for aggregate queries, referencing projected
   * output aliases (grouped fields or aggregate expressions) instead of
   * source-table field refs. See {@link AggregateOrderSpec}.
   */
  aggregateOrderBy?: readonly AggregateOrderSpec[];
  /**
   * Selective fields for optimized queries.
   * When present, the compiler generates SQL that only fetches these specific
   * fields instead of the full props blob, enabling covered index usage.
   */
  selectiveFields?: readonly SelectiveField[];
  /** Fusion options for hybrid queries. Ignored unless both predicates present. */
  fusion?: HybridFusionOptions;
}>;

// ============================================================
// Set Operations
// ============================================================

/**
 * Set operation types for combining queries.
 */
export type SetOperationType = "union" | "unionAll" | "intersect" | "except";

/**
 * A set operation combining two queries.
 */
export type SetOperation = Readonly<{
  __type: "set_operation";
  operator: SetOperationType;
  left: ComposableQuery;
  right: ComposableQuery;
  orderBy?: readonly OrderSpec[];
  limit?: number;
  offset?: number;
}>;

/**
 * A composable query - either a base query or a set operation.
 */
export type ComposableQuery = QueryAst | SetOperation;
