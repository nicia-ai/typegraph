/**
 * Set Operation Compilation
 *
 * Compiles UNION, INTERSECT, and EXCEPT operations to SQL.
 *
 * Both dialects compile each leaf with the full query compiler and combine
 * the results with the requested operator. The only dialect-specific concern
 * is how each operand is wrapped so the compound statement stays valid:
 *
 * - PostgreSQL allows a complete SELECT (including its own WITH clause) to be
 *   parenthesized as a compound operand: `(SELECT ...) UNION (SELECT ...)`.
 * - SQLite forbids parentheses around compound operands, but it does allow a
 *   `WITH` clause inside a FROM-subquery, so each operand is wrapped as
 *   `SELECT * FROM (SELECT ...)`. This keeps every leaf's CTEs (traversals,
 *   vector/fulltext joins, recursive expansions) scoped to its own subquery
 *   and lets per-leaf ORDER BY/LIMIT/OFFSET live inside the wrap.
 *
 * Nested set operations are wrapped the same way, which preserves the AST's
 * grouping regardless of the dialect's native compound-operator associativity.
 */
import { ConfigurationError, UnsupportedPredicateError } from "../../errors";
import type { SetOperationType } from "../ast";
import {
  type ComposableQuery,
  type FieldRef,
  type OrderSpec,
  type ProjectedField,
  type Projection,
  type QueryAst,
  type SetOperation,
} from "../ast";
import { type DialectAdapter } from "../dialect/types";
import { type JsonPointer, jsonPointer } from "../json-pointer";
import { compileOrderTerm, resolveNullOrdering } from "../order";
import { sql, type SqlFragment } from "../sql-fragment";
import { compileLimitOffsetClauses } from "./limit-offset";
import { hasMultiTraversalVariableLength } from "./passes";

/**
 * Which result columns of one leaf of a compound statement SQL refers to by
 * name. The compound statement takes its column names from its leftmost leaf
 * and matches every other leaf's columns to them by position:
 *
 * - `"all"`: the leftmost leaf of the outermost compound, whose columns its
 *   callers read back by name.
 * - a list of names: the result columns a nested compound's ORDER BY refers
 *   to, for the leftmost leaf of that compound; empty for every leaf whose
 *   names no SQL refers to.
 */
export type SetOperandResultNames = "all" | readonly string[];

/**
 * Type for the query compiler function. `resultNames` tells the compiler
 * which of the leaf's result columns the compound statement refers to by name.
 */
export type QueryCompilerFunction = (
  ast: QueryAst,
  graphId: string,
  resultNames: SetOperandResultNames,
) => SqlFragment;

/**
 * Operator mapping for set operations.
 */
const OPERATOR_MAP: Record<SetOperationType, string> = {
  union: "UNION",
  unionAll: "UNION ALL",
  intersect: "INTERSECT",
  except: "EXCEPT",
};

/** One closed operator vocabulary for graph and projected relation composition. */
export function setOperationKeyword(operator: SetOperationType): string {
  if (!Object.hasOwn(OPERATOR_MAP, operator))
    throw new UnsupportedPredicateError("Unsupported set-operation operator");
  return OPERATOR_MAP[operator];
}

type RecordedCoordinateKey = string;

function queryRecordedCoordinateKey(ast: QueryAst): RecordedCoordinateKey {
  return ast.recordedAsOf ?? "live";
}

function collectQueryRecordedCoordinateKeys(
  query: ComposableQuery,
  keys: Set<RecordedCoordinateKey>,
): void {
  if ("__type" in query) {
    collectQueryRecordedCoordinateKeys(query.left, keys);
    collectQueryRecordedCoordinateKeys(query.right, keys);
    return;
  }
  keys.add(queryRecordedCoordinateKey(query));
}

function assertUniformSetOperationRecordedCoordinates(op: SetOperation): void {
  const keys = new Set<RecordedCoordinateKey>();
  collectQueryRecordedCoordinateKeys(op, keys);
  if (keys.size <= 1) return;
  throw new ConfigurationError(
    "Cannot combine queries with different recorded-time coordinates in a set " +
      "operation: each operand reads either the live tables or the recorded " +
      "relation at one instant, so mixing live with recorded (or two different " +
      "recorded instants) is rejected. Valid-time differences are allowed.",
    { code: "SET_OPERATION_RECORDED_COORDINATE_MISMATCH" },
    {
      suggestion:
        "Build every operand from the same Store or recorded StoreView coordinate before calling union/intersect/except.",
    },
  );
}

// ============================================================
// Main Entry Point
// ============================================================

/**
 * Compiles a set operation to SQL.
 *
 * Each leaf is compiled by the full query compiler with the caller's options,
 * including the configured vector and fulltext strategies. A leaf combining
 * a variable-length traversal with another traversal is refused below.
 * Operands must produce the same number of columns for the compound query.
 *
 * @param op - The set operation AST
 * @param graphId - The graph ID
 * @param dialect - The dialect adapter
 * @param compileQuery - Function to compile regular (leaf) queries
 * @returns `SqlFragment` for the set operation
 */
export function compileSetOperation(
  op: SetOperation,
  graphId: string,
  dialect: DialectAdapter,
  compileQuery: QueryCompilerFunction,
): SqlFragment {
  assertUniformSetOperationRecordedCoordinates(op);

  // The outermost compound's columns are read back by name by its callers.
  return compileSetOperationCompound(op, graphId, compileQuery, dialect, "all");
}

/**
 * Compiles a set operation node into a compound SELECT by wrapping each side
 * with the dialect's operand wrapper and joining them with the operator.
 * `namesRead` is which of the compound's result columns SQL refers to by
 * name; they are its left operand's, so only the left operand inherits it.
 */
function compileSetOperationCore(
  op: SetOperation,
  graphId: string,
  compileQuery: QueryCompilerFunction,
  dialect: DialectAdapter,
  namesRead: SetOperandResultNames,
): SqlFragment {
  const left = compileComposableQuery(
    op.left,
    graphId,
    compileQuery,
    dialect,
    namesRead,
  );
  const right = compileComposableQuery(
    op.right,
    graphId,
    compileQuery,
    dialect,
    [],
  );

  const opSql = sql.raw(setOperationKeyword(op.operator));

  return sql`${dialect.wrapSetOperationOperand(left)} ${opSql} ${dialect.wrapSetOperationOperand(right)}`;
}

/**
 * Compiles a composable query operand. Leaves are compiled by the full query
 * compiler; nested set operations recurse into a complete compound SELECT
 * (including their own ORDER BY/LIMIT/OFFSET) before the parent wraps them.
 */
function compileComposableQuery(
  query: ComposableQuery,
  graphId: string,
  compileQuery: QueryCompilerFunction,
  dialect: DialectAdapter,
  namesRead: SetOperandResultNames,
): SqlFragment {
  if ("__type" in query) {
    return compileSetOperationCompound(
      query,
      graphId,
      compileQuery,
      dialect,
      namesRead,
    );
  }
  assertLeafSupportedInSetOperation(query);
  return compileQuery(query, graphId, namesRead);
}

/**
 * Refuses a leaf combining a variable-length traversal with another
 * traversal. Standalone, such a query compiles through the multi-stage
 * recursive chain; as a set-operation operand it is refused with a typed
 * error rather than reaching the database.
 *
 * A leaf with a single variable-length traversal passes this guard. Traversal
 * leaves, including one-hop traversals, may have a different SQL row shape
 * from flat leaves. Pairing operands with different column counts fails at
 * execution.
 */
function assertLeafSupportedInSetOperation(ast: QueryAst): void {
  if (!hasMultiTraversalVariableLength(ast)) return;
  throw new UnsupportedPredicateError(
    "Variable-length traversals with multiple traversals are not yet " +
      "supported inside a set operation. Use a single variable-length " +
      "traversal in each leaf, or compile the multi-traversal query as a " +
      "standalone query outside the set operation.",
  );
}

/**
 * Compiles a set operation into a complete compound SELECT, including its own
 * ORDER BY/LIMIT/OFFSET suffix clauses. Serves both the top-level entry
 * (`compileSetOperation` calls it directly) and nested operands: a nested
 * compound carries suffix clauses that belong inside the operand, not on the
 * outer statement, so the same core + suffix assembly is correct either way.
 */
function compileSetOperationCompound(
  op: SetOperation,
  graphId: string,
  compileQuery: QueryCompilerFunction,
  dialect: DialectAdapter,
  namesRead: SetOperandResultNames,
): SqlFragment {
  // Its own ORDER BY refers to its leftmost leaf's columns by name.
  const orderedNames = resolveSetOperationOrderBy(op).map(
    ({ outputName }) => outputName,
  );
  const core = compileSetOperationCore(
    op,
    graphId,
    compileQuery,
    dialect,
    namesRead === "all" ? "all" : [...namesRead, ...orderedNames],
  );
  const suffixClauses = buildSetOperationSuffixClauses(op, dialect);
  if (suffixClauses.length === 0) return core;
  return sql.join([core, ...suffixClauses], sql` `);
}

// ============================================================
// Suffix Clauses (ORDER BY / LIMIT / OFFSET)
// ============================================================

/**
 * Gets the leftmost leaf's projection from a set operation.
 * The leftmost leaf defines the output column names for the compound query.
 */
function getLeftmostProjection(op: SetOperation): Projection {
  let current: ComposableQuery = op.left;
  while ("__type" in current) {
    // current is a SetOperation, traverse left
    current = current.left;
  }
  // current is now a QueryAst (the leftmost leaf)
  return current.projection;
}

/**
 * Normalizes a FieldRef to a canonical key for comparison.
 *
 * Handles equivalent representations:
 * - path: ["props", "name"] (no jsonPointer) → "alias:props:/name"
 * - path: ["props"], jsonPointer: "/name" → "alias:props:/name"
 *
 * This matches the normalization logic in compileFieldValue/getFieldPointer.
 */
function normalizeFieldRefKey(field: FieldRef): string {
  // Derive JSON pointer from path if not explicitly set (same logic as predicates.ts getFieldPointer)
  let pointer: JsonPointer | undefined = field.jsonPointer;
  if (
    pointer === undefined &&
    field.path.length > 1 &&
    field.path[0] === "props"
  ) {
    pointer = jsonPointer(field.path.slice(1));
  }

  // Normalize base path: for JSON fields, always use ["props"]
  const basePath =
    field.path.length > 0 && field.path[0] === "props" ?
      "props"
    : field.path.join(".");

  return `${field.alias}:${basePath}:${pointer ?? ""}`;
}

/**
 * Matches a FieldRef from ORDER BY to a ProjectedField in the projection.
 * Returns the matching ProjectedField or undefined if no match.
 *
 * Uses normalized keys to handle equivalent field representations.
 */
function matchFieldToProjection(
  field: OrderSpec["field"],
  projection: Projection,
): ProjectedField | undefined {
  if (field.__type === "database_expression") {
    return projection.fields.find((projected) => projected.source === field);
  }
  const targetKey = normalizeFieldRefKey(field);

  for (const projected of projection.fields) {
    const source = projected.source;

    // Only match against FieldRef sources (not aggregates)
    if (!("__type" in source) || source.__type !== "field_ref") continue;

    // Compare normalized keys
    if (normalizeFieldRefKey(source) === targetKey) {
      return projected;
    }
  }
  return undefined;
}

/**
 * Resolves a set operation's ORDER BY to the output names it refers to.
 *
 * For set operations, ORDER BY must reference output column names from the
 * compound result, not internal CTE columns, so each ORDER BY field is mapped
 * to its output name in the leftmost projection; a field that is not in the
 * projection is refused with a descriptive error. This is the one place that
 * decides which names a compound's ORDER BY refers to: the ORDER BY clause and
 * the SQL-name check of the leftmost leaf both use it.
 */
function resolveSetOperationOrderBy(
  op: SetOperation,
): readonly Readonly<{ outputName: string; orderSpec: OrderSpec }>[] {
  if (op.orderBy === undefined || op.orderBy.length === 0) return [];
  const projection = getLeftmostProjection(op);

  // Check for SELECT * (empty projection) - can't order by named columns
  if (projection.fields.length === 0) {
    throw new UnsupportedPredicateError(
      "Set operation ORDER BY requires explicit field projection. " +
        "SELECT * does not provide stable output column names for ordering. " +
        "Use .select() to specify which fields to project.",
    );
  }

  return op.orderBy.map((orderSpec) => {
    const projected = matchFieldToProjection(orderSpec.field, projection);

    if (!projected) {
      // Build a descriptive error message
      const fieldDesc =
        orderSpec.field.__type === "database_expression" ? "database expression"
        : orderSpec.field.jsonPointer ?
          `${orderSpec.field.alias}.props${orderSpec.field.jsonPointer}`
        : `${orderSpec.field.alias}.${orderSpec.field.path.join(".")}`;
      const availableFields = projection.fields
        .map((f) => f.outputName)
        .join(", ");
      throw new UnsupportedPredicateError(
        `Set operation ORDER BY field "${fieldDesc}" is not in the projection. ` +
          `ORDER BY for UNION/INTERSECT/EXCEPT must reference projected columns. ` +
          `Available columns: ${availableFields}`,
      );
    }

    return { outputName: projected.outputName, orderSpec };
  });
}

/**
 * Builds ORDER BY, LIMIT, OFFSET clauses for set operations: each ORDER BY
 * term refers to the output name {@link resolveSetOperationOrderBy} resolves,
 * with the requested NULLS FIRST/LAST placement.
 */
function buildSetOperationSuffixClauses(
  op: SetOperation,
  dialect: DialectAdapter,
): SqlFragment[] {
  const clauses: SqlFragment[] = [];

  const orderBy = resolveSetOperationOrderBy(op);
  if (orderBy.length > 0) {
    const orderParts = orderBy.map(({ outputName, orderSpec }) =>
      compileOrderTerm(
        // Use output column name with proper quoting
        sql.raw(dialect.quoteIdentifier(outputName)),
        orderSpec.direction,
        // Default: ASC → NULLS LAST, DESC → NULLS FIRST
        resolveNullOrdering(orderSpec),
      ),
    );

    clauses.push(sql`ORDER BY ${sql.join(orderParts, sql`, `)}`);
  }

  clauses.push(...compileLimitOffsetClauses(op.limit, op.offset, dialect));

  return clauses;
}
