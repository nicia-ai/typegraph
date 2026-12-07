import { RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE } from "../../backend/advisory-lock-namespaces";
import { recordedRevisionOriginsMembers } from "../../backend/capabilities/bind";
import { type RECORDED_REVISION_ORIGINS } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import {
  requireWriteFence,
  resolveFenceStatements,
  resolveWriteFencePlan,
  type WriteFencePlan,
} from "../../backend/capabilities/write-fence";
import {
  answersFenceQuestion,
  assertFenceAcquisitionIsFresh,
  executeAuthoritativeGraphCommand,
  matchKeyConvergenceError,
  mintGraphCommandCoordination,
  normalizeGraphCommandIsolation,
  readGraphWriteFenceAcquisition,
} from "../../backend/command-contract";
import { postgresFenceSql } from "../../backend/drizzle/postgres-fence-sql";
import type {
  Evidence,
  EvidenceKind,
  EvidenceRefusal,
  FenceDecision,
  FenceQuestion,
  KernelOperation,
} from "../../backend/kernel";
import { resolveNativeTransactionHandle } from "../../backend/native-transaction-handle";
import { asControlSql } from "../../backend/statement-class";
import {
  dispatch,
  type FenceTarget,
  fenceTargetOf,
  graphCommandPortOf,
  type KeyedSource,
  type LegacyStatementSource,
  operationFacts,
  type StatementSource,
} from "../../backend/statements";
import {
  gatewaySessionBackend,
  isSameSessionBackend,
} from "../../backend/transaction-gateway";
import type {
  EdgeConvergeCreateCommand,
  EdgeConvergeCreateCommandResult,
  EdgeCreateCommand,
  EdgeCreateCommandResult,
  GraphBackend,
  GraphCommand,
  GraphCommandCoordination,
  GraphCommandIsolation,
  GraphCommandPort,
  GraphCommandResult,
  GraphWriteFenceAcquisition,
  NodeCreateCommand,
  NodeCreateCommandResult,
} from "../../backend/types";
import {
  createRecordedInstant,
  parseRecordedInstant,
  RECORDED_FIRST_REVISION,
  RECORDED_MAX_REVISION,
  type RecordedInstant,
} from "../../core/temporal";
import {
  CompilerInvariantError,
  ConfigurationError,
  TransactionConflictError,
} from "../../errors";
import {
  recordedAnchorsTable,
  type SqlSchema,
} from "../../query/compiler/schema";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledSelectSql,
  type CompiledRowsSql,
} from "../../query/sql-intent";
import { canonicalizeDatabaseTimestamp, nowIso } from "../../utils/date";
import { generateId } from "../../utils/id";
import { requireDefined } from "../../utils/presence";
import { decodeRevisionColumn } from "../../utils/revision-column";
import {
  isSerializationFailure,
  withRecordedRelationsPrecondition,
} from "../../utils/sql-errors";
import { STORE_KERNEL } from "../kernel-binding";
import {
  nativeBackendReadOnlyGraph,
  transactionWriteAccessRefusal,
} from "../native-transaction-state";
import {
  isSessionStatementSurface,
  type OperationEntry,
  type ScopedStatementSource,
  type TransactionSession,
  withKernelStep,
} from "../operation-scope";
import { recordedAnchorOwner } from "../recorded-anchor-origin";
import { executeStatement } from "./guards";

type ClockRow = Readonly<{ recorded_at: unknown; revision: unknown }>;
type RecordedClockParts = Readonly<{ recordedAt: string; revision: number }>;
export type AllocatedRecordedCommit = RecordedClockParts &
  Readonly<{ instant: string }>;
type RevisionOriginRow = Readonly<{ origin: unknown }>;
export type RevisionOriginState = Readonly<{
  origin: string | undefined;
  isolation: GraphCommandIsolation | undefined;
}>;
type RecordedClockState = Readonly<{
  clock: ClockRow | undefined;
  originRow: RevisionOriginRow | undefined;
}>;

/** How a clock or origin read sends its one `SELECT`. */
type RowsExecutor = <Row>(query: CompiledRowsSql) => Promise<readonly Row[]>;

/**
 * The executor for a port-shaped reader: a `LineageSession` (which carries
 * only `{ execute, executeRaw }`, not a `GraphBackend` or `StatementSource`)
 * or a backend-layer `Pick<GraphBackend, "execute">` reader such as
 * `migrateRecordedAnchor`. Kept for `readRecordedClock` and
 * `readRevisionOrigin`, which both receive `LineageSession`.
 */
function portExecutor(target: Pick<GraphBackend, "execute">): RowsExecutor {
  return <Row>(query: CompiledRowsSql) => target.execute<Row>(query);
}

/** The executor for a statement source. */
function sourceExecutor(source: KeyedSource<"execute">): RowsExecutor {
  return <Row>(query: CompiledRowsSql) =>
    dispatch<Row>(source, "execute", query);
}

/** A source the recorded clock sends only `execute` / `executeStatement` through. */
type RecordedClockSource = KeyedSource<"execute" | "executeStatement">;

/** One clock/origin observation; presence is separate from persisted values. */
async function runRecordedClockState(
  execute: RowsExecutor,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedClockState> {
  const [row] = await execute<
    ClockRow &
      RevisionOriginRow &
      Readonly<{
        clock_graph_id: unknown;
        origin_graph_id: unknown;
      }>
  >(
    asCompiledSelectSql(sql`
      SELECT clock.graph_id AS clock_graph_id, clock.revision, clock.recorded_at,
        origins.graph_id AS origin_graph_id, origins.origin
      FROM (SELECT 1) seed
      LEFT JOIN ${schema.recordedClockTable} clock ON clock.graph_id = ${graphId}
      LEFT JOIN ${schema.revisionOriginsTable} origins ON origins.graph_id = ${graphId}
    `),
  );
  return {
    clock: typeof row?.clock_graph_id === "string" ? row : undefined,
    originRow: typeof row?.origin_graph_id === "string" ? row : undefined,
  };
}

type RevisionOriginBackend = Pick<
  GraphBackend,
  "dialect" | "ensureRevisionOriginsTable" | "execute" | "executeStatement"
>;

/**
 * Floor sentinel used only to seed-and-lock a graph's clock row before the
 * read/advance/write sequence on SQLite-family backends. Always overwritten by
 * the real commit within the same transaction. Revision zero is reserved for
 * this internal row and is never exposed as a valid recorded instant.
 */
const RECORDED_MIN_REVISION = 0;
const RECORDED_MIN_TIME = "1970-01-01T00:00:00.000Z";
const RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE = "typegraph:recorded-clock";

/**
 * `resolveFenceStatements(postgresFenceSql)`, hoisted once: the bundled
 * PostgreSQL spelling's derived standalone-statement forms, for the two
 * functions below that render this module's advisory locks' actual SQL text
 * for a caller that needs it directly rather than through a resolved plan —
 * a test driving a raw connection, or a competing manual lock.
 */
const postgresFenceStatements = resolveFenceStatements(postgresFenceSql);

/**
 * Renders the bundled PostgreSQL spelling of this module's two advisory
 * locks, for a caller that needs the actual SQL text rather than a resolved
 * plan — a test driving a raw connection, or a competing manual lock. The
 * lock SITES themselves (`lockRecordedClock`, `acquireRecordedGraphWriteLock`)
 * never call these: they consume `fence.sql.*` from their own resolved
 * {@link resolveWriteFencePlan}, so a backend with a different lock spelling
 * is honored instead of overridden by this module's PostgreSQL default.
 *
 * Keep lock namespaces tied to acquire order, not to feature names:
 *
 * - recorded graph writes take `typegraph:recorded-graph-write` before any row
 *   reads/writes that can affect graph state;
 * - recorded-clock allocation takes `typegraph:recorded-clock` late, at flush,
 *   after the live writes have already happened.
 *
 * Sharing one key across those two acquire-order positions creates a circular
 * wait under ordinary concurrent load.
 */
export function recordedClockAdvisoryLockSql(graphId: string): SqlFragment {
  return postgresFenceStatements.acquireKeyed(
    RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE,
    graphId,
  );
}

export function recordedGraphWriteAdvisoryLockSql(
  graphId: string,
): SqlFragment {
  return postgresFenceStatements.acquireKeyedWithIsolation(
    RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
    graphId,
  );
}

/**
 * Compile-time evidence that the per-graph write-lock discipline was
 * satisfied BEFORE any row work in the current transaction — either the
 * advisory lock was actually acquired ({@link lockRecordedGraphWrite}, on a
 * capture-enabled Postgres store) or the store provably needs no lock
 * ({@link uncapturedGraphWriteLock}). Functions that perform captured row
 * writes (the node write pipeline) require this token as a parameter, so
 * "sidecar write before lock" is a compile error rather than a lock-order
 * inversion found in review.
 */
declare const GRAPH_WRITE_LOCK_BRAND: unique symbol;

export type GraphWriteLock = Readonly<{
  [GRAPH_WRITE_LOCK_BRAND]: true;
  /** Kept until E-tail deletes it; read only through {@link isKeyedGraphWriteLock}. */
  coordination: GraphCommandCoordination | undefined;
  /**
   * The single-flight memo of the session the lock was taken in, when a
   * capture scope bound one ({@link RecordedGraphLockMemo}): a later decision
   * made under this evidence ({@link lockRecordedGraphDecision}) reads and
   * updates the same memo.
   */
  graphLocks: RecordedGraphLockMemo | undefined;
}>;

const UNCOORDINATED_GRAPH_WRITE_LOCK = Object.freeze({
  coordination: undefined,
  graphLocks: undefined,
}) as GraphWriteLock;

// Module-private: only `mintGraphWriteLock` attaches a lock's proof, and only
// `graphWriteLockProof` reads it back.
const GRAPH_WRITE_LOCK_PROOF: unique symbol = Symbol(
  "typegraph.graphWriteLockProof",
);

/** Transitional legacy proof, kept verbatim until K2b-2 deletes it per ruling LP. */
type LegacyGraphWriteLockProof = Readonly<{
  arm: "legacy";
  graphId: string;
  target: object;
  nativeTransaction: object | undefined;
  acquisition: GraphWriteFenceAcquisition;
}>;

/** Kernel fence evidence, present on every lock minted on an `Operation`. */
type KernelGraphWriteLockProof = Readonly<{
  arm: "kernel";
  evidence: Evidence;
}>;

/**
 * Module-private: what a lock proves, carrying today's legacy proof and (when
 * minted on an `Operation`) kernel evidence (ruling ECORE-S3).
 */
type GraphWriteLockProof = Readonly<{
  legacy: LegacyGraphWriteLockProof;
  kernel: KernelGraphWriteLockProof | undefined;
}>;

type OwnedGraphWriteLock = GraphWriteLock &
  Readonly<{ [GRAPH_WRITE_LOCK_PROOF]?: GraphWriteLockProof }>;

function graphWriteLockProof(
  lock: OwnedGraphWriteLock,
): GraphWriteLockProof | undefined {
  return lock[GRAPH_WRITE_LOCK_PROOF];
}

/** THE "does this lock hold a keyed fence" predicate (replaces `lock.coordination !== undefined`, E-tail's three sites). */
export function isKeyedGraphWriteLock(lock: GraphWriteLock): boolean {
  return graphWriteLockProof(lock) !== undefined;
}

/** The kernel evidence kind of an acquisition: the advanced row makes it a fence, else a lock. One owner. */
function graphWriteEvidenceKind(
  acquisition: GraphWriteFenceAcquisition,
): EvidenceKind {
  return acquisition.fenceRow === "advanced" ? "fence" : "lock";
}

export function graphWriteLockRefusedError(
  graphId: string,
  refusal: EvidenceRefusal,
): CompilerInvariantError {
  return new CompilerInvariantError(
    "A keyed graph write lock cannot serve another graph or transaction.",
    { graphId, refusal: refusal.code },
  );
}

/**
 * Evidence is recorded on the acquired lock itself. Every lock carries today's
 * legacy proof; a lock minted inside a kernel step on an `Operation` also
 * carries kernel `Evidence` from `STORE_KERNEL.mintEvidence`.
 */
function mintGraphWriteLock(
  stepSource: StatementSource,
  operation: KernelOperation | undefined,
  port: GraphCommandPort,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
  graphLocks: RecordedGraphLockMemo | undefined,
): GraphWriteLock {
  const target = fenceTargetOf(stepSource);
  const legacy: LegacyGraphWriteLockProof = Object.freeze({
    arm: "legacy",
    graphId,
    target,
    nativeTransaction: resolveNativeTransactionHandle(target),
    acquisition,
  });
  const kernel: KernelGraphWriteLockProof | undefined =
    operation === undefined ? undefined : (
      Object.freeze({
        arm: "kernel",
        evidence: STORE_KERNEL.mintEvidence(
          operation,
          graphId,
          graphWriteEvidenceKind(acquisition),
          acquisition,
        ),
      })
    );
  const proof: GraphWriteLockProof = Object.freeze({ legacy, kernel });
  const lock = {
    coordination: mintGraphCommandCoordination(port, graphId, acquisition),
    graphLocks,
  } as GraphWriteLock;
  Object.defineProperty(lock, GRAPH_WRITE_LOCK_PROOF, { value: proof });
  return Object.freeze(lock);
}

/**
 * Transitional legacy presentation arm (ECORE-S3; deleted by K2b-2 per ruling
 * LP): today's `fenceAcquisitionOn` ownership test verbatim.
 */
function presentLegacyGraphWriteLock(
  stepSource: StatementSource,
  graphId: string,
  legacy: LegacyGraphWriteLockProof,
  question: FenceQuestion,
): FenceDecision {
  const target = fenceTargetOf(stepSource);
  const owner =
    legacy.nativeTransaction === undefined ?
      isSameSessionBackend(target, legacy.target)
    : resolveNativeTransactionHandle(target) === legacy.nativeTransaction;
  if (legacy.graphId !== graphId || !owner) {
    return {
      decision: "evidence-refused",
      refusal: {
        code:
          legacy.graphId === graphId ?
            "EVIDENCE_OTHER_GENERATION"
          : "EVIDENCE_OTHER_GRAPH",
        unit: undefined,
      },
    };
  }
  return answersFenceQuestion(legacy.acquisition, question) ?
      { decision: "admitted", acquisition: legacy.acquisition }
    : { decision: "stale-snapshot", acquisition: legacy.acquisition };
}

/**
 * THE decision whether `lock` may serve `stepSource` for `graphId`, and what
 * its acquisition answers to `question`. `undefined` for a lock that holds no
 * keyed fence ({@link isKeyedGraphWriteLock}).
 *
 * Runs inside the caller's `withKernelStep`: `operation` is that step's. Under
 * ruling ECORE-S3, the kernel decides whenever both the lock and the presenter
 * are on the kernel arm, and its decision is final (never re-judged on
 * `proof.legacy`). Otherwise today's legacy ownership test decides verbatim.
 */
function presentGraphWriteLockOn(
  stepSource: StatementSource,
  operation: KernelOperation | undefined,
  graphId: string,
  lock: GraphWriteLock,
  question: FenceQuestion,
): FenceDecision | undefined {
  if (!isKeyedGraphWriteLock(lock)) return undefined;
  const proof = graphWriteLockProof(lock);
  if (proof === undefined) return undefined;
  if (proof.kernel !== undefined && operation !== undefined) {
    return STORE_KERNEL.presentFenceEvidence(
      operation,
      proof.kernel.evidence,
      graphId,
      question,
    );
  }
  return presentLegacyGraphWriteLock(
    stepSource,
    graphId,
    proof.legacy,
    question,
  );
}

/**
 * THE presentation decision for a Store-side caller outside `clock.ts`, run in
 * a sync `withKernelStep` over `source`.
 */
export function presentGraphWriteLock(
  source: ScopedStatementSource,
  graphId: string,
  lock: GraphWriteLock,
  question: FenceQuestion,
): FenceDecision | undefined {
  return withKernelStep(source, (stepSource, operation) =>
    presentGraphWriteLockOn(stepSource, operation, graphId, lock, question),
  );
}

/**
 * Derives a fresh command-port coordination token bound to the exact `port`
 * read for this command from the presented graph-write lock decision.
 */
function commandCoordinationForPort(
  stepSource: StatementSource,
  operation: KernelOperation | undefined,
  port: GraphCommandPort,
  fence: GraphWriteFence | undefined,
): "none" | GraphCommandCoordination {
  if (fence === undefined) return "none";
  const decision = presentGraphWriteLockOn(
    stepSource,
    operation,
    fence.graphId,
    fence.lock,
    "post-fence-commits",
  );
  if (decision === undefined) return "none";
  if (decision.decision === "evidence-refused") {
    throw graphWriteLockRefusedError(fence.graphId, decision.refusal);
  }
  return mintGraphCommandCoordination(
    port,
    fence.graphId,
    decision.acquisition,
  );
}

/** The fence a graph command runs under: the graph and the lock held on it. */
export type GraphWriteFence = Readonly<{
  graphId: string;
  lock: GraphWriteLock;
}>;

/**
 * THE Store's route to a graph command: the command port of the backend
 * `source`'s statements go through, read once, executed under `fence`'s
 * coordination bound to that same port, or under none.
 */
export function executeGraphCommand(
  source: ScopedStatementSource,
  command: NodeCreateCommand,
  fence?: GraphWriteFence,
): Promise<NodeCreateCommandResult>;
export function executeGraphCommand(
  source: ScopedStatementSource,
  command: EdgeCreateCommand,
  fence?: GraphWriteFence,
): Promise<EdgeCreateCommandResult>;
export function executeGraphCommand(
  source: ScopedStatementSource,
  command: EdgeConvergeCreateCommand,
  fence?: GraphWriteFence,
): Promise<EdgeConvergeCreateCommandResult>;
export function executeGraphCommand(
  source: ScopedStatementSource,
  command: GraphCommand,
  fence?: GraphWriteFence,
): Promise<GraphCommandResult>;
export function executeGraphCommand(
  source: ScopedStatementSource,
  command: GraphCommand,
  fence?: GraphWriteFence,
): Promise<GraphCommandResult> {
  return withKernelStep(source, (stepSource, operation) => {
    const port = graphCommandPortOf(stepSource);
    const coordination = commandCoordinationForPort(
      stepSource,
      operation,
      port,
      fence,
    );
    return executeAuthoritativeGraphCommand(port, command, coordination);
  });
}

/**
 * Refuses a convergence decision `lock` cannot serve at its session's
 * isolation, on the command port of the backend `source`'s statements go
 * through, read once.
 */
export function assertGraphWriteLockConverges(
  source: ScopedStatementSource,
  graphId: string,
  lock: GraphWriteLock,
): void {
  const decision = requireDefined(
    presentGraphWriteLock(source, graphId, lock, "post-fence-commits"),
  );
  if (decision.decision === "evidence-refused") {
    throw graphWriteLockRefusedError(graphId, decision.refusal);
  }
  if (decision.decision === "stale-snapshot") {
    throw matchKeyConvergenceError(decision.acquisition);
  }
}

/**
 * Record a graph write fence acquired by a combined backend primitive: seeds
 * the session's memo (`graphLocks`, when a capture scope bound one) with the
 * acquisition, then mints the lock.
 */
export function acquiredGraphWriteLockFromCombinedFence(
  source: ScopedStatementSource,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
  graphLocks: RecordedGraphLockMemo | undefined,
): GraphWriteLock {
  return withKernelStep(source, (stepSource, operation) => {
    const target = fenceTargetOf(stepSource);
    memoizeAcquiredRecordedGraphWriteLock(
      target,
      graphLocks,
      graphId,
      acquisition,
    );
    return mintGraphWriteLock(
      stepSource,
      operation,
      graphCommandPortOf(stepSource),
      graphId,
      acquisition,
      ownGraphLockMemo(target, graphId, graphLocks),
    );
  });
}

/**
 * Evidence constructor for stores WITHOUT history capture, where no
 * advisory lock exists to acquire. Calling this is an explicit claim that
 * the target store is not capture-enabled — do not use it to skip the lock
 * on a history store.
 */
export function uncapturedGraphWriteLock(): GraphWriteLock {
  return UNCOORDINATED_GRAPH_WRITE_LOCK;
}

// Module-private: only `createRecordedGraphLockMemo` records a memo's owner,
// and only `ownGraphLockMemo` reads it.
const GRAPH_LOCK_MEMO_OWNER: unique symbol = Symbol(
  "typegraph.recordedGraphLockMemoOwner",
);

/**
 * Per-transaction memo of graphs whose advisory lock is already held.
 *
 * `pg_advisory_xact_lock` is reentrant and held until the top-level
 * transaction ends, so re-acquiring it on every captured write inside one
 * transaction is pure round-trip churn — a multi-write transaction paid one
 * lock round trip per write. A capture scope creates one and binds it to the
 * transaction session it captures (`recordedGraphLockMemoOf`); every lock
 * path that runs in an operation of that session (the capture delegate's own
 * writes, `runInWriteTransaction`, provenance) passes it, and a lock taken
 * into it carries it (`GraphWriteLock.graphLocks`), so it skips the
 * `SqlFragment` once the graph's lock is held.
 *
 * It is bound to the transaction session it was created on, and every path
 * that reads, fills or carries it refuses it on any other
 * ({@link ownGraphLockMemo}): its entries are acquisitions that session
 * made, and a lock minted from one on another transaction would certify a
 * fence that transaction never took.
 *
 * Its lifetime is the capture scope's, one transaction. The scope registers
 * it as a savepoint checkpoint with its captured touches, so a unit that
 * rolls back restores both. No other
 * savepoint can sit between two writes of a Store-owned history transaction:
 * its callback holds no raw SQL handle (`tx.sql` is withheld under capture,
 * and `tx.backend` executes no statements). A `withRecordedTransaction`
 * callback can open one through the caller's own handle; rolling such a
 * savepoint back over TypeGraph writes is outside the capture contract, as
 * the limitations guide states, because it would undo writes and fence
 * evidence this memo and the captured touches still remember.
 *
 * Single-flight per graph: the memo stores the IN-FLIGHT acquisition
 * promise, not just completed acquisitions, so concurrent same-transaction
 * writers (`Promise.all` over captured writes) coalesce onto one advisory
 * round trip instead of racing past an empty resolved-set. A rejected
 * acquisition evicts its entry so a retry is not poisoned (in practice a
 * failed statement has aborted the Postgres transaction anyway).
 */
export type RecordedGraphLockMemo = Map<
  string,
  Promise<GraphWriteFenceAcquisition>
>;

/** A memo as {@link ownGraphLockMemo} reads its owner. */
type OwnedGraphLockMemo = RecordedGraphLockMemo &
  Readonly<{ [GRAPH_LOCK_MEMO_OWNER]?: TransactionSession }>;

/** A new memo, bound to `session`, the transaction session it serves. */
export function createRecordedGraphLockMemo(
  session: TransactionSession,
): RecordedGraphLockMemo {
  const memo: RecordedGraphLockMemo = new Map();
  Object.defineProperty(memo, GRAPH_LOCK_MEMO_OWNER, { value: session });
  return memo;
}

/**
 * THE gate every path that reads, fills or carries a memo passes it through,
 * before any statement and only on a path that goes on to consult it: `memo`
 * when `target`, the surface the fence statement runs on, is a statement
 * surface of the session the memo was created for
 * ({@link isSessionStatementSurface}), refused otherwise. A memo with no owner
 * was not made by {@link createRecordedGraphLockMemo} and is refused as well.
 *
 * The test is on the backend `target` is and was derived from, never on a
 * value read off one of its members: a backend may hand out a new command
 * port wrapper on every read of the same pinned transaction.
 */
function ownGraphLockMemo(
  target: FenceTarget,
  graphId: string,
  memo: OwnedGraphLockMemo | undefined,
): RecordedGraphLockMemo | undefined {
  if (memo === undefined) return undefined;
  const owner = memo[GRAPH_LOCK_MEMO_OWNER];
  if (owner === undefined || !isSessionStatementSurface(owner, target)) {
    throw new CompilerInvariantError(
      "A graph-lock memo filled on one transaction cannot serve another.",
      { graphId },
    );
  }
  return memo;
}

/**
 * Seeds the session's single-flight memo (`memo`, when a capture scope bound
 * one) after another statement acquired the same transaction-scoped graph
 * lock.
 *
 * The combined schema/graph fence is the only caller
 * ({@link acquiredGraphWriteLockFromCombinedFence}): it is reached only after
 * its statement succeeds. An existing entry is never replaced — it may be an
 * in-flight acquisition whose rejection must retain the ordinary
 * eviction/error semantics.
 */
function memoizeAcquiredRecordedGraphWriteLock(
  target: FenceTarget,
  graphLocks: RecordedGraphLockMemo | undefined,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
): void {
  const memo = ownGraphLockMemo(target, graphId, graphLocks);
  if (memo === undefined || memo.has(graphId)) return;
  memo.set(graphId, Promise.resolve(acquisition));
}

/** The operation a stale-snapshot refusal of the graph write fence names. */
const GRAPH_WRITE_FENCE_OPERATION = "per-graph write fence";

/**
 * THE one owner of what a failed graph-write fence statement raises, shared by
 * the portable acquisitions below and the fused schema + graph fence
 * (`write-transaction.ts`).
 *
 * A deciding acquisition advances the graph's fence row, so a session at a
 * snapshot isolation whose snapshot predates another decider's commit is
 * refused by the engine with a serialization failure — on purpose: the
 * decision that session would go on to make reads a graph it can no longer
 * see. That refusal is reported as a {@link TransactionConflictError} carrying
 * the driver error as `cause`, so the owner of the transaction recognizes it
 * whichever driver raised it: `runRetriedUnit` re-runs a unit the library
 * owns, and a caller that owns the transaction re-runs it from the top. Any
 * other failure propagates unchanged.
 */
export async function acquiringGraphWriteFence<T>(
  source: ScopedStatementSource,
  acquire: () => Promise<T>,
): Promise<T> {
  return acquiringOn(fenceTargetOf(source), acquire);
}

async function acquiringOn<T>(
  target: FenceTarget,
  acquire: () => Promise<T>,
): Promise<T> {
  try {
    return await acquire();
  } catch (error) {
    if (!isSerializationFailure(error, target)) throw error;
    throw new TransactionConflictError(
      { operation: GRAPH_WRITE_FENCE_OPERATION, attempts: 1 },
      { cause: error },
    );
  }
}

type KeyedGraphWriteFence = Extract<WriteFencePlan, { kind: "lock" | "row" }>;

async function executeGraphWriteFenceStatement(
  source: StatementSource,
  target: FenceTarget,
  statement: SqlFragment,
): Promise<GraphWriteFenceAcquisition> {
  const rows = await acquiringOn(target, () =>
    dispatch<Readonly<Record<string, unknown>>>(
      source,
      "execute",
      asControlSql(asCompiledRowsSql(statement)),
    ),
  );
  return readGraphWriteFenceAcquisition(rows[0]);
}

/**
 * The keyed fence a recorded-graph acquisition takes on `target`, or
 * `undefined` when nothing is taken: a writer slot — or, under
 * `caller-serialized`, the deployment's own serialization promise — can
 * serialize ordinary row work, but neither is an advisory acquisition bound to
 * this graph/port, and it cannot authorize the PostgreSQL convergence command.
 */
function keyedRecordedGraphFence(
  target: FenceTarget,
  operation: string,
): KeyedGraphWriteFence | undefined {
  const plan = resolveWriteFencePlan(target);
  const fence = requireWriteFence(plan, operation, "keyed");
  switch (fence.kind) {
    case "engine-serialized":
    case "caller-serialized": {
      return undefined;
    }
    case "lock":
    case "row": {
      return fence;
    }
    default: {
      return fence satisfies never;
    }
  }
}

/**
 * Whether {@link lockRecordedGraphWrite} on `target` writes: under a `row`
 * write fence the per-graph lock is an upsert of the graph's fence row, which
 * a transaction opened `read_only` must not run (PostgreSQL rejects it with
 * `25006`; SQLite would let it write). Every other plan takes no row: an
 * advisory lock, the engine's writer slot or the caller's serialization.
 */
export function recordedGraphWriteLockWrites(
  source: ScopedStatementSource,
): boolean {
  return (
    keyedRecordedGraphFence(fenceTargetOf(source), "recorded graph write")
      ?.kind === "row"
  );
}

/**
 * Takes the per-graph write fence: the keyed exclusion and the session's
 * isolation fact, and nothing else. Under an advisory `lock` plan the graph's
 * fence row is left alone — a holder that only captures history, advances a
 * revision or writes a claim-backed constraint decides nothing the row could
 * protect, so it pays for no row write. A holder that goes on to make a
 * lock-only decision takes {@link lockRecordedGraphDecision} instead, or on
 * top of this.
 */
export async function lockRecordedGraphWrite(
  source: StatementSource,
  graphId: string,
  graphLocks: RecordedGraphLockMemo | undefined,
): Promise<GraphWriteLock> {
  return lockGraphWriteOn(source, graphId, graphLocks);
}

async function lockGraphWriteOn(
  source: StatementSource,
  graphId: string,
  graphLocks: RecordedGraphLockMemo | undefined,
): Promise<GraphWriteLock> {
  const fence = keyedRecordedGraphFence(
    fenceTargetOf(source),
    "recorded graph write",
  );
  if (fence === undefined) return uncapturedGraphWriteLock();
  return withKernelStep(source, async (stepSource, operation) => {
    const target = fenceTargetOf(stepSource);
    const port = graphCommandPortOf(stepSource);
    const memo = ownGraphLockMemo(target, graphId, graphLocks);
    const acquire = (): Promise<GraphWriteFenceAcquisition> =>
      executeGraphWriteFenceStatement(
        stepSource,
        target,
        fence.sql.acquireKeyedWithIsolation(
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
          graphId,
        ),
      );
    if (memo === undefined) {
      return mintGraphWriteLock(
        stepSource,
        operation,
        port,
        graphId,
        await acquire(),
        undefined,
      );
    }
    let pending = memo.get(graphId);
    if (pending === undefined) {
      pending = acquire().catch((error: unknown) => {
        memo.delete(graphId);
        throw error;
      });
      memo.set(graphId, pending);
    }
    const acquisition = await pending;
    return mintGraphWriteLock(
      stepSource,
      operation,
      port,
      graphId,
      acquisition,
      memo,
    );
  });
}

/**
 * THE refusal of a held lock paired with another session's memo. A lock
 * carries the memo of the session that took it, so a held lock and a session
 * memo that disagree are a lock from one session handed to a decision of
 * another; that is refused, before any statement, rather than resolved in
 * favour of either. It compares the two values and reads neither memo, so it
 * runs before every return that hands `held` back, an already advanced fence
 * included.
 */
function assertDecisionLockOfSession(
  graphId: string,
  held: GraphWriteLock | undefined,
  sessionGraphLocks: RecordedGraphLockMemo | undefined,
): void {
  const heldGraphLocks = held?.graphLocks;
  if (
    heldGraphLocks !== undefined &&
    sessionGraphLocks !== undefined &&
    heldGraphLocks !== sessionGraphLocks
  ) {
    throw new CompilerInvariantError(
      "A graph write lock taken in one transaction session cannot serve a lock-only decision of another session.",
      { graphId },
    );
  }
}

/**
 * The single-flight memo a lock-only decision reads and updates: the memo of
 * the caller's session when it names one, otherwise the one `held` was taken
 * into ({@link assertDecisionLockOfSession} has already refused a pair that
 * disagrees). Whichever memo it is, it must be this transaction's
 * ({@link ownGraphLockMemo}): a memo filled on another transaction, named on
 * its own or carried by that transaction's lock, would hand this one
 * acquisitions it never made.
 */
function decisionGraphLockMemo(
  target: FenceTarget,
  graphId: string,
  held: GraphWriteLock | undefined,
  sessionGraphLocks: RecordedGraphLockMemo | undefined,
): RecordedGraphLockMemo | undefined {
  return ownGraphLockMemo(
    target,
    graphId,
    sessionGraphLocks ?? held?.graphLocks,
  );
}

/**
 * The per-graph write fence of a holder about to make a LOCK-ONLY DECISION —
 * an edge-acyclicity probe, a composition whole's parts closure, a match-key
 * convergence: the keyed exclusion AND the advance of the graph's fence row.
 *
 * Every decider advances the row and only deciders do. That is what lets a
 * decider at a snapshot isolation be trusted: its row write fails with a
 * serialization failure when another decider committed after its snapshot.
 * And it is why a decider at read committed must advance the row too — it is
 * the "other decider" of someone else's stale snapshot.
 *
 * `held` is the fence evidence the caller already works under. Evidence that
 * the row was advanced is returned as it is, at no statement, after the
 * lock's graph and issuing transaction are verified: a lock earned on another
 * transaction is refused, whatever command port the two handles expose. Evidence of the
 * exclusion alone is upgraded by re-issuing the deciding acquisition, which
 * re-enters the exclusion this transaction holds and advances the row behind
 * it. With no `held`, this is the acquisition itself, in one statement.
 *
 * Two cases yield evidence with no advanced row: a serialized engine or
 * deployment, which has no stale snapshot to detect, and an advisory fence
 * naming no fences relation, on which
 * {@link assertFenceAcquisitionIsFresh} then refuses a snapshot isolation. A
 * `held` lock carrying no coordination is a frame that holds no keyed fence —
 * a serialized engine's, or a lock-free plan-time read; it is returned
 * unchanged rather than fenced late, out of lock order.
 */
export async function lockRecordedGraphDecision(
  source: ScopedStatementSource,
  graphId: string,
  held?: GraphWriteLock,
  // The memo of the caller's session; defaults to the one `held` was taken
  // into, and must be that one when both are present.
  sessionGraphLocks?: RecordedGraphLockMemo,
): Promise<GraphWriteLock> {
  return lockGraphDecisionOn(source, graphId, held, sessionGraphLocks);
}

async function lockGraphDecisionOn(
  source: StatementSource,
  graphId: string,
  held: GraphWriteLock | undefined,
  sessionGraphLocks: RecordedGraphLockMemo | undefined,
): Promise<GraphWriteLock> {
  // A frame that holds no keyed fence cannot acquire one out of lock order.
  if (held !== undefined && !isKeyedGraphWriteLock(held)) return held;
  return withKernelStep(source, async (stepSource, operation) => {
    const heldDecision =
      held === undefined ? undefined : (
        presentGraphWriteLockOn(
          stepSource,
          operation,
          graphId,
          held,
          "post-fence-commits",
        )
      );
    if (heldDecision?.decision === "evidence-refused") {
      throw graphWriteLockRefusedError(graphId, heldDecision.refusal);
    }
    const heldAcquisition = heldDecision?.acquisition;
    const target = fenceTargetOf(stepSource);
    const fence = keyedRecordedGraphFence(target, "recorded graph write");
    if (fence === undefined) return held ?? uncapturedGraphWriteLock();
    assertDecisionLockOfSession(graphId, held, sessionGraphLocks);
    const memo = decisionGraphLockMemo(
      target,
      graphId,
      held,
      sessionGraphLocks,
    );
    if (held !== undefined && heldAcquisition?.fenceRow === "advanced") {
      return held;
    }
    const memoized = memo?.get(graphId);
    if (memoized !== undefined) {
      const acquisition = await memoized;
      if (acquisition.fenceRow === "advanced") {
        return mintGraphWriteLock(
          stepSource,
          operation,
          graphCommandPortOf(stepSource),
          graphId,
          acquisition,
          memo,
        );
      }
    }
    const { acquireKeyedSnapshotFence } = fence.sql;
    if (acquireKeyedSnapshotFence === undefined) {
      return held ?? lockGraphWriteOn(stepSource, graphId, memo);
    }
    // Read before the fence statement: a source without a port is refused
    // before anything runs.
    const port = graphCommandPortOf(stepSource);
    const pending = executeGraphWriteFenceStatement(
      stepSource,
      target,
      acquireKeyedSnapshotFence(
        RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
        graphId,
      ),
    );
    if (memo === undefined) {
      return mintGraphWriteLock(
        stepSource,
        operation,
        port,
        graphId,
        await pending,
        undefined,
      );
    }
    // The memo is what a later frame of this transaction reads, and what the
    // recorded savepoint coordinator checkpoints: a rollback to a savepoint
    // taken before this statement restores the entry it replaced, so the row
    // advance that rollback undid is not remembered as done.
    const memoizedPending = pending.catch((error: unknown) => {
      if (memo.get(graphId) === memoizedPending) {
        if (memoized === undefined) memo.delete(graphId);
        else memo.set(graphId, memoized);
      }
      throw error;
    });
    memo.set(graphId, memoizedPending);
    return mintGraphWriteLock(
      stepSource,
      operation,
      port,
      graphId,
      await memoizedPending,
      memo,
    );
  });
}

/**
 * THE gate of a decision the per-graph write fence alone protects — a read
 * with no claim row behind it, such as the edge-acyclicity probe or a whole
 * delete's parts closure. Called before that read, by every site that makes
 * one.
 *
 * It does the two things such a decision needs, in order, so no site can do
 * one without the other: advance the graph's fence row under `held`
 * ({@link lockRecordedGraphDecision}), then require that this session observes
 * the deciders that held the fence before it
 * ({@link assertFenceAcquisitionIsFresh}).
 *
 * @throws TransactionConflictError when another decider committed after this
 *   session's snapshot
 * @throws ConfigurationError carrying `refusal.code` when the fence cannot
 *   show this session's snapshot to be fresh
 */
export async function fenceLockOnlyDecision(
  source: StatementSource,
  graphId: string,
  held: GraphWriteLock,
  refusal: Readonly<{ code: string; subject: string }>,
): Promise<void> {
  await withKernelStep(source, async (stepSource, operation) => {
    const lock = await lockGraphDecisionOn(
      stepSource,
      graphId,
      held,
      undefined,
    );
    const decision = presentGraphWriteLockOn(
      stepSource,
      operation,
      graphId,
      lock,
      "post-fence-commits",
    );
    if (decision === undefined) return;
    if (decision.decision === "evidence-refused") {
      throw graphWriteLockRefusedError(graphId, decision.refusal);
    }
    if (decision.decision === "stale-snapshot") {
      assertFenceAcquisitionIsFresh(graphId, decision.acquisition, refusal);
    }
  });
}

function failInvalidClock(value: unknown, cause?: unknown): never {
  throw new ConfigurationError(
    "Recorded clock row contained an invalid revision or wall time",
    { value },
    {
      cause,
      suggestion:
        "Run migrateLegacyRecordedTime() before using recorded-time tables created by the timestamp-only preview schema.",
    },
  );
}

function recordedClockRevision(value: unknown): number {
  const revision = decodeRevisionColumn(value);
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < RECORDED_MIN_REVISION ||
    revision >= RECORDED_MAX_REVISION
  ) {
    return failInvalidClock(value);
  }
  return revision;
}

function recordedClockWallTime(value: unknown): string {
  return canonicalizeDatabaseTimestamp(value) ?? failInvalidClock(value);
}

function recordedClockParts(row: ClockRow): RecordedClockParts | undefined {
  const revision = recordedClockRevision(row.revision);
  if (revision === RECORDED_MIN_REVISION) return undefined;
  return { revision, recordedAt: recordedClockWallTime(row.recorded_at) };
}

function revisionAfter(clockRevision: number | undefined): number {
  return clockRevision === undefined ?
      RECORDED_FIRST_REVISION
    : clockRevision + 1;
}

/**
 * The revision the graph's next recorded commit will be allocated — the
 * committed clock plus one, or the first revision when the graph has no clock
 * row yet. It is also the highest floor that can truthfully be stated over the
 * graph's own history: nothing on this graph's axis exists at or above it, and
 * everything the graph records afterwards lands at or above it. One owner for
 * the allocation itself and for every reader that reasons about that floor.
 */
export async function readNextRecordedRevision(
  target: StatementSource,
  schema: SqlSchema,
  graphId: string,
): Promise<number> {
  const clock = await runRecordedClockParts(
    sourceExecutor(target),
    schema,
    graphId,
  );
  return revisionAfter(clock?.revision);
}

function nextRecordedCommitParts(
  previous: RecordedClockParts | undefined,
): RecordedClockParts {
  const wallTime = nowIso();
  const revision = revisionAfter(previous?.revision);
  if (previous === undefined) return { revision, recordedAt: wallTime };

  return {
    revision,
    // Keep diagonal replay cumulative across backward clock corrections without
    // manufacturing a new millisecond for same-ms commits. Throughput can make
    // this component repeat, never run ahead of the greatest observed wall time.
    recordedAt: nonDecreasingWallTime(wallTime, previous.recordedAt),
  };
}

function nonDecreasingWallTime(current: string, previous: string): string {
  if (current < previous) return previous;
  return current;
}

/**
 * Reads the recorded-time high-water mark for a graph — the latest committed
 * recorded instant. Exported so {@link Store.recordedNow} can hand callers a
 * deterministic `asOfRecorded` anchor. Accepts any read-capable backend or
 * transaction.
 */
export async function readRecordedClock(
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedInstant | undefined> {
  return recordedClockFromState(
    await runRecordedClockState(portExecutor(target), schema, graphId),
    schema,
    graphId,
  );
}

/** {@link readRecordedClock}, sent through `source`. */
export async function readRecordedClockFrom(
  source: OperationEntry,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedInstant | undefined> {
  return recordedClockFromState(
    await runRecordedClockState(sourceExecutor(source), schema, graphId),
    schema,
    graphId,
  );
}

async function recordedClockFromState(
  state: RecordedClockState,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedInstant | undefined> {
  if (state.clock === undefined || state.originRow === undefined)
    return undefined;
  const parts = recordedClockParts(state.clock);
  if (parts === undefined) return undefined;
  const origin = revisionOriginFromRow(state.originRow, graphId);
  return createRecordedInstant(
    parts.revision,
    parts.recordedAt,
    await recordedAnchorOwner(schema, origin),
  );
}

async function runRecordedClockParts(
  execute: RowsExecutor,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedClockParts | undefined> {
  const rows = await execute<ClockRow>(
    asCompiledSelectSql(sql`
      SELECT revision, recorded_at
      FROM ${schema.recordedClockTable}
      WHERE graph_id = ${graphId}
    `),
  );
  const row = rows[0];
  return row === undefined ? undefined : recordedClockParts(row);
}

/**
 * Reads the durable, random origin assigned to one graph's revision clock.
 * The origin namespaces an otherwise graph-local revision anchor, so a
 * branch cannot mistake another store's coincident clock value for its base.
 */
export async function readRevisionOrigin(
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<string | undefined> {
  const state = await runRevisionOriginState(
    portExecutor(target),
    schema,
    graphId,
  );
  return state.origin;
}

/** {@link readRevisionOrigin}, sent through `source`. */
export async function readRevisionOriginFrom(
  source: StatementSource,
  schema: SqlSchema,
  graphId: string,
): Promise<string | undefined> {
  const state = await runRevisionOriginState(
    sourceExecutor(source),
    schema,
    graphId,
  );
  return state.origin;
}

/** Return the origin and any requested isolation evidence from the same session SELECT. */
export function readRevisionOriginState(
  target: StatementSource,
  schema: SqlSchema,
  graphId: string,
  isolationExpression?: SqlFragment,
): Promise<RevisionOriginState> {
  return runRevisionOriginState(
    sourceExecutor(target),
    schema,
    graphId,
    isolationExpression,
  );
}

/** {@link readRevisionOriginState}, sent through `source`. */
export function readRevisionOriginStateFrom(
  source: OperationEntry,
  schema: SqlSchema,
  graphId: string,
  isolationExpression?: SqlFragment,
): Promise<RevisionOriginState> {
  return runRevisionOriginState(
    sourceExecutor(source),
    schema,
    graphId,
    isolationExpression,
  );
}

async function runRevisionOriginState(
  execute: RowsExecutor,
  schema: SqlSchema,
  graphId: string,
  isolationExpression?: SqlFragment,
): Promise<RevisionOriginState> {
  const rows = await execute<
    RevisionOriginRow & Readonly<{ transaction_isolation: unknown }>
  >(
    asCompiledSelectSql(sql`
      SELECT origin${isolationExpression === undefined ? sql`` : sql`, ${isolationExpression} AS transaction_isolation`}
      FROM ${schema.revisionOriginsTable}
      WHERE graph_id = ${graphId}
    `),
  );
  return {
    origin: revisionOriginFromRow(rows[0], graphId),
    isolation: normalizeGraphCommandIsolation(rows[0]?.transaction_isolation),
  };
}

/** One validation of persisted origin state for readers and allocators. */
function revisionOriginFromRow(
  first: RevisionOriginRow,
  graphId: string,
): string;
function revisionOriginFromRow(
  first: RevisionOriginRow | undefined,
  graphId: string,
): string | undefined;
function revisionOriginFromRow(
  first: RevisionOriginRow | undefined,
  graphId: string,
): string | undefined {
  if (first === undefined) return undefined;
  if (typeof first.origin !== "string" || first.origin.length === 0) {
    throw new ConfigurationError(
      "Revision origin row contained an invalid origin",
      { graphId, origin: first.origin },
    );
  }
  return first.origin;
}

/**
 * Ensures the origins relation exists and refuses a backend that cannot
 * bootstrap it. Runs the same `ensureRevisionOriginsTable` DDL member
 * {@link ensureRevisionOrigin} bootstraps from — exported separately (rather
 * than folded into a single ensure-and-write call) because that member is a
 * schema-DDL operation, never projected onto an open `transaction()` handle:
 * a caller that needs a row change inside a transaction (`Store.clear()`
 * pairing this with {@link resetRevisionOrigin}) must ensure the table on
 * the ROOT backend, BEFORE opening that transaction, then touch the row
 * inside it.
 */
export async function ensureRevisionOriginsRelation(
  target: RevisionOriginBackend,
  verdict: BundleVerdictOf<typeof RECORDED_REVISION_ORIGINS>,
): Promise<void> {
  if (!verdict.supported) {
    throw new ConfigurationError(
      "Revision tracking requires a backend that can bootstrap revision origins.",
      { dialect: target.dialect },
      {
        suggestion:
          "Use a built-in SQLite/PostgreSQL backend, or implement ensureRevisionOriginsTable on the custom backend.",
      },
    );
  }
  const relationOwner = gatewaySessionBackend(target);
  if (ENSURED_ORIGINS_RELATIONS.has(relationOwner)) return;
  const { ensureRevisionOriginsTable: ensureTable } =
    recordedRevisionOriginsMembers(target, verdict);
  await ensureTable();
  ENSURED_ORIGINS_RELATIONS.add(relationOwner);
}

/**
 * Backends whose origins relation this process has already ensured. The
 * relation is DDL (`CREATE TABLE IF NOT EXISTS`) and a table never goes
 * away once created, so ensuring it once per backend object is enough (once
 * per session backend under the write gateway, whose call layers are minted
 * per root call: `gatewaySessionBackend`); the
 * origin ROW is read fresh on every call because `Store.clear()` rotates
 * it, and that freshness is what callers of {@link ensureRevisionOrigin}
 * pay for — not a DDL round trip per mint.
 */
const ENSURED_ORIGINS_RELATIONS = new WeakSet<object>();

/**
 * Returns a graph's durable revision-origin nonce, creating it exactly once.
 * The unique graph-id row makes concurrent first readers converge on the
 * winner's origin rather than manufacturing incompatible anchors.
 */
export async function ensureRevisionOrigin(
  target: RevisionOriginBackend & LegacyStatementSource,
  verdict: BundleVerdictOf<typeof RECORDED_REVISION_ORIGINS>,
  schema: SqlSchema,
  graphId: string,
): Promise<string> {
  const readOnlyGraph = nativeBackendReadOnlyGraph(target);
  if (readOnlyGraph !== undefined) {
    const { origin: existing } = await runRevisionOriginState(
      sourceExecutor(target),
      schema,
      graphId,
    );
    if (existing !== undefined) return existing;
    throw transactionWriteAccessRefusal(
      "store.allocationOwner()",
      readOnlyGraph,
      "Initialize the allocation owner outside the read-only transaction.",
    );
  }
  await ensureRevisionOriginsRelation(target, verdict);
  return ensureRevisionOriginRow(target, schema, graphId);
}

/**
 * The row-only half of {@link ensureRevisionOrigin}: reads or mints the origin
 * row without touching relation DDL, so it is safe on an open transaction whose
 * origins relation already exists (every bundled backend installs it with the
 * base schema). The unique graph-id row still makes concurrent minters converge.
 */
export async function ensureRevisionOriginRow(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
): Promise<string> {
  const { origin: existing } = await runRevisionOriginState(
    sourceExecutor(target),
    schema,
    graphId,
  );
  if (existing !== undefined) return existing;
  return initializeRevisionOriginRow(target, schema, graphId);
}

/** Mint after an observed absence, then reread the winner of concurrent initialization. */
async function initializeRevisionOriginRow(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
): Promise<string> {
  await executeStatement(
    target,
    sql`
      INSERT INTO ${schema.revisionOriginsTable} (graph_id, origin)
      VALUES (${graphId}, ${generateId()})
      ON CONFLICT (graph_id) DO NOTHING
    `,
  );
  const { origin } = await runRevisionOriginState(
    sourceExecutor(target),
    schema,
    graphId,
  );
  if (origin !== undefined) return origin;
  throw new ConfigurationError(
    "Revision origin was not persisted after initialization.",
    { graphId, dialect: operationFacts(target).dialect },
  );
}

/**
 * Deletes a graph's durable revision-origin row so the next
 * {@link ensureRevisionOrigin} call mints a fresh nonce. Row-write only
 * (`execute`/`executeStatement`, the same narrow surface
 * {@link readRecordedClock} needs) — deliberately NOT the DDL-capable
 * {@link RevisionOriginBackend} `ensureRevisionOrigin` takes, so this is
 * safe to call on an open `transaction()` handle. A caller whose origins
 * table might not exist yet must call {@link ensureRevisionOriginsRelation}
 * on the root backend first (`Store.clear()` does, before opening its
 * transaction).
 *
 * `Store.clear()` calls this inside the same transaction as `clearGraph`:
 * the recorded clock (and, for a non-capturing revision-tracked store, its
 * immediate reseed) restarts numbering from the same low values every
 * clear, so leaving the origin row untouched would let a graph repopulated
 * to the same revision COUNT after a clear silently reconstruct the exact
 * `base@V` anchor a pre-clear branch forked from — schema half unchanged,
 * origin unchanged, revision numbering coincidentally realigned. Rotating
 * the origin here is what makes that recurrence impossible: every mint
 * after this point draws a new random nonce, so no later anchor can equal
 * one minted before the clear.
 */
export async function resetRevisionOrigin(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
): Promise<void> {
  await executeStatement(
    target,
    sql`
      DELETE FROM ${schema.revisionOriginsTable}
      WHERE graph_id = ${graphId}
    `,
  );
}

/**
 * Persists a graph's clock row, SELF-FENCED against a backward move.
 *
 * The per-graph revision is the total order every recorded instant is read
 * back in, so lowering it re-issues instants that were already handed out —
 * silent corruption of recorded-time ordering, not a loud failure. The row
 * therefore refuses the write itself instead of trusting whoever computed the
 * value: the conflict update applies only when the proposed revision strictly
 * advances the stored one. A caller that read the clock outside the lock and
 * lost the race becomes a no-op here (and is refused by
 * {@link assertRecordedClockAdvanced}) rather than a rollback of the clock.
 *
 * One predicate for both dialects: SQLite and PostgreSQL share the
 * `ON CONFLICT ... DO UPDATE ... WHERE` form and the `excluded.` alias for the
 * proposed row. The stored row is qualified by table name so neither engine has
 * to resolve a bare `revision` against two candidate rows.
 */
async function writeRecordedClock(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  parts: RecordedClockParts,
): Promise<void> {
  await executeStatement(
    target,
    sql`
      INSERT INTO ${schema.recordedClockTable} (graph_id, revision, recorded_at)
      VALUES (${graphId}, ${parts.revision}, ${parts.recordedAt})
      ON CONFLICT (graph_id) DO UPDATE
      SET revision = excluded.revision, recorded_at = excluded.recorded_at
      WHERE ${schema.recordedClockTable}.revision < excluded.revision
    `,
  );
}

/**
 * Confirms the fenced UPSERT actually took the allocated revision.
 *
 * Runs only on the `previousRevision` path — the one where the caller, not this
 * module, supplied the clock's previous value. There the fence alone is not
 * enough: it protects the ROW, but the allocated instant has already been
 * computed from the caller's claim and would be returned as if committed,
 * stamping rows with an instant the clock never reached. An allocation that the
 * row declined is refused here instead of reported.
 *
 * WHY THE OTHER ARM NEEDS NO RE-READ, and why that is a property rather than an
 * assumption: when `previousRevision` is absent the value is read by
 * {@link runRecordedClockState} AFTER {@link lockRecordedClock}, inside the
 * same transaction that then writes — a real fence on both dialects
 * (`pg_advisory_xact_lock`; SQLite's seed-UPSERT or the enclosing
 * `BEGIN IMMEDIATE`). Those constructs are transaction-scoped, so the fence
 * would be vacuous on a backend with no transactions — but such a backend can
 * never reach here: `assertRevisionTrackableBackend` refuses
 * `revisionTracking` (and therefore `history`, which implies it) at Store
 * construction unless `capabilities.execution.interactiveTransactions` is set. Adding the re-read to
 * that arm would put an unfalsifiable extra SELECT on every captured write.
 */
async function assertRecordedClockAdvanced(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  revision: number,
): Promise<void> {
  const stored = await runRecordedClockParts(
    sourceExecutor(target),
    schema,
    graphId,
  );
  if (stored?.revision === revision) return;
  throw new ConfigurationError(
    "Recorded commit allocation was refused: the supplied previous revision was stale, so the write would have moved the graph's revision clock backward.",
    { graphId, allocatedRevision: revision, storedRevision: stored?.revision },
    {
      suggestion:
        "Read the previous revision inside the same transaction that allocates the commit (omit previousRevision), or hold the per-graph write lock across the read and the allocation.",
    },
  );
}

async function lockRecordedClock(
  source: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
): Promise<void> {
  // Serialize the read/advance/write sequence per graph. Without this,
  // concurrent transactions can read the same previous clock value and
  // allocate the same recorded instant.
  const plan = operationFacts(source).writeFencePlan;
  const fence = requireWriteFence(plan, "recorded clock allocation", "keyed");
  switch (fence.kind) {
    case "lock":
    case "row": {
      await dispatch(
        source,
        "execute",
        asControlSql(
          asCompiledRowsSql(
            fence.sql.acquireKeyed(
              RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE,
              graphId,
            ),
          ),
        ),
      );
      return;
    }
    case "engine-serialized": {
      // SQLite: the seed-UPSERT exists only to take the clock row's write lock
      // before reading when the enclosing transaction did NOT already hold one.
      // Bundled transactions open BEGIN IMMEDIATE, so the lock is already held.
      if (ownsWriteLock) return;
      await executeStatement(
        source,
        sql`
          INSERT INTO ${schema.recordedClockTable} (graph_id, revision, recorded_at)
          VALUES (${graphId}, ${RECORDED_MIN_REVISION}, ${RECORDED_MIN_TIME})
          ON CONFLICT (graph_id) DO UPDATE SET revision = revision
        `,
      );
      return;
    }
    case "caller-serialized": {
      // Unlike `engine-serialized`, this is never conditional on
      // `ownsWriteLock`: the seed-UPSERT above exists to take a row-level
      // write lock SQLite's `BEGIN IMMEDIATE` might not already hold, which
      // is a proof about that one engine's transaction, not about this
      // declaration. `caller-serialized` is the deployment's own promise
      // that no other client writes to this database at all, so there is no
      // concurrent writer for a seed row to exclude regardless of which
      // transaction opened this one.
      return;
    }
    default: {
      fence satisfies never;
    }
  }
}

/**
 * Narrows a parsed `previousRevision` to TypeGraph's own numeric clock shape.
 * This module allocates ONLY TypeGraph-owned commits — an engine-native
 * backend never touches a TypeGraph clock at all, so it never reaches
 * `allocateRecordedCommit` — so a caller-supplied `previousRevision` that
 * parses as an engine-native (`e1`) anchor can only be a caller mistake.
 */
function requireTypeGraphClockParts(
  parts: ReturnType<typeof parseRecordedInstant>,
): RecordedClockParts {
  if (parts.kind !== "typegraph") {
    throw new ConfigurationError(
      "allocateRecordedCommit's previousRevision must be a TypeGraph-owned recorded instant.",
      { revisionKind: parts.kind },
    );
  }
  return parts;
}

async function allocateRecordedCommitInternal(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
  previousRevision?: string,
  retainAnchor = false,
): Promise<AllocatedRecordedCommit> {
  await lockRecordedClock(target, schema, graphId, ownsWriteLock);
  const state = await runRecordedClockState(
    sourceExecutor(target),
    schema,
    graphId,
  );
  const previous =
    previousRevision === undefined ?
      state.clock === undefined ?
        undefined
      : recordedClockParts(state.clock)
    : requireTypeGraphClockParts(
        parseRecordedInstant(previousRevision, "previous recorded revision"),
      );
  const { revision, recordedAt } = nextRecordedCommitParts(previous);
  if (revision >= RECORDED_MAX_REVISION) {
    throw new ConfigurationError(
      `Recorded commit clock reached the open revision sentinel ${RECORDED_MAX_REVISION}`,
      { graphId, revision },
      {
        suggestion:
          "Start a new graph before exhausting the per-graph recorded revision space.",
      },
    );
  }
  const origin =
    revisionOriginFromRow(state.originRow, graphId) ??
    (await initializeRevisionOriginRow(target, schema, graphId));
  const instant = createRecordedInstant(
    revision,
    recordedAt,
    await recordedAnchorOwner(schema, origin),
  );
  await writeRecordedClock(target, schema, graphId, { revision, recordedAt });
  if (
    retainAnchor &&
    operationFacts(target).capabilities.recordedAnchorLookup === true
  ) {
    await executeStatement(
      target,
      sql`
        INSERT INTO ${recordedAnchorsTable(schema)} (graph_id, origin, revision, recorded_at)
        VALUES (${graphId}, ${origin}, ${revision}, ${recordedAt})
      `,
    );
  }
  if (previousRevision !== undefined) {
    await assertRecordedClockAdvanced(target, schema, graphId, revision);
  }
  return { instant, revision, recordedAt };
}

/**
 * Advances the durable graph revision after a successful live-store write.
 *
 * Revision tracking deliberately reuses the monotonic per-graph revision already
 * owned by recorded-time capture. The write path holds the graph write lock
 * before this runs. Callers additionally state whether their SQLite
 * transaction owns the write lock so `allocateRecordedCommit` can skip its
 * redundant seed-UPSERT only on bundled `BEGIN IMMEDIATE` paths. It preserves
 * monotonicity independently of wall-clock behavior. History capture calls
 * `allocateRecordedCommit` during its own flush instead, so a captured write
 * remains one revision rather than being advanced twice.
 */
export async function advanceRevisionClock(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
  previousRevision?: string,
): Promise<string> {
  const commit = await allocateRecordedCommit(
    target,
    schema,
    graphId,
    ownsWriteLock,
    previousRevision,
  );
  return commit.instant;
}

/** All allocator entry points translate missing upgraded relations consistently. */
export function allocateRecordedCommit(
  target: RecordedClockSource,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
  previousRevision?: string,
  retainAnchor = false,
): Promise<AllocatedRecordedCommit> {
  return withRecordedRelationsPrecondition(
    allocateRecordedCommitInternal(
      target,
      schema,
      graphId,
      ownsWriteLock,
      previousRevision,
      retainAnchor,
    ),
    { dialect: operationFacts(target).dialect, surface: "recorded-allocation" },
  );
}
