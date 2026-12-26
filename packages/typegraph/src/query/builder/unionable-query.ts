import { backendDerivationRoot } from "../../backend/derive-backend";
/**
 * UnionableQuery - A query formed by combining multiple queries with set operations.
 */
import {
  type GraphBackend,
  type TransactionBackend,
} from "../../backend/types";
import { type GraphDef } from "../../core/define-graph";
import { ConfigurationError } from "../../errors";
import { runTargetRead } from "../../store/call-runner";
import {
  enterTargetOperation,
  type StatementBackend,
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
  fillStatementTemplate,
  resolveSharedTemplate,
  resolveStatementTemplate,
  type StatementTemplate,
} from "./statement-template";
import {
  type AliasMap,
  type EdgeAliasMap,
  type QueryBuilderConfig,
  type SelectContext,
} from "./types";
import { validateQueryRange } from "./validation";

function executeOnBackend<T>(
  backend: StatementBackend,
  recordedAsOf: string | undefined,
  promise: Promise<T>,
  surface: string,
): Promise<T> {
  if (recordedAsOf === undefined) return promise;
  return withRecordedRelationsPrecondition(promise, {
    dialect: backend.dialect,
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
  #template: StatementTemplate | typeof NOT_COMPUTED | undefined = NOT_COMPUTED;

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
    if (!this.#config.backend?.compileSql) {
      throw new Error(
        "Cannot convert to SQL: no backend configured or backend does not support compileSql. " +
          "Use store.query() to get a backend-aware query builder.",
      );
    }
    return this.#config.backend.compileSql(this.compile());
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
    const ast = this.toAst();
    if (composableQueryHasParameterReferences(ast)) return;
    // A shared template exists only for a statement that passed this check.
    if (resolveSharedTemplate(this.#statement(ast)) !== undefined) return;
    this.compile();
  }

  /**
   * The template for this set operation, shared with every one of its shape
   * where it can be, or `undefined` when no fast path applies. Resolved once
   * per instance; every operand's read instant is the shared placeholder,
   * filled fresh per execution by {@link fillStatementTemplate}.
   */
  #resolveTemplate(ast: SetOperation): StatementTemplate | undefined {
    if (this.#template !== NOT_COMPUTED) return this.#template;
    this.#template = resolveStatementTemplate(this.#statement(ast));
    return this.#template;
  }

  #statement(ast: SetOperation) {
    return {
      config: this.#config,
      query: ast,
      statement: "set-operation",
      compile: (query: SetOperation, options: CompileQueryOptions) =>
        compileSetOperation(query, this.#config.graphId, options),
    };
  }

  /**
   * Fetches raw rows for the set operation: cached template + `executeRaw`
   * when available, else a fresh literal compile via `backend.execute`.
   */
  async #fetchRows(
    backend: StatementBackend,
    ast: SetOperation,
    surface: string,
  ): Promise<readonly Record<string, unknown>[]> {
    const executeRaw = backend.executeRaw;
    const template =
      executeRaw === undefined ? undefined : this.#resolveTemplate(ast);
    return executeOnBackend(
      backend,
      recordedAsOfForComposableQuery(ast),
      template !== undefined && executeRaw !== undefined ?
        executeRaw<Record<string, unknown>>(
          template.sql,
          fillStatementTemplate(template, this.#config.dialect ?? "sqlite"),
        )
      : backend.execute<Record<string, unknown>>(
          compileSetOperation(
            ast,
            this.#config.graphId,
            this.#compileOptions(),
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
      async (target) => {
        return this.#mapRows(
          await this.#fetchRows(target, ast, "recorded-query"),
        );
      },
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

    return runTargetRead(enterTargetOperation(backend), async (target) =>
      this.#mapRows(await this.#fetchRows(target, ast, "recorded-batch-query")),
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
