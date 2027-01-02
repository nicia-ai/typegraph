import {
  settingScopeOfTransaction,
  withTransactionLocalSettings,
} from "../../backend/transaction-local-settings";
import {
  INTERNAL_TEMPORARY_WRITES,
  type InternalTransactionOptions,
} from "../../backend/types";
import {
  CompilerInvariantError,
  ConfigurationError,
  GraphAlgorithmConvergenceError,
  UnsupportedBackendCapabilityError,
} from "../../errors";
import type { TraversalExpansion } from "../../query/ast";
import type { DefaultAliasExpansionAxis } from "../../query/builder/alias-expansion";
import { compileKindFilter } from "../../query/compiler/predicate-utils";
import {
  compileTemporalFilter,
  currentReadInstant,
} from "../../query/compiler/temporal";
import { type DialectAdapter } from "../../query/dialect/types";
import { jsonPointer } from "../../query/json-pointer";
import {
  countSqlParameters,
  sql,
  type SqlFragment,
} from "../../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledRowsSql,
  asCompiledTemporaryStatementSql,
} from "../../query/sql-intent";
import { compareCodePoints, compareStrings } from "../../utils/compare";
import { generateId } from "../../utils/id";
import { isPresent } from "../../utils/presence";
import {
  type PostgresReadWriteRefusedSqlState,
  postgresReadWriteRefusedSqlState,
  type PostgresTemporaryTableUnavailableSqlState,
  postgresTemporaryTableUnavailableSqlState,
} from "../../utils/sql-errors";
import { bindsTextUnchanged } from "../../utils/well-formed-text";
import { runCall } from "../call-runner";
import {
  enterOperation,
  openRootTransaction,
  type OperationBackend,
  type StatementBackend,
} from "../operation-scope";
import type {
  AlgorithmContext,
  InternalTraversalOptions,
  ResolvedNodeEndpoint,
} from "./context";
import {
  compileEndpointFilter,
  resolveReadSchema,
  resolveTemporalOptions,
} from "./context";
import {
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
  resolveSemanticNodeKinds,
  type SemanticEdgeMember,
} from "./semantic";
import type { PathNode, TraversalDirection } from "./types";

type WorkingTableIdentifier = ReturnType<typeof sql.identifier>;
type CapturedFailure = Readonly<{ error: unknown }>;

/**
 * One bind-budget-sized slice of oriented physical edge kinds:
 * `forwardEdgeKinds` traverse physically `from -> to`, while
 * `reverseEdgeKinds` traverse physically `to -> from`.
 */
export type OrientedEdgeChunk = Readonly<{
  forwardEdgeKinds: readonly string[];
  reverseEdgeKinds: readonly string[];
}>;

export type IterativeGraphOperation = Readonly<{
  backend: StatementBackend;
  ctx: AlgorithmContext;
  edgeKindChunks: readonly (readonly string[])[];
  semanticEdgeMembers: readonly SemanticEdgeMember[];
  expand: TraversalExpansion;
  expansion: DefaultAliasExpansionAxis;
  resolveIdentity: boolean;
  maxEdgeKindsPerQuery: number;
  direction: TraversalDirection;
  maxWorkingSetSize: number;
  nodeTemporalFilter: ReturnType<typeof compileTemporalFilter>;
  sourceNodeTemporalFilter: ReturnType<typeof compileTemporalFilter>;
  targetNodeTemporalFilter: ReturnType<typeof compileTemporalFilter>;
  edgeTemporalFilter: ReturnType<typeof compileTemporalFilter>;
  schema: ReturnType<typeof resolveReadSchema>;
  /**
   * Validated caller-requested transaction-scoped memory override for
   * working-table rounds; `undefined` inherits the engine's configuration.
   */
  workingMemory: string | undefined;
  /**
   * Per-edge traversal weight over the expansion's edge alias `e`, compiled
   * from the caller's `weightProperty`/`defaultWeight`. When set, every edge
   * expansion carries it as a `weight` column; `undefined` for unweighted
   * operations.
   */
  weightExpression: SqlFragment | undefined;
}>;

export type NodeIdentityKey = string & {
  readonly __nodeIdentityKey: unique symbol;
};

export type NodeExpansion = Readonly<{
  source: PathNode;
  target: PathNode;
  /** Edge weight; present exactly when the operation is weighted. */
  weight?: number;
}>;

type TemporaryStatementBackend = OperationBackend &
  Readonly<{
    executeTemporaryStatement: NonNullable<
      OperationBackend["executeTemporaryStatement"]
    >;
  }>;

export type IterativeGraphRunContext = Readonly<{
  operation: IterativeGraphOperation;
  backend: TemporaryStatementBackend;
  workingTable: WorkingTableIdentifier;
  graphId: string;
  runId: string;
  executeTemporary: (query: SqlFragment) => Promise<void>;
}>;

export type IterativeGraphState = Readonly<{
  workingTableSize: number;
}>;

export function frontierIndexIdentifier(
  context: IterativeGraphRunContext,
): SqlFragment {
  return sql.identifier(
    `typegraph_iterative_${context.runId.replaceAll("-", "_")}_frontier`,
  );
}

type WorkingTableCountRow = Readonly<{ count: number | string }>;

type WorkingTableNodeSeedColumn = Readonly<{
  name: string;
  value: SqlFragment;
}>;

/** Counts this run's working-table rows; drivers may deliver bigint text. */
export async function countWorkingTableRows(
  context: IterativeGraphRunContext,
): Promise<number> {
  const rows = await context.backend.execute<WorkingTableCountRow>(
    asCompiledReadRowsSql(sql`
      SELECT COUNT(*) AS count
      FROM ${context.workingTable}
      WHERE graph_id = ${context.graphId} AND run_id = ${context.runId}
    `),
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Populates an iterative working table from the visible induced subgraph.
 * Explicit node-kind scopes are deterministic and split against the exact
 * statement budget; an omitted scope keeps the single full-graph statement.
 */
export async function seedWorkingTableFromNodes(
  context: IterativeGraphRunContext,
  nodeKinds: readonly string[] | undefined,
  seedColumns: readonly WorkingTableNodeSeedColumn[],
): Promise<void> {
  const resolvedNodeKinds = resolveSemanticNodeKinds(
    context.operation.ctx,
    nodeKinds,
    context.operation.expansion,
  );
  if (resolvedNodeKinds?.length === 0) return;
  const additionalColumns =
    seedColumns.length === 0 ?
      sql.empty()
    : sql`, ${sql.join(
        seedColumns.map((column) => sql.identifier(column.name)),
        sql`, `,
      )}`;
  const additionalValues =
    seedColumns.length === 0 ?
      sql.empty()
    : sql`, ${sql.join(
        seedColumns.map((column) => column.value),
        sql`, `,
      )}`;
  const kindColumn =
    context.operation.resolveIdentity ?
      sql.raw("n_src.kind")
    : sql.raw("n.kind");
  const compileSeedStatement = (nodeKindFilter: SqlFragment): SqlFragment => {
    if (context.operation.resolveIdentity) {
      return sql`
        INSERT INTO ${context.workingTable}
          (graph_id, run_id, node_id, node_kind${additionalColumns})
        SELECT ${context.graphId}, ${context.runId}, n.id, n.kind${additionalValues}
        FROM (
          SELECT DISTINCT
            COALESCE(c.class_id, n_src.id) AS id,
            COALESCE(c.class_kind, n_src.kind) AS kind
          FROM ${context.operation.schema.nodesTable} n_src
          LEFT JOIN ${context.operation.schema.identityClosureTable} c
            ON c.graph_id = ${context.graphId}
            AND c.member_kind = n_src.kind
            AND c.member_id = n_src.id
          WHERE n_src.graph_id = ${context.graphId}
            AND ${nodeKindFilter}
            AND ${context.operation.sourceNodeTemporalFilter}
        ) n
        WHERE TRUE
        ON CONFLICT (graph_id, run_id, node_kind, node_id) DO NOTHING
      `;
    }
    return sql`
      INSERT INTO ${context.workingTable}
        (graph_id, run_id, node_id, node_kind${additionalColumns})
      SELECT ${context.graphId}, ${context.runId}, n.id, n.kind${additionalValues}
      FROM ${context.operation.schema.nodesTable} n
      WHERE n.graph_id = ${context.graphId}
        AND ${nodeKindFilter}
        AND ${context.operation.nodeTemporalFilter}
    `;
  };

  const fixedStatement = compileSeedStatement(sql`TRUE`);
  const parameterLimit =
    context.operation.backend.capabilities.maxBindParameters ??
    DEFAULT_MAX_BIND_PARAMETERS;
  const fixedParameterCount = countSqlParameters(fixedStatement);
  // The full-graph seed carries no kind binds and only has to fit; a scoped
  // seed also needs room for at least one kind bind before it can be chunked.
  const kindBindBudget = parameterLimit - fixedParameterCount;
  if (kindBindBudget < (resolvedNodeKinds === undefined ? 0 : 1)) {
    throw new ConfigurationError(
      "An iterative graph operation cannot fit its node-kind initialization within the backend bind-parameter limit.",
      { fixedParameterCount, parameterLimit },
    );
  }

  if (resolvedNodeKinds === undefined) {
    await context.executeTemporary(fixedStatement);
    return;
  }

  for (const kindChunk of chunkValues(resolvedNodeKinds, kindBindBudget)) {
    await context.executeTemporary(
      compileSeedStatement(compileKindFilter(kindColumn, kindChunk)),
    );
  }
}

/**
 * How a plan builds its initial state. A plan whose initialization joins
 * against the freshly populated working table splits it in two: `populate`
 * fills the table and returns its row count, the runner then refreshes the
 * table's statistics, and only then does `initialize` run the joining
 * statements (PageRank's out-weights, label propagation's neighbor
 * materialization). Without that boundary PostgreSQL plans those joins
 * against its one-row guess for an un-analyzed temporary table. A plan whose
 * initialization never joins the working table populates inside
 * `initialize` and leaves the first refresh to the runner's post-initialize
 * step.
 */
type IterativeGraphInitialization<State extends IterativeGraphState> =
  | Readonly<{
      populate: (context: IterativeGraphRunContext) => Promise<number>;
      initialize: (
        context: IterativeGraphRunContext,
        populatedRowCount: number,
      ) => Promise<State>;
    }>
  | Readonly<{
      populate?: undefined;
      initialize: (context: IterativeGraphRunContext) => Promise<State>;
    }>;

export type IterativeGraphPlan<
  State extends IterativeGraphState,
  Result,
> = IterativeGraphInitialization<State> &
  Readonly<{
    algorithm: string;
    maxIterations: number;
    createWorkingTable: (context: IterativeGraphRunContext) => SqlFragment;
    runRound: (
      context: IterativeGraphRunContext,
      state: State,
      iteration: number,
    ) => Promise<State>;
    hasConverged: (state: State) => boolean;
    extractResult: (
      context: IterativeGraphRunContext,
      state: State,
    ) => Promise<Result>;
    /** Drops any plan-owned temporary relations before the working table. */
    cleanup?: (context: IterativeGraphRunContext) => Promise<void>;
  }>;

type ExpansionRow = Readonly<{
  source_id: string;
  source_kind: string;
  target_id: string;
  target_kind: string;
  /** Present when the operation is weighted; drivers may deliver text. */
  weight?: number | string | null;
}>;

type VisibleNodeRow = Readonly<{
  id: string;
  kind: string;
}>;

export const DEFAULT_MAX_BIND_PARAMETERS = 999;
const RESERVED_TEMPORAL_BIND_PARAMETERS_PER_BRANCH = 12;
/**
 * The most UTF-8 bytes of JSON one packed working set may bind. Far below the
 * 2,000,000 bytes Cloudflare D1 allows a string, and small enough (thousands
 * of nodes) that one statement's rows stay a modest result.
 */
export const PACKED_WORKING_SET_MAX_BYTES = 256 * 1024;
const PACKED_TEXT_ENCODER = new TextEncoder();
/** Headroom for the weight expression's path and default-weight binds. */
const RESERVED_WEIGHT_BIND_PARAMETERS_PER_BRANCH = 4;
/**
 * PostgreSQL initially estimates an un-analyzed temporary relation at one row.
 * Even a few dozen rows can distort join ordering on a dense edge expansion,
 * while ANALYZE remains a low-single-digit-millisecond operation at this size.
 * Keep the trigger below the 31-person smoke graph that exposed this cliff.
 */
export const WORKING_TABLE_ANALYZE_MINIMUM_ROWS = 16;
/** Caps statistics drift for growing BFS-style working tables at under 4x. */
export const WORKING_TABLE_ANALYZE_GROWTH_FACTOR = 4;

/**
 * Accepts only a plain integer with a binary unit suffix. The value reaches
 * the engine as a bound parameter, but a strict shape keeps the option from
 * ever smuggling arbitrary text into a settings statement and rejects
 * ambiguous inputs (fractions, spaces, unknown units) up front.
 */
const ITERATIVE_WORKING_MEMORY_PATTERN = /^(\d+)(kB|MB|GB)$/;

const WORKING_MEMORY_KILOBYTES_PER_UNIT: Readonly<Record<string, number>> = {
  kB: 1,
  MB: 1024,
  GB: 1024 * 1024,
};

/**
 * PostgreSQL's accepted `work_mem` range (in kB, its base unit). Values
 * outside it fail `set_config` mid-transaction with a raw engine error on
 * PostgreSQL while SQLite would silently accept them — so both backends
 * reject them up front with the same typed error instead.
 */
const MIN_WORKING_MEMORY_KILOBYTES = 64;
const MAX_WORKING_MEMORY_KILOBYTES = 2_147_483_647;

/**
 * Validates an explicitly requested working-memory override. `undefined`
 * means the caller did not opt in: the operation inherits the engine's
 * configured setting and emits no override — `work_mem` is a threshold each
 * sort/hash operator (and each parallel worker) may allocate up to, not a
 * per-operation budget, so silently raising it for every algorithm call
 * could multiply memory use far past what a DBA provisioned.
 */
function resolveWorkingMemory(
  workingMemory: string | undefined,
): string | undefined {
  if (workingMemory === undefined) return undefined;
  const match = ITERATIVE_WORKING_MEMORY_PATTERN.exec(workingMemory);
  if (match === null) {
    throw new ConfigurationError(
      `Iterative graph operation workingMemory must be digits followed by kB, MB, or GB (for example "64MB"), got ${JSON.stringify(workingMemory)}.`,
      { workingMemory },
    );
  }
  const kilobytes =
    Number(match[1]) * (WORKING_MEMORY_KILOBYTES_PER_UNIT[match[2] ?? ""] ?? 0);
  if (
    kilobytes < MIN_WORKING_MEMORY_KILOBYTES ||
    kilobytes > MAX_WORKING_MEMORY_KILOBYTES
  ) {
    throw new ConfigurationError(
      `Iterative graph operation workingMemory must be between ${MIN_WORKING_MEMORY_KILOBYTES}kB and ${MAX_WORKING_MEMORY_KILOBYTES}kB, got ${JSON.stringify(workingMemory)}.`,
      { workingMemory, kilobytes },
    );
  }
  return workingMemory;
}

/**
 * Opens the shared execution scope for iterative graph algorithms. The host
 * controls rounds and convergence; this scope supplies a snapshot-consistent,
 * bind-limit-aware SQL working relation for each round.
 *
 * The working relation is emitted inline, as `VALUES` rows or, when they do not
 * fit one statement's bind parameters, as packed JSON parameters
 * ({@link compileWorkingSetRelations}), rather than as a connection-local
 * temporary table. That keeps the primitive portable to
 * backends such as D1 that cannot promise one pinned connection. Transactional
 * backends still run all rounds in one read-only snapshot.
 */
export async function withInlineIterativeGraphOperation<T>(
  ctx: AlgorithmContext,
  options: InternalTraversalOptions,
  run: (operation: IterativeGraphOperation) => Promise<T>,
): Promise<T> {
  if (ctx.backend.capabilities.execution.interactiveTransactions) {
    return openRootTransaction(
      ctx.backend,
      async (session) =>
        run(createOperation(ctx, options, enterOperation(session).backend)),
      {
        isolationLevel: "repeatable_read",
        accessMode: "read_only",
      },
    );
  }
  return run(createOperation(ctx, options, ctx.backend));
}

/**
 * Runs a compiler-defined iterative algorithm against a real temporary working
 * table. The primitive owns the read-only snapshot, iteration cap, convergence
 * check, and `finally` cleanup; the plan owns only table shape, round SQL, and
 * result extraction.
 */
export async function runIterativeGraphOperation<
  State extends IterativeGraphState,
  Result,
>(
  ctx: AlgorithmContext,
  options: InternalTraversalOptions,
  plan: IterativeGraphPlan<State, Result>,
): Promise<Result> {
  if (!ctx.backend.capabilities.execution.interactiveTransactions) {
    throw new ConfigurationError(
      "Temporary-table graph iteration requires a transactional backend.",
      { dialect: ctx.backend.dialect },
    );
  }

  const transactionOptions = {
    isolationLevel: "repeatable_read",
    accessMode: "read_only",
    temporaryWrites: INTERNAL_TEMPORARY_WRITES,
  } satisfies InternalTransactionOptions;

  // A standby refuses the read-write access mode in the `BEGIN` itself, so on
  // a replica the working-table seam below never executes. A failure raised
  // before the callback started is that refusal and nothing else.
  const rounds = { started: false };
  try {
    return await openRootTransaction(
      ctx.backend,
      async (session) => {
        rounds.started = true;
        return runCall(session, undefined, (operation) =>
          runWorkingTableRounds(ctx, options, plan, operation.backend),
        );
      },
      transactionOptions,
    );
  } catch (error) {
    if (rounds.started || ctx.backend.dialect !== "postgres") throw error;
    const sqlState = postgresReadWriteRefusedSqlState(error);
    if (sqlState === undefined) throw error;
    throw temporaryTableCapabilityError(ctx, plan.algorithm, sqlState, error);
  }
}

/**
 * The typed failure for a PostgreSQL execution environment that refuses the
 * transaction-local temporary tables its static `graphAnalytics` capability
 * advertises — a replica, or a role without the database `TEMP` privilege.
 */
function temporaryTableCapabilityError(
  ctx: AlgorithmContext,
  algorithm: string,
  sqlState:
    | PostgresReadWriteRefusedSqlState
    | PostgresTemporaryTableUnavailableSqlState,
  cause: unknown,
): UnsupportedBackendCapabilityError {
  const error = new UnsupportedBackendCapabilityError(
    algorithm,
    "graphAnalytics",
    {
      dialect: ctx.backend.dialect,
      supported: false,
      requirement: "transaction-local temporary tables",
      sqlState,
    },
    "Run graph analytics on a writable PostgreSQL primary with a role that has the TEMP privilege.",
  );
  // Match the non-enumerable Error.cause property created by the native
  // Error constructor without widening the public capability-error API.
  Object.defineProperty(error, "cause", {
    configurable: true,
    value: cause,
    writable: true,
  });
  return error;
}

/** Runs the plan's rounds against a working table inside an open transaction. */
async function runWorkingTableRounds<State extends IterativeGraphState, Result>(
  ctx: AlgorithmContext,
  options: InternalTraversalOptions,
  plan: IterativeGraphPlan<State, Result>,
  backend: OperationBackend,
): Promise<Result> {
  const temporaryBackend = requireTemporaryStatements(backend);
  const runId = generateId();
  const workingTable = sql.identifier(
    `typegraph_iterative_${runId.replaceAll("-", "_")}`,
  );
  const context: IterativeGraphRunContext = {
    operation: createOperation(ctx, options, temporaryBackend),
    backend: temporaryBackend,
    workingTable,
    graphId: ctx.graphId,
    runId,
    executeTemporary: async (query) => {
      await temporaryBackend.executeTemporaryStatement(
        asCompiledTemporaryStatementSql(query),
      );
    },
  };

  // Opt-in only: without an explicit workingMemory the rounds inherit
  // the engine's configured setting. When requested, the override lasts for
  // this operation only: the end of a transaction TypeGraph opened ends it,
  // and on a savepoint of a caller's transaction the caller's own value is
  // restored before the operation returns. SQLite has no such setting.
  const workingMemory =
    context.operation.workingMemory === undefined ?
      undefined
    : ctx.dialect.transactionWorkingMemory(context.operation.workingMemory);
  if (workingMemory === undefined) {
    return runWorkingTableRoundsInContext(ctx, plan, context);
  }
  return withTransactionLocalSettings(
    {
      execute: (query) => temporaryBackend.execute(asCompiledRowsSql(query)),
    },
    settingScopeOfTransaction(backend),
    async (settings) => {
      await settings.set(workingMemory);
      return runWorkingTableRoundsInContext(ctx, plan, context);
    },
  );
}

/** The working-table rounds once the operation's settings are in force. */
async function runWorkingTableRoundsInContext<
  State extends IterativeGraphState,
  Result,
>(
  ctx: AlgorithmContext,
  plan: IterativeGraphPlan<State, Result>,
  context: IterativeGraphRunContext,
): Promise<Result> {
  try {
    await context.executeTemporary(plan.createWorkingTable(context));
  } catch (error) {
    const sqlState =
      ctx.backend.dialect === "postgres" ?
        postgresTemporaryTableUnavailableSqlState(error)
      : undefined;
    if (sqlState === undefined) throw error;
    throw temporaryTableCapabilityError(ctx, plan.algorithm, sqlState, error);
  }
  let operationFailure: CapturedFailure | undefined;
  try {
    const initialized = await runInitialization(context, plan);
    let state = initialized.state;
    let analyzedRowCount = await refreshWorkingTableStatistics(
      context,
      state.workingTableSize,
      initialized.analyzedRowCount,
    );
    for (
      let iteration = 1;
      iteration <= plan.maxIterations && !plan.hasConverged(state);
      iteration++
    ) {
      state = await plan.runRound(context, state, iteration);
      // Statistics only pay off in a subsequent round: skip the refresh
      // when the operation just converged or the iteration budget is
      // spent — no further round will read the working table.
      if (iteration < plan.maxIterations && !plan.hasConverged(state)) {
        analyzedRowCount = await refreshWorkingTableStatistics(
          context,
          state.workingTableSize,
          analyzedRowCount,
        );
      }
    }
    if (!plan.hasConverged(state)) {
      throw new GraphAlgorithmConvergenceError(
        plan.algorithm,
        plan.maxIterations,
      );
    }
    return await plan.extractResult(context, state);
  } catch (error) {
    operationFailure = { error };
    throw error;
  } finally {
    await cleanupWorkingTables(context, plan.cleanup, operationFailure);
  }
}

/**
 * Runs the plan's initialization. A plan with a population phase gets its
 * working table's statistics refreshed between `populate` and `initialize`,
 * through the same gated refresh the rounds use, so no statement that joins
 * the populated table is planned without them.
 */
async function runInitialization<State extends IterativeGraphState>(
  context: IterativeGraphRunContext,
  initialization: IterativeGraphInitialization<State>,
): Promise<Readonly<{ state: State; analyzedRowCount: number | undefined }>> {
  if (initialization.populate === undefined) {
    return {
      state: await initialization.initialize(context),
      analyzedRowCount: undefined,
    };
  }
  const populatedRowCount = await initialization.populate(context);
  const analyzedRowCount = await refreshWorkingTableStatistics(
    context,
    populatedRowCount,
  );
  return {
    state: await initialization.initialize(context, populatedRowCount),
    analyzedRowCount,
  };
}

export function shouldRefreshWorkingTableStatistics(
  workingTableSize: number,
  analyzedRowCount?: number,
): boolean {
  if (workingTableSize < WORKING_TABLE_ANALYZE_MINIMUM_ROWS) return false;
  if (analyzedRowCount === undefined) return true;
  return (
    workingTableSize >= analyzedRowCount * WORKING_TABLE_ANALYZE_GROWTH_FACTOR
  );
}

async function refreshWorkingTableStatistics(
  context: IterativeGraphRunContext,
  workingTableSize: number,
  analyzedRowCount?: number,
): Promise<number | undefined> {
  if (
    !shouldRefreshWorkingTableStatistics(workingTableSize, analyzedRowCount)
  ) {
    return analyzedRowCount;
  }
  const statement = context.operation.ctx.dialect.analyzeTemporaryTable(
    context.workingTable,
  );
  if (statement === undefined) return analyzedRowCount;
  await context.executeTemporary(statement);
  return workingTableSize;
}

async function dropWorkingTable(
  context: IterativeGraphRunContext,
  hasPrimaryFailure: boolean,
): Promise<void> {
  try {
    await context.executeTemporary(
      sql`DROP TABLE IF EXISTS ${context.workingTable}`,
    );
  } catch (cleanupError) {
    // A failed PostgreSQL statement aborts the transaction, so DROP is
    // rejected too; rollback then owns cleanup. Preserve the algorithm's root
    // error instead of masking it with "transaction is aborted".
    if (!hasPrimaryFailure) throw cleanupError;
  }
}

async function cleanupWorkingTables(
  context: IterativeGraphRunContext,
  cleanup: IterativeGraphPlan<IterativeGraphState, unknown>["cleanup"],
  operationFailure: CapturedFailure | undefined,
): Promise<void> {
  let cleanupFailure: CapturedFailure | undefined;
  try {
    await cleanup?.(context);
  } catch (error) {
    // Preserve a failed operation over a secondary cleanup failure. When
    // cleanup itself is the first failure, preserve it over a subsequent
    // PostgreSQL "transaction is aborted" error from dropping the main table.
    if (operationFailure === undefined) cleanupFailure = { error };
  }

  await dropWorkingTable(
    context,
    operationFailure !== undefined || cleanupFailure !== undefined,
  );
  if (cleanupFailure !== undefined) throw cleanupFailure.error;
}

/** Visible nodes named by any of `endpoints`, in node-identity order. */
export async function fetchVisibleWorkingNodes(
  operation: IterativeGraphOperation,
  endpoints: readonly ResolvedNodeEndpoint[],
): Promise<readonly PathNode[]> {
  const nodes = new Map<NodeIdentityKey, PathNode>();
  for (const chunk of chunkValues(endpoints, operation.maxWorkingSetSize)) {
    const endpointFilter = sql.join(
      chunk.map(
        (endpoint) =>
          sql`(${compileEndpointFilter(endpoint, sql`n.id`, sql`n.kind`)})`,
      ),
      sql` OR `,
    );
    const query =
      operation.resolveIdentity ?
        sql`SELECT DISTINCT COALESCE(c.class_id, n.id) AS id, COALESCE(c.class_kind, n.kind) AS kind FROM ${operation.schema.nodesTable} n LEFT JOIN ${operation.schema.identityClosureTable} c ON c.graph_id = ${operation.ctx.graphId} AND c.member_kind = n.kind AND c.member_id = n.id WHERE n.graph_id = ${operation.ctx.graphId} AND (${endpointFilter}) AND ${operation.nodeTemporalFilter}`
      : sql`SELECT n.id, n.kind FROM ${operation.schema.nodesTable} n WHERE n.graph_id = ${operation.ctx.graphId} AND (${endpointFilter}) AND ${operation.nodeTemporalFilter}`;
    const rows = await operation.backend.execute<VisibleNodeRow>(
      asCompiledReadRowsSql(query),
    );
    for (const row of rows) nodes.set(nodeIdentityKey(row), row);
  }
  return [...nodes.values()].toSorted((left, right) =>
    compareNodeIdentity(left, right),
  );
}

/**
 * Splits oriented physical edge kinds into bind-budget chunks for the given
 * traversal direction, respecting `implies` and `inverseOf` orientation flips.
 */
export function orientedEdgeChunksFor(
  operation: IterativeGraphOperation,
  direction: TraversalDirection,
): readonly OrientedEdgeChunk[] {
  const oriented = resolveOrientedEdgeKinds(
    operation.semanticEdgeMembers,
    direction,
  );
  if (
    oriented.forwardEdgeKinds.length > 0 &&
    oriented.reverseEdgeKinds.length > 0 &&
    oriented.forwardEdgeKinds.length === oriented.reverseEdgeKinds.length &&
    oriented.forwardEdgeKinds.every(
      (kind, index) => kind === oriented.reverseEdgeKinds[index],
    )
  ) {
    return chunkValues(
      oriented.forwardEdgeKinds,
      operation.maxEdgeKindsPerQuery,
    ).map((chunk) => ({
      forwardEdgeKinds: chunk,
      reverseEdgeKinds: chunk,
    }));
  }
  const chunks: OrientedEdgeChunk[] = [];
  for (const chunk of chunkValues(
    oriented.forwardEdgeKinds,
    operation.maxEdgeKindsPerQuery,
  )) {
    chunks.push({ forwardEdgeKinds: chunk, reverseEdgeKinds: [] });
  }
  for (const chunk of chunkValues(
    oriented.reverseEdgeKinds,
    operation.maxEdgeKindsPerQuery,
  )) {
    chunks.push({ forwardEdgeKinds: [], reverseEdgeKinds: chunk });
  }
  return chunks;
}

/**
 * Expands one working-set round and reduces all matching edges by target-node
 * identity before returning to the host loop. Callers choose the reduction:
 * BFS keeps one predecessor, label-min keeps the smallest propagated label,
 * and other fixpoint algorithms can define their own associative merge.
 */
export async function reduceExpandedWorkingSet<T>(
  operation: IterativeGraphOperation,
  workingSet: readonly PathNode[],
  direction: TraversalDirection,
  reduce: (current: T | undefined, expansion: NodeExpansion) => T | undefined,
): Promise<ReadonlyMap<NodeIdentityKey, T>> {
  const reduced = new Map<NodeIdentityKey, T>();
  const workingSetRelations = compileWorkingSetRelations(operation, workingSet);
  for (const edgeChunk of orientedEdgeChunksFor(operation, direction)) {
    for (const relation of workingSetRelations) {
      const rows = await operation.backend.execute<ExpansionRow>(
        asCompiledReadRowsSql(
          compileExpansionQuery(operation, relation, edgeChunk),
        ),
      );
      for (const row of rows) {
        // A weighted operation compiles a weight column into every
        // expansion, and weighted algorithms audit their weight domain
        // before expanding — so a NULL weight here means either a plan
        // skipped that audit, or (on a backend without snapshot isolation)
        // a concurrent write invalidated a weight mid-run. Silently
        // dropping the edge would return plausible-but-wrong results.
        if (
          operation.weightExpression !== undefined &&
          !isPresent(row.weight)
        ) {
          throw new CompilerInvariantError(
            "Weighted graph expansion produced a NULL weight. Either the plan skipped its weight audit, or edge data changed concurrently during a run on a backend without snapshot isolation.",
            { source: row.source_id, target: row.target_id },
          );
        }
        const expansion = {
          source: { id: row.source_id, kind: row.source_kind },
          target: { id: row.target_id, kind: row.target_kind },
          ...(isPresent(row.weight) ? { weight: Number(row.weight) } : {}),
        } satisfies NodeExpansion;
        const targetKey = nodeIdentityKey(expansion.target);
        const selected = reduce(reduced.get(targetKey), expansion);
        if (selected !== undefined) reduced.set(targetKey, selected);
      }
    }
  }
  return reduced;
}

export function nodeIdentityKey(node: PathNode): NodeIdentityKey {
  return JSON.stringify([node.kind, node.id]) as NodeIdentityKey;
}

/**
 * Builds a node identity from a working-table row's nullable predecessor
 * columns. Drivers deliver SQL NULL in varying shapes, so only a string
 * pair counts as a real predecessor — the one owner of that predicate;
 * {@link nodeIdentityKeyFromRow} delegates to it rather than re-spelling the
 * same check.
 */
export function nodeIdentityFromRow(
  id: unknown,
  kind: unknown,
): PathNode | undefined {
  if (typeof id !== "string" || typeof kind !== "string") return undefined;
  return { id, kind };
}

/**
 * Builds a node-identity key from a working-table row's nullable
 * predecessor columns. See {@link nodeIdentityFromRow} for the underlying
 * string-pair predicate.
 */
export function nodeIdentityKeyFromRow(
  id: unknown,
  kind: unknown,
): NodeIdentityKey | undefined {
  const node = nodeIdentityFromRow(id, kind);
  return node === undefined ? undefined : nodeIdentityKey(node);
}

export function compareNodeIdentity(left: PathNode, right: PathNode): number {
  return (
    compareCodePoints(left.id, right.id) ||
    compareCodePoints(left.kind, right.kind)
  );
}

/**
 * The smallest node identity present in both sets, or `undefined` when they
 * are disjoint. It decides whether a zero-hop path exists, from the visible
 * nodes each endpoint resolved to: two nodes that share only an id are
 * different nodes. The code-point tie-break is the same on every backend.
 */
export function smallestSharedNode(
  sources: readonly PathNode[],
  targets: readonly PathNode[],
): PathNode | undefined {
  const targetKeys = new Set(targets.map((target) => nodeIdentityKey(target)));
  return sources
    .filter((source) => targetKeys.has(nodeIdentityKey(source)))
    .toSorted((left, right) => compareNodeIdentity(left, right))[0];
}

type DirectionFields = Readonly<{
  joinField: "from_id" | "to_id";
  joinKindField: "from_kind" | "to_kind";
  targetField: "from_id" | "to_id";
  targetKindField: "from_kind" | "to_kind";
}>;

const OUTGOING_DIRECTION_FIELDS = {
  joinField: "from_id",
  joinKindField: "from_kind",
  targetField: "to_id",
  targetKindField: "to_kind",
} as const satisfies DirectionFields;

const INCOMING_DIRECTION_FIELDS = {
  joinField: "to_id",
  joinKindField: "to_kind",
  targetField: "from_id",
  targetKindField: "from_kind",
} as const satisfies DirectionFields;

function compileOrientedUnion(
  edgeChunk: OrientedEdgeChunk,
  compileBranch: (
    fields: DirectionFields,
    edgeKinds: readonly string[],
  ) => SqlFragment,
): SqlFragment {
  const branches: SqlFragment[] = [];
  if (edgeChunk.forwardEdgeKinds.length > 0) {
    branches.push(
      compileBranch(OUTGOING_DIRECTION_FIELDS, edgeChunk.forwardEdgeKinds),
    );
  }
  if (edgeChunk.reverseEdgeKinds.length > 0) {
    branches.push(
      compileBranch(INCOMING_DIRECTION_FIELDS, edgeChunk.reverseEdgeKinds),
    );
  }
  return sql.join(branches, sql` UNION ALL `);
}

function normalizeOrientedEdgeChunk(
  direction: TraversalDirection,
  edgeSelection: OrientedEdgeChunk | readonly string[],
): OrientedEdgeChunk {
  if (!Array.isArray(edgeSelection)) {
    return edgeSelection as OrientedEdgeChunk;
  }
  switch (direction) {
    case "out": {
      return { forwardEdgeKinds: edgeSelection, reverseEdgeKinds: [] };
    }
    case "in": {
      return { forwardEdgeKinds: [], reverseEdgeKinds: edgeSelection };
    }
    case "both": {
      return {
        forwardEdgeKinds: edgeSelection,
        reverseEdgeKinds: edgeSelection,
      };
    }
  }
}

/**
 * The queries that together produce `workingSet` as `(id, kind)` rows, one per
 * expansion statement. A working set that fits one statement's bind parameters
 * is a `VALUES` list. A larger one is packed as JSON, one parameter for
 * thousands of nodes; its nodes that cannot be packed stay in `VALUES` lists.
 */
function compileWorkingSetRelations(
  operation: IterativeGraphOperation,
  workingSet: readonly PathNode[],
): readonly SqlFragment[] {
  if (workingSet.length === 0) return [];
  if (workingSet.length <= operation.maxWorkingSetSize)
    return [compileWorkingSetValues(workingSet)];

  const packedChunks: string[][] = [];
  const unpackable: PathNode[] = [];
  let chunkBytes = Infinity;
  for (const node of workingSet) {
    const pair = JSON.stringify([node.id, node.kind]);
    // The pair and the comma or bracket that precedes it.
    const pairBytes = PACKED_TEXT_ENCODER.encode(pair).byteLength + 1;
    if (
      !isPackableText(node.id) ||
      !isPackableText(node.kind) ||
      pairBytes >= PACKED_WORKING_SET_MAX_BYTES
    ) {
      unpackable.push(node);
      continue;
    }
    // One byte stays free for the closing bracket.
    if (chunkBytes + pairBytes >= PACKED_WORKING_SET_MAX_BYTES) {
      packedChunks.push([]);
      chunkBytes = 0;
    }
    packedChunks.at(-1)?.push(pair);
    chunkBytes += pairBytes;
  }
  return [
    ...packedChunks.map((pairs) =>
      operation.ctx.dialect.textPairRows(`[${pairs.join(",")}]`),
    ),
    ...chunkValues(unpackable, operation.maxWorkingSetSize).map((chunk) =>
      compileWorkingSetValues(chunk),
    ),
  ];
}

/**
 * NUL is refused on every dialect: PostgreSQL's `jsonb` cannot hold one, and
 * while current SQLite reads the JSON escape back, versions before 3.45 end
 * the string there, which would expand another node's edges or none.
 */
function isPackableText(value: string): boolean {
  return bindsTextUnchanged(value, { textAdmitsNul: false });
}

function compileWorkingSetValues(workingSet: readonly PathNode[]): SqlFragment {
  const rows = workingSet.map((node) => sql`(${node.id}, ${node.kind})`);
  return sql`VALUES ${sql.join(rows, sql`, `)}`;
}

function compileExpansionQuery(
  operation: IterativeGraphOperation,
  workingSetRelation: SqlFragment,
  edgeChunk: OrientedEdgeChunk,
): ReturnType<typeof sql> {
  const workingCte = sql`WITH working_set(node_id, node_kind) AS (${workingSetRelation})`;

  const expansion = compileOrientedUnion(edgeChunk, (fields, edgeKinds) =>
    compileDirectionalExpansion(
      operation,
      sql`working_set`,
      sql`TRUE`,
      edgeKinds,
      fields.joinField,
      fields.joinKindField,
      fields.targetField,
      fields.targetKindField,
    ),
  );
  return sql`${workingCte} ${expansion}`;
}

export function compileWorkingTableExpansion(
  operation: IterativeGraphOperation,
  workingTable: WorkingTableIdentifier,
  sourceFilter: SqlFragment,
  direction: TraversalDirection,
  edgeSelection: OrientedEdgeChunk | readonly string[],
): SqlFragment {
  const edgeChunk = normalizeOrientedEdgeChunk(direction, edgeSelection);
  return compileOrientedUnion(edgeChunk, (fields, edgeKinds) =>
    compileDirectionalExpansion(
      operation,
      workingTable,
      sourceFilter,
      edgeKinds,
      fields.joinField,
      fields.joinKindField,
      fields.targetField,
      fields.targetKindField,
    ),
  );
}

/**
 * Expands a working-table frontier through visible edges without joining target
 * nodes. Callers that reduce duplicate targets first can defer the target-node
 * visibility join until after that reduction, avoiding repeated point lookups
 * for the same target on dense frontiers. `sourceProjection` lets callers
 * carry trusted working-row state through the expansion without re-joining it.
 */
export function compileWorkingTableEdgeExpansion(
  operation: IterativeGraphOperation,
  workingTable: WorkingTableIdentifier,
  sourceFilter: SqlFragment,
  direction: TraversalDirection,
  edgeSelection: OrientedEdgeChunk | readonly string[],
  sourceProjection?: SqlFragment,
): SqlFragment {
  const edgeChunk = normalizeOrientedEdgeChunk(direction, edgeSelection);
  return compileOrientedUnion(edgeChunk, (fields, edgeKinds) =>
    compileDirectionalEdgeExpansion(
      operation,
      workingTable,
      sourceFilter,
      edgeKinds,
      fields.joinField,
      fields.joinKindField,
      fields.targetField,
      fields.targetKindField,
      sourceProjection,
    ),
  );
}

function compileDirectionalExpansion(
  operation: IterativeGraphOperation,
  workingRelation: SqlFragment | WorkingTableIdentifier,
  sourceFilter: SqlFragment,
  edgeKinds: readonly string[],
  joinField: "from_id" | "to_id",
  joinKindField: "from_kind" | "to_kind",
  targetField: "from_id" | "to_id",
  targetKindField: "from_kind" | "to_kind",
): ReturnType<typeof sql> {
  const edgeExpansion = compileDirectionalEdgeExpansion(
    operation,
    workingRelation,
    sourceFilter,
    edgeKinds,
    joinField,
    joinKindField,
    targetField,
    targetKindField,
  );
  if (operation.resolveIdentity) {
    // Physical endpoint visibility is already enforced inside edgeExpansion.
    return edgeExpansion;
  }
  const weightColumn =
    operation.weightExpression === undefined ? sql`` : sql`, expanded.weight`;
  return sql`SELECT expanded.source_id, expanded.source_kind, n.id AS target_id, n.kind AS target_kind${weightColumn} FROM (${edgeExpansion}) expanded JOIN ${operation.schema.nodesTable} n ON n.graph_id = ${operation.ctx.graphId} AND n.id = expanded.target_id AND n.kind = expanded.target_kind WHERE ${operation.nodeTemporalFilter}`;
}

function compileDirectionalEdgeExpansion(
  operation: IterativeGraphOperation,
  workingRelation: SqlFragment | WorkingTableIdentifier,
  sourceFilter: SqlFragment,
  edgeKinds: readonly string[],
  joinField: "from_id" | "to_id",
  joinKindField: "from_kind" | "to_kind",
  targetField: "from_id" | "to_id",
  targetKindField: "from_kind" | "to_kind",
  sourceProjection?: SqlFragment,
): ReturnType<typeof sql> {
  const edgeKindFilter = compileKindFilter(sql.raw("e.kind"), edgeKinds);
  const weightColumn =
    operation.weightExpression === undefined ?
      sql``
    : sql`, ${operation.weightExpression} AS weight`;
  const sourceColumns =
    sourceProjection === undefined ? sql`` : sql`, ${sourceProjection}`;
  if (operation.resolveIdentity) {
    return sql`SELECT w.node_id AS source_id, w.node_kind AS source_kind${sourceColumns}, COALESCE(c_tgt.class_id, e.${sql.raw(targetField)}) AS target_id, COALESCE(c_tgt.class_kind, e.${sql.raw(targetKindField)}) AS target_kind${weightColumn} FROM ${workingRelation} w LEFT JOIN ${operation.schema.identityClosureTable} c_w ON c_w.graph_id = ${operation.ctx.graphId} AND c_w.class_kind = w.node_kind AND c_w.class_id = w.node_id JOIN ${operation.schema.edgesTable} e ON e.graph_id = ${operation.ctx.graphId} AND e.${sql.raw(joinField)} = COALESCE(c_w.member_id, w.node_id) AND e.${sql.raw(joinKindField)} = COALESCE(c_w.member_kind, w.node_kind) JOIN ${operation.schema.nodesTable} n_src ON n_src.graph_id = ${operation.ctx.graphId} AND n_src.id = e.${sql.raw(joinField)} AND n_src.kind = e.${sql.raw(joinKindField)} JOIN ${operation.schema.nodesTable} n_tgt ON n_tgt.graph_id = ${operation.ctx.graphId} AND n_tgt.id = e.${sql.raw(targetField)} AND n_tgt.kind = e.${sql.raw(targetKindField)} LEFT JOIN ${operation.schema.identityClosureTable} c_tgt ON c_tgt.graph_id = ${operation.ctx.graphId} AND c_tgt.member_kind = e.${sql.raw(targetKindField)} AND c_tgt.member_id = e.${sql.raw(targetField)} WHERE ${sourceFilter} AND ${edgeKindFilter} AND ${operation.edgeTemporalFilter} AND ${operation.sourceNodeTemporalFilter} AND ${operation.targetNodeTemporalFilter}`;
  }
  return sql`SELECT w.node_id AS source_id, w.node_kind AS source_kind${sourceColumns}, e.${sql.raw(targetField)} AS target_id, e.${sql.raw(targetKindField)} AS target_kind${weightColumn} FROM ${workingRelation} w JOIN ${operation.schema.edgesTable} e ON e.${sql.raw(joinField)} = w.node_id AND e.${sql.raw(joinKindField)} = w.node_kind AND e.graph_id = ${operation.ctx.graphId} WHERE ${sourceFilter} AND ${edgeKindFilter} AND ${operation.edgeTemporalFilter}`;
}

function chunkValues<T>(
  values: readonly T[],
  chunkSize: number,
): readonly (readonly T[])[] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += chunkSize) {
    chunks.push(values.slice(offset, offset + chunkSize));
  }
  return chunks;
}

function createOperation(
  ctx: AlgorithmContext,
  options: InternalTraversalOptions,
  backend: StatementBackend,
): IterativeGraphOperation {
  const temporal = resolveTemporalOptions(ctx, options);
  const currentTimestamp = currentReadInstant();
  const buildTemporalFilter = (tableAlias: string) =>
    compileTemporalFilter({
      mode: temporal.temporalMode,
      ...(temporal.asOf === undefined ? {} : { asOf: temporal.asOf }),
      ...(temporal.recordedAsOf === undefined ?
        {}
      : { recordedAsOf: temporal.recordedAsOf }),
      tableAlias,
      currentTimestamp,
      recordedReadBinding: ctx.recordedReadBinding,
    });
  const nodeTemporalFilter = buildTemporalFilter("n");
  const sourceNodeTemporalFilter = buildTemporalFilter("n_src");
  const targetNodeTemporalFilter = buildTemporalFilter("n_tgt");
  const edgeTemporalFilter = buildTemporalFilter("e");
  const weightExpression =
    options.weightProperty === undefined ?
      undefined
    : compileWeightExpression(
        ctx.dialect,
        options.weightProperty,
        options.defaultWeight,
      );
  const expand: TraversalExpansion = options.expand ?? "none";
  const expansion: DefaultAliasExpansionAxis = options.expansion ?? "exact";
  const resolveIdentity = options.resolveIdentity === true;
  const direction = options.direction ?? "out";
  const semanticEdgeMembers = resolveSemanticEdgeMembers(
    ctx,
    options.edges,
    expand,
  );
  const oriented = resolveOrientedEdgeKinds(semanticEdgeMembers, direction);
  const hasBothBranches =
    direction === "both" ||
    (oriented.forwardEdgeKinds.length > 0 &&
      oriented.reverseEdgeKinds.length > 0);
  const branchCount = hasBothBranches ? 2 : 1;
  const parameterLimit =
    backend.capabilities.maxBindParameters ?? DEFAULT_MAX_BIND_PARAMETERS;
  const reservedPerBranch =
    RESERVED_TEMPORAL_BIND_PARAMETERS_PER_BRANCH +
    (resolveIdentity ? 12 : 0) +
    (weightExpression === undefined ? 0 : (
      RESERVED_WEIGHT_BIND_PARAMETERS_PER_BRANCH
    ));
  const fixedParameters = branchCount * reservedPerBranch;
  const sharedBudget = parameterLimit - fixedParameters;
  const maxEdgeKindsPerQuery = Math.floor(sharedBudget / (branchCount + 2));
  if (maxEdgeKindsPerQuery < 1) {
    throw new ConfigurationError(
      "An iterative graph operation cannot fit its fixed filters within the backend bind-parameter limit.",
      { parameterLimit, direction },
    );
  }
  const edgeKindChunks = chunkValues(
    [...oriented.allEdgeKinds].toSorted((left, right) =>
      compareStrings(left, right),
    ),
    maxEdgeKindsPerQuery,
  );
  const largestEdgeKindChunk = Math.max(
    1,
    ...edgeKindChunks.map((chunk) => chunk.length),
  );
  const maxWorkingSetSize = Math.floor(
    (parameterLimit -
      branchCount * (largestEdgeKindChunk + reservedPerBranch)) /
      2,
  );
  if (maxWorkingSetSize < 1) {
    throw new ConfigurationError(
      "An iterative graph operation cannot fit one working-set node within the backend bind-parameter limit.",
      { parameterLimit, direction },
    );
  }

  return {
    backend,
    ctx,
    edgeKindChunks,
    semanticEdgeMembers,
    expand,
    expansion,
    resolveIdentity,
    maxEdgeKindsPerQuery,
    direction,
    maxWorkingSetSize,
    nodeTemporalFilter,
    sourceNodeTemporalFilter,
    targetNodeTemporalFilter,
    edgeTemporalFilter,
    schema: resolveReadSchema(ctx, options),
    workingMemory: resolveWorkingMemory(options.workingMemory),
    weightExpression,
  };
}

/**
 * Compiles the per-edge weight expression over the expansion's edge alias
 * `e`. The extraction is cast to DOUBLE PRECISION — a spelling both engines
 * accept — so weight arithmetic is IEEE 754 double on both backends.
 * PostgreSQL's `::numeric` extraction would use exact decimal arithmetic and
 * could produce different accumulated distances (and therefore different
 * paths) than SQLite's binary doubles.
 *
 * The weight audit runs before any expansion, so by the time this expression
 * evaluates, every selected edge's property is a JSON number (never text the
 * cast could mangle or reject) or absent with a configured default.
 */
function compileWeightExpression(
  dialect: DialectAdapter,
  weightProperty: string,
  defaultWeight: number | undefined,
): SqlFragment {
  const extracted = dialect.jsonExtractDouble(
    sql.raw("e.props"),
    jsonPointer([weightProperty]),
  );
  // The default is cast for the same reason the extraction is a double: a
  // driver may bind an integer-valued number as an integer, and integer
  // aggregation overflows where double aggregation does not.
  return defaultWeight === undefined ? extracted : (
      sql`COALESCE(${extracted}, CAST(${defaultWeight} AS DOUBLE PRECISION))`
    );
}

/**
 * Whether the backend can host working-table rounds: a pinned transactional
 * connection, temporary-statement support, and `INSERT … RETURNING` for the
 * folded frontier bookkeeping. Callers without it take the inline
 * fallback.
 */
export function supportsTemporaryIteration(ctx: AlgorithmContext): boolean {
  return (
    ctx.backend.capabilities.execution.interactiveTransactions &&
    ctx.backend.capabilities.graphAnalytics?.supported !== false &&
    ctx.backend.capabilities.returning !== false &&
    ctx.backend.executeTemporaryStatement !== undefined
  );
}

function requireTemporaryStatements(
  backend: OperationBackend,
): TemporaryStatementBackend {
  if (backend.executeTemporaryStatement === undefined) {
    throw new ConfigurationError(
      "Iterative graph operations require temporary-statement support on the transaction backend.",
      { dialect: backend.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend or implement executeTemporaryStatement on the custom backend.",
      },
    );
  }
  return backend as TemporaryStatementBackend;
}
