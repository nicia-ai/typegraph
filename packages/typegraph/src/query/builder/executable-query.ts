/**
 * ExecutableQuery - A query that can be executed, paginated, or streamed.
 */
import { backendDerivationRoot } from "../../backend/derive-backend";
import {
  type GraphBackend,
  type TransactionBackend,
} from "../../backend/types";
import { DEFAULT_PAGINATION_LIMIT } from "../../constants";
import { type GraphDef } from "../../core/define-graph";
import {
  CompilerInvariantError,
  ConfigurationError,
  UnsupportedPredicateError,
  ValidationError,
} from "../../errors";
import { runTargetRead } from "../../store/call-runner";
import {
  enterTargetOperation,
  type StatementBackend,
  type StoreTransactionBackend,
} from "../../store/operation-scope";
import { compareStrings } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import {
  type NodePredicate,
  type OrderSpec,
  type PredicateExpression,
  type QueryAst,
  type SelectiveField,
  type SortDirection,
} from "../ast";
import { isAggregatedStatement } from "../compiler/aggregated-statement";
import {
  compileNameCheckedQuery,
  type CompileQueryOptions,
  pagedStatement,
  selectionOrderColumn,
  type StatementPaging,
  UNPAGED_STATEMENT,
} from "../compiler/index";
import {
  carriesFieldCursorKey,
  carriesFieldCursorKeyExactText,
  describeSelectionOrder,
  fieldCursorKeyColumn,
  fieldCursorKeyExactTextColumn,
  relevanceCursorKeyColumn,
} from "../compiler/relevance-order";
import {
  type FieldOrderSpec,
  missingRowIdentityOrder,
} from "../compiler/row-identity-order";
import type { PagedSearchRequirement } from "../compiler/search-paging";
import {
  buildCursorFromValues,
  buildKeysetCursor,
  type CursorData,
  cursorKeyValueType,
  decodeCursor,
  extractCursorValue,
  type KeysetKey,
  keysetPositionValues,
  requireCursorField,
  requireCursorFieldKeysCarriedExactly,
  type SearchCursorBinding,
  searchCursorFingerprint,
  validateKeysetCursor,
} from "../cursor";
import { getDialect } from "../dialect";
import { type SqlDialect } from "../dialect/types";
import {
  adjustOrderByForDirection,
  applyCursorFilters,
  applyRelevanceCursorFilter,
  buildPaginatedResultFromRows,
  buildSelectContext,
  buildSelectiveFields,
  containsSelectableAliasObject,
  createStreamIterable,
  createTrackingContext,
  decodeSelectedValueOfType,
  executeSchemaCheckedRead,
  FieldAccessTracker,
  getStreamBatchSize,
  mapResults,
  mapSelectiveResults,
  MissingSelectiveFieldError,
  transformPathColumns,
} from "../execution";
import { parseJsonPointer } from "../json-pointer";
import { resolveNullOrdering } from "../order";
import { type CompiledSelectSql } from "../sql-intent";
import { buildRowQueryAst } from "./ast-builder";
import { buildCompileOptions } from "./compile-options";
import { getQueryBuilderInternalContext } from "./internal-context";
import {
  BATCH_PAGED_SEARCH,
  batchKeyCarriesExactDouble,
  oneStatementBatchExactDoubleColumn,
  oneStatementBatchOrderColumn,
  oneStatementBatchSelectionOrder,
  readOneStatementBatchKey,
} from "./one-statement-batch";
import {
  assertCompatibleSetOperationProvenance,
  type OneStatementReadProvenance,
} from "./one-statement-provenance";
import {
  resolveAliasOrderSpec,
  systemColumnSelectedPath,
} from "./order-by-field";
import { hasParameterReferences, PreparedQuery } from "./prepared-query";
import {
  queryOperationSourceOf,
  runQueryExecution,
  withQueryOperationSource,
} from "./query-operation";
import {
  fillStatementTemplate,
  resolveSharedTemplate,
  resolveStatementTemplate,
  rowsStatement,
  type StatementTemplate,
} from "./statement-template";
import { executeQueryTerminal } from "./terminal-query";
import {
  type AliasMap,
  type AliasOrderField,
  type CompiledOneStatementRead,
  type EdgeAliasMap,
  type NodeCandidateSelection,
  type OneStatementBatchableQuery,
  type PaginatedResult,
  type PaginateOptions,
  type QueryBuilderConfig,
  type QueryBuilderState,
  type RecursiveAliasMap,
  type SelectContext,
  type StreamOptions,
} from "./types";
import { type UnionableQuery } from "./unionable-query";
import {
  refuseRecursivePagination,
  validatePaginationOptions,
  validateQueryRange,
  validateSortDirection,
} from "./validation";

const NOT_COMPUTED = Symbol("NOT_COMPUTED");

/** @internal Symbol exposing accelerator pushdown metadata on ExecutableQuery. */
const ACCELERATOR_QUERY_META = Symbol("TYPEGRAPH_ACCELERATOR_QUERY_META");

export type AcceleratorQueryInspection<R = unknown> = Readonly<{
  ast: QueryAst;
  hasParameterReferences: boolean;
  isCheckedRead: boolean;
  readsEdgeAlias: boolean;
  graphId: string;
  executionTarget: object | undefined;
  mapRows: (rows: readonly Record<string, unknown>[]) => readonly R[];
}>;

export function inspectExecutableQueryForAccelerator(
  query: unknown,
): AcceleratorQueryInspection | undefined {
  if (typeof query !== "object" || query === null) return undefined;
  const getter = (
    query as Readonly<
      Record<symbol, (() => AcceleratorQueryInspection) | undefined>
    >
  )[ACCELERATOR_QUERY_META];
  return typeof getter === "function" ? getter.call(query) : undefined;
}

// Forward declaration for UnionableQuery to avoid circular imports
type UnionableQueryConstructor = new (
  config: QueryBuilderConfig,
  state: {
    left: QueryAst;
    operator: "union" | "unionAll" | "intersect" | "except";
    right: QueryAst;
    // Additional state for result transformation
    startAlias: string;
    traversals: QueryBuilderState["traversals"];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Allow any select function type for set operations
    selectFn: (context: SelectContext<any, any>) => unknown;
  },
) => unknown;

let UnionableQueryClass: UnionableQueryConstructor;

/**
 * Sets the UnionableQuery class reference.
 * Called during module initialization to break circular dependency.
 */
export function setUnionableQueryClass(cls: UnionableQueryConstructor): void {
  UnionableQueryClass = cls;
}

/**
 * A query that can be executed.
 */
/** A query's `store.batchOnce()` item (`compileOneStatementBatchItem`). */
type QueryBatchItem<R> = Readonly<{
  [BATCH_PAGED_SEARCH]?: readonly PagedSearchRequirement[];
  query: CompiledSelectSql;
  provenance: Readonly<{ graphId: string; executionTarget: object }>;
  outputNames: readonly string[];
  orderBy: readonly Readonly<{
    column: string;
    direction: "asc" | "desc";
    nulls: "first" | "last";
  }>[];
  mapRows: (rows: readonly Record<string, unknown>[]) => readonly R[];
}>;

export class ExecutableQuery<
  G extends GraphDef,
  Aliases extends AliasMap,
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Empty object for initial empty edge alias map
  EdgeAliases extends EdgeAliasMap = {},
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Empty when no recursive aliases
  RecursiveAliases extends RecursiveAliasMap = {},
  R = unknown,
> {
  readonly #config: QueryBuilderConfig;
  readonly #state: QueryBuilderState;
  readonly #selectFn: (
    context: SelectContext<Aliases, EdgeAliases, RecursiveAliases>,
  ) => R;
  #cachedSelectiveFieldsForExecute:
    readonly SelectiveField[] | typeof NOT_COMPUTED | undefined = NOT_COMPUTED;
  #cachedSelectiveFieldsForPagination:
    readonly SelectiveField[] | typeof NOT_COMPUTED | undefined = NOT_COMPUTED;
  // The instance is immutable (every builder method returns a new instance),
  // so the AST and its param-ref check are invariant — compute each once and
  // reuse across execute()/paginate()/stream() instead of rebuilding per call.
  #cachedAst: QueryAst | undefined;
  #cachedHasParameterReferences: boolean | undefined;
  // What this query's cursor is bound to (`#searchCursorBinding`): invariant
  // with the AST, and hashing an embedding is not free.
  #cachedSearchCursorBinding:
    Readonly<{ binding: SearchCursorBinding | undefined }> | undefined;
  // Per-instance compiled placeholder templates for the full and
  // selective-field ASTs (NOT_COMPUTED = not yet built; undefined = no fast
  // path). Reused across execute()/executeOn() calls so a repeated query
  // compiles once; the read instant is filled fresh per call, never cached.
  #fullTemplate: StatementTemplate | typeof NOT_COMPUTED | undefined =
    NOT_COMPUTED;
  #selectiveTemplate: StatementTemplate | typeof NOT_COMPUTED | undefined =
    NOT_COMPUTED;

  constructor(
    config: QueryBuilderConfig,
    state: QueryBuilderState,
    selectFunction: (
      context: SelectContext<Aliases, EdgeAliases, RecursiveAliases>,
    ) => R,
  ) {
    this.#config = config;
    this.#state = state;
    this.#selectFn = selectFunction;
  }

  /**
   * Builds the query AST (memoized — the instance is immutable).
   */
  toAst(): QueryAst {
    return (this.#cachedAst ??= buildRowQueryAst(this.#config, this.#state));
  }

  /** @internal Metadata and row mapper for experimental query-pushdown accelerators. */
  [ACCELERATOR_QUERY_META](): AcceleratorQueryInspection<R> {
    const ast = this.toAst();
    let readsEdgeAlias = false;
    if (this.#state.traversals.length > 0) {
      const edgeAliases = new Set(
        this.#state.traversals.map((traversal) => traversal.edgeAlias),
      );
      const dummyNode = new Proxy<Record<string, unknown>>(
        {},
        {
          get(_target, property) {
            if (property === "id" || property === "kind") return "";
            if (property === "meta") {
              return {
                version: 1,
                createdAt: "",
                updatedAt: "",
                validFrom: undefined,
                validTo: undefined,
                deletedAt: undefined,
              };
            }
            return;
          },
        },
      );
      const dummyEdge = new Proxy<Record<string, unknown>>(
        {},
        {
          get() {
            readsEdgeAlias = true;
            return "";
          },
        },
      );
      const probeContext: Record<string, unknown> = {
        [this.#state.startAlias]: dummyNode,
      };
      for (const traversal of this.#state.traversals) {
        probeContext[traversal.nodeAlias] = dummyNode;
        probeContext[traversal.edgeAlias] = dummyEdge;
        if (traversal.variableLength?.depthAlias !== undefined) {
          probeContext[traversal.variableLength.depthAlias] = 1;
        }
        if (traversal.variableLength?.pathAlias !== undefined) {
          probeContext[traversal.variableLength.pathAlias] = [];
        }
      }
      const wrappedContext = new Proxy(probeContext, {
        get(target, property): unknown {
          if (typeof property === "string" && edgeAliases.has(property)) {
            readsEdgeAlias = true;
          }
          return Reflect.get(target, property, target);
        },
      });
      try {
        this.#selectFn(
          wrappedContext as SelectContext<
            Aliases,
            EdgeAliases,
            RecursiveAliases
          >,
        );
      } catch {
        readsEdgeAlias = true;
      }
    }
    return {
      ast,
      hasParameterReferences: this.#hasParameterReferences(),
      isCheckedRead:
        getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
        undefined,
      readsEdgeAlias,
      graphId: this.#config.graphId,
      executionTarget:
        this.#config.backend === undefined ?
          undefined
        : backendDerivationRoot(this.#config.backend),
      mapRows: (rows) =>
        mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
          rows,
          this.#state.startAlias,
          this.#state.traversals,
          this.#selectFn,
        ),
    };
  }

  /** Whether this query uses `param()` refs (memoized). */
  #hasParameterReferences(): boolean {
    return (this.#cachedHasParameterReferences ??= hasParameterReferences(
      this.toAst(),
    ));
  }

  /**
   * Orders results.
   */
  orderBy<A extends (keyof Aliases | keyof EdgeAliases) & string>(
    alias: A,
    field: AliasOrderField<Aliases, EdgeAliases, A>,
    direction: SortDirection = "asc",
  ): ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, R> {
    validateSortDirection(direction);
    const orderSpec = resolveAliasOrderSpec(
      this.#config.schemaIntrospector,
      this.#state,
      alias,
      field,
      direction,
    );

    const newState: QueryBuilderState = {
      ...this.#state,
      orderBy: [...this.#state.orderBy, orderSpec],
    };

    return new ExecutableQuery(this.#config, newState, this.#selectFn);
  }

  /**
   * Limits the number of results.
   */
  limit(
    n: number,
  ): ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, R> {
    validateQueryRange(n, "limit");
    return new ExecutableQuery(
      this.#config,
      { ...this.#state, limit: n },
      this.#selectFn,
    );
  }

  /**
   * Offsets the results.
   */
  offset(
    n: number,
  ): ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, R> {
    validateQueryRange(n, "offset");
    return new ExecutableQuery(
      this.#config,
      { ...this.#state, offset: n },
      this.#selectFn,
    );
  }

  /**
   * Applies a query fragment to transform this executable query.
   *
   * Useful for applying post-select transformations like ordering,
   * limits, and offsets from reusable fragments.
   *
   * @example
   * ```typescript
   * const paginated = (q) => q.orderBy("u", "meta.createdAt", "desc").limit(10);
   *
   * const results = await query()
   *   .from("User", "u")
   *   .select((ctx) => ctx.u)
   *   .pipe(paginated)
   *   .execute();
   * ```
   *
   * @param fragment - A function that transforms the executable query
   * @returns The transformed executable query
   */
  pipe<NewR = R>(
    fragment: (
      query: ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, R>,
    ) => ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, NewR>,
  ): ExecutableQuery<G, Aliases, EdgeAliases, RecursiveAliases, NewR> {
    return fragment(this);
  }

  /**
   * Combines this query with another using UNION (removes duplicates).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Allow any alias map for set operations
  union(other: ExecutableQuery<G, any, any, any, R>): UnionableQuery<G, R> {
    this.#assertCompatibleSetOperand(other);
    return new UnionableQueryClass(this.#config, {
      left: this.toAst(),
      operator: "union",
      right: other.toAst(),
      // Pass state for result transformation
      startAlias: this.#state.startAlias,
      traversals: this.#state.traversals,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Type erasure for set operations
      selectFn: this.#selectFn as (context: SelectContext<any, any>) => unknown,
    }) as UnionableQuery<G, R>;
  }

  /**
   * Combines this query with another using UNION ALL (keeps duplicates).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Allow any alias map for set operations
  unionAll(other: ExecutableQuery<G, any, any, any, R>): UnionableQuery<G, R> {
    this.#assertCompatibleSetOperand(other);
    return new UnionableQueryClass(this.#config, {
      left: this.toAst(),
      operator: "unionAll",
      right: other.toAst(),
      // Pass state for result transformation
      startAlias: this.#state.startAlias,
      traversals: this.#state.traversals,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Type erasure for set operations
      selectFn: this.#selectFn as (context: SelectContext<any, any>) => unknown,
    }) as UnionableQuery<G, R>;
  }

  /**
   * Combines this query with another using INTERSECT.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Allow any alias map for set operations
  intersect(other: ExecutableQuery<G, any, any, any, R>): UnionableQuery<G, R> {
    this.#assertCompatibleSetOperand(other);
    return new UnionableQueryClass(this.#config, {
      left: this.toAst(),
      operator: "intersect",
      right: other.toAst(),
      // Pass state for result transformation
      startAlias: this.#state.startAlias,
      traversals: this.#state.traversals,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Type erasure for set operations
      selectFn: this.#selectFn as (context: SelectContext<any, any>) => unknown,
    }) as UnionableQuery<G, R>;
  }

  /**
   * Combines this query with another using EXCEPT.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Allow any alias map for set operations
  except(other: ExecutableQuery<G, any, any, any, R>): UnionableQuery<G, R> {
    this.#assertCompatibleSetOperand(other);
    return new UnionableQueryClass(this.#config, {
      left: this.toAst(),
      operator: "except",
      right: other.toAst(),
      // Pass state for result transformation
      startAlias: this.#state.startAlias,
      traversals: this.#state.traversals,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Type erasure for set operations
      selectFn: this.#selectFn as (context: SelectContext<any, any>) => unknown,
    }) as UnionableQuery<G, R>;
  }

  /**
   * Compiles the query and returns the SQL text and parameters.
   *
   * Requires a backend to be configured (the backend determines the SQL dialect).
   * Use this for debugging, logging, or running the query with a custom executor.
   */
  toSQL(): Readonly<{ sql: string; params: readonly unknown[] }> {
    if (!this.#config.backend?.compileSql) {
      throw new Error(
        "Cannot convert to SQL: no backend configured or backend does not support compileSql. " +
          "Use store.query() to get a backend-aware query builder.",
      );
    }
    return this.#config.backend.compileSql(this.compile());
  }

  /**
   * Compiles the query to TypeGraph's database-independent SQL fragment.
   *
   * Pass the result to a GraphBackend, or use toSQL() to render SQL text and
   * parameters for the configured dialect.
   */
  compile(): CompiledSelectSql {
    // Emits a directly-runnable statement with the read instant as a literal
    // (a backend may execute the result directly), so this is not the
    // reusable placeholder template execute() caches — see #templateFor.
    // The full projection is what this returns, so it is the statement whose
    // generated SQL names must not collide (see sql-name-registry.ts) — even
    // when execute() would send a selective statement that does not collide.
    const ast = this.toAst();
    return compileNameCheckedQuery(
      ast,
      this.#config.graphId,
      this.#compileOptions(),
      "decoded",
    );
  }

  /**
   * Compiles only the root node identity for use by a set-based mutation.
   * This deliberately ignores the JavaScript selector supplied to
   * `.select(...)`: candidate identity is always the root id, so changing a
   * result projection cannot make the mutation reference a missing column.
   */
  compileNodeCandidateIds(readInstant?: string): CompiledSelectSql {
    const ast = this.toAst();
    const idColumn = `${ast.start.alias}_id`;
    // The candidate's id column is read inside the set update's SQL, where
    // PostgreSQL clips the reference the same way as the declaration, so only
    // collisions refuse it — not the column's length.
    return compileNameCheckedQuery(
      {
        ...ast,
        ...(readInstant === undefined ?
          {}
        : {
            temporalMode: {
              mode: "asOf",
              asOf: readInstant,
            },
          }),
        projection: {
          fields: [
            {
              outputName: idColumn,
              source: {
                __type: "field_ref",
                alias: ast.start.alias,
                path: ["id"],
                valueType: "string",
              },
            },
          ],
        },
      },
      this.#config.graphId,
      this.#compileOptions(),
      "embedded",
    );
  }

  /**
   * Creates a prepared (pre-validated) query that can be executed multiple
   * times with different parameter bindings. Builds and structurally
   * validates the AST once (a malformed query fails fast, here, instead of on
   * first use); the prepared query then compiles once into a reusable template
   * and fills a fresh read instant per execute() — see PreparedQuery's class
   * doc comment, which also covers the two cases that recompile per call
   * instead (no `executeRaw`, or a statement whose semantics ride on the SQL
   * object rather than its text).
   *
   * Use `param("name")` in predicates to create parameterized slots,
   * then pass values via `prepared.execute({ name: "value" })`.
   *
   * @example
   * ```typescript
   * import { param } from "@nicia-ai/typegraph";
   *
   * const prepared = store.query()
   *   .from("Person", "p")
   *   .whereNode("p", (p) => p.name.eq(param("name")))
   *   .select((ctx) => ctx.p)
   *   .prepare();
   *
   * const alice = await prepared.execute({ name: "Alice" });
   * const bob = await prepared.execute({ name: "Bob" });
   * ```
   *
   * @throws Error if no backend is configured
   */
  prepare(): PreparedQuery<R> {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    ) {
      throw new ConfigurationError(
        "Prepared queries are unavailable inside withCheckedReads().",
        { operation: "withCheckedReads.prepare" },
      );
    }
    if (!this.#config.backend) {
      throw new Error(
        "Cannot prepare query: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }

    // Build AST once
    const baseAst = this.toAst();

    // Attempt selective field optimization
    const selectiveFields = this.#getSelectiveFieldsForExecute();
    const ast =
      selectiveFields === undefined ? baseAst : { ...baseAst, selectiveFields };
    const unoptimizedAst = baseAst;

    // Compile once here purely to fail fast on a malformed query. PreparedQuery
    // caches its own reusable placeholder template (built lazily on first
    // execute), so this validation compile is safe to discard — it only exists
    // to surface a structural error at prepare() time rather than first use.
    // The prepared query runs the selective statement and falls back to the
    // full one, so both must be free of colliding generated SQL names.
    const compileOptions = this.#compileOptions();
    for (const statementAst of [ast, unoptimizedAst])
      compileNameCheckedQuery(
        statementAst,
        this.#config.graphId,
        compileOptions,
        "decoded",
      );

    return new PreparedQuery(
      withQueryOperationSource(
        {
          ast,
          unoptimizedAst,
          backend: this.#config.backend,
          dialect: this.#config.dialect ?? "sqlite",
          graphId: this.#config.graphId,
          compileOptions: compileOptions,
          state: this.#state,
          selectiveFields,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Type erasure needed for PreparedQuery which uses AliasMap
          selectFn: this.#selectFn as (context: SelectContext<any, any>) => R,
          schemaIntrospector: this.#config.schemaIntrospector,
        },
        queryOperationSourceOf(this.#config),
      ),
    );
  }

  /**
   * Builds compile options from the config.
   */
  #compileOptions(): CompileQueryOptions {
    return buildCompileOptions(this.#config);
  }

  /**
   * Runs `body` as one execution of this query (`runQueryExecution`): call
   * it once per public terminal call, after the call's synchronous refusals,
   * and hand its backend to every statement the call runs.
   */
  #runExecution<T>(body: (backend: GraphBackend) => Promise<T>): Promise<T> {
    const backend = this.#config.backend;
    if (backend === undefined) {
      throw new Error(
        "Cannot execute query: no backend configured. " +
          "Provide a backend when creating the QueryBuilder.",
      );
    }
    return runQueryExecution(this.#config, body, backend);
  }

  #executeOnBackend<T>(
    backend: StatementBackend,
    promise: Promise<T>,
    surface: string,
  ): Promise<T> {
    if (this.#state.recordedAsOf === undefined) return promise;
    return withRecordedRelationsPrecondition(promise, {
      dialect: backend.dialect,
      surface,
    });
  }

  /**
   * The paging of a cursor page of this query: checked against the vector
   * capabilities of the backend its statement compiles for (the backend
   * whose strategy `#compileOptions()` compiles with), as that backend
   * declares them.
   */
  #pagedStatement(
    observeSearch?: (search: PagedSearchRequirement) => void,
  ): StatementPaging {
    return pagedStatement(
      this.#config.backend?.capabilities.vector,
      observeSearch,
    );
  }

  #dialect(): SqlDialect {
    return this.#config.dialect ?? "sqlite";
  }

  /**
   * The template for one AST variant (`"full"` or `"selective"`), or
   * `undefined` when no fast path applies. Resolved once per instance, from
   * the templates every query of this shape shares where it can be; reusable
   * across executions and across store/transaction backends of the same
   * dialect, since SQL text and parameters depend only on the AST and dialect.
   * The read instant is filled fresh per call by {@link fillStatementTemplate},
   * never frozen into the cache.
   */
  #templateFor(
    ast: QueryAst,
    slot: "full" | "selective",
  ): StatementTemplate | undefined {
    const cached =
      slot === "full" ? this.#fullTemplate : this.#selectiveTemplate;
    if (cached !== NOT_COMPUTED) return cached;
    const built = this.#buildTemplate(ast);
    if (slot === "full") this.#fullTemplate = built;
    else this.#selectiveTemplate = built;
    return built;
  }

  #buildTemplate(ast: QueryAst): StatementTemplate | undefined {
    return resolveStatementTemplate(rowsStatement(this.#config, ast));
  }

  /**
   * Fetches raw rows for one AST variant, path-column-normalized. Prefers the
   * cached template + `executeRaw` fast path; falls back to a fresh literal
   * compile via `backend.execute` when the backend cannot run raw SQL text (in
   * which case no template is built). Callers map the returned rows to typed
   * results.
   */
  async #fetchRows(
    backend: StatementBackend,
    ast: QueryAst,
    slot: "full" | "selective",
    surface: string,
  ): Promise<readonly Record<string, unknown>[]> {
    const executeRaw = backend.executeRaw;
    const template =
      executeRaw === undefined ? undefined : this.#templateFor(ast, slot);
    const rawRows = await this.#executeOnBackend(
      backend,
      template !== undefined && executeRaw !== undefined ?
        executeRaw<Record<string, unknown>>(
          template.sql,
          fillStatementTemplate(template, this.#dialect()),
        )
      : backend.execute<Record<string, unknown>>(
          compileNameCheckedQuery(
            ast,
            this.#config.graphId,
            this.#compileOptions(),
            "decoded",
            "executed",
          ),
        ),
      surface,
    );
    return transformPathColumns(rawRows, this.#state, this.#dialect());
  }

  /**
   * Executes the query and returns typed results.
   *
   * Uses smart optimization to detect when only specific fields are accessed
   * in the select callback. If the callback only accesses simple field
   * references (no method calls or computations), generates optimized SQL
   * that only extracts those fields instead of the full props blob.
   *
   * @throws Error if no backend is configured
   */
  async execute(): Promise<readonly R[]> {
    if (!this.#config.backend) {
      throw new Error(
        "Cannot execute query: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }

    // Guard: reject queries with param() refs — must use .prepare().execute({...})
    const ast = this.toAst();
    if (this.#hasParameterReferences()) {
      throw new Error(
        "Query contains param() references. Use .prepare().execute({...}) instead of .execute().",
      );
    }

    const checked = getQueryBuilderInternalContext(
      this.#config,
    ).expectedSchemaVersion;
    if (checked !== undefined) return this.executeChecked(checked.value);

    return this.#runExecution(async (backend) => {
      // Phase 1: Try optimized execution
      const optimizedResult = await this.#tryOptimizedExecutionOn(
        backend,
        "recorded-query",
      );
      if (optimizedResult !== undefined) {
        return optimizedResult;
      }

      // Phase 2: Fall back to full fetch (cached template + executeRaw, or a
      // fresh literal compile on backends without raw execution).
      const rows = await this.#fetchRows(
        backend,
        ast,
        "full",
        "recorded-query",
      );

      // Cast: runtime context includes recursive aliases; type erasure in mapResults is safe
      return mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
        rows,
        this.#state.startAlias,
        this.#state.traversals,
        this.#selectFn,
      );
    });
  }

  /** Returns the first mapped row, preserving an existing zero limit. */
  async first(): Promise<R | undefined> {
    const query = this.limit(Math.min(this.#state.limit ?? 1, 1));
    if (query.#hasParameterReferences())
      throw new ConfigurationError(
        "first() requires bound values, not param() references.",
        { operation: "first" },
      );
    const checked = getQueryBuilderInternalContext(
      this.#config,
    ).expectedSchemaVersion;
    if (checked !== undefined) {
      const rows = await query.executeChecked(checked.value);
      return rows[0];
    }
    return query.#runExecution(async (backend) => {
      const rows = await query.#fetchRows(
        backend,
        query.toAst(),
        "full",
        "recorded-query-first",
      );
      return mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
        rows,
        this.#state.startAlias,
        this.#state.traversals,
        this.#selectFn,
      )[0];
    });
  }

  /** Counts SQL match rows after grouping, offset, and limit, without running the selector. */
  count(): Promise<number> {
    return executeQueryTerminal(this.#config, this.#state, "count");
  }

  /** Tests whether the bounded SQL relation has a row, without running the selector. */
  async exists(): Promise<boolean> {
    return (
      (await executeQueryTerminal(this.#config, this.#state, "exists")) > 0
    );
  }

  /**
   * Reads rows and the active schema version in one statement snapshot.
   * Throws SchemaChangedError before invoking the selector on stale rows,
   * including when the query has no matches. Reload the schema and rebuild
   * the query before retrying. This does not pin subsequent request reads.
   * Uses a full projection; relevance and recursive queries are refused.
   */
  async executeChecked(
    expectedSchemaVersion: number | undefined,
  ): Promise<readonly R[]> {
    if (this.#hasParameterReferences()) {
      throw new Error(
        "Checked reads require bound values, not param() references.",
      );
    }
    const ast = this.toAst();
    return this.#runExecution(async (backend) => {
      const rows = await this.#executeOnBackend(
        backend,
        executeSchemaCheckedRead({
          backend,
          ast,
          graphId: this.#config.graphId,
          expectedVersion: expectedSchemaVersion,
          compile: () => this.#compileCheckedRead(ast),
        }),
        "recorded-checked-query",
      );
      return mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
        rows,
        this.#state.startAlias,
        this.#state.traversals,
        this.#selectFn,
      );
    });
  }

  /**
   * @internal Refuses, before any statement is sent, a query whose first
   * statement `executeOn()` would send has colliding generated SQL names: the
   * checked read, the selective statement when the selector's fields can be
   * extracted, or the full one. `store.batch()` runs it for every item before
   * its first statement.
   */
  checkSqlNamesBeforeExecution?(): void {
    if (this.#hasParameterReferences()) return;
    const ast = this.toAst();
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    ) {
      this.#compileCheckedRead(ast);
      return;
    }
    const selectiveFields = this.#getSelectiveFieldsForExecute();
    const statementAst =
      selectiveFields === undefined ? ast : { ...ast, selectiveFields };
    // A shared template exists only for a statement that passed this check.
    if (
      resolveSharedTemplate(rowsStatement(this.#config, statementAst)) !==
      undefined
    )
      return;
    compileNameCheckedQuery(
      statementAst,
      this.#config.graphId,
      this.#compileOptions(),
      "decoded",
    );
  }

  /**
   * Compiles the statement a checked read wraps: its rows are selected through
   * `checked_rows.*` and read back by name.
   */
  #compileCheckedRead(ast: QueryAst): CompiledSelectSql {
    return compileNameCheckedQuery(
      ast,
      this.#config.graphId,
      this.#compileOptions(),
      "wrapped",
    );
  }

  /**
   * Executes the query against a provided backend.
   *
   * Used by `store.batch()` to run several queries in sequence against one
   * target — a transaction on backends that have them, the backend itself
   * otherwise. The full compile → execute → transform pipeline runs
   * identically to `execute()`, but against the given backend.
   *
   * Costs one statement, or two when the selective-field path runs and its
   * mapping then falls back: `#tryOptimizedExecutionOn` detects that only
   * after its statement has executed, and the caller re-runs the full fetch.
   * The fallback clears the fast path for this instance.
   */
  executeOn(backend: GraphBackend | TransactionBackend): Promise<readonly R[]>;
  async executeOn(
    backend: GraphBackend | StoreTransactionBackend,
  ): Promise<readonly R[]> {
    const ast = this.toAst();
    // Guard: reject queries with param() refs — must use .prepare().execute({...})
    if (this.#hasParameterReferences()) {
      throw new Error(
        "Query contains param() references. Use .prepare().execute({...}) instead of .execute().",
      );
    }
    return runTargetRead(enterTargetOperation(backend), (target) =>
      this.#executeOnTarget(target, ast),
    );
  }

  /** `executeOn`'s work on the statement target its read call entered. */
  async #executeOnTarget(
    target: StatementBackend,
    ast: QueryAst,
  ): Promise<readonly R[]> {
    const checked = getQueryBuilderInternalContext(
      this.#config,
    ).expectedSchemaVersion;
    if (checked !== undefined) {
      const rows = await executeSchemaCheckedRead({
        backend: target,
        ast,
        graphId: this.#config.graphId,
        expectedVersion: checked.value,
        compile: () => this.#compileCheckedRead(ast),
      });
      return mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
        rows,
        this.#state.startAlias,
        this.#state.traversals,
        this.#selectFn,
      );
    }

    // Try optimized execution with the provided backend
    const optimizedResult = await this.#tryOptimizedExecutionOn(
      target,
      "recorded-batch-query",
    );
    if (optimizedResult !== undefined) {
      return optimizedResult;
    }

    // Fall back to full fetch (cached template + executeRaw on the provided
    // backend, or a fresh literal compile when it can't run raw SQL).
    const rows = await this.#fetchRows(
      target,
      ast,
      "full",
      "recorded-batch-query",
    );

    return mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
      rows,
      this.#state.startAlias,
      this.#state.traversals,
      this.#selectFn,
    );
  }

  /** @internal Set-operation and batch provenance validation. */
  oneStatementBatchProvenance(): Readonly<{
    graphId: string;
    executionTarget: object | undefined;
  }> {
    return {
      graphId: this.#config.graphId,
      executionTarget:
        this.#config.backend === undefined ?
          undefined
        : backendDerivationRoot(this.#config.backend),
    };
  }

  /**
   * Describes this query as a candidate source for a set-based node update.
   * Candidate updates use the root node identity, so one concrete root kind is
   * required even when the query traverses other kinds.
   */
  toNodeCandidateSelection(): NodeCandidateSelection {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    ) {
      throw new ConfigurationError(
        "Queries from withCheckedReads() cannot be used as updateWhere() candidates.",
        {
          code: "SET_UPDATE_CANDIDATE_CHECKED_READS_UNSUPPORTED",
          operation: "updateWhere",
        },
      );
    }
    const ast = this.toAst();
    if (hasParameterReferences(ast)) {
      throw new ConfigurationError(
        "Set-update candidate queries cannot contain param() references; use concrete predicate values.",
        {
          code: "SET_UPDATE_CANDIDATE_PARAMETERS_UNSUPPORTED",
          operation: "updateWhere",
        },
      );
    }
    if (ast.groupBy !== undefined || ast.having !== undefined) {
      throw new ConfigurationError(
        "Set-update candidate queries cannot use groupBy() or having(); select node rows directly.",
        {
          code: "SET_UPDATE_CANDIDATE_GROUPING_UNSUPPORTED",
          operation: "updateWhere",
        },
      );
    }
    if (ast.start.kinds.length !== 1) {
      throw new ConfigurationError(
        "A set-update candidate query must select one concrete node kind.",
        {
          code: "SET_UPDATE_CANDIDATE_MULTIPLE_KINDS_UNSUPPORTED",
          operation: "updateWhere",
          candidateKinds: ast.start.kinds,
          expansion: ast.start.expansion,
        },
        {
          suggestion:
            this.#state.startRequestedKinds.length === 1 ?
              'The candidate kind has subclasses or equivalent kinds; pass { expansion: "exact" } to from() to select only the named kind.'
            : "Run one updateWhere() per node kind, each with a single-kind candidate query.",
        },
      );
    }
    const kind = ast.start.kinds[0];
    if (kind === undefined) {
      throw new ConfigurationError(
        "A set-update candidate query must have a node source.",
        { operation: "updateWhere" },
      );
    }
    return {
      graphId: this.#config.graphId,
      executionTarget:
        this.#config.backend === undefined ?
          undefined
        : backendDerivationRoot(this.#config.backend),
      kind,
      idColumn: `${ast.start.alias}_id`,
      temporalMode: ast.temporalMode.mode,
      recordedAsOf: ast.recordedAsOf,
    };
  }

  #assertCompatibleSetOperand(
    other: Readonly<{
      oneStatementBatchProvenance: () => OneStatementReadProvenance;
    }>,
  ): void {
    const own = this.oneStatementBatchProvenance();
    const candidate = other.oneStatementBatchProvenance();
    assertCompatibleSetOperationProvenance(own, candidate);
  }

  /** @internal Embedding contract consumed by `store.batchOnce()`. */
  compileOneStatementBatchItem?(): Readonly<{
    query: CompiledSelectSql;
    provenance: Readonly<{ graphId: string; executionTarget: object }>;
    outputNames: readonly string[];
    orderBy: readonly Readonly<{
      column: string;
      direction: "asc" | "desc";
      nulls: "first" | "last";
    }>[];
    mapRows: (rows: readonly Record<string, unknown>[]) => readonly R[];
  }> {
    return this.#compileOneStatementBatchItem("selection-ordered", false);
  }

  /**
   * The `store.batchOnce()` item of this query, compiled in `shape`. A page of
   * a search compiles in the `cursor-keyed` shape, whose hidden order columns
   * hold every field key of its keyset and whose relevance cursor-key columns
   * hold the rest, so the batch can build the page's cursors. A page
   * (`carriesCursor`) compiles paged (`StatementPaging`) and carries each
   * hidden order column's exact-double companion
   * (`oneStatementBatchExactDoubleColumn`), which its cursors read through
   * `readOneStatementBatchKey`.
   */
  #compileOneStatementBatchItem(
    shape: "selection-ordered" | "cursor-keyed",
    carriesCursor: boolean,
  ): QueryBatchItem<R> {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion !==
      undefined
    ) {
      throw new ConfigurationError(
        "Queries from withCheckedReads() cannot be embedded in batchOnce().",
        { operation: "withCheckedReads.batchOnce" },
      );
    }
    if (this.#hasParameterReferences()) {
      throw new Error(
        "Query contains param() references. Bind prepared queries before batching.",
      );
    }
    const ast = this.toAst();
    // The hidden order columns carry a page's cursor values: in the
    // `cursor-keyed` shape every field key of the keyset, including the row
    // identity the compiler appends to a search's selection order.
    const hiddenOrderSpecs: readonly OrderSpec[] =
      shape === "cursor-keyed" ?
        this.#paginationOrderBy()
      : (ast.orderBy ?? []);
    const batchOrderBy = hiddenOrderSpecs.map((order, index) => ({
      column: oneStatementBatchOrderColumn(index),
      direction: order.direction,
      nulls: resolveNullOrdering(order),
    }));
    const batchAst: QueryAst =
      batchOrderBy.length === 0 ?
        ast
      : {
          ...ast,
          projection: {
            fields: [
              ...ast.projection.fields,
              ...hiddenOrderSpecs.flatMap((order, index) => {
                // An edge alias's columns live in its traversal's node CTE,
                // as they do for an edge field a select() projects.
                const edgeTraversal =
                  order.field.__type === "field_ref" ?
                    ast.traversals.find(
                      (traversal) =>
                        traversal.edgeAlias ===
                        requireCursorField(order.field).alias,
                    )
                  : undefined;
                const column = {
                  outputName: oneStatementBatchOrderColumn(index),
                  source: order.field,
                  ...(edgeTraversal === undefined ?
                    {}
                  : { cteAlias: `cte_${edgeTraversal.nodeAlias}` }),
                };
                return carriesCursor && batchKeyCarriesExactDouble(order) ?
                    [
                      column,
                      {
                        ...column,
                        outputName: oneStatementBatchExactDoubleColumn(index),
                        batchExactDouble: true as const,
                      },
                    ]
                  : [column];
              }),
            ],
          },
        };
    const recursiveOutputNames = batchAst.traversals.flatMap((traversal) => {
      const variableLength = traversal.variableLength;
      return variableLength === undefined ?
          []
        : [variableLength.depthAlias, variableLength.pathAlias].filter(
            (name): name is string => name !== undefined,
          );
    });
    const searchRequirements =
      carriesCursor ?
        new Map<PagedSearchRequirement["kind"], PagedSearchRequirement>()
      : undefined;
    const paging =
      searchRequirements === undefined ? UNPAGED_STATEMENT : (
        this.#pagedStatement((search) => {
          if (!searchRequirements.has(search.kind))
            searchRequirements.set(search.kind, Object.freeze(search));
        })
      );
    // batchOnce() embeds the statement as a CTE and reads its columns by name.
    const query = compileNameCheckedQuery(
      batchAst,
      this.#config.graphId,
      this.#compileOptions(),
      "wrapped",
      shape,
      paging,
    );
    return {
      query,
      ...(searchRequirements?.size ?
        {
          [BATCH_PAGED_SEARCH]: Object.freeze([...searchRequirements.values()]),
        }
      : {}),
      provenance: {
        graphId: this.#config.graphId,
        executionTarget: backendDerivationRoot(
          requireDefined(this.#config.backend),
        ),
      },
      outputNames: [
        ...ast.projection.fields.map((field) => field.outputName),
        ...recursiveOutputNames.filter(
          (name) =>
            !ast.projection.fields.some((field) => field.outputName === name),
        ),
      ],
      // The hidden order columns still carry a paginated read's cursor values.
      orderBy: oneStatementBatchSelectionOrder(ast) ?? batchOrderBy,
      mapRows: (rows) =>
        mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
          transformPathColumns(rows, this.#state, this.#dialect()),
          this.#state.startAlias,
          this.#state.traversals,
          this.#selectFn,
        ),
    };
  }

  /**
   * Attempts optimized execution by tracking which fields the select callback
   * accesses, on the execution's statement target.
   *
   * Returns undefined if optimization is not possible (callback uses method calls,
   * computations, or returns whole nodes).
   */
  async #tryOptimizedExecutionOn(
    backend: StatementBackend,
    surface: string,
  ): Promise<readonly R[] | undefined> {
    const selectiveFields = this.#getSelectiveFieldsForExecute();
    if (selectiveFields === undefined) {
      return undefined;
    }

    // Cached template + executeRaw when available; the read instant is filled
    // fresh per call, so a reused query never freezes "now" (the #246
    // regression) yet compiles only once.
    const baseAst = this.toAst();
    const selectiveAst = { ...baseAst, selectiveFields };

    const rows = await this.#fetchRows(
      backend,
      selectiveAst,
      "selective",
      surface,
    );

    try {
      return mapSelectiveResults<Aliases, EdgeAliases, R>(
        rows,
        this.#state,
        selectiveFields,
        this.#config.schemaIntrospector,
        this.#selectFn as (context: SelectContext<Aliases, EdgeAliases>) => R,
      );
    } catch (error) {
      if (error instanceof MissingSelectiveFieldError) {
        this.#cachedSelectiveFieldsForExecute = undefined;
        return undefined;
      }
      if (error instanceof UnsupportedPredicateError) {
        this.#cachedSelectiveFieldsForExecute = undefined;
        return undefined;
      }
      throw error;
    }
  }

  #trackSelectFunctionAccesses(tracker: FieldAccessTracker): void {
    const hasOptionalTraversal = this.#state.traversals.some(
      (traversal) => traversal.optional,
    );

    const presentTrackingRuns = [
      { mode: "truthy", optionalTraversalAliases: "present" },
      { mode: "max", optionalTraversalAliases: "present" },
      { mode: "falsy", optionalTraversalAliases: "present" },
    ] as const;
    const trackingRuns =
      hasOptionalTraversal ?
        [
          ...presentTrackingRuns,
          { mode: "falsy", optionalTraversalAliases: "absent" } as const,
        ]
      : presentTrackingRuns;

    for (const run of trackingRuns) {
      const trackingContext = createTrackingContext(this.#state, tracker, {
        schemaIntrospector: this.#config.schemaIntrospector,
        mode: run.mode,
        optionalTraversalAliases: run.optionalTraversalAliases,
      });

      try {
        // Execute the select callback against a lightweight tracking context.
        const selected = this.#selectFn(
          trackingContext as SelectContext<
            Aliases,
            EdgeAliases,
            RecursiveAliases
          >,
        );
        if (containsSelectableAliasObject(selected))
          tracker.requiresFullRow = true;
      } catch {
        // Best-effort tracking: any runtime errors in the callback (e.g. calling
        // a method on an undefined optional field) should simply disable or
        // reduce optimization, never change correctness.
      }
    }
  }

  #getSelectiveFieldsForExecute(): readonly SelectiveField[] | undefined {
    if (this.#cachedSelectiveFieldsForExecute === undefined) {
      return undefined;
    }

    if (this.#cachedSelectiveFieldsForExecute !== NOT_COMPUTED) {
      return this.#cachedSelectiveFieldsForExecute;
    }

    const tracker = new FieldAccessTracker();
    this.#trackSelectFunctionAccesses(tracker);

    const accessed = tracker.getAccessedFields();
    if (tracker.requiresFullRow || accessed.length === 0) {
      this.#cachedSelectiveFieldsForExecute = undefined;
      return undefined;
    }

    const selectiveFields = this.#ensureOptionalTraversalIdsSelected(
      buildSelectiveFields(accessed, {
        state: this.#state,
        schemaIntrospector: this.#config.schemaIntrospector,
      }),
    );
    this.#cachedSelectiveFieldsForExecute = selectiveFields;
    return selectiveFields;
  }

  #getSelectiveFieldsForPagination(): readonly SelectiveField[] | undefined {
    if (this.#cachedSelectiveFieldsForPagination === undefined) {
      return undefined;
    }

    if (this.#cachedSelectiveFieldsForPagination !== NOT_COMPUTED) {
      return this.#cachedSelectiveFieldsForPagination;
    }

    const tracker = new FieldAccessTracker();
    this.#trackSelectFunctionAccesses(tracker);
    if (
      tracker.requiresFullRow ||
      !this.#recordOrderByFieldsForPagination(tracker)
    ) {
      this.#cachedSelectiveFieldsForPagination = undefined;
      return undefined;
    }

    const selectiveFields = this.#ensureOptionalTraversalIdsSelected(
      buildSelectiveFields(tracker.getAccessedFields(), {
        state: this.#state,
        schemaIntrospector: this.#config.schemaIntrospector,
      }),
    );
    this.#cachedSelectiveFieldsForPagination = selectiveFields;
    return selectiveFields;
  }

  #ensureOptionalTraversalIdsSelected(
    selectiveFields: readonly SelectiveField[],
  ): readonly SelectiveField[] {
    const result = [...selectiveFields];
    const keys = new Set(
      result.map(
        (field) =>
          `${field.alias}\u0000${field.field}\u0000${String(field.isSystemField)}`,
      ),
    );

    function add(alias: string): void {
      const key = `${alias}\u0000id\u0000true`;
      if (keys.has(key)) return;
      keys.add(key);
      result.push({
        alias,
        field: "id",
        outputName: `${alias}_id`,
        isSystemField: true,
      });
    }

    for (const traversal of this.#state.traversals) {
      if (!traversal.optional) continue;
      add(traversal.nodeAlias);
      if (traversal.variableLength === undefined) add(traversal.edgeAlias);
    }

    return result.toSorted((a, b) => {
      const aliasCompare = compareStrings(a.alias, b.alias);
      if (aliasCompare !== 0) return aliasCompare;
      return compareStrings(a.field, b.field);
    });
  }

  async #tryOptimizedPaginate(
    backend: StatementBackend,
    cursorData: CursorData | undefined,
    direction: "forward" | "backward",
    pageLimit: number,
    fetchLimit: number,
    cursor: string | undefined,
    isBackward: boolean,
  ): Promise<PaginatedResult<R> | undefined> {
    const selectiveFields = this.#getSelectiveFieldsForPagination();
    if (selectiveFields === undefined) {
      return undefined;
    }

    let rows: readonly Record<string, unknown>[];
    try {
      rows = await this.#executeWithCursor(
        backend,
        cursorData,
        direction,
        fetchLimit,
        { selectiveFields },
      );
    } catch (error) {
      if (error instanceof UnsupportedPredicateError) {
        this.#cachedSelectiveFieldsForPagination = undefined;
        return undefined;
      }
      throw error;
    }

    const hasMore = rows.length > pageLimit;
    const resultRows = hasMore ? rows.slice(0, pageLimit) : rows;
    const paginationDialect = this.#config.dialect ?? "sqlite";
    const orderedRows = transformPathColumns(
      isBackward ? resultRows.toReversed() : resultRows,
      this.#state,
      paginationDialect,
    );

    let data: readonly R[];
    try {
      // RecursiveAliases are populated at runtime but erased in mapSelectiveResults' signature
      data = mapSelectiveResults<Aliases, EdgeAliases, R>(
        orderedRows,
        this.#state,
        selectiveFields,
        this.#config.schemaIntrospector,
        this.#selectFn as (context: SelectContext<Aliases, EdgeAliases>) => R,
      );
    } catch (error) {
      if (error instanceof MissingSelectiveFieldError) {
        this.#cachedSelectiveFieldsForPagination = undefined;
        return undefined;
      }
      if (error instanceof UnsupportedPredicateError) {
        this.#cachedSelectiveFieldsForPagination = undefined;
        return undefined;
      }
      throw error;
    }

    try {
      return buildPaginatedResultFromRows(
        data,
        orderedRows,
        hasMore,
        isBackward,
        cursor,
        (row, cursorDirection) =>
          this.#buildCursorFromSelectiveRow(
            row,
            selectiveFields,
            cursorDirection,
          ),
        (positioned) => this.#cursorPosition(positioned),
      );
    } catch (error) {
      if (error instanceof MissingSelectiveFieldError) {
        this.#cachedSelectiveFieldsForPagination = undefined;
        return undefined;
      }
      if (error instanceof UnsupportedPredicateError) {
        this.#cachedSelectiveFieldsForPagination = undefined;
        return undefined;
      }
      throw error;
    }
  }

  #recordOrderByFieldsForPagination(tracker: FieldAccessTracker): boolean {
    for (const spec of this.#paginationOrderBy()) {
      const field = spec.field;

      // System field (e.g., id, kind) — path is ["id"] or ["kind"]
      if (
        field.path.length === 1 &&
        field.path[0] !== "props" &&
        field.jsonPointer === undefined
      ) {
        tracker.record(field.alias, requireDefined(field.path[0]), true);
        continue;
      }

      // Props field — path is ["props"] with a JSON pointer
      if (field.path.length !== 1 || field.path[0] !== "props") {
        return false;
      }

      if (field.jsonPointer === undefined) {
        return false;
      }

      const segments = parseJsonPointer(field.jsonPointer);
      if (segments.length !== 1) {
        return false;
      }

      tracker.record(field.alias, requireDefined(segments[0]), false);
    }

    return true;
  }

  #buildCursorFromSelectiveRow(
    row: Record<string, unknown>,
    selectiveFields: readonly SelectiveField[],
    direction: "f" | "b",
  ): string {
    const contextRow = this.#buildCursorContextFromSelectiveRow(
      row,
      selectiveFields,
    );
    return this.#cursorFromRow(contextRow, row, direction);
  }

  #buildCursorContextFromSelectiveRow(
    row: Record<string, unknown>,
    selectiveFields: readonly SelectiveField[],
  ): Record<string, unknown> {
    const outputNameByAliasField = new Map<string, string>();
    for (const field of selectiveFields) {
      outputNameByAliasField.set(
        `${field.alias}\u0000${field.field}`,
        field.outputName,
      );
    }

    const optionalNodeAliases = new Set<string>();
    for (const traversal of this.#state.traversals) {
      if (traversal.optional) {
        optionalNodeAliases.add(traversal.nodeAlias);
      }
    }

    // Null-prototype: aliases and JSON-pointer segments are caller data, and a
    // "__proto__" key on an ordinary object would WRITE INTO Object.prototype
    // (global pollution) instead of creating an entry. See
    // store/transaction-receipt.ts createCountBucket for the same rule.
    const cursorContext: Record<string, unknown> = Object.create(
      null,
    ) as Record<string, unknown>;

    for (const spec of this.#paginationOrderBy()) {
      const alias = spec.field.alias;
      const jsonPointer = spec.field.jsonPointer;

      // System field order spec (e.g., path=["id"], no jsonPointer)
      if (jsonPointer === undefined) {
        if (spec.field.path.length !== 1) {
          throw new MissingSelectiveFieldError(alias, "orderBy");
        }
        const fieldName = requireDefined(spec.field.path[0]);
        const outputName = outputNameByAliasField.get(
          `${alias}\u0000${fieldName}`,
        );
        if (outputName === undefined) {
          throw new MissingSelectiveFieldError(alias, fieldName);
        }

        // Placed where a selectable node or edge holds the column, the one
        // shape `extractCursorValue` reads for both selections.
        const location = systemColumnSelectedPath(fieldName) ?? [fieldName];
        let container = this.#getOrCreateAliasObject(cursorContext, alias);
        for (const segment of location.slice(0, -1)) {
          const nested = container[segment];
          if (typeof nested === "object" && nested !== null) {
            container = nested as Record<string, unknown>;
          } else {
            const created = Object.create(null) as Record<string, unknown>;
            container[segment] = created;
            container = created;
          }
        }
        container[requireDefined(location.at(-1))] = decodeSelectedValueOfType(
          row[outputName],
          cursorKeyValueType(spec.field),
        );
        continue;
      }

      const segments = parseJsonPointer(jsonPointer);
      if (segments.length === 0) {
        throw new MissingSelectiveFieldError(alias, "orderBy");
      }

      const topField = requireDefined(segments[0]);
      const outputName = outputNameByAliasField.get(
        `${alias}\u0000${topField}`,
      );
      if (outputName === undefined) {
        throw new MissingSelectiveFieldError(alias, topField);
      }

      if (optionalNodeAliases.has(alias)) {
        const idOutputName = outputNameByAliasField.get(`${alias}\u0000id`);
        if (idOutputName === undefined) {
          throw new MissingSelectiveFieldError(alias, "id");
        }
        const idValue = row[idOutputName];
        if (idValue === null || idValue === undefined) {
          continue;
        }
      }

      const aliasObject = this.#getOrCreateAliasObject(cursorContext, alias);

      // Decoded by the position's declared type, the lookup the cursor's
      // validation reads: a node's or an edge's property alike.
      const decoded = decodeSelectedValueOfType(
        row[outputName],
        cursorKeyValueType(spec.field),
      );

      if (segments.length === 1) {
        aliasObject[topField] = decoded;
        continue;
      }

      let current = aliasObject;
      for (let index = 0; index < segments.length - 1; index++) {
        const segment = requireDefined(segments[index]);
        const existing_ = current[segment];
        if (typeof existing_ === "object" && existing_ !== null) {
          current = existing_ as Record<string, unknown>;
        } else {
          const created: Record<string, unknown> = Object.create(
            null,
          ) as Record<string, unknown>;
          current[segment] = created;
          current = created;
        }
      }
      current[requireDefined(segments.at(-1))] = decoded;
    }

    return cursorContext;
  }

  #getOrCreateAliasObject(
    cursorContext: Record<string, unknown>,
    alias: string,
  ): Record<string, unknown> {
    const existing = cursorContext[alias];
    if (typeof existing === "object" && existing !== null) {
      return existing as Record<string, unknown>;
    }
    const created: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    cursorContext[alias] = created;
    return created;
  }

  /**
   * Whether this query's keyset identifies, and is positioned against, the
   * completed MATCH ROW rather than the start node alone: it has a traversal.
   * Pagination refuses a recursive traversal (`refuseRecursivePagination`), so
   * every traversal that reaches here matches one edge per row.
   *
   * The one decision both halves of the keyset read: the tiebreaker
   * ({@link #paginationOrderBy}) and the cursor's placement
   * ({@link #cursorFilters}).
   */
  #keysetIdentifiesMatchRows(): boolean {
    return this.#state.traversals.length > 0;
  }

  /**
   * The ORDER BY used for keyset pagination: the caller's ORDER BY plus a final
   * tiebreaker that identifies the RESULT ROW (`missingRowIdentityOrder`).
   * Without a unique final key, a non-unique sort (e.g. `orderBy("p", "age")`
   * with many equal ages) makes the keyset predicate `age > lastAge` skip every
   * not-yet-returned equal-age row, silently losing data across pages.
   *
   * These are the field keys of the keyset ({@link #keyset}), in its order,
   * for every query: a full-text, vector or hybrid query's selection order
   * (`describeSelectionOrder`) appends the same row identity after the same
   * caller terms. The emitted sort, cursor predicate, cursor encoding, and
   * cursor validation all use this order, including the
   * selective-field-optimized path.
   */
  #paginationOrderBy(): readonly FieldOrderSpec[] {
    const orderBy = this.#state.orderBy.map((order) => ({
      ...order,
      field: requireCursorField(order.field),
    }));
    const tiebreaker = missingRowIdentityOrder(orderBy, {
      startAlias: this.#state.startAlias,
      startKinds: this.#state.startKinds,
      traversals:
        this.#keysetIdentifiesMatchRows() ? this.#state.traversals : [],
    });
    return tiebreaker.length === 0 ? orderBy : [...orderBy, ...tiebreaker];
  }

  /**
   * What this query's cursor is bound to when the query is a full-text,
   * vector or hybrid search (`selectionOrderColumn`): the search it positions
   * and how its dialect carries a relevance key. `undefined` for any other
   * query, whose keyset is its field keys alone.
   */
  #searchCursorBinding(): SearchCursorBinding | undefined {
    if (this.#cachedSearchCursorBinding === undefined) {
      const ast = this.toAst();
      this.#cachedSearchCursorBinding =
        selectionOrderColumn(ast) === undefined ?
          { binding: undefined }
        : {
            binding: {
              fingerprint: searchCursorFingerprint(
                ast,
                this.#config.graphId,
                this.#compileOptions(),
              ),
              textAdmitsNul: getDialect(this.#dialect()).capabilities
                .textAdmitsNul,
              bindRelevanceKey: getDialect(this.#dialect()).relevanceCursorKey
                .bind,
            },
          };
    }
    return this.#cachedSearchCursorBinding.binding;
  }

  /**
   * The keys cursor pagination positions a row by, in order. For a query
   * without a relevance order, {@link #paginationOrderBy}. For a full-text,
   * vector or hybrid query, the order its statement selects in
   * (`describeSelectionOrder`): the relevance keys where its ORDER BY reads
   * them, around the same field keys {@link #paginationOrderBy} lists, so a
   * page boundary falls exactly where `execute()` orders the rows.
   */
  #keyset(): readonly KeysetKey[] {
    const fieldKeys = this.#paginationOrderBy();
    if (this.#searchCursorBinding() === undefined)
      return fieldKeys.map((spec) => ({ kind: "field", spec }));
    return describeSelectionOrder(this.toAst()).map((key) => {
      switch (key.kind) {
        case "relevance": {
          return { kind: "relevance", key: key.key };
        }
        case "field": {
          return {
            kind: "field",
            spec: { ...key.spec, field: requireCursorField(key.spec.field) },
          };
        }
        case "output": {
          throw new CompilerInvariantError(
            "A paginated query's selection order names an aggregate output",
            { phase: "relevance-cursor-key" },
          );
        }
      }
    });
  }

  /**
   * The cursor of one row of a page. `context` holds the row's selected
   * values as {@link extractCursorValue} reads them; `relevanceRow` holds the
   * cursor-key columns a search statement returns (`relevanceCursorKeyColumn`).
   * A query without a search encodes exactly the cursor it always has.
   */
  #cursorFromRow(
    context: Record<string, unknown>,
    relevanceRow: Record<string, unknown>,
    direction: "f" | "b",
  ): string {
    const search = this.#searchCursorBinding() !== undefined;
    // A search statement projects the value a field key's ORDER BY term
    // sorts by where the row does not return it (`carriesFieldCursorKey`).
    // Its field keys are these, in this order (`describeSelectionOrder`).
    const fieldValues = this.#paginationOrderBy().map((spec, index) =>
      search && carriesFieldCursorKey(spec) ?
        relevanceRow[fieldCursorKeyColumn(index)]
      : extractCursorValue(context, spec),
    );
    return this.#cursorFromValues(fieldValues, relevanceRow, direction);
  }

  /** {@link #cursorFromRow} from the field keys' values, in keyset order. */
  #cursorFromValues(
    fieldValues: readonly unknown[],
    relevanceRow: Record<string, unknown>,
    direction: "f" | "b",
  ): string {
    const search = this.#searchCursorBinding();
    const dialect = getDialect(this.#dialect());
    requireCursorFieldKeysCarriedExactly(
      fieldValues,
      this.#paginationOrderBy(),
      dialect.capabilities,
      search === undefined ? undefined : (
        {
          // The exact text a search statement projects of each number key
          // (`carriesFieldCursorKeyExactText`).
          texts: this.#paginationOrderBy().map((spec, index) =>
            carriesFieldCursorKeyExactText(spec) ?
              relevanceRow[fieldCursorKeyExactTextColumn(index)]
            : undefined,
          ),
          carries: dialect.numberCursorKey.carries,
        }
      ),
    );
    if (search === undefined)
      return buildCursorFromValues(
        fieldValues,
        this.#paginationOrderBy(),
        direction,
      );
    const keys = this.#keyset();
    return buildKeysetCursor({
      keys,
      fieldValues,
      relevanceValues: keys
        .filter((key) => key.kind === "relevance")
        .map((_key, index) => relevanceRow[relevanceCursorKeyColumn(index)]),
      direction,
      search,
    });
  }

  /**
   * The refusals of a terminal that pages this query: a search whose rows
   * are groups (a cursor positions match rows, and a group's relevance is an
   * aggregate no row filter can compare), and a query without an order.
   */
  #requirePaginationOrder(surface: "page" | "paginate" | "stream"): void {
    if (
      this.#searchCursorBinding() !== undefined &&
      isAggregatedStatement(this.toAst())
    )
      throw new ConfigurationError(
        `${surface}() cannot page a full-text, vector or hybrid query whose rows are groups (groupByNode()): ` +
          "a cursor positions match rows, and a group's relevance is an aggregate of its members.",
        { code: "GROUPED_SEARCH_PAGINATION_UNSUPPORTED", operation: surface },
        {
          suggestion:
            "Read the groups with execute() and an explicit limit(), or page the search without groupByNode().",
        },
      );
    // A search is ordered by relevance whether or not it has an orderBy().
    if (
      this.#state.orderBy.length > 0 ||
      this.#searchCursorBinding() !== undefined
    )
      return;
    if (surface === "stream")
      throw new ValidationError(
        "Streaming requires ORDER BY. Add .orderBy() before .stream()",
        {
          issues: [
            { path: "orderBy", message: "ORDER BY is required for streaming" },
          ],
        },
        {
          suggestion: `Add .orderBy(alias, field) before .stream() to specify sort order.`,
        },
      );
    throw new ValidationError(
      `Cursor pagination requires ORDER BY. Add .orderBy() before .${surface}()`,
      {
        issues: [
          {
            path: "orderBy",
            message: "ORDER BY is required for cursor pagination",
          },
        ],
      },
      {
        suggestion: `Add .orderBy(alias, field) before .${surface}() to specify sort order.`,
      },
    );
  }

  /**
   * Decodes `cursor` and refuses it unless it positions this keyset; its field
   * values come back in the form their position compares.
   */
  /**
   * The position a cursor of this query holds, as its validation reads it
   * (canonical values): what the non-advance guard compares.
   */
  #cursorPosition(cursor: string): CursorData {
    return requireDefined(this.#decodeCursorFor(cursor));
  }

  #decodeCursorFor(cursor: string | undefined): CursorData | undefined {
    if (cursor === undefined) return undefined;
    return validateKeysetCursor(
      decodeCursor(cursor),
      this.#keyset(),
      this.#searchCursorBinding(),
      getDialect(this.#dialect()).capabilities,
    );
  }

  /**
   * Executes a paginated query using cursor-based keyset pagination.
   *
   * Cursor pagination is efficient for large datasets as it avoids OFFSET.
   * Requires ORDER BY to be specified for deterministic results, except on a
   * full-text, vector or hybrid query, which is ordered by relevance.
   *
   * @param options - Pagination options (first/after for forward, last/before for backward)
   * @throws ValidationError if ORDER BY is not specified
   * @throws ValidationError if cursor columns don't match query ORDER BY columns
   * @throws ValidationError (`SEARCH_CURSOR_MISMATCH`) if the cursor does not
   *   position this search
   */
  async paginate(options: PaginateOptions): Promise<PaginatedResult<R>> {
    this.#refuseCheckedReadSurface("paginate");
    validatePaginationOptions(this.#state, options, "paginate");
    if (this.#hasParameterReferences())
      throw new ConfigurationError(
        "Cursor pagination requires bound values, not param() references.",
        { operation: "paginate" },
      );
    if (!this.#config.backend) {
      throw new Error(
        "Cannot execute query: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }

    this.#requirePaginationOrder("paginate");

    // Determine pagination direction and parameters
    const isBackward =
      options.last !== undefined || options.before !== undefined;
    const limit = options.first ?? options.last ?? DEFAULT_PAGINATION_LIMIT;
    const cursor = options.after ?? options.before;

    // Decode and validate cursor if provided
    const cursorData = this.#decodeCursorFor(cursor);

    // Fetch limit + 1 to detect if there are more pages
    const fetchLimit = limit + 1;

    const direction = isBackward ? "backward" : "forward";
    return this.#runExecution(async (backend) => {
      return await this.#paginateOn(
        backend,
        cursorData,
        direction,
        limit,
        fetchLimit,
        cursor,
        isBackward,
      );
    });
  }

  /** One page of {@link paginate}, run on the execution's admitted target. */
  async #paginateOn(
    backend: StatementBackend,
    cursorData: CursorData | undefined,
    direction: "forward" | "backward",
    limit: number,
    fetchLimit: number,
    cursor: string | undefined,
    isBackward: boolean,
  ): Promise<PaginatedResult<R>> {
    const optimized = await this.#tryOptimizedPaginate(
      backend,
      cursorData,
      direction,
      limit,
      fetchLimit,
      cursor,
      isBackward,
    );
    if (optimized !== undefined) {
      return optimized;
    }

    // Build and execute query with cursor condition
    const rows = await this.#executeWithCursor(
      backend,
      cursorData,
      direction,
      fetchLimit,
    );

    // Detect if there are more items
    const hasMore = rows.length > limit;
    const resultRows = hasMore ? rows.slice(0, limit) : rows;

    // For backward pagination, reverse the results to maintain natural order
    const orderedRows = isBackward ? resultRows.toReversed() : resultRows;

    // Map to typed results
    const data = mapResults<Aliases, EdgeAliases, R, RecursiveAliases>(
      orderedRows,
      this.#state.startAlias,
      this.#state.traversals,
      this.#selectFn,
    );

    // Build paginated result with cursors
    return buildPaginatedResultFromRows(
      data,
      orderedRows,
      hasMore,
      isBackward,
      cursor,
      (row, cursorDirection) =>
        this.#cursorFromRow(
          buildSelectContext<Aliases, EdgeAliases, RecursiveAliases>(
            row,
            this.#state.startAlias,
            this.#state.traversals,
          ),
          row,
          cursorDirection,
        ),
      (positioned) => this.#cursorPosition(positioned),
    );
  }

  /**
   * Builds a cold cursor-page read that can execute independently or as one
   * member of `store.batchOnce()`.
   */
  page(
    options: PaginateOptions,
  ): CompiledOneStatementRead<PaginatedResult<R>> &
    Required<Pick<OneStatementBatchableQuery<PaginatedResult<R>>, "execute">> {
    this.#refuseCheckedReadSurface("page");
    const pageOptions = { ...options };
    validatePaginationOptions(this.#state, pageOptions, "page");
    if (this.#hasParameterReferences())
      throw new ConfigurationError(
        "Cursor pagination requires bound values, not param() references.",
        { operation: "page" },
      );
    if (!this.#config.backend) {
      throw new Error(
        "Cannot build page read: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }
    this.#requirePaginationOrder("page");

    const isBackward =
      pageOptions.last !== undefined || pageOptions.before !== undefined;
    const pageLimit =
      pageOptions.first ?? pageOptions.last ?? DEFAULT_PAGINATION_LIMIT;
    const cursor = pageOptions.after ?? pageOptions.before;
    const paginationOrderBy = this.#paginationOrderBy();
    const cursorData = this.#decodeCursorFor(cursor);
    const direction = isBackward ? "backward" : "forward";
    const search = this.#searchCursorBinding() !== undefined;
    const pagedQuery = new ExecutableQuery(
      this.#config,
      {
        ...this.#state,
        ...this.#cursorFilters(cursorData, direction),
        ...this.#pageOrder(direction),
        limit: pageLimit + 1,
        offset: undefined,
      },
      this.#selectFn,
    );

    return {
      execute: () => this.paginate(pageOptions),
      compileOneStatementBatchItem: () => {
        const batchShape = search ? "cursor-keyed" : "selection-ordered";
        const item = pagedQuery.#compileOneStatementBatchItem(batchShape, true);
        const cursorOutputNames = paginationOrderBy.flatMap((spec, index) => [
          oneStatementBatchOrderColumn(index),
          ...(batchKeyCarriesExactDouble(spec) ?
            [oneStatementBatchExactDoubleColumn(index)]
          : []),
        ]);
        const relevanceOutputNames =
          search ?
            [
              ...this.#keyset()
                .filter((key) => key.kind === "relevance")
                .map((_key, index) => relevanceCursorKeyColumn(index)),
              ...paginationOrderBy.flatMap((spec, index) =>
                carriesFieldCursorKey(spec) ?
                  [fieldCursorKeyColumn(index)]
                : [],
              ),
              ...paginationOrderBy.flatMap((spec, index) =>
                carriesFieldCursorKeyExactText(spec) ?
                  [fieldCursorKeyExactTextColumn(index)]
                : [],
              ),
            ]
          : [];
        const cursorFromRow = (
          row: Record<string, unknown>,
          cursorDirection: "f" | "b",
        ): string =>
          this.#cursorFromValues(
            paginationOrderBy.map((_spec, index) =>
              readOneStatementBatchKey(row, index),
            ),
            row,
            cursorDirection,
          );
        return {
          ...item,
          hiddenOutputNames: [...cursorOutputNames, ...relevanceOutputNames],
          mapRows: (rows: readonly Record<string, unknown>[]) => {
            const hasMore = rows.length > pageLimit;
            const fetchedRows = hasMore ? rows.slice(0, pageLimit) : rows;
            const orderedRows =
              isBackward ? fetchedRows.toReversed() : fetchedRows;
            const data = item.mapRows(orderedRows);
            return buildPaginatedResultFromRows(
              data,
              orderedRows,
              hasMore,
              isBackward,
              cursor,
              (row, cursorDirection) => cursorFromRow(row, cursorDirection),
              (positioned) => this.#cursorPosition(positioned),
            );
          },
        };
      },
    };
  }

  /**
   * Returns an async iterator that streams results in batches.
   *
   * Uses cursor pagination internally for efficient memory usage.
   * Requires ORDER BY to be specified for deterministic results, except on a
   * full-text, vector or hybrid query, which is ordered by relevance.
   *
   * @param options - Stream options (batchSize defaults to 1000)
   * @throws ValidationError if ORDER BY is not specified
   */
  stream(options?: StreamOptions): AsyncIterable<R> {
    this.#refuseCheckedReadSurface("stream");
    refuseRecursivePagination(this.#state, "stream");
    this.#requirePaginationOrder("stream");

    const batchSize = getStreamBatchSize(options);
    return createStreamIterable(batchSize, (paginateOptions) =>
      this.paginate(paginateOptions),
    );
  }

  #refuseCheckedReadSurface(surface: "page" | "paginate" | "stream"): void {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion ===
      undefined
    ) {
      return;
    }
    throw new ConfigurationError(
      `${surface === "stream" ? "Streaming" : "Pagination"} is unavailable inside withCheckedReads().`,
      { operation: `withCheckedReads.${surface}` },
    );
  }

  /**
   * The order one page reads its rows in. Forward: the query's own. Backward:
   * the exact reverse, so the rows before the cursor come nearest first. A
   * query without a search reverses its keyset terms; a search keeps its
   * `orderBy()` and reverses its whole selection order, relevance keys
   * included (`reverseSelectionOrder`).
   */
  #pageOrder(
    direction: "forward" | "backward",
  ): Pick<QueryBuilderState, "orderBy" | "reverseSelectionOrder"> {
    if (this.#searchCursorBinding() === undefined)
      return {
        orderBy: adjustOrderByForDirection(
          this.#paginationOrderBy(),
          direction,
        ),
      };
    return {
      orderBy: this.#state.orderBy,
      ...(direction === "backward" && { reverseSelectionOrder: true as const }),
    };
  }

  /**
   * This query's filters for one page: unchanged for the first page, with the
   * cursor applied for every later one. Spread over the state by `page()` and
   * over the AST by `#executeWithCursor`, so the two page builders place the
   * cursor identically. A search's cursor is a completed-match predicate over
   * its whole keyset (`applyRelevanceCursorFilter`), so every page ranks the
   * candidates `execute()` ranks; any other query's goes through
   * `applyCursorFilters`.
   */
  #cursorFilters(
    cursorData: CursorData | undefined,
    direction: "forward" | "backward",
  ): Readonly<{
    predicates: readonly NodePredicate[];
    resultPredicate?: PredicateExpression;
  }> {
    const search = this.#searchCursorBinding();
    const { predicates, resultPredicate } =
      cursorData === undefined ? this.#state
      : search === undefined ?
        applyCursorFilters(
          {
            startAlias: this.#state.startAlias,
            positionsCompletedMatch: this.#keysetIdentifiesMatchRows(),
            predicates: this.#state.predicates,
            resultPredicate: this.#state.resultPredicate,
          },
          cursorData,
          this.#paginationOrderBy(),
          direction,
        )
      : {
          predicates: this.#state.predicates,
          resultPredicate: applyRelevanceCursorFilter(
            this.#state.resultPredicate,
            keysetPositionValues(cursorData, this.#keyset(), search),
            this.#keyset(),
            direction,
          ),
        };
    return {
      predicates,
      ...(resultPredicate === undefined ? {} : { resultPredicate }),
    };
  }

  /**
   * Executes a query with cursor conditions applied.
   */
  async #executeWithCursor(
    backend: StatementBackend,
    cursorData: CursorData | undefined,
    direction: "forward" | "backward",
    limit: number,
    options?: Readonly<{ selectiveFields?: readonly SelectiveField[] }>,
  ): Promise<readonly Record<string, unknown>[]> {
    const ast = this.toAst();
    const { orderBy, reverseSelectionOrder } = this.#pageOrder(direction);

    // Apply page ORDER BY, cursor filters, and limit to AST (discard offset)
    const { offset: _discarded, orderBy: _replaced, ...astWithoutOffset } = ast;
    const modifiedAst: QueryAst = {
      ...astWithoutOffset,
      ...this.#cursorFilters(cursorData, direction),
      ...(orderBy.length > 0 && { orderBy }),
      ...(reverseSelectionOrder === true && { reverseSelectionOrder }),
      limit,
      ...(options?.selectiveFields !== undefined && {
        selectiveFields: options.selectiveFields,
      }),
    };

    // A page is a new AST per cursor, so only a template its shape shares can
    // save the compile. The shapes that share one hold no search, and paging
    // and result-column shape concern nothing else.
    const { executeRaw } = backend;
    const template =
      executeRaw === undefined ? undefined : (
        resolveSharedTemplate(rowsStatement(this.#config, modifiedAst))
      );
    if (template !== undefined && executeRaw !== undefined) {
      const rows = await executeRaw<Record<string, unknown>>(
        template.sql,
        fillStatementTemplate(template, this.#dialect()),
      );
      return transformPathColumns(rows, this.#state, this.#dialect());
    }

    const compiled = compileNameCheckedQuery(
      modifiedAst,
      this.#config.graphId,
      this.#compileOptions(),
      "decoded",
      this.#searchCursorBinding() === undefined ? "executed" : "cursor-keyed",
      this.#pagedStatement(),
    );
    const rawRows = await backend.execute<Record<string, unknown>>(compiled);
    const dialect = this.#config.dialect ?? "sqlite";
    return transformPathColumns(rawRows, this.#state, dialect);
  }
}
