import { requireDefined } from "../../utils/presence";
/**
 * Query Compiler Module
 *
 * Main entry point for compiling query ASTs to SQL.
 * Re-exports individual compiler modules and provides the main compile functions.
 */

// Re-export sub-modules
export {
  compileAggregateExpr,
  compileFieldColumn,
  compileFieldValue,
  compilePredicateExpression,
  type PredicateCompilerContext,
} from "./predicates";
export {
  compileVariableLengthQuery,
  hasVariableLengthTraversal,
  MAX_EXPLICIT_RECURSIVE_DEPTH,
  MAX_RECURSIVE_DEPTH,
} from "./recursive";
export {
  createSqlSchema,
  DEFAULT_SQL_SCHEMA,
  type ExternalRecordedReadSource,
  recordedRelation,
  type RecordedRelationOptions,
  type ResolvedSqlTableNames,
  type SqlSchema,
  type SqlTableNames,
} from "./schema";
export {
  pagedStatement,
  type StatementPaging,
  UNPAGED_STATEMENT,
} from "./search-paging";
export {
  compileTemporalFilter,
  extractTemporalOptions,
  type TemporalFilterOptions,
} from "./temporal";
import { type ReadInstantMode, withPinnedReadInstant } from "./temporal";

// Re-export dialect helpers and types
export { getDialect } from "../dialect";
export { type DialectAdapter, type SqlDialect } from "../dialect/types";

import {
  assumeRecursiveTraversalSupported,
  type RecursiveTraversalVerdict,
} from "../../backend/capabilities/recursive-traversal";
import { CompilerInvariantError, ConfigurationError } from "../../errors";
import {
  type AggregateExpr,
  type FulltextMatchPredicate,
  type HybridFusionOptions,
  type QueryAst,
  type SelectiveField,
  type SetOperation,
  type VectorSimilarityPredicate,
} from "../ast";
import { getDialect } from "../dialect";
import { applyAggregateFilter } from "../dialect/aggregate-filter";
import { type FulltextStrategy } from "../dialect/fulltext-strategy";
import {
  type BuiltinDialectAdapter,
  type DialectAdapter,
  type DialectStandardQueryStrategy,
  type SqlDialect,
} from "../dialect/types";
import { type VectorStrategy } from "../dialect/vector-strategy";
import type { DatabaseExpression } from "../expressions";
import { type JsonPointer } from "../json-pointer";
import { sql, type SqlFragment } from "../sql-fragment";
import {
  annIndexScanTypes,
  asCompiledSelectSql,
  type CompiledSelectSql,
  markAnnIndexScan,
} from "../sql-intent";
import { isAggregatedStatement } from "./aggregated-statement";
import {
  aliasCountColumnName,
  aliasCountCteName,
  aliasCteName,
  filteredCountColumnName,
  lateMaterializedPhysicalAlias,
} from "./alias-names";
import { assertAliasPredicatesReadOnlyTheirTarget } from "./alias-predicate-scope";
import {
  readAliasColumn,
  readColumn,
  readInEnclosingScope,
  sealStatementColumnReads,
} from "./column-reads";
import { compileDatabaseExpression } from "./database-expressions";
import { emitStandardQuerySql, type StandardFromClause } from "./emitter";
import {
  buildLateMaterializedOuterOrderBy,
  buildLateMaterializedOuterProjection,
  buildLateMaterializedTopKCte,
  buildLimitOffsetClause,
  buildStandardEmbeddingsCte,
  buildStandardFromClause,
  buildStandardFulltextCte,
  buildStandardGroupBy,
  buildStandardHaving,
  buildStandardHybridCandidateCte,
  buildStandardOrderBy,
  buildStandardProjection,
  buildStandardRelevanceCursorKeyColumns,
  buildStandardRelevanceOrderBy,
  buildStandardResultWhere,
  buildStandardSelectionOrderColumn,
  buildStandardStartCte,
  buildStandardTraversalCte,
  compileRelevanceComparison,
  compileStandardProjectedOutputValue,
  describeProjectedField,
  LATE_MAT_TOPK_CTE_ALIAS,
  lateMaterializedProjectedNodeAliases,
} from "./emitter";
import {
  type ExpressionAliasScope,
  namespaceExpressionSubquery,
} from "./expression-subquery-scope";
import {
  compileIdentityClassCte,
  IDENTITY_CLASS_CTE_ALIAS,
} from "./identity-traversal";
import {
  hasMultiTraversalVariableLength,
  type TemporalFilterPass,
} from "./passes";
import {
  compileKindFilter,
  compilePredicateClauses,
  compileScannedKindFilter,
  getHybridTargetAlias,
  getNodeKindsForAlias,
  getPredicatesForAlias,
  type PredicateIndex,
} from "./predicate-utils";
import {
  compileFieldValue,
  compilePredicateExpression,
  type PredicateCompilerContext,
} from "./predicates";
import { recordedOriginColumn, withOriginColumn } from "./recorded-origin";
import {
  compileVariableLengthQuery,
  hasVariableLengthTraversal,
} from "./recursive";
import { compileMultiStageRecursiveQuery } from "./recursive-chain";
import {
  describeRelevanceOrder,
  type RelevanceSortKey,
  SELECTION_ORDER_COLUMN,
} from "./relevance-order";
import { refuseReservedQueryAliases } from "./reserved-aliases";
import { resolveFulltextStrategy } from "./resolved-search";
import {
  DEFAULT_SQL_SCHEMA,
  type RecordedReadBinding,
  recordedReadSchemaFor,
  requireSqlSchema,
  type SqlSchema,
  type VectorSlotMap,
} from "./schema";
import { type StatementPaging, UNPAGED_STATEMENT } from "./search-paging";
import {
  compileSetOperation as compileSetOp,
  type SetOperandResultNames,
} from "./set-operations";
import {
  createSqlStatementNames,
  declareAliasColumn,
  declareFixedCte,
  declareResultColumn,
  recordStatementColumnReads,
  refuseConflictingSqlNames,
  type SqlNameUsage,
  type SqlStatementNames,
} from "./sql-name-registry";
import {
  collectRequiredColumnsByAlias,
  runStandardQueryPassPipeline,
  shouldMaterializeTraversalCte,
} from "./standard-pass-pipeline";
import {
  findSelectiveFieldHoldingOrderValue,
  isAggregateExpr,
  isIdFieldRef,
  mapSelectiveSystemFieldToColumn,
  quoteIdentifier,
  type RequiredColumnsByAlias,
} from "./utils";

// ============================================================
// Main Query Compiler
// ============================================================

/**
 * Options for query compilation.
 */
export type CompileQueryOptions = Readonly<{
  /** SQL dialect ("sqlite" or "postgres"). Defaults to "sqlite". */
  dialect?: SqlDialect | undefined;
  /** SQL schema configuration from createSqlSchema(...). Defaults to standard names. */
  schema?: SqlSchema | undefined;
  /**
   * Fulltext strategy override. When set, overrides the dialect's
   * default fulltext strategy for `$fulltext.matches()` compilation.
   * Callers typically read this from `resolveBackendFulltext(backend)` so
   * a backend-declared strategy (e.g. ParadeDB) wins over the dialect
   * default (tsvector), and `false` (a backend built with
   * `fulltext: false`) compiles a `matches()` predicate to a typed
   * refusal instead of the dialect default.
   */
  fulltextStrategy?: FulltextStrategy | false | undefined;
  /**
   * Vector strategy override. When set, `field.similarTo(...)`
   * predicates compile against the strategy's per-`(kind, field)`
   * tables and distance expression. Callers read it from
   * `backend.vectorStrategy` so a backend-declared strategy (pgvector,
   * libsql-native, sqlite-vec) drives the per-field relevance scan.
   */
  vectorStrategy?: VectorStrategy | undefined;
  /**
   * Whether the active backend supports SQL window functions such as
   * `ROW_NUMBER()`. Defaults to true for direct compiler callers.
   */
  windowFunctions?: boolean | undefined;
  /** Whether ordered scalar collection aggregates are supported. Defaults to true for direct compiler callers. */
  orderedAggregates?: boolean | undefined;
  /**
   * Declared embedding slots `(kind, fieldPath) -> descriptor` used by
   * the `field.similarTo(...)` CTE to know which kinds in an alias
   * declare the field. Callers build it from the graph's node schemas.
   */
  vectorSlots?: VectorSlotMap | undefined;
  /** Per-kind declared fulltext language (see buildFulltextLanguages). */
  fulltextLanguages?: ReadonlyMap<string, string> | undefined;
  /**
   * Recorded read relation to use when the AST carries `recordedAsOf`.
   * Supplying a recorded timestamp without this binding is rejected so the
   * compiler never silently swaps to TypeGraph's built-in history tables when
   * the store was only configured for live/valid-time reads.
   */
  recordedReadBinding?: RecordedReadBinding | undefined;
  /**
   * How the "current" valid-time read instant is emitted. Defaults to
   * `"literal"` (a value frozen at compile time). The query builder's
   * compiled template cache passes `"placeholder"` so the instant is a
   * reserved execution-time slot, letting one compiled statement be reused
   * across executions with a fresh "now" each call. See {@link ReadInstantMode}.
   */
  readInstant?: ReadInstantMode | undefined;
  /** Equal-id behavior for historical identity traversal reconstruction. */
  identitySameIdAcrossKinds?: "fold" | "ignore" | undefined;
  /** Registered node kinds allowed to conduct historical identity. */
  identityRegisteredKinds?: readonly string[] | undefined;
  /**
   * Whether the active backend can compute a bounded transitive closure in
   * one round trip. Defaults to {@link COMPILER_DEFAULT_RECURSIVE_TRAVERSAL}
   * for direct compiler callers, mirroring `windowFunctions`.
   */
  recursiveTraversal?: RecursiveTraversalVerdict | undefined;
  /**
   * JSON pointers of the number, boolean and date properties a declared index
   * reads, per value type; a type no index reads is absent. A query reads these
   * through the expression the index is built from, so that the database can
   * use it.
   */
  indexedProperties?:
    | Readonly<
        Partial<Record<"number" | "boolean" | "date", ReadonlySet<JsonPointer>>>
      >
    | undefined;
}>;

/** {@link CompileQueryOptions.indexedProperties}, when an index reads any. */
export type IndexedProperties = NonNullable<
  CompileQueryOptions["indexedProperties"]
>;

/**
 * Every key {@link CompileQueryOptions} declares, kept in sync with the type
 * by {@link Assert}<{@link Equal}> in `tests/compile-query-option-coverage.test.ts`
 * so a new option cannot be added to one without the other noticing.
 */
export const COMPILE_QUERY_OPTION_KEYS = [
  "dialect",
  "schema",
  "fulltextStrategy",
  "vectorStrategy",
  "windowFunctions",
  "orderedAggregates",
  "vectorSlots",
  "fulltextLanguages",
  "recordedReadBinding",
  "readInstant",
  "identitySameIdAcrossKinds",
  "identityRegisteredKinds",
  "recursiveTraversal",
  "indexedProperties",
] as const;

/**
 * The single sanctioned way to obtain a {@link RecursiveTraversalVerdict}
 * without a backend: `compileQuery`'s public entry point takes no backend at
 * all, so it has no capabilities to resolve a verdict from. This is the one
 * `assumeRecursiveTraversalSupported` call site in `src/**`.
 */
export const COMPILER_DEFAULT_RECURSIVE_TRAVERSAL =
  assumeRecursiveTraversalSupported("compileQuery called without a backend");

/**
 * Compiles a query AST to SQL.
 *
 * This is the main entry point for query compilation. It dispatches to
 * the appropriate compiler based on the query type (standard, recursive,
 * or set operation).
 *
 * @param ast - The query AST to compile
 * @param graphId - The graph ID for filtering
 * @param options - Compilation options (dialect, schema)
 * @returns TypeGraph `SqlFragment` ready for backend execution
 *
 * @example
 * ```typescript
 * const ast = query.toAst();
 * const sql = compileQuery(ast, "my_graph", { dialect: "postgres" });
 * const results = await db.execute(sql);
 * ```
 *
 * @example
 * ```typescript
 * // With custom table names
 * const schema = createSqlSchema({ nodes: "myapp_nodes", edges: "myapp_edges" });
 * const sql = compileQuery(ast, "my_graph", { dialect: "postgres", schema });
 * ```
 */
export function compileQuery(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions | SqlDialect = "sqlite",
): CompiledSelectSql {
  return compileQueryWithSqlNames(ast, graphId, options).compiled;
}

/**
 * Compiles a query and refuses it, before any SQL is sent, when its generated
 * SQL names collide or a result column read back by name would be clipped
 * (see `sql-name-registry.ts`). Only the standard statement shape registers
 * its names today; any other shape compiles unchecked.
 */
export function compileNameCheckedQuery(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions | SqlDialect,
  usage: SqlNameUsage,
  shape: StatementShape = "rows",
  paging: StatementPaging = UNPAGED_STATEMENT,
): CompiledSelectSql {
  const { compiled, names } = compileQueryWithSqlNames(
    ast,
    graphId,
    options,
    shape,
    paging,
  );
  if (names !== undefined) refuseConflictingSqlNames(names, usage);
  return compiled;
}

/**
 * Compiles a query together with the SQL names its outermost statement
 * declares. `names` is undefined for a statement shape that does not
 * register its names (recursive traversals).
 */
export function compileQueryWithSqlNames(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions | SqlDialect,
  shape: StatementShape = "rows",
  paging: StatementPaging = UNPAGED_STATEMENT,
): Readonly<{ compiled: CompiledSelectSql; names?: SqlStatementNames }> {
  // Every compile from outside the compiler enters here, with the aliases the
  // caller wrote; the compiler's own compiles of parts of a statement (which
  // may carry aliases it renamed into the reserved namespace) do not.
  refuseReservedQueryAliases(ast);
  return compileQueryPart(ast, graphId, options, shape, paging);
}

/**
 * Compiles a query, or a part of one the compiler compiles as a statement of
 * its own, without the reserved-alias check: a part of a subquery carries the
 * aliases the compiler renamed it to.
 */
function compileQueryPart(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions | SqlDialect,
  shape: StatementShape,
  paging: StatementPaging,
): Readonly<{ compiled: CompiledSelectSql; names?: SqlStatementNames }> {
  // The check covers the subqueries nested in the statement while their
  // aliases are still the caller's, before `compileExpressionSubquery`
  // renames them.
  assertAliasPredicatesReadOnlyTheirTarget(ast);
  return compileQueryInExpressionContext(
    ast,
    graphId,
    options,
    { aliasScopes: new Map(), depth: 0 },
    shape,
    paging,
  );
}

function compileQueryInExpressionContext(
  ast: QueryAst,
  graphId: string,
  options: CompileQueryOptions | SqlDialect,
  expressionContext: Readonly<{
    aliasScopes: ReadonlyMap<symbol, ExpressionAliasScope>;
    depth: number;
    recursiveResultAliases?: ReadonlyMap<symbol, string>;
    /** The caller's name of each alias renamed for this subquery. */
    callerAliases?: ReadonlyMap<string, string>;
  }>,
  shape: StatementShape,
  paging: StatementPaging,
): Readonly<{ compiled: CompiledSelectSql; names?: SqlStatementNames }> {
  // Support legacy signature: compileQuery(ast, graphId, dialect)
  const options_: CompileQueryOptions =
    typeof options === "string" ? { dialect: options } : options;
  const dialect = options_.dialect ?? "sqlite";
  const baseSchema =
    options_.schema === undefined ?
      DEFAULT_SQL_SCHEMA
    : requireSqlSchema(options_.schema, "compileQuery schema");
  const schema = recordedReadSchemaFor(
    baseSchema,
    ast.recordedAsOf,
    options_.recordedReadBinding,
    "recorded-query",
  );

  const adapter = resolveDialectAdapter(dialect, options_);
  const expressionCompileDepth = expressionContext.depth;
  const expressionAliasScopes = new Map(expressionContext.aliasScopes);
  const recursiveResultAliases = new Map(
    expressionContext.recursiveResultAliases,
  );
  const standardAst = standardStatementAst(ast);
  const recursiveResultAlias =
    standardAst === undefined ?
      `__tg_recursive_result_${expressionCompileDepth}`
    : undefined;
  if (
    ast.expressionScope !== undefined &&
    !expressionAliasScopes.has(ast.expressionScope)
  ) {
    expressionAliasScopes.set(
      ast.expressionScope,
      new Map([
        [ast.start.alias, ast.start.alias],
        ...ast.traversals.flatMap(
          (traversal) =>
            [
              [traversal.edgeAlias, traversal.nodeAlias],
              [traversal.nodeAlias, traversal.nodeAlias],
            ] as const,
        ),
      ]),
    );
  }
  if (ast.expressionScope !== undefined && recursiveResultAlias !== undefined)
    recursiveResultAliases.set(ast.expressionScope, recursiveResultAlias);
  // Collects the ANN slot index types the emitter compiles engine-form
  // branches for; a non-empty set brands the finished statement so the
  // backend applies the pgvector iterative-scan GUCs around execution.
  // (Sub-compiled correlated queries brand their own `SqlFragment` objects, which
  // are embedded by text — an ANN branch inside a subquery therefore
  // does not surface the brand; the inline vector predicate compiles at
  // the top level, so this is theoretical today.)
  const annIndexTypes = new Set<string>();
  const ctx: PredicateCompilerContext = {
    dialect: adapter,
    paging,
    schema,
    annIndexTypes,
    readInstant: options_.readInstant ?? "literal",
    spellScannedKind:
      options_.indexedProperties?.date !== undefined &&
      getDialect(dialect).indexableDateCanFail,
    callerAlias: (alias) =>
      expressionContext.callerAliases?.get(alias) ?? alias,
    ...(options_.recordedReadBinding === undefined ?
      {}
    : { recordedReadBinding: options_.recordedReadBinding }),
    identitySameIdAcrossKinds: options_.identitySameIdAcrossKinds ?? "fold",
    ...(options_.identityRegisteredKinds === undefined ?
      {}
    : { identityRegisteredKinds: options_.identityRegisteredKinds }),
    // A nested statement is read with the query it belongs to: page by page
    // when that query is paged.
    compileQuery: (subAst, subGraphId) =>
      compileQueryPart(
        inheritRecordedAsOf(subAst, ast.recordedAsOf),
        subGraphId,
        propagateOptions(options_),
        "rows",
        paging,
      ).compiled,
    compileExpressionSubquery(subAst) {
      if (subAst.graphId === undefined)
        throw new CompilerInvariantError(
          "Expression subquery is missing its graph identifier",
        );
      const depth = expressionCompileDepth + 1;
      const namespaced = namespaceExpressionSubquery(
        subAst,
        `__tg_sq_${depth}_`,
      );
      const scopes = new Map(expressionAliasScopes);
      if (subAst.expressionScope !== undefined)
        scopes.set(subAst.expressionScope, namespaced.aliases);
      return compileQueryInExpressionContext(
        namespaced.ast,
        subAst.graphId,
        propagateOptions(options_),
        {
          aliasScopes: scopes,
          depth,
          recursiveResultAliases,
          callerAliases: namespaced.callerAliases,
        },
        "rows",
        paging,
      ).compiled;
    },
    compileExpressionOuterReference(
      expression: DatabaseExpression,
      outerScopeIdentity: symbol,
    ) {
      const aliases = expressionAliasScopes.get(outerScopeIdentity);
      if (aliases === undefined || expression.node.kind !== "field")
        throw new CompilerInvariantError(
          "Expression outer reference has no enclosing query scope",
        );
      const recursiveResultAlias =
        recursiveResultAliases.get(outerScopeIdentity);
      const outerExpression =
        recursiveResultAlias === undefined ? expression : (
          {
            ...expression,
            node: {
              ...expression.node,
              field: {
                ...expression.node.field,
                alias:
                  aliases.get(expression.node.field.alias) ??
                  expression.node.field.alias,
              },
            },
          }
        );
      // The reference reads the enclosing statement's relations: the nested
      // statement that writes it passes the read up to that statement.
      return readInEnclosingScope(
        compileDatabaseExpression(outerExpression, {
          dialect: adapter,
          resolveFieldCteAlias: (field) =>
            recursiveResultAlias ??
            aliasCteName(aliases.get(field.alias) ?? field.alias),
        }),
        outerScopeIdentity,
      );
    },
    ...(options_.vectorStrategy === undefined ?
      {}
    : { vectorStrategy: options_.vectorStrategy }),
    windowFunctions: options_.windowFunctions ?? true,
    orderedAggregates: options_.orderedAggregates ?? true,
    recursiveTraversal:
      options_.recursiveTraversal ?? COMPILER_DEFAULT_RECURSIVE_TRAVERSAL,
    ...(recursiveResultAlias === undefined ? {} : { recursiveResultAlias }),
    ...(options_.vectorSlots === undefined ?
      {}
    : { vectorSlots: options_.vectorSlots }),
    ...(options_.fulltextLanguages === undefined ?
      {}
    : { fulltextLanguages: options_.fulltextLanguages }),
  };

  function finish(compiled: SqlFragment): CompiledSelectSql {
    if (annIndexTypes.size > 0) {
      markAnnIndexScan(compiled, [...annIndexTypes]);
    }
    return asCompiledSelectSql(compiled);
  }

  if (shape === "cursor-keyed" && paging.kind !== "paged")
    throw new CompilerInvariantError(
      "A statement in the cursor-keyed shape was compiled for a query that is not paged",
      { phase: "relevance-cursor-key" },
    );
  if (
    (ast.reverseSelectionOrder === true || shape === "cursor-keyed") &&
    selectionOrderColumn(ast) === undefined
  )
    throw new CompilerInvariantError(
      "A reversed selection order or a relevance cursor key was requested for a statement without a relevance order",
      { phase: "relevance-cursor-key" },
    );

  const originColumn =
    shape === "executed" && ast.recordedAsOf !== undefined ?
      recordedOriginColumn(options_.recordedReadBinding, graphId)
    : undefined;

  // Check for variable-length traversals
  if (standardAst === undefined) {
    const recursive =
      (
        hasMultiTraversalVariableLength(ast) ||
        ast.traversals[0]?.optional === true
      ) ?
        compileMultiStageRecursiveQuery(ast, graphId, ctx)
      : compileVariableLengthQuery(ast, graphId, ctx, originColumn);
    // A recursive statement registers no names; its own reads are dropped
    // so an enclosing statement never counts them as its own.
    return {
      compiled: finish(
        sealStatementColumnReads(recursive, ast.expressionScope, false)
          .statement,
      ),
    };
  }

  // Standard query compilation (a single-hop recursive traversal lowers to it)
  const names = createSqlStatementNames();
  const statement = recordStatementColumnReads(
    names,
    compileStandardQuery(standardAst, graphId, ctx, names, shape, originColumn),
    ast.expressionScope,
  );
  return { compiled: finish(statement), names };
}

/**
 * The AST `ast` compiles to a standard statement from: itself, or the
 * standard form a single-hop recursive traversal lowers to. `undefined` when
 * it compiles to a recursive statement. The one owner of that dispatch.
 */
function standardStatementAst(ast: QueryAst): QueryAst | undefined {
  if (!hasVariableLengthTraversal(ast)) return ast;
  return tryLowerSingleHopRecursiveTraversal(ast);
}

/**
 * The shape of a compiled statement: its rows alone (`rows`), or, for a
 * statement another statement wraps and reads in the order it selects its
 * rows, those rows plus the selection-order column when it has one
 * ({@link selectionOrderColumn}). `cursor-keyed` is `selection-ordered` plus,
 * for a relevance-ordered statement, the value of each relevance sort key as
 * a keyset cursor carries it (`relevanceCursorKeyColumn`): the shape cursor
 * pagination reads a page of a full-text, vector or hybrid query in.
 * `executed` is `rows` for a statement whose result its sender reads itself:
 * over TypeGraph's recorded relations it also carries the origin of the graph
 * (`recordedOriginColumn`), which spares the read a statement of its own.
 */
export type StatementShape =
  "rows" | "executed" | "selection-ordered" | "cursor-keyed";

/**
 * The column a statement compiled for `ast` in the `selection-ordered` shape
 * carries its selection order in, or `undefined` when it carries none. The
 * one owner of "a wrapper must read this query's order from a column": a
 * standard statement with a relevance order (`describeRelevanceOrder`), whose
 * ORDER BY reads values no wrapping statement can see. The emitter adds the
 * column exactly when this names one, and every wrapper (the relation over a
 * query, a `batchOnce()` item) orders by it exactly then.
 */
export function selectionOrderColumn(
  ast: QueryAst,
): typeof SELECTION_ORDER_COLUMN | undefined {
  const standardAst = standardStatementAst(ast);
  return (
      standardAst !== undefined &&
        describeRelevanceOrder(standardAst).length > 0
    ) ?
      SELECTION_ORDER_COLUMN
    : undefined;
}

function tryLowerSingleHopRecursiveTraversal(
  ast: QueryAst,
): QueryAst | undefined {
  if (ast.traversals.length !== 1) {
    return undefined;
  }

  const traversal = requireDefined(ast.traversals[0]);
  const variableLength = traversal.variableLength;
  if (!variableLength) {
    return undefined;
  }

  if (
    variableLength.exhaustive === true ||
    variableLength.minDepth !== 1 ||
    variableLength.maxDepth !== 1
  ) {
    return undefined;
  }
  if (
    variableLength.pathAlias !== undefined ||
    variableLength.depthAlias !== undefined ||
    variableLength.stopExpansion !== undefined
  ) {
    return undefined;
  }

  const { variableLength: _vl, ...nonRecursiveTraversal } = traversal;

  return {
    ...ast,
    traversals: [nonRecursiveTraversal],
  };
}

/**
 * Compiles a set operation (UNION/INTERSECT/EXCEPT) to SQL.
 *
 * @param op - The set operation AST
 * @param graphId - The graph ID for filtering
 * @param options - Compilation options (dialect, schema)
 * @returns TypeGraph `SqlFragment`
 */
export function compileSetOperation(
  op: SetOperation,
  graphId: string,
  options: CompileQueryOptions | SqlDialect = "sqlite",
): CompiledSelectSql {
  // Support legacy signature: compileSetOperation(op, graphId, dialect)
  const options_: CompileQueryOptions =
    typeof options === "string" ? { dialect: options } : options;
  const dialect = options_.dialect ?? "sqlite";

  const adapter = resolveDialectAdapter(dialect, options_);
  // Operand statements carry their own ANN brand, but the set-operation
  // wrapper is a fresh `SqlFragment` object and the backend only inspects the
  // object it executes — so operand brands are merged onto the final
  // statement here, or a union with an approximate operand would skip
  // the pgvector GUC wrapper.
  const annIndexTypes = new Set<string>();
  const compileOperand = (
    ast: QueryAst,
    gid: string,
    resultNames: SetOperandResultNames,
  ): CompiledSelectSql => {
    // The compound statement takes its column names from its leftmost leaf,
    // which its callers and ORDER BY read by name; every other leaf's columns
    // are matched by position, and named only by a nested compound's ORDER BY
    // over its own leftmost leaf.
    const compiled = compileNameCheckedQuery(
      ast,
      gid,
      propagateOptions(options_),
      resultNames === "all" ? "wrapped" : (
        { referencedResultNames: resultNames }
      ),
    );
    for (const indexType of annIndexScanTypes(compiled) ?? []) {
      annIndexTypes.add(indexType);
    }
    return compiled;
  };
  // One statement, one "current" instant. Each operand compiles its own
  // temporal filter, so without this pin an INTERSECT/EXCEPT could bind two
  // clock samples microseconds apart and disagree about a row created between
  // them.
  const combined = withPinnedReadInstant(() =>
    compileSetOp(op, graphId, adapter, compileOperand),
  );
  if (annIndexTypes.size > 0) {
    markAnnIndexScan(combined, [...annIndexTypes]);
  }
  return asCompiledSelectSql(combined);
}

/**
 * Builds the dialect adapter the compiler actually runs against,
 * applying a caller-supplied fulltext strategy override on top of the
 * dialect default. Returns the unmodified adapter when the override is
 * absent or identical to the dialect default — shipped backends always
 * set `fulltextStrategy`, so this short-circuit keeps the common path
 * from allocating a fresh adapter on every compile.
 *
 * `false` (a backend built with `fulltext: false`) is a third, distinct
 * signal from `undefined`: it declares no fulltext support at all, so a
 * `matches()` predicate hits the compiler's typed refusal instead of
 * falling back to the dialect's own default strategy and compiling SQL
 * against a table this backend never creates.
 */
function resolveDialectAdapter(
  dialect: SqlDialect,
  options: Pick<CompileQueryOptions, "fulltextStrategy" | "indexedProperties">,
): DialectAdapter {
  const { fulltextStrategy, indexedProperties } = options;
  const baseAdapter =
    indexedProperties === undefined ?
      getDialect(dialect)
    : readingIndexedProperties(getDialect(dialect), indexedProperties);
  if (fulltextStrategy === false) {
    return {
      ...baseAdapter,
      capabilities: { ...baseAdapter.capabilities, supportsFulltext: false },
      fulltext: undefined,
    };
  }
  // The strategy a search cursor's fingerprint also records.
  const resolved = resolveFulltextStrategy(dialect, fulltextStrategy);
  return resolved === baseAdapter.fulltext ?
      baseAdapter
    : { ...baseAdapter, fulltext: resolved };
}

/**
 * `adapter` with every extraction of a property in `indexedProperties` written
 * as the expression its declared index is built from.
 */
function readingIndexedProperties(
  adapter: BuiltinDialectAdapter,
  indexedProperties: IndexedProperties,
): DialectAdapter {
  return {
    ...adapter,
    jsonExtractNumber: (column, pointer) =>
      indexedProperties.number?.has(pointer) === true ?
        adapter.jsonExtractIndexableNumber(column, pointer)
      : adapter.jsonExtractNumber(column, pointer),
    jsonExtractBoolean: (column, pointer) =>
      indexedProperties.boolean?.has(pointer) === true ?
        adapter.jsonExtractIndexableBoolean(column, pointer)
      : adapter.jsonExtractBoolean(column, pointer),
    jsonExtractDate: (column, pointer) =>
      indexedProperties.date?.has(pointer) === true ?
        adapter.jsonExtractIndexableDate(column, pointer)
      : adapter.jsonExtractDate(column, pointer),
  };
}

/**
 * Reconciles the enclosing query's recorded-time pin with an EXISTS/IN
 * subquery's so the whole statement reads one coordinate, never a silent mix
 * of recorded and live tables. Symmetric with the uniformity guard on set
 * operations ({@link assertUniformSetOperationRecordedCoordinates}):
 *
 * - **Recorded outer, unpinned subquery** — propagate the outer pin so the
 *   subquery reads the recorded relations as of the same instant (a subquery
 *   built from the live store carries none and would otherwise cross the axis
 *   and skip the current-index guard).
 * - **Recorded outer, differently-pinned subquery** — coordinate mismatch,
 *   rejected.
 * - **Live outer, recorded subquery** — also a mismatch: the subquery would
 *   read the recorded relations while the outer reads live tables. Rejected
 *   rather than silently honored, the same way the set-operation guard rejects
 *   a live ∪ recorded mix.
 */
function inheritRecordedAsOf(
  subAst: QueryAst,
  recordedAsOf: string | undefined,
): QueryAst {
  if (recordedAsOf === undefined) {
    if (subAst.recordedAsOf !== undefined) {
      throw recordedSubqueryCoordinateMismatch(
        "Cannot nest a recorded-time subquery inside a live query without a recorded-time coordinate.",
      );
    }
    return subAst;
  }
  if (subAst.recordedAsOf === undefined) return { ...subAst, recordedAsOf };
  if (subAst.recordedAsOf !== recordedAsOf) {
    throw recordedSubqueryCoordinateMismatch(
      "Cannot nest a subquery with a different recorded-time coordinate than the enclosing query.",
    );
  }
  return subAst;
}

function recordedSubqueryCoordinateMismatch(
  message: string,
): ConfigurationError {
  return new ConfigurationError(
    message,
    { code: "SUBQUERY_TEMPORAL_COORDINATE_MISMATCH" },
    {
      suggestion:
        "Build the subquery from the same Store or StoreView coordinate as the enclosing query.",
    },
  );
}

/** Forwards compile options into recursive sub-compile calls. */
/**
 * Forwards compile options into recursive sub-compile calls. Module-private
 * in every barrel — exported only so the T6 coverage test
 * (`tests/compile-query-option-coverage.test.ts`) can exercise it directly
 * against the same `CompileQueryOptions` keys the type declares.
 *
 * @internal
 */
export function propagateOptions(
  options_: CompileQueryOptions,
): CompileQueryOptions {
  return {
    dialect: options_.dialect ?? "sqlite",
    ...(options_.schema === undefined ? {} : { schema: options_.schema }),
    ...(options_.fulltextStrategy === undefined ?
      {}
    : { fulltextStrategy: options_.fulltextStrategy }),
    ...(options_.vectorStrategy === undefined ?
      {}
    : { vectorStrategy: options_.vectorStrategy }),
    windowFunctions: options_.windowFunctions ?? true,
    orderedAggregates: options_.orderedAggregates ?? true,
    recursiveTraversal:
      options_.recursiveTraversal ?? COMPILER_DEFAULT_RECURSIVE_TRAVERSAL,
    ...(options_.vectorSlots === undefined ?
      {}
    : { vectorSlots: options_.vectorSlots }),
    ...(options_.fulltextLanguages === undefined ?
      {}
    : { fulltextLanguages: options_.fulltextLanguages }),
    ...(options_.recordedReadBinding === undefined ?
      {}
    : { recordedReadBinding: options_.recordedReadBinding }),
    ...(options_.readInstant === undefined ?
      {}
    : { readInstant: options_.readInstant }),
    ...(options_.identitySameIdAcrossKinds === undefined ?
      {}
    : {
        identitySameIdAcrossKinds: options_.identitySameIdAcrossKinds,
      }),
    ...(options_.identityRegisteredKinds === undefined ?
      {}
    : { identityRegisteredKinds: options_.identityRegisteredKinds }),
    ...(options_.indexedProperties === undefined ?
      {}
    : { indexedProperties: options_.indexedProperties }),
  };
}

// ============================================================
// Standard Query Compilation
// ============================================================

type CountAggregateFastPathPlan = Readonly<{
  traversal: QueryAst["traversals"][number];
  /** Aggregate references `traversal.nodeAlias` (count of live target nodes). */
  requiresNodeCount: boolean;
  /** countDistinct over `traversal.nodeAlias`. */
  requiresNodeCountDistinct: boolean;
  /** Aggregate references `traversal.edgeAlias` (count of live edges). */
  requiresEdgeCount: boolean;
  /** countDistinct over `traversal.edgeAlias`. */
  requiresEdgeCountDistinct: boolean;
  /** Counts with a filter of their own; each gets its own column. */
  filteredCounts: readonly AggregateExpr[];
}>;

function resolveCountAggregateFastPath(
  ast: QueryAst,
): CountAggregateFastPathPlan | undefined {
  if (ast.traversals.length !== 1) {
    return undefined;
  }

  if (ast.groupBy?.fields.length !== 1) {
    return undefined;
  }

  if (ast.having !== undefined) {
    return undefined;
  }

  if (
    ast.orderBy?.some(
      (orderSpec) =>
        orderSpec.field.__type !== "field_ref" ||
        orderSpec.field.alias !== ast.start.alias,
    )
  ) {
    return undefined;
  }

  const traversal = requireDefined(ast.traversals[0]);
  if ((traversal.inverseEdgeKinds?.length ?? 0) > 0) {
    return undefined;
  }

  const groupField = requireDefined(ast.groupBy.fields[0]);
  if (
    groupField.__type !== "field_ref" ||
    groupField.alias !== ast.start.alias ||
    !isIdFieldRef(groupField)
  ) {
    return undefined;
  }

  let requiresNodeCount = false;
  let requiresNodeCountDistinct = false;
  let requiresEdgeCount = false;
  let requiresEdgeCountDistinct = false;
  const filteredCounts: AggregateExpr[] = [];

  for (const projectedField of ast.projection.fields) {
    const source = projectedField.source;

    if (source.__type === "database_expression") return undefined;

    if (!isAggregateExpr(source)) {
      if (source.alias !== ast.start.alias) {
        return undefined;
      }
      continue;
    }

    if (!isIdFieldRef(source.field)) {
      return undefined;
    }

    const isNodeTarget = source.field.alias === traversal.nodeAlias;
    const isEdgeTarget = source.field.alias === traversal.edgeAlias;
    if (!isNodeTarget && !isEdgeTarget) {
      return undefined;
    }

    if (source.function !== "count" && source.function !== "countDistinct") {
      return undefined;
    }

    if (source.filter !== undefined) {
      filteredCounts.push(source);
      continue;
    }

    if (source.function === "count") {
      if (isNodeTarget) requiresNodeCount = true;
      else requiresEdgeCount = true;
      continue;
    }

    if (isNodeTarget) requiresNodeCountDistinct = true;
    else requiresEdgeCountDistinct = true;
  }

  if (
    !requiresNodeCount &&
    !requiresNodeCountDistinct &&
    !requiresEdgeCount &&
    !requiresEdgeCountDistinct &&
    filteredCounts.length === 0
  ) {
    return undefined;
  }

  return {
    traversal,
    requiresNodeCount,
    requiresNodeCountDistinct,
    requiresEdgeCount,
    requiresEdgeCountDistinct,
    filteredCounts,
  };
}

function compileCountAggregateFastPath(
  ast: QueryAst,
  graphId: string,
  ctx: PredicateCompilerContext,
  names: SqlStatementNames,
  requiredColumnsByAlias: RequiredColumnsByAlias | undefined,
  predicateIndex: PredicateIndex,
  temporalFilterPass: TemporalFilterPass,
  originColumn: SqlFragment | undefined,
): SqlFragment | undefined {
  if (
    ast.traversals.some(
      (traversal) => traversal.includeIdentityMembers === true,
    )
  ) {
    return undefined;
  }
  // Preaggregated traversal counts cannot evaluate completed row predicates.
  if (ast.resultPredicate !== undefined) return undefined;
  const plan = resolveCountAggregateFastPath(ast);
  if (!plan) {
    return undefined;
  }

  const {
    traversal,
    requiresNodeCount,
    requiresNodeCountDistinct,
    requiresEdgeCount,
    requiresEdgeCountDistinct,
    filteredCounts,
  } = plan;
  const { dialect } = ctx;
  const startAlias = ast.start.alias;
  const previousAlias = traversal.joinFromAlias;
  const startCteName = aliasCteName(startAlias);
  const previousCteName = aliasCteName(previousAlias);
  const countCteAlias = aliasCountCteName(traversal.nodeAlias);
  names.relations.register(
    countCteAlias,
    `counts\u0000${traversal.nodeAlias}`,
    `the counts of alias "${traversal.nodeAlias}"`,
  );
  const countColumns = names.relationColumns(countCteAlias);
  const previousAliasIdColumn = declareAliasColumn(
    countColumns,
    previousAlias,
    "id",
  );
  const previousAliasKindColumn = declareAliasColumn(
    countColumns,
    previousAlias,
    "kind",
  );
  const nodeCountColumn = aliasCountColumnName(traversal.nodeAlias, false);
  const nodeCountDistinctColumn = aliasCountColumnName(
    traversal.nodeAlias,
    true,
  );
  const edgeCountColumn = aliasCountColumnName(traversal.edgeAlias, false);
  const edgeCountDistinctColumn = aliasCountColumnName(
    traversal.edgeAlias,
    true,
  );
  function declareCountColumn(
    alias: string,
    distinct: boolean,
    name: string,
  ): string {
    countColumns.register(
      name,
      `count\u0000${alias}\u0000${String(distinct)}`,
      `the ${distinct ? "distinct " : ""}count of alias "${alias}"`,
    );
    return name;
  }

  const previousNodeKinds = getNodeKindsForAlias(ast, traversal.joinFromAlias);
  const edgeKinds = [...new Set(traversal.edgeKinds)];
  const nodeKinds = traversal.nodeKinds;

  const edgeRowFilter = temporalFilterPass.forTraversalEdges(traversal, "e");
  const nodeTemporalFilter = temporalFilterPass.forAlias("n");

  const nodePredicateContext: PredicateCompilerContext = {
    ...ctx,
    cteColumnPrefix: "n",
  };
  const nodePredicateClauses = compilePredicateClauses(
    getPredicatesForAlias(predicateIndex, traversal.nodeAlias, "node"),
    nodePredicateContext,
  );

  const edgePredicateContext: PredicateCompilerContext = {
    ...ctx,
    cteColumnPrefix: "e",
  };
  const edgePredicateClauses = compilePredicateClauses(
    getPredicatesForAlias(predicateIndex, traversal.edgeAlias, "edge"),
    edgePredicateContext,
  );

  const joinField = traversal.direction === "out" ? "from_id" : "to_id";
  const targetField = traversal.direction === "out" ? "to_id" : "from_id";
  const joinKindField = traversal.direction === "out" ? "from_kind" : "to_kind";
  const targetKindField =
    traversal.direction === "out" ? "to_kind" : "from_kind";

  // The target-node join is only needed when an aggregate actually counts
  // live target nodes. For edge-only counts (countEdges / countDistinctEdges)
  // the edge row alone is sufficient: the edge's own deleted_at and valid_*
  // columns already constrain "live edge," and target-kind validation is
  // enforced via the edge's to_kind filter (which the store's write path
  // keeps consistent with the target node's kind at insert time).
  const hasNodePredicates = nodePredicateClauses.length > 0;
  const requiresNodeJoin =
    requiresNodeCount ||
    requiresNodeCountDistinct ||
    hasNodePredicates ||
    filteredCounts.some((source) => source.field.alias === traversal.nodeAlias);

  // Join style depends on how the target-node join interacts with the
  // aggregates:
  //
  // - INNER JOIN when the user applied a predicate to the target alias
  //   (whereNode on the target). Predicates should constrain every
  //   aggregate in the query — including countEdges — so they live in
  //   WHERE and the JOIN filters edges whose targets fail to match.
  //   With INNER JOIN, a group where every edge's target fails the
  //   predicate produces no rows; GROUP BY omits it, and required
  //   traversals correctly drop that start row.
  //
  // - LEFT JOIN when only temporal/deleted filters apply (no caller
  //   predicates). This lets mixed aggregates differ: countEdges
  //   counts all live edges (including edges to expired targets)
  //   while count(target) only counts edges to live targets.
  const useInnerJoin = hasNodePredicates;

  const whereClauses = [
    sql`e.graph_id = ${graphId}`,
    compileScannedKindFilter(ctx, sql.raw("e.kind"), edgeKinds),
    compileKindFilter(sql.raw(`e.${joinKindField}`), previousNodeKinds),
    compileKindFilter(sql.raw(`e.${targetKindField}`), nodeKinds),
    edgeRowFilter,
    ...edgePredicateClauses,
    // INNER JOIN mode: node-side filters in WHERE constrain every aggregate.
    ...(requiresNodeJoin && useInnerJoin ?
      [
        compileScannedKindFilter(ctx, sql.raw("n.kind"), nodeKinds),
        nodeTemporalFilter,
        ...nodePredicateClauses,
      ]
    : []),
  ];

  const nodeJoinOnClauses =
    requiresNodeJoin ?
      useInnerJoin ?
        // INNER JOIN: only the key conditions; filters live in WHERE.
        [
          sql`n.graph_id = e.graph_id`,
          sql`n.id = e.${sql.raw(targetField)}`,
          sql`n.kind = e.${sql.raw(targetKindField)}`,
        ]
        // LEFT JOIN: temporal/kind filters gate the join, so countEdges
        // still sees the full edge set while count(target) excludes edges
        // to expired targets (via COUNT ignoring NULLs).
      : [
          sql`n.graph_id = e.graph_id`,
          sql`n.id = e.${sql.raw(targetField)}`,
          sql`n.kind = e.${sql.raw(targetKindField)}`,
          compileScannedKindFilter(ctx, sql.raw("n.kind"), nodeKinds),
          nodeTemporalFilter,
        ]
    : [];

  const aggregateColumns: SqlFragment[] = [];
  if (requiresNodeCount) {
    aggregateColumns.push(
      sql`COUNT(n.id) AS ${sql.raw(declareCountColumn(traversal.nodeAlias, false, nodeCountColumn))}`,
    );
  }
  if (requiresNodeCountDistinct) {
    aggregateColumns.push(
      sql`COUNT(DISTINCT n.id) AS ${sql.raw(declareCountColumn(traversal.nodeAlias, true, nodeCountDistinctColumn))}`,
    );
  }
  if (requiresEdgeCount) {
    aggregateColumns.push(
      sql`COUNT(e.id) AS ${sql.raw(declareCountColumn(traversal.edgeAlias, false, edgeCountColumn))}`,
    );
  }
  if (requiresEdgeCountDistinct) {
    aggregateColumns.push(
      sql`COUNT(DISTINCT e.id) AS ${sql.raw(declareCountColumn(traversal.edgeAlias, true, edgeCountDistinctColumn))}`,
    );
  }

  const filteredCountColumns = new Map<AggregateExpr, string>();
  for (const [index, source] of filteredCounts.entries()) {
    const column = filteredCountColumnName(index);
    countColumns.register(
      column,
      `filtered-count\u0000${index}`,
      `a filtered count of alias "${source.field.alias}"`,
    );
    filteredCountColumns.set(source, column);
    const isEdge = source.field.alias === traversal.edgeAlias;
    const id = sql.raw(isEdge ? "e.id" : "n.id");
    const aggregate = applyAggregateFilter(
      source.function === "count" ?
        sql`COUNT(${id})`
      : sql`COUNT(DISTINCT ${id})`,
      source.filter === undefined ?
        undefined
      : compilePredicateExpression(
          source.filter,
          isEdge ? edgePredicateContext : nodePredicateContext,
        ),
    );
    aggregateColumns.push(sql`${aggregate} AS ${sql.raw(column)}`);
  }

  // LIMIT push-down: when the outer SELECT applies LIMIT/OFFSET that do not
  // depend on aggregate results, we can reduce the start CTE to just the
  // required rows before aggregation. This turns an O(|start|) GROUP BY
  // into an O(limit) GROUP BY.
  //
  // Safe when:
  //   - The traversal is optional (LEFT JOIN outer). For INNER JOIN we can't
  //     push down without potentially dropping rows the original query would
  //     have kept.
  //   - No ORDER BY of either kind. ORDER BY over the full result requires
  //     the full result. `ast.orderBy` is FieldRef-based row ordering (the
  //     fast path already restricts it to the start alias, but we still
  //     need every row to sort correctly); `ast.aggregateOrderBy` is
  //     output-alias-based ordering added via `ExecutableAggregateQuery
  //     .orderBy()` — sorting by an aggregate value (e.g. `employeeCount`)
  //     needs every start row counted first, so pushing LIMIT into the
  //     start CTE before aggregation would pick an arbitrary subset of
  //     rows to count rather than the true top-N.
  //   - LIMIT is defined. OFFSET is carried with it.
  const startCteLimit =
    (
      traversal.optional &&
      ast.orderBy === undefined &&
      ast.aggregateOrderBy === undefined &&
      ast.limit !== undefined
    ) ?
      { limit: ast.limit, offset: ast.offset }
    : undefined;

  const startCte = buildStandardStartCte({
    ast,
    ctx,
    graphId,
    names,
    predicateIndex,
    requiredColumnsByAlias,
    temporalFilterPass,
    ...(startCteLimit === undefined ? {} : { limitOffset: startCteLimit }),
  });

  const targetNodeJoinKeyword = useInnerJoin ? "JOIN" : "LEFT JOIN";
  const targetNodeJoin =
    requiresNodeJoin ?
      sql`
        ${sql.raw(targetNodeJoinKeyword)} ${ctx.schema.nodesTable} n ON ${sql.join(nodeJoinOnClauses, sql` AND `)}
      `
    : sql``;

  const countCte = sql`
    ${sql.raw(countCteAlias)} AS (
      SELECT
        ${readColumn(previousCteName, previousAliasIdColumn)} AS ${sql.raw(previousAliasIdColumn)},
        ${readColumn(previousCteName, previousAliasKindColumn)} AS ${sql.raw(previousAliasKindColumn)},
        ${sql.join(aggregateColumns, sql`, `)}
      FROM ${sql.raw(previousCteName)}
      JOIN ${ctx.schema.edgesTable} e ON ${readColumn(previousCteName, previousAliasIdColumn)} = e.${sql.raw(joinField)}
        AND ${readColumn(previousCteName, previousAliasKindColumn)} = e.${sql.raw(joinKindField)}${targetNodeJoin}
      WHERE ${sql.join(whereClauses, sql` AND `)}
      GROUP BY
        ${readColumn(previousCteName, previousAliasIdColumn)},
        ${readColumn(previousCteName, previousAliasKindColumn)}
    )
  `;

  function resolveCountColumn(source: AggregateExpr): string {
    const filteredColumn = filteredCountColumns.get(source);
    if (filteredColumn !== undefined) return filteredColumn;
    const isEdge = source.field.alias === traversal.edgeAlias;
    if (source.function === "countDistinct") {
      return isEdge ? edgeCountDistinctColumn : nodeCountDistinctColumn;
    }
    return isEdge ? edgeCountColumn : nodeCountColumn;
  }

  const projection = sql.join(
    ast.projection.fields.map((projectedField) => {
      const source = projectedField.source;

      if (source.__type === "database_expression") {
        throw new CompilerInvariantError(
          "Count aggregate fast path cannot compile database expressions",
        );
      }

      if (!isAggregateExpr(source)) {
        const value = compileFieldValue(
          source,
          dialect,
          source.valueType,
          aliasCteName(source.alias),
        );
        return sql`${value} AS ${quoteIdentifier(declareResultColumn(names, projectedField.outputName, describeProjectedField(projectedField)))}`;
      }

      const countValue = readColumn(countCteAlias, resolveCountColumn(source));
      const aggregateValue =
        traversal.optional ? sql`COALESCE(${countValue}, 0)` : countValue;

      return sql`${aggregateValue} AS ${quoteIdentifier(declareResultColumn(names, projectedField.outputName, describeProjectedField(projectedField)))}`;
    }),
    sql`, `,
  );

  const joinType = traversal.optional ? "LEFT JOIN" : "INNER JOIN";
  const fromClause = sql`
    FROM ${sql.raw(startCteName)}
    ${sql.raw(joinType)} ${sql.raw(countCteAlias)}
      ON ${readColumn(countCteAlias, previousAliasIdColumn)} = ${readColumn(previousCteName, previousAliasIdColumn)}
      AND ${readColumn(countCteAlias, previousAliasKindColumn)} = ${readColumn(previousCteName, previousAliasKindColumn)}
  `;

  // Also picks up `ast.aggregateOrderBy` (ORDER BY output-alias entries
  // added via `ExecutableAggregateQuery.orderBy()`) with no extra handling
  // here: the fast path's projection above always re-aliases every
  // projected column to its final output name, so an alias reference
  // resolves the same way it would on the general query path.
  const orderBy = buildStandardOrderBy({ ast, dialect });
  // When the LIMIT/OFFSET was pushed into the start CTE, the outer SELECT
  // must not re-apply it — the start CTE already produced exactly the
  // requested page, and the outer LEFT JOIN preserves its cardinality.
  // Re-applying would double-offset and produce an empty page.
  const limitOffset =
    startCteLimit === undefined ?
      buildLimitOffsetClause({ limit: ast.limit, offset: ast.offset, dialect })
    : undefined;

  return emitStandardQuerySql({
    ctes: [startCte, countCte],
    fromClause: { sql: fromClause, relations: [startCteName, countCteAlias] },
    ...(orderBy === undefined ? {} : { orderBy }),
    ...(limitOffset === undefined ? {} : { limitOffset }),
    projection: withOriginColumn(projection, originColumn),
  });
}

/**
 * The identity-class relation (when the query needs one), the start
 * CTE, then one CTE per traversal — the candidate-set prefix shared by the flat
 * plan and the late-materialization plan (which feeds it a lean AST/column set
 * and no per-traversal limit).
 */
function buildStandardStartAndTraversalCtes(
  input: Readonly<{
    ast: QueryAst;
    carryForwardPreviousColumns: boolean;
    ctx: PredicateCompilerContext;
    graphId: string;
    names: SqlStatementNames;
    predicateIndex: PredicateIndex;
    requiredColumnsByAlias: RequiredColumnsByAlias | undefined;
    temporalFilterPass: TemporalFilterPass;
    traversalLimit: number | undefined;
  }>,
): SqlFragment[] {
  const {
    ast,
    carryForwardPreviousColumns,
    ctx,
    graphId,
    names,
    predicateIndex,
    requiredColumnsByAlias,
    temporalFilterPass,
    traversalLimit,
  } = input;
  const identityClassCte = compileIdentityClassCte({
    ast,
    ctx,
    graphId,
    temporalFilterPass,
  });
  if (identityClassCte !== undefined)
    declareFixedCte(names, IDENTITY_CLASS_CTE_ALIAS);
  const ctes: SqlFragment[] = [
    ...(identityClassCte === undefined ? [] : [identityClassCte]),
    buildStandardStartCte({
      ast,
      ctx,
      graphId,
      names,
      predicateIndex,
      requiredColumnsByAlias,
      temporalFilterPass,
    }),
  ];
  for (let index = 0; index < ast.traversals.length; index++) {
    ctes.push(
      buildStandardTraversalCte({
        ast,
        carryForwardPreviousColumns,
        ctx,
        graphId,
        materializeCte: shouldMaterializeTraversalCte(
          ctx.dialect,
          ast.traversals.length,
          index,
        ),
        names,
        predicateIndex,
        requiredColumnsByAlias,
        temporalFilterPass,
        traversalIndex: index,
        traversalLimit,
      }),
    );
  }
  return ctes;
}

type LateMaterializationPlan = Readonly<{
  leanAst: QueryAst;
  limit: number;
  offset: number | undefined;
}>;

/**
 * A selective field that resolves to a node's identity (`id`/`kind`) — already
 * carried in the topK CTE, so it needs no deferred re-fetch.
 */
function selectiveFieldIsIdentity(field: SelectiveField): boolean {
  if (!field.isSystemField) {
    return false;
  }
  const column = mapSelectiveSystemFieldToColumn(field.field);
  return column === "id" || column === "kind";
}

/**
 * Decides whether a query is eligible for late materialization and, if so,
 * produces the lean AST whose CTEs carry only identity, ordering, and predicate
 * columns. Returns undefined (fall back to the flat plan) for anything outside
 * the v1 envelope — see the inline gates.
 */
function resolveLateMaterializationPlan(
  ast: QueryAst,
): LateMaterializationPlan | undefined {
  // Recorded-time reads swap `ctx.schema.nodesTable` to the recorded history
  // relation (see `recordedReadSchemaFor`), where `(graph_id, kind, id)` is
  // NOT unique — one row per recorded interval. The outer re-fetch joins on
  // exactly that key with no temporal predicate, so it would match every
  // historical version of each survivor (duplicate rows, stale props).
  if (ast.recordedAsOf !== undefined) {
    return undefined;
  }

  // v1 targets the selective `.select()` path. The non-selective path would
  // have to carry the full `props` blob into the lean CTE to order by a prop,
  // which defeats the deferral — left to a follow-up.
  const selectiveFields = ast.selectiveFields;
  if (selectiveFields === undefined || selectiveFields.length === 0) {
    return undefined;
  }

  // The transform only pays off when rows past the LIMIT are discarded before
  // their deferred columns are materialized — so both ORDER BY and a positive
  // LIMIT must be present.
  const orderBy = ast.orderBy;
  if (orderBy === undefined || orderBy.length === 0) {
    return undefined;
  }
  if (ast.limit === undefined || ast.limit <= 0) {
    return undefined;
  }

  // Aggregation owns the count fast path / group-by shape, not this transform.
  if (ast.groupBy !== undefined || ast.having !== undefined) {
    return undefined;
  }
  if (ast.aggregateOrderBy !== undefined && ast.aggregateOrderBy.length > 0) {
    return undefined;
  }

  // Optional (LEFT JOIN) traversals yield NULL-identity candidate rows that the
  // outer identity re-join would drop. Out of v1 scope.
  if (ast.traversals.some((traversal) => traversal.optional)) {
    return undefined;
  }

  const nodeAliases = new Set<string>([
    ast.start.alias,
    ...ast.traversals.map((traversal) => traversal.nodeAlias),
  ]);

  // Every projected and ordered field must resolve to a node alias — edge
  // fields live in the traversal CTE keyed differently, a follow-up.
  for (const field of selectiveFields) {
    if (!nodeAliases.has(field.alias)) {
      return undefined;
    }
  }
  for (const orderSpec of orderBy) {
    if (
      orderSpec.field.__type !== "field_ref" ||
      !nodeAliases.has(orderSpec.field.alias)
    ) {
      return undefined;
    }
  }

  // Sort-key props fields must stay in the lean CTE so the topK can order by
  // them; everything else non-identity is deferred to the outer re-fetch.
  const orderReferenced = new Set<SelectiveField>();
  for (const orderSpec of orderBy) {
    if (orderSpec.field.__type !== "field_ref") return undefined;
    const matched = findSelectiveFieldHoldingOrderValue(
      selectiveFields,
      orderSpec.field,
    );
    if (matched !== undefined) {
      orderReferenced.add(matched);
    }
  }

  // Worth doing only if some projected column is genuinely deferrable: a
  // non-identity field that isn't already carried as a sort key.
  const hasDeferredColumn = selectiveFields.some(
    (field) => !selectiveFieldIsIdentity(field) && !orderReferenced.has(field),
  );
  if (!hasDeferredColumn) {
    return undefined;
  }

  const prunedSelectiveFields = selectiveFields.filter(
    (field) => field.isSystemField || orderReferenced.has(field),
  );

  return {
    leanAst: { ...ast, selectiveFields: prunedSelectiveFields },
    limit: ast.limit,
    offset: ast.offset,
  };
}

/**
 * The outer FROM clause: the topK CTE joined to the physical node table for each
 * projected alias, keyed on `(graph_id, kind, id)`. Sound only because that key
 * is the live nodes PK (one row per identity, the exact row the topK already
 * validated for temporal/soft-delete visibility). Recorded-time reads are gated
 * out in `resolveLateMaterializationPlan` — under a recorded pin `nodesTable`
 * is the history relation where this key matches every version.
 */
function buildLateMaterializedOuterFromClause(
  ast: QueryAst,
  graphId: string,
  ctx: PredicateCompilerContext,
): StandardFromClause {
  const topk = sql.raw(LATE_MAT_TOPK_CTE_ALIAS);
  const joins = lateMaterializedProjectedNodeAliases(ast).map((alias) => {
    const physical = sql.raw(lateMaterializedPhysicalAlias(alias));
    return sql`JOIN ${ctx.schema.nodesTable} ${physical} ON ${physical}.graph_id = ${graphId} AND ${physical}.kind = ${readAliasColumn(LATE_MAT_TOPK_CTE_ALIAS, alias, "kind")} AND ${physical}.id = ${readAliasColumn(LATE_MAT_TOPK_CTE_ALIAS, alias, "id")}`;
  });
  return {
    sql:
      joins.length === 0 ?
        sql`FROM ${topk}`
      : sql`FROM ${topk} ${sql.join(joins, sql` `)}`,
    relations: [LATE_MAT_TOPK_CTE_ALIAS],
  };
}

function compileLateMaterializedQuery(
  ast: QueryAst,
  graphId: string,
  ctx: PredicateCompilerContext,
  names: SqlStatementNames,
  predicateIndex: PredicateIndex,
  temporalFilterPass: TemporalFilterPass,
  collapsedTraversalCteAlias: string | undefined,
  shouldCollapseLinearTraversalRowset: boolean,
  originColumn: SqlFragment | undefined,
): SqlFragment | undefined {
  const plan = resolveLateMaterializationPlan(ast);
  if (plan === undefined) {
    return undefined;
  }

  const { leanAst, limit, offset } = plan;
  const { dialect } = ctx;
  const leanRequiredColumns = collectRequiredColumnsByAlias(leanAst, {
    includeProjection: false,
  });

  const ctes = buildStandardStartAndTraversalCtes({
    ast: leanAst,
    carryForwardPreviousColumns: shouldCollapseLinearTraversalRowset,
    ctx,
    graphId,
    names,
    predicateIndex,
    requiredColumnsByAlias: leanRequiredColumns,
    temporalFilterPass,
    traversalLimit: undefined,
  });
  const where = buildStandardResultWhere({ ast: leanAst, ctx });
  ctes.push(
    buildLateMaterializedTopKCte({
      ...(where === undefined ? {} : { where }),
      ast: leanAst,
      dialect,
      names,
      fromClause: buildStandardFromClause({
        ast: leanAst,
        ...(collapsedTraversalCteAlias === undefined ?
          {}
        : { collapsedTraversalCteAlias }),
      }),
      limit,
      offset,
      ...(collapsedTraversalCteAlias === undefined ?
        {}
      : { collapsedTraversalCteAlias }),
    }),
  );

  const orderBy = buildLateMaterializedOuterOrderBy(ast);
  return emitStandardQuerySql({
    ctes,
    fromClause: buildLateMaterializedOuterFromClause(ast, graphId, ctx),
    ...(orderBy === undefined ? {} : { orderBy }),
    projection: withOriginColumn(
      buildLateMaterializedOuterProjection(ast, dialect, names),
      originColumn,
    ),
  });
}

/**
 * Compiles a standard (non-recursive) query to SQL using CTEs.
 */
type StandardQueryStrategyHandler = (
  ast: QueryAst,
  graphId: string,
  ctx: PredicateCompilerContext,
  names: SqlStatementNames,
  shape: StatementShape,
  originColumn: SqlFragment | undefined,
) => SqlFragment;

const STANDARD_QUERY_STRATEGY_HANDLERS: Record<
  DialectStandardQueryStrategy,
  StandardQueryStrategyHandler
> = {
  cte_project: compileStandardQueryWithCteStrategy,
};

function compileStandardQuery(
  ast: QueryAst,
  graphId: string,
  ctx: PredicateCompilerContext,
  names: SqlStatementNames,
  shape: StatementShape,
  originColumn: SqlFragment | undefined,
): SqlFragment {
  const strategy = ctx.dialect.capabilities.standardQueryStrategy;
  const handler = STANDARD_QUERY_STRATEGY_HANDLERS[strategy];
  return handler(ast, graphId, ctx, names, shape, originColumn);
}

type SelectStandardOrderByInput = Readonly<{
  aggregated: boolean;
  ast: QueryAst;
  collapsedTraversalCteAlias: string | undefined;
  dialect: DialectAdapter;
  fusion: HybridFusionOptions | undefined;
  relevanceKeys: readonly RelevanceSortKey[];
}>;

function selectStandardOrderBy(
  input: SelectStandardOrderByInput,
): SqlFragment | undefined {
  const {
    aggregated,
    ast,
    collapsedTraversalCteAlias,
    dialect,
    fusion,
    relevanceKeys,
  } = input;
  if (relevanceKeys.length > 0) {
    return buildStandardRelevanceOrderBy({
      aggregated,
      ast,
      dialect,
      fusion,
    });
  }
  return buildStandardOrderBy({
    ast,
    ...(collapsedTraversalCteAlias === undefined ?
      {}
    : { collapsedTraversalCteAlias }),
    dialect,
  });
}

function selectWindowFunctionOperation(
  vectorPredicate: VectorSimilarityPredicate | undefined,
  fulltextPredicate: FulltextMatchPredicate | undefined,
): string {
  if (vectorPredicate !== undefined && fulltextPredicate !== undefined) {
    return "hybrid relevance ranking";
  }
  if (vectorPredicate !== undefined) return "vector relevance ranking";
  return "fulltext relevance ranking";
}

function assertWindowFunctionsSupported(
  ctx: PredicateCompilerContext,
  operation: string,
): void {
  if (ctx.windowFunctions) return;

  throw new ConfigurationError(
    `${operation} requires SQL window functions, but this backend profile declares windowFunctions: false.`,
    {
      capability: "windowFunctions",
      operation,
      windowFunctions: false,
    },
    {
      suggestion:
        "Use a backend profile that supports SQL window functions, or avoid this query shape.",
    },
  );
}

function compileStandardQueryWithCteStrategy(
  ast: QueryAst,
  graphId: string,
  callerContext: PredicateCompilerContext,
  names: SqlStatementNames,
  shape: StatementShape,
  originColumn: SqlFragment | undefined,
): SqlFragment {
  const { dialect } = callerContext;
  const {
    collapsedTraversalCteAlias,
    ctx,
    effectiveLimit,
    fulltextPredicate,
    fusion,
    predicateIndex,
    requiredColumnsByAlias,
    shouldCollapseLinearTraversalRowset,
    temporalFilterPass,
    traversalCteLimit,
    vectorPredicate,
  } = runStandardQueryPassPipeline(ast, callerContext);

  if (temporalFilterPass === undefined) {
    throw new CompilerInvariantError(
      "Temporal filter pass did not initialize temporal state",
      { phase: "standard-pass-pipeline" },
    );
  }

  if (vectorPredicate !== undefined || fulltextPredicate !== undefined) {
    assertWindowFunctionsSupported(
      ctx,
      selectWindowFunctionOperation(vectorPredicate, fulltextPredicate),
    );
  }

  if (!vectorPredicate && !fulltextPredicate) {
    const fastPathSql = compileCountAggregateFastPath(
      ast,
      graphId,
      ctx,
      names,
      requiredColumnsByAlias,
      predicateIndex,
      temporalFilterPass,
      originColumn,
    );
    if (fastPathSql) {
      return fastPathSql;
    }

    const lateMaterializedSql = compileLateMaterializedQuery(
      ast,
      graphId,
      ctx,
      names,
      predicateIndex,
      temporalFilterPass,
      collapsedTraversalCteAlias,
      shouldCollapseLinearTraversalRowset,
      originColumn,
    );
    if (lateMaterializedSql) {
      return lateMaterializedSql;
    }
  }

  // Start + traversal candidate CTEs
  const ctes = buildStandardStartAndTraversalCtes({
    ast,
    carryForwardPreviousColumns: shouldCollapseLinearTraversalRowset,
    ctx,
    graphId,
    names,
    predicateIndex,
    requiredColumnsByAlias,
    temporalFilterPass,
    traversalLimit: traversalCteLimit,
  });

  // Add embeddings CTE if vector similarity is used
  if (vectorPredicate) {
    const nodeKinds = getNodeKindsForAlias(ast, vectorPredicate.field.alias);
    ctes.push(
      buildStandardEmbeddingsCte({
        ctx,
        graphId,
        names,
        nodeKinds,
        vectorPredicate,
      }),
    );
  }

  // Add fulltext CTE if a matches() predicate is used
  if (fulltextPredicate) {
    const nodeKinds = getNodeKindsForAlias(ast, fulltextPredicate.field.alias);
    ctes.push(
      buildStandardFulltextCte({
        ctx,
        fulltextPredicate,
        graphId,
        names,
        nodeKinds,
      }),
    );
  }

  if (getHybridTargetAlias(vectorPredicate, fulltextPredicate) !== undefined) {
    ctes.push(buildStandardHybridCandidateCte(names));
  }

  // Build main SELECT
  const relevanceKeys = describeRelevanceOrder(ast);
  const aggregated = isAggregatedStatement(ast);
  const projection = buildStandardProjection({
    ast,
    ...(collapsedTraversalCteAlias === undefined ?
      {}
    : { collapsedTraversalCteAlias }),
    ctx,
    names,
  });
  const fromClause = buildStandardFromClause({
    ast,
    ...(collapsedTraversalCteAlias === undefined ?
      {}
    : { collapsedTraversalCteAlias }),
    ...(vectorPredicate === undefined ? {} : { vectorPredicate }),
    ...(fulltextPredicate === undefined ? {} : { fulltextPredicate }),
  });
  const relevanceSortValueInput = { aggregated, ast, dialect, fusion };
  const selectionOrdered =
    (shape === "selection-ordered" || shape === "cursor-keyed") &&
    selectionOrderColumn(ast) !== undefined;
  const selectionOrder =
    selectionOrdered ?
      buildStandardSelectionOrderColumn({
        ...relevanceSortValueInput,
        names,
        compileOutputValue: (outputName) =>
          compileStandardProjectedOutputValue({
            ast,
            ...(collapsedTraversalCteAlias === undefined ?
              {}
            : { collapsedTraversalCteAlias }),
            ctx,
            outputName,
          }),
      })
    : undefined;
  const relevanceCursorKeys =
    selectionOrdered && shape === "cursor-keyed" ?
      buildStandardRelevanceCursorKeyColumns({
        ...relevanceSortValueInput,
        collapsedTraversalCteAlias,
        names,
      })
    : [];
  const where = buildStandardResultWhere({
    ast,
    ctx:
      relevanceKeys.length === 0 ?
        ctx
      : {
          ...ctx,
          compileRelevanceComparison: (predicate) =>
            compileRelevanceComparison(predicate, relevanceSortValueInput),
        },
  });
  const groupBy = buildStandardGroupBy({ ast, dialect });
  const having = buildStandardHaving({ ast, ctx });

  const orderBy = selectStandardOrderBy({
    aggregated,
    ast,
    collapsedTraversalCteAlias,
    dialect,
    fusion,
    relevanceKeys,
  });

  const limitOffset = buildLimitOffsetClause({
    limit: effectiveLimit,
    offset: ast.offset,
    dialect,
  });

  return emitStandardQuerySql({
    ctes,
    fromClause,
    ...(where === undefined ? {} : { where }),
    ...(groupBy === undefined ? {} : { groupBy }),
    ...(having === undefined ? {} : { having }),
    ...(orderBy === undefined ? {} : { orderBy }),
    ...(limitOffset === undefined ? {} : { limitOffset }),
    projection: sql.join(
      [
        projection,
        ...(selectionOrder === undefined ? [] : [selectionOrder]),
        ...relevanceCursorKeys,
        ...(originColumn === undefined ? [] : [originColumn]),
      ],
      sql`, `,
    ),
  });
}
