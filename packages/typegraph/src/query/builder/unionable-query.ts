import { backendDerivationRoot } from "../../backend/derive-backend";
import {
  type BackendFactsSource,
  dispatch,
  hasStatement,
  operationFacts,
  type StatementSource,
} from "../../backend/statements";
/**
 * UnionableQuery - A query formed by combining multiple queries with set operations.
 */
import {
  type GraphBackend,
  type TransactionBackend,
} from "../../backend/types";
import { type GraphDef } from "../../core/define-graph";
import { ConfigurationError } from "../../errors";
import {
  enterTargetOperation,
  runTargetRead,
  type StoreTransactionBackend,
} from "../../store/operation-scope";
import { requireDefined } from "../../utils/presence";
import { withRecordedRelationsPrecondition } from "../../utils/sql-errors";
import {
  type ComposableQuery,
  type QueryAst,
  type SetOperation,
  type SetOperationType,
  type Traversal,
} from "../ast";
import {
  type CompileQueryOptions,
  compileSetOperation,
} from "../compiler/index";
import { mapResults } from "../execution";
import { type CompiledSelectSql } from "../sql-intent";
import { buildCompileOptions } from "./compile-options";
import { getQueryBuilderInternalContext } from "./internal-context";
import { assertCompatibleSetOperationProvenance } from "./one-statement-provenance";
import { composableQueryHasParameterReferences } from "./prepared-query";
import { runQueryExecution } from "./query-operation";
import {
  buildReadInstantTemplate,
  type CompiledTemplate,
  composableNeedsCurrentReadInstant,
  executeTemplate,
  fillTemplateParams,
} from "./read-instant-template";
import {
  type AliasMap,
  type EdgeAliasMap,
  type QueryBuilderConfig,
  type SelectContext,
} from "./types";
import { validateQueryRange } from "./validation";

function executeOnBackend<T>(
  source: BackendFactsSource,
  recordedAsOf: string | undefined,
  promise: Promise<T>,
  surface: string,
): Promise<T> {
  if (recordedAsOf === undefined) return promise;
  return withRecordedRelationsPrecondition(promise, {
    dialect: operationFacts(source).dialect,
    surface,
  });
}

function recordedAsOfForComposableQuery(
  query: ComposableQuery,
): string | undefined {
  if ("__type" in query) {
    return (
      recordedAsOfForComposableQuery(query.left) ??
      recordedAsOfForComposableQuery(query.right)
    );
  }
  return query.recordedAsOf;
}

// Forward declaration for ExecutableQuery to avoid circular imports
// G and R are used for type compatibility with ExecutableQuery but not accessed in the interface body
export interface ExecutableQueryLike<
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Used for type compatibility
  G extends GraphDef,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Used for type compatibility
  R,
> {
  toAst(): QueryAst;
  /** @internal Set-operation provenance validation. */
  oneStatementBatchProvenance(): Readonly<{
    graphId: string;
    executionTarget: object | undefined;
  }>;
}

/**
 * Internal state for unionable query.
 */
export type UnionableQueryState = Readonly<{
  left: ComposableQuery;
  operator: SetOperationType;
  right: ComposableQuery;
  limit?: number;
  offset?: number;
  // For result transformation
  startAlias?: string;
  traversals?: readonly Traversal[];
  selectFn?: (context: SelectContext<AliasMap, EdgeAliasMap>) => unknown;
}>;

/**
 * A query formed by combining multiple queries with set operations.
 * Supports chaining: q1.union(q2).intersect(q3)
 */
/** Sentinel distinguishing "template not yet built" from a built `undefined`. */
const NOT_COMPUTED = Symbol("NOT_COMPUTED");

export class UnionableQuery<G extends GraphDef, R> {
  readonly #config: QueryBuilderConfig;
  readonly #state: UnionableQueryState;
  // Per-instance compiled placeholder template, reused across
  // execute()/executeOn() calls; the read instant is filled fresh per call.
  // NOT_COMPUTED = not yet built; undefined = no fast path.
  #template: CompiledTemplate | typeof NOT_COMPUTED | undefined = NOT_COMPUTED;

  constructor(config: QueryBuilderConfig, state: UnionableQueryState) {
    this.#config = config;
    this.#state = state;
  }

  /**
   * Combines with another query using UNION.
   */
  union(other: ExecutableQueryLike<G, R>): UnionableQuery<G, R> {
    this.#assertCompatibleOperand(other);
    return new UnionableQuery(this.#config, {
      left: this.toAst(),
      operator: "union",
      right: other.toAst(),
      // Preserve result transformation info (only include defined properties)
      ...(this.#state.startAlias !== undefined && {
        startAlias: this.#state.startAlias,
      }),
      ...(this.#state.traversals !== undefined && {
        traversals: this.#state.traversals,
      }),
      ...(this.#state.selectFn !== undefined && {
        selectFn: this.#state.selectFn,
      }),
    });
  }

  /**
   * Combines with another query using UNION ALL.
   */
  unionAll(other: ExecutableQueryLike<G, R>): UnionableQuery<G, R> {
    this.#assertCompatibleOperand(other);
    return new UnionableQuery(this.#config, {
      left: this.toAst(),
      operator: "unionAll",
      right: other.toAst(),
      // Preserve result transformation info (only include defined properties)
      ...(this.#state.startAlias !== undefined && {
        startAlias: this.#state.startAlias,
      }),
      ...(this.#state.traversals !== undefined && {
        traversals: this.#state.traversals,
      }),
      ...(this.#state.selectFn !== undefined && {
        selectFn: this.#state.selectFn,
      }),
    });
  }

  /**
   * Combines with another query using INTERSECT.
   */
  intersect(other: ExecutableQueryLike<G, R>): UnionableQuery<G, R> {
    this.#assertCompatibleOperand(other);
    return new UnionableQuery(this.#config, {
      left: this.toAst(),
      operator: "intersect",
      right: other.toAst(),
      // Preserve result transformation info (only include defined properties)
      ...(this.#state.startAlias !== undefined && {
        startAlias: this.#state.startAlias,
      }),
      ...(this.#state.traversals !== undefined && {
        traversals: this.#state.traversals,
      }),
      ...(this.#state.selectFn !== undefined && {
        selectFn: this.#state.selectFn,
      }),
    });
  }

  /**
   * Combines with another query using EXCEPT.
   */
  except(other: ExecutableQueryLike<G, R>): UnionableQuery<G, R> {
    this.#assertCompatibleOperand(other);
    return new UnionableQuery(this.#config, {
      left: this.toAst(),
      operator: "except",
      right: other.toAst(),
      // Preserve result transformation info (only include defined properties)
      ...(this.#state.startAlias !== undefined && {
        startAlias: this.#state.startAlias,
      }),
      ...(this.#state.traversals !== undefined && {
        traversals: this.#state.traversals,
      }),
      ...(this.#state.selectFn !== undefined && {
        selectFn: this.#state.selectFn,
      }),
    });
  }

  /**
   * Limits the number of results from the combined query.
   */
  limit(n: number): UnionableQuery<G, R> {
    validateQueryRange(n, "limit");
    return new UnionableQuery(this.#config, { ...this.#state, limit: n });
  }

  /**
   * Offsets the results from the combined query.
   */
  offset(n: number): UnionableQuery<G, R> {
    validateQueryRange(n, "offset");
    return new UnionableQuery(this.#config, { ...this.#state, offset: n });
  }

  /**
   * Builds the set operation AST.
   */
  toAst(): SetOperation {
    return {
      __type: "set_operation",
      operator: this.#state.operator,
      left: this.#state.left,
      right: this.#state.right,
      ...(this.#state.limit !== undefined && { limit: this.#state.limit }),
      ...(this.#state.offset !== undefined && { offset: this.#state.offset }),
    };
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

  #assertCompatibleOperand(other: ExecutableQueryLike<G, R>): void {
    const own = this.oneStatementBatchProvenance();
    const candidate = other.oneStatementBatchProvenance();
    assertCompatibleSetOperationProvenance(own, candidate);
  }

  /**
   * Compiles the query and returns the SQL text and parameters.
   *
   * Requires a backend to be configured (the backend determines the SQL dialect).
   * Use this for debugging, logging, or running the query with a custom executor.
   */
  toSQL(): Readonly<{ sql: string; params: readonly unknown[] }> {
    const compileSql =
      this.#config.backend === undefined ?
        undefined
      : operationFacts(this.#config.backend).compileSql;
    if (!compileSql) {
      throw new Error(
        "Cannot convert to SQL: no backend configured or backend does not support compileSql. " +
          "Use store.query() to get a backend-aware query builder.",
      );
    }
    return compileSql(this.compile());
  }

  /**
   * Compiles the set operation to SQL.
   */
  compile(): CompiledSelectSql {
    // Emits a directly-runnable statement with the read instant as a literal;
    // this is not the reusable placeholder template execute() caches (see
    // #resolveTemplate).
    return compileSetOperation(
      this.toAst(),
      this.#config.graphId,
      this.#compileOptions(),
    );
  }

  #compileOptions(): CompileQueryOptions {
    return buildCompileOptions(this.#config);
  }

  /**
   * @internal Refuses, before any statement is sent, a set operation whose
   * operands have colliding generated SQL names: it compiles the one statement
   * `executeOn()` sends. `store.batch()` runs it for every item before its
   * first statement.
   */
  checkSqlNamesBeforeExecution?(): void {
    if (composableQueryHasParameterReferences(this.toAst())) return;
    this.compile();
  }

  /**
   * The cached placeholder template for this set operation, or `undefined`
   * when no fast path applies. Built once per instance; every operand's read
   * instant is the shared placeholder, filled fresh per execution by
   * {@link fillTemplateParams}.
   */
  #resolveTemplate(ast: SetOperation): CompiledTemplate | undefined {
    if (this.#template !== NOT_COMPUTED) return this.#template;
    const compileSql =
      this.#config.backend === undefined ?
        undefined
      : operationFacts(this.#config.backend).compileSql;
    this.#template = buildReadInstantTemplate({
      compile: () =>
        compileSetOperation(ast, this.#config.graphId, {
          ...this.#compileOptions(),
          readInstant: "placeholder",
        }),
      backend: compileSql === undefined ? undefined : { compileSql },
      needsReadInstant: composableNeedsCurrentReadInstant(ast),
    });
    return this.#template;
  }

  /**
   * Fetches raw rows for the set operation: cached template + `executeRaw`
   * when available, else a fresh literal compile via `backend.execute`.
   */
  async #fetchRows(
    source: StatementSource,
    ast: SetOperation,
    surface: string,
  ): Promise<readonly Record<string, unknown>[]> {
    const template =
      hasStatement(source, "executeRaw") ?
        this.#resolveTemplate(ast)
      : undefined;
    return executeOnBackend(
      source,
      recordedAsOfForComposableQuery(ast),
      template === undefined ?
        dispatch<Record<string, unknown>>(
          source,
          "execute",
          compileSetOperation(
            ast,
            this.#config.graphId,
            this.#compileOptions(),
          ),
        )
      : executeTemplate(
          <Row>(sqlText: string, templateParams: readonly unknown[]) =>
            dispatch<Row>(source, "executeRaw", sqlText, templateParams),
          template,
          fillTemplateParams(
            template.params,
            {},
            this.#config.dialect ?? "sqlite",
          ),
        ),
      surface,
    );
  }

  /** Applies the select-function transformation, if one is attached. */
  #mapRows(rows: readonly Record<string, unknown>[]): readonly R[] {
    if (this.#state.selectFn && this.#state.startAlias) {
      return mapResults(
        rows,
        this.#state.startAlias,
        this.#state.traversals ?? [],
        this.#state.selectFn,
      ) as readonly R[];
    }
    return rows as readonly R[];
  }

  /**
   * Executes the combined query.
   */
  async execute(): Promise<readonly R[]> {
    this.#refuseCheckedScope();
    if (!this.#config.backend) {
      throw new Error(
        "Cannot execute query: no backend configured. " +
          "Use store.query() or pass a backend to createQueryBuilder().",
      );
    }
    const backend = this.#config.backend;

    const ast = this.toAst();
    if (composableQueryHasParameterReferences(ast)) {
      throw new Error(
        "Combined queries do not support param() references; bind concrete values before combining queries.",
      );
    }

    return runQueryExecution(
      this.#config,
      async (source) =>
        this.#mapRows(await this.#fetchRows(source, ast, "recorded-query")),
      backend,
    );
  }

  /**
   * Executes the combined query against a provided backend.
   *
   * Used by `store.batch()` to run several queries in sequence against one
   * target — a transaction on backends that have them, the backend itself
   * otherwise. A set operation compiles to one statement; whether that target
   * is a shared connection is the adapter's business, not a function of
   * transaction support.
   */
  executeOn(backend: GraphBackend | TransactionBackend): Promise<readonly R[]>;
  async executeOn(
    backend: GraphBackend | StoreTransactionBackend,
  ): Promise<readonly R[]> {
    this.#refuseCheckedScope();
    const ast = this.toAst();
    if (composableQueryHasParameterReferences(ast)) {
      throw new Error(
        "Combined queries do not support param() references; bind concrete values before combining queries.",
      );
    }

    return runTargetRead(
      enterTargetOperation(backend, "adopted"),
      async (target) =>
        this.#mapRows(
          await this.#fetchRows(target, ast, "recorded-batch-query"),
        ),
    );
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
    this.#refuseCheckedScope();
    const ast = this.toAst();
    if (composableQueryHasParameterReferences(ast)) {
      throw new Error(
        "Query contains param() references. Bind prepared queries before batching.",
      );
    }
    return {
      query: compileSetOperation(
        ast,
        this.#config.graphId,
        this.#compileOptions(),
      ),
      provenance: {
        graphId: this.#config.graphId,
        executionTarget: backendDerivationRoot(
          requireDefined(this.#config.backend),
        ),
      },
      outputNames: projectionOutputNames(ast),
      orderBy: [],
      mapRows: (rows) => this.#mapRows(rows),
    };
  }

  #refuseCheckedScope(): void {
    if (
      getQueryBuilderInternalContext(this.#config).expectedSchemaVersion ===
      undefined
    ) {
      return;
    }
    throw new ConfigurationError(
      "Set operations are unavailable inside withCheckedReads().",
      { operation: "withCheckedReads.setOperation" },
    );
  }
}

function projectionOutputNames(query: ComposableQuery): readonly string[] {
  if ("__type" in query) return projectionOutputNames(query.left);
  return query.projection.fields.map((field) => field.outputName);
}
