import { RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE } from "../../backend/advisory-lock-namespaces";
import { recordedRevisionOriginsMembers } from "../../backend/capabilities/bind";
import { type RECORDED_REVISION_ORIGINS } from "../../backend/capabilities/bundle-registry";
import { resolveRecordedCommitExecution } from "../../backend/capabilities/recorded-commit";
import type {
  RecordedNodeDeleteProgram,
  RecordedWriteProgram,
} from "../../backend/capabilities/recorded-write";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import {
  readCommittedPredicate,
  requireWriteFence,
  resolveFenceStatements,
  resolveWriteFencePlan,
  type WriteFencePlan,
} from "../../backend/capabilities/write-fence";
import {
  assertFenceAcquisitionIsFresh,
  graphCommandCoordinationAcquisition,
  mintGraphCommandCoordination,
  normalizeGraphCommandIsolation,
  readConditionalGraphWriteFenceAcquisition,
  readGraphWriteFenceAcquisition,
} from "../../backend/command-contract";
import { isBackendDerivedFrom } from "../../backend/derive-backend";
import { postgresFenceSql } from "../../backend/drizzle/postgres-fence-sql";
import { resolveNativeTransactionHandle } from "../../backend/native-transaction-handle";
import { isReadOnlyBackend } from "../../backend/read-only-backend";
import type {
  GraphBackend,
  GraphCommandCoordination,
  GraphCommandIsolation,
  GraphCommandPort,
  GraphWriteFenceAcquisition,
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
import { type SqlSchema } from "../../query/compiler/schema";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledReadRowsSql,
  asCompiledRowsSql,
  asCompiledWriteRowsSql,
} from "../../query/sql-intent";
import { canonicalizeDatabaseTimestamp, nowIso } from "../../utils/date";
import { generateId } from "../../utils/id";
import { decodeRevisionColumn } from "../../utils/revision-column";
import {
  isSerializationFailure,
  withRecordedRelationsPrecondition,
} from "../../utils/sql-errors";
import {
  nativeBackendReadOnlyGraph,
  transactionWriteAccessRefusal,
} from "../native-transaction-state";
import {
  isSessionStatementSurface,
  type OperationBackend,
  type StatementBackend,
  type TransactionSession,
} from "../operation-scope";
import { recordedAnchorOwner } from "../recorded-anchor-origin";
import {
  clockAdvanceStatement,
  createRecordedNodeDeleteProgram,
  createRecordedWriteProgram,
  type EmbeddedClockLock,
  NO_COMMIT_ENTRIES,
  RECORDED_MIN_REVISION,
  RECORDED_MIN_TIME,
  type RecordedCommitEntries,
  recordedCommitStatement,
  type RecordedWriteShape,
  retainAnchorStatement,
} from "./commit-statements";
import {
  decodeErasureFloor,
  type ErasureFloor,
  recordedErasureFloorValue,
  type RecordedHistoryMark,
} from "./erasure-floor";
import {
  assertRecordedCaptureIsolation,
  assertRecordedCaptureTransactionIsolation,
  executeStatement,
  recordedCaptureNeedsIsolationEvidence,
} from "./guards";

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
  erasureFloor: ErasureFloor | undefined;
}>;

/**
 * One clock/origin observation; presence is separate from persisted values.
 * Only a consumer of recorded history asks for the erasure floor.
 */
async function readRecordedClockState(
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
  observes: "clock" | "clock-and-erasure-floor" = "clock",
): Promise<RecordedClockState> {
  const erasureFloorColumn =
    observes === "clock" ?
      sql``
    : sql`, ${recordedErasureFloorValue(schema, graphId)} AS history_erasure_floor`;
  const [row] = await target.execute<
    ClockRow &
      RevisionOriginRow &
      Readonly<{
        clock_graph_id: unknown;
        origin_graph_id: unknown;
        history_erasure_floor?: unknown;
      }>
  >(
    asCompiledReadRowsSql(sql`
      SELECT clock.graph_id AS clock_graph_id, clock.revision, clock.recorded_at,
        origins.graph_id AS origin_graph_id, origins.origin${erasureFloorColumn}
      FROM (SELECT 1) seed
      LEFT JOIN ${schema.recordedClockTable} clock ON clock.graph_id = ${graphId}
      LEFT JOIN ${schema.revisionOriginsTable} origins ON origins.graph_id = ${graphId}
    `),
  );
  return {
    clock: typeof row?.clock_graph_id === "string" ? row : undefined,
    originRow: typeof row?.origin_graph_id === "string" ? row : undefined,
    erasureFloor: decodeErasureFloor(row?.history_erasure_floor, graphId),
  };
}

type RecordedClockBackend = Pick<
  GraphBackend,
  "capabilities" | "dialect" | "execute" | "executeStatement"
>;

type RevisionOriginBackend = Pick<
  GraphBackend,
  "dialect" | "ensureRevisionOriginsTable" | "execute" | "executeStatement"
>;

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

type GraphWriteLockEvidence = Readonly<{
  graphId: string;
  target: object;
  nativeTransaction: object | undefined;
  acquisition: GraphWriteFenceAcquisition;
}>;

type OwnedGraphWriteLock = GraphWriteLock &
  Readonly<{ evidence?: GraphWriteLockEvidence }>;

/**
 * Evidence is recorded on the acquired lock itself. A command port or
 * capture memo can be shared by wrappers, so neither can replace the native
 * transaction proof. Without an engine record only the exact issuing
 * backend and its direct derivation chain are trusted.
 */
function acquiredGraphWriteLock(
  target: Pick<GraphBackend, "commands">,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
  graphLocks: RecordedGraphLockMemo | undefined,
): GraphWriteLock {
  const evidence: GraphWriteLockEvidence = Object.freeze({
    graphId,
    target,
    nativeTransaction: resolveNativeTransactionHandle(target),
    acquisition,
  });
  const lock = {
    coordination: mintGraphCommandCoordination(
      target.commands,
      graphId,
      acquisition,
    ),
    graphLocks,
  } as GraphWriteLock;
  Object.defineProperty(lock, "evidence", { value: evidence });
  return Object.freeze(lock);
}

/** Reads the acquisition only on the graph and native transaction that earned it. */
export function graphWriteLockAcquisitionFor(
  target: object,
  graphId: string,
  lock: OwnedGraphWriteLock,
): GraphWriteFenceAcquisition | undefined {
  if (lock.coordination === undefined) return undefined;
  const evidence = lock.evidence;
  const owner =
    evidence?.nativeTransaction === undefined ?
      target === evidence?.target ||
      (evidence !== undefined && isBackendDerivedFrom(target, evidence.target))
    : resolveNativeTransactionHandle(target) === evidence.nativeTransaction;
  if (evidence?.graphId !== graphId || !owner) {
    throw new CompilerInvariantError(
      "A keyed graph write lock cannot serve another graph or transaction.",
      { graphId },
    );
  }
  return evidence.acquisition;
}

/**
 * Bind verified evidence to the exact port read by this command. A getter
 * may provide a different transparent wrapper for every dispatch.
 */
export function graphWriteLockCoordinationFor(
  target: object,
  graphId: string,
  lock: GraphWriteLock,
  port: GraphCommandPort,
): GraphCommandCoordination | undefined {
  const acquisition = graphWriteLockAcquisitionFor(target, graphId, lock);
  const coordination = lock.coordination;
  if (acquisition === undefined || coordination === undefined) return undefined;
  return (
      graphCommandCoordinationAcquisition(port, coordination, graphId) ===
        acquisition
    ) ?
      coordination
    : mintGraphCommandCoordination(port, graphId, acquisition);
}

/** Record a graph write fence acquired by a combined backend primitive. */
export function acquiredGraphWriteLockFromCombinedFence(
  target: Pick<GraphBackend, "commands" | "dialect">,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
  graphLocks: RecordedGraphLockMemo | undefined,
): GraphWriteLock {
  return acquiredGraphWriteLock(
    target,
    graphId,
    acquisition,
    ownGraphLockMemo(target, graphId, graphLocks),
  );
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
const CAPTURE_ISOLATION_EVIDENCE: unique symbol = Symbol(
  "typegraph.captureIsolationEvidence",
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

/** Whether the memo's session has been seen at an isolation capture admits. */
interface CaptureIsolationEvidence {
  observed: boolean;
}

/** A memo as {@link ownGraphLockMemo} reads its owner. */
type OwnedGraphLockMemo = RecordedGraphLockMemo &
  Readonly<{
    [GRAPH_LOCK_MEMO_OWNER]?: TransactionSession;
    [CAPTURE_ISOLATION_EVIDENCE]?: CaptureIsolationEvidence;
  }>;

/**
 * A new memo, bound to `session`, the transaction session it serves.
 *
 * It also carries that session's isolation evidence. A capture scope may only
 * write at read committed, and the statement that takes the graph lock reports
 * the isolation of the session it ran on, so the memo judges each acquisition
 * before recording it: no write frame ever works under a lock whose session
 * capture must refuse. `isolationObserved` states that the opener already
 * judged the session with a statement of its own. The fact is the
 * transaction's, not a savepoint's: PostgreSQL refuses to change the isolation
 * once a statement has run, so no rollback withdraws it.
 */
export function createRecordedGraphLockMemo(
  session: TransactionSession,
  isolationObserved = false,
): RecordedGraphLockMemo {
  const memo: RecordedGraphLockMemo = new Map();
  Object.defineProperty(memo, GRAPH_LOCK_MEMO_OWNER, { value: session });
  Object.defineProperty(memo, CAPTURE_ISOLATION_EVIDENCE, {
    value: { observed: isolationObserved } satisfies CaptureIsolationEvidence,
  });
  return memo;
}

type CaptureIsolationTarget = Pick<
  GraphBackend,
  "dialect" | "execute" | "fenceSql"
>;

/**
 * Whether the graph lock a capture scope takes on `target` before its first
 * write reports the session's isolation, so its opener owes no statement of
 * its own for it. A serialized fence takes no statement to report it in.
 */
export function graphLockReportsIsolation(
  target: Pick<GraphBackend, "capabilities" | "dialect">,
): boolean {
  if (!recordedCaptureNeedsIsolationEvidence(target.dialect)) return true;
  const { kind } = resolveWriteFencePlan(target);
  return kind === "lock" || kind === "row";
}

/** Whether the scope `memo` belongs to still owes its isolation evidence. */
export function owesCaptureIsolationEvidence(
  target: Pick<GraphBackend, "dialect">,
  memo: OwnedGraphLockMemo,
): boolean {
  return (
    recordedCaptureNeedsIsolationEvidence(target.dialect) &&
    memo[CAPTURE_ISOLATION_EVIDENCE]?.observed !== true
  );
}

/**
 * Requires the isolation evidence of the scope `memo` belongs to, reading it
 * with a statement of its own only when no acquisition supplied it. For work
 * of a capture scope that is not preceded by a graph lock taken into the memo.
 */
export function ensureCaptureIsolationEvidence(
  target: StatementBackend,
  memo: OwnedGraphLockMemo,
): Promise<void> {
  return readOwedIsolationEvidence(target, memo);
}

async function readOwedIsolationEvidence(
  target: CaptureIsolationTarget,
  memo: OwnedGraphLockMemo,
): Promise<void> {
  if (!owesCaptureIsolationEvidence(target, memo)) return;
  await assertRecordedCaptureTransactionIsolation(target);
  const evidence = memo[CAPTURE_ISOLATION_EVIDENCE];
  if (evidence !== undefined) evidence.observed = true;
}

/**
 * `acquisition`, once the session that made it is known to be at an isolation
 * capture admits; refused otherwise. An acquisition that reports no isolation
 * (a fence that spells none) says nothing either way and is followed by the
 * standalone read.
 */
async function admitCaptureAcquisition(
  target: CaptureIsolationTarget,
  memo: OwnedGraphLockMemo,
  acquisition: GraphWriteFenceAcquisition,
): Promise<GraphWriteFenceAcquisition> {
  if (!owesCaptureIsolationEvidence(target, memo)) return acquisition;
  if (acquisition.isolation === "unknown") {
    await readOwedIsolationEvidence(target, memo);
    return acquisition;
  }
  assertRecordedCaptureIsolation(acquisition.isolation);
  const evidence = memo[CAPTURE_ISOLATION_EVIDENCE];
  if (evidence !== undefined) evidence.observed = true;
  return acquisition;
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
  target: Pick<GraphBackend, "dialect">,
  graphId: string,
  memo: OwnedGraphLockMemo | undefined,
): RecordedGraphLockMemo | undefined {
  if (memo === undefined) return undefined;
  const owner = memo[GRAPH_LOCK_MEMO_OWNER];
  if (owner === undefined || !isSessionStatementSurface(owner, target)) {
    throw graphLockMemoRefusal(graphId);
  }
  return memo;
}

function graphLockMemoRefusal(graphId: string): CompilerInvariantError {
  return new CompilerInvariantError(
    "A graph-lock memo filled on one transaction cannot serve another.",
    { graphId },
  );
}

/**
 * Seeds the session's single-flight memo (`memo`, when a capture scope bound
 * one) after another statement acquired the same transaction-scoped graph
 * lock.
 *
 * The combined schema/graph fence is the only caller: it invokes this only
 * after its statement succeeds. An existing entry is never replaced — it may
 * be an in-flight acquisition whose rejection must retain the ordinary
 * eviction/error semantics.
 */
export async function memoizeAcquiredRecordedGraphWriteLock(
  target: StatementBackend,
  graphLocks: RecordedGraphLockMemo | undefined,
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
): Promise<void> {
  const memo = ownGraphLockMemo(target, graphId, graphLocks);
  if (memo === undefined) return;
  await admitCaptureAcquisition(target, memo, acquisition);
  if (memo.has(graphId)) return;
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
  target: object,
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

type GraphWriteFenceTarget = Pick<
  GraphBackend,
  "capabilities" | "commands" | "dialect" | "execute" | "fenceSql"
>;

type KeyedGraphWriteFence = Extract<WriteFencePlan, { kind: "lock" | "row" }>;

async function executeGraphWriteFenceStatement(
  target: Pick<GraphBackend, "execute">,
  statement: SqlFragment,
): Promise<GraphWriteFenceAcquisition> {
  const rows = await acquiringGraphWriteFence(target, () =>
    target.execute<Readonly<Record<string, unknown>>>(
      asCompiledRowsSql(statement),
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
  target: Pick<GraphBackend, "capabilities" | "dialect">,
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
  target: Pick<GraphBackend, "capabilities" | "dialect">,
): boolean {
  return (
    keyedRecordedGraphFence(target, "recorded graph write")?.kind === "row"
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
  target: GraphWriteFenceTarget,
  graphId: string,
  graphLocks: RecordedGraphLockMemo | undefined,
): Promise<GraphWriteLock> {
  const fence = keyedRecordedGraphFence(target, "recorded graph write");
  if (fence === undefined) return uncapturedGraphWriteLock();
  return lockRecordedGraphWriteWith(target, graphId, graphLocks, () =>
    executeGraphWriteFenceStatement(
      target,
      fence.sql.acquireKeyedWithIsolation(
        RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
        graphId,
      ),
    ),
  );
}

/**
 * {@link lockRecordedGraphWrite} for a capture scope on a transaction its
 * caller owns, which outlives a refusal: a session at an isolation capture
 * refuses is refused with no lock taken on it. One statement where the fence
 * can decline to acquire; otherwise the isolation is read first.
 */
export async function lockRecordedGraphWriteOfAdoption(
  target: OperationBackend,
  graphId: string,
  graphLocks: RecordedGraphLockMemo,
): Promise<GraphWriteLock> {
  const fence = keyedRecordedGraphFence(target, "recorded graph write");
  const conditional = fence?.sql.acquireKeyedAtReadCommitted;
  if (conditional === undefined) {
    await ensureCaptureIsolationEvidence(target, graphLocks);
    return lockRecordedGraphWrite(target, graphId, graphLocks);
  }
  return lockRecordedGraphWriteWith(target, graphId, graphLocks, async () => {
    const rows = await acquiringGraphWriteFence(target, () =>
      target.execute<Readonly<Record<string, unknown>>>(
        asCompiledRowsSql(
          conditional(RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE, graphId),
        ),
      ),
    );
    return readConditionalGraphWriteFenceAcquisition(rows[0]);
  });
}

async function lockRecordedGraphWriteWith(
  target: GraphWriteFenceTarget,
  graphId: string,
  graphLocks: RecordedGraphLockMemo | undefined,
  acquire: () => Promise<GraphWriteFenceAcquisition>,
): Promise<GraphWriteLock> {
  const memo = ownGraphLockMemo(target, graphId, graphLocks);
  if (memo === undefined) {
    return acquiredGraphWriteLock(target, graphId, await acquire(), undefined);
  }
  let pending = memo.get(graphId);
  if (pending === undefined) {
    pending = (async () =>
      admitCaptureAcquisition(target, memo, await acquire()))().catch(
      (error: unknown) => {
        memo.delete(graphId);
        throw error;
      },
    );
    memo.set(graphId, pending);
  }
  const acquisition = await pending;
  return acquiredGraphWriteLock(target, graphId, acquisition, memo);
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
  target: GraphWriteFenceTarget,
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
  target: GraphWriteFenceTarget,
  graphId: string,
  held?: GraphWriteLock,
  // The memo of the caller's session; defaults to the one `held` was taken
  // into, and must be that one when both are present.
  sessionGraphLocks?: RecordedGraphLockMemo,
): Promise<GraphWriteLock> {
  // A frame that holds no keyed fence cannot acquire one out of lock order.
  if (held !== undefined && held.coordination === undefined) return held;
  const heldAcquisition =
    held === undefined ? undefined : (
      graphWriteLockAcquisitionFor(target, graphId, held)
    );
  const fence = keyedRecordedGraphFence(target, "recorded graph write");
  if (fence === undefined) return held ?? uncapturedGraphWriteLock();
  assertDecisionLockOfSession(graphId, held, sessionGraphLocks);
  const memo = decisionGraphLockMemo(target, graphId, held, sessionGraphLocks);
  if (held !== undefined && heldAcquisition?.fenceRow === "advanced")
    return held;
  const memoized = memo?.get(graphId);
  if (memoized !== undefined) {
    const acquisition = await memoized;
    if (acquisition.fenceRow === "advanced") {
      return acquiredGraphWriteLock(target, graphId, acquisition, memo);
    }
  }
  const { acquireKeyedSnapshotFence } = fence.sql;
  if (acquireKeyedSnapshotFence === undefined) {
    return held ?? lockRecordedGraphWrite(target, graphId, memo);
  }
  const pending = executeGraphWriteFenceStatement(
    target,
    acquireKeyedSnapshotFence(
      RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
      graphId,
    ),
  );
  if (memo === undefined) {
    return acquiredGraphWriteLock(target, graphId, await pending, undefined);
  }
  // The memo is what a later frame of this transaction reads, and what the
  // recorded savepoint coordinator checkpoints: a rollback to a savepoint
  // taken before this statement restores the entry it replaced, so the row
  // advance that rollback undid is not remembered as done.
  const memoizedPending = (async () =>
    admitCaptureAcquisition(target, memo, await pending))().catch(
    (error: unknown) => {
      if (memo.get(graphId) === memoizedPending) {
        if (memoized === undefined) memo.delete(graphId);
        else memo.set(graphId, memoized);
      }
      throw error;
    },
  );
  memo.set(graphId, memoizedPending);
  return acquiredGraphWriteLock(target, graphId, await memoizedPending, memo);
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
  target: GraphWriteFenceTarget,
  graphId: string,
  held: GraphWriteLock,
  refusal: Readonly<{ code: string; subject: string }>,
): Promise<void> {
  const lock = await lockRecordedGraphDecision(target, graphId, held);
  const acquisition = graphWriteLockAcquisitionFor(target, graphId, lock);
  if (acquisition !== undefined) {
    assertFenceAcquisitionIsFresh(graphId, acquisition, refusal);
  }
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
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<number> {
  const clock = await readRecordedClockParts(target, schema, graphId);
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
  return recordedClockInstant(
    await readRecordedClockState(target, schema, graphId),
    schema,
    graphId,
  );
}

/**
 * {@link readRecordedClock} with the graph's origin and erasure floor, in one
 * statement: what a consumer of recorded history judges an anchor by.
 */
export async function readRecordedHistory(
  target: Pick<StatementBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<
  RecordedHistoryMark & Readonly<{ instant: RecordedInstant | undefined }>
> {
  const state = await readRecordedClockState(
    target,
    schema,
    graphId,
    "clock-and-erasure-floor",
  );
  return {
    origin: revisionOriginFromRow(state.originRow, graphId),
    erasureFloor: state.erasureFloor,
    instant: await recordedClockInstant(state, schema, graphId),
  };
}

/** The graph's erasure floor as an instant of its current origin. */
export async function readRecordedErasureFloor(
  target: StatementBackend,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedInstant | undefined> {
  const { origin, erasureFloor } = await readRecordedHistory(
    target,
    schema,
    graphId,
  );
  if (origin === undefined || erasureFloor === undefined) return undefined;
  return createRecordedInstant(
    erasureFloor.revision,
    erasureFloor.recordedAt,
    await recordedAnchorOwner(schema, origin),
  );
}

async function recordedClockInstant(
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

async function readRecordedClockParts(
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
): Promise<RecordedClockParts | undefined> {
  const rows = await target.execute<ClockRow>(
    asCompiledReadRowsSql(sql`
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
  const state = await readRevisionOriginState(target, schema, graphId);
  return state.origin;
}

/** Return the origin and any requested isolation evidence from the same session SELECT. */
export async function readRevisionOriginState(
  target: Pick<GraphBackend, "execute">,
  schema: SqlSchema,
  graphId: string,
  isolationExpression?: SqlFragment,
): Promise<RevisionOriginState> {
  const rows = await target.execute<
    RevisionOriginRow & Readonly<{ transaction_isolation: unknown }>
  >(
    asCompiledReadRowsSql(sql`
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
  if (ENSURED_ORIGINS_RELATIONS.has(target)) return;
  const { ensureRevisionOriginsTable: ensureTable } =
    recordedRevisionOriginsMembers(target, verdict);
  await ensureTable();
  ENSURED_ORIGINS_RELATIONS.add(target);
}

/**
 * Backends whose origins relation this process has already ensured. The
 * relation is DDL (`CREATE TABLE IF NOT EXISTS`) and a table never goes
 * away once created, so ensuring it once per backend object is enough; the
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
  target: RevisionOriginBackend,
  verdict: BundleVerdictOf<typeof RECORDED_REVISION_ORIGINS>,
  schema: SqlSchema,
  graphId: string,
): Promise<string> {
  const readOnlyGraph =
    nativeBackendReadOnlyGraph(target) ??
    (isReadOnlyBackend(target) ? graphId : undefined);
  if (readOnlyGraph !== undefined) {
    const existing = await readRevisionOrigin(target, schema, graphId);
    if (existing !== undefined) return existing;
    throw transactionWriteAccessRefusal(
      "store.allocationOwner()",
      readOnlyGraph,
      "Initialize the allocation owner through a connection that can write.",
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
  target: Pick<GraphBackend, "dialect" | "execute" | "executeStatement">,
  schema: SqlSchema,
  graphId: string,
): Promise<string> {
  const existing = await readRevisionOrigin(target, schema, graphId);
  if (existing !== undefined) return existing;
  return initializeRevisionOriginRow(target, schema, graphId);
}

/** Mint after an observed absence, then reread the winner of concurrent initialization. */
async function initializeRevisionOriginRow(
  target: Pick<GraphBackend, "dialect" | "execute" | "executeStatement">,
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
  const origin = await readRevisionOrigin(target, schema, graphId);
  if (origin !== undefined) return origin;
  throw new ConfigurationError(
    "Revision origin was not persisted after initialization.",
    { graphId, dialect: target.dialect },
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
  target: StatementBackend,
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
  target: RecordedClockBackend,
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
 * {@link readRecordedClockState} AFTER {@link lockRecordedClock}, inside the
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
  target: RecordedClockBackend,
  schema: SqlSchema,
  graphId: string,
  revision: number,
): Promise<void> {
  const stored = await readRecordedClockParts(target, schema, graphId);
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

async function acquireClockFence(
  target: Pick<GraphBackend, "execute">,
  fence: KeyedGraphWriteFence,
  graphId: string,
): Promise<void> {
  await target.execute(
    asCompiledRowsSql(
      fence.sql.acquireKeyed(RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE, graphId),
    ),
  );
}

/** The fence that serializes the clock's allocations on `target`. */
function recordedClockFence(
  target: RecordedClockBackend,
): ReturnType<typeof requireWriteFence> {
  const plan = resolveWriteFencePlan(target);
  return requireWriteFence(plan, "recorded clock allocation", "keyed");
}

async function lockRecordedClock(
  target: RecordedClockBackend,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
): Promise<void> {
  // Serialize the read/advance/write sequence per graph. Without this,
  // concurrent transactions can read the same previous clock value and
  // allocate the same recorded instant.
  const fence = recordedClockFence(target);
  switch (fence.kind) {
    case "lock":
    case "row": {
      await acquireClockFence(target, fence, graphId);
      return;
    }
    case "engine-serialized": {
      // SQLite: the seed-UPSERT exists only to take the clock row's write lock
      // before reading when the enclosing transaction did NOT already hold one.
      // Bundled transactions open BEGIN IMMEDIATE, so the lock is already held.
      if (ownsWriteLock) return;
      await executeStatement(
        target,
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

/**
 * The portable allocation: lock, read, advance and write, one statement each.
 * It decides every clock state, and runs whenever {@link commitAtomically}
 * declines.
 */
async function allocateRecordedCommitInSteps(
  target: RecordedClockBackend,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
  previousRevision: string | undefined,
  retainAnchor: boolean,
  clockFenced: boolean,
): Promise<AllocatedRecordedCommit> {
  if (!clockFenced) {
    await lockRecordedClock(target, schema, graphId, ownsWriteLock);
  }
  const state = await readRecordedClockState(target, schema, graphId);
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
  if (retainAnchor && target.capabilities.recordedAnchorLookup === true) {
    await executeStatement(
      target,
      retainAnchorStatement(schema, { graphId, origin, revision, recordedAt }),
    );
  }
  if (previousRevision !== undefined) {
    await assertRecordedClockAdvanced(target, schema, graphId, revision);
  }
  return { instant, revision, recordedAt };
}

/** What a fused commit writes beside the clock, and what it may rely on. */
type AtomicCommitRequest = Readonly<{
  entries: RecordedCommitEntries;
  retainAnchor: boolean;
  /**
   * Whether this transaction has held the graph's write lock since before its
   * first captured write ({@link holdsRecordedGraphWriteLock}).
   */
  holdsGraphWriteLock: boolean;
}>;

/**
 * What {@link commitAtomically} did. A decline has written nothing. It says
 * whether it already fenced the clock, so {@link allocateRecordedCommitInSteps}
 * does not acquire the same fence again.
 */
type AtomicCommitOutcome =
  | Readonly<{ kind: "committed"; commit: AllocatedRecordedCommit }>
  | Readonly<{ kind: "declined"; clockFenced: boolean }>;

/** How the clock's exclusion reaches a commit statement. */
type ClockFencing =
  /** The engine or the deployment serializes writers. */
  | Readonly<{ kind: "none" }>
  /** Acquired already, in a statement of its own. */
  | Readonly<{ kind: "acquired" }>
  /** For the commit statement to take itself. */
  | Readonly<{ kind: "embedded"; lock: EmbeddedClockLock }>;

/**
 * Takes the clock's lock for a commit statement that cannot carry it, or
 * returns the lock for the statement to take itself.
 *
 * A statement that waits for a lock keeps the snapshot it started with. While
 * this transaction holds the graph's write lock nobody else opens an interval
 * of the graph or replaces its origin, so that snapshot shows every interval
 * this commit must close and the lock can be embedded. The clock can still
 * advance and an interval still close meanwhile (a kind removal holds only the
 * clock): the clock's update acts on the latest row, and the engine re-checks
 * a waited-on interval before closing it. The lock is still taken, because a
 * writer of an earlier release excludes the others with it alone. Without the
 * write lock it is taken first, in its own statement, and the commit statement
 * starts from a later snapshot.
 */
async function lockForAtomicCommit(
  target: RecordedClockBackend,
  graphId: string,
  embeds: boolean,
): Promise<ClockFencing> {
  const fence = recordedClockFence(target);
  if (fence.kind !== "lock" && fence.kind !== "row") return { kind: "none" };
  const expression =
    fence.kind === "lock" ? fence.sql.advisoryLockExpression : undefined;
  if (embeds && expression !== undefined) {
    return {
      kind: "embedded",
      lock: { namespace: RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE, expression },
    };
  }
  await acquireClockFence(target, fence, graphId);
  return { kind: "acquired" };
}

/**
 * Whether `session`, the transaction session a capture flushes on, holds the
 * graph's write lock according to its own memo. A savepoint rollback that
 * releases the lock restores the memo with it.
 *
 * It takes the session itself where {@link ownGraphLockMemo} takes a statement
 * surface: a flush runs after the callback settled, when the surfaces handed
 * to the callback are sealed and may no longer be read.
 */
export async function holdsRecordedGraphWriteLock(
  session: TransactionSession,
  graphId: string,
  graphLocks: OwnedGraphLockMemo,
): Promise<boolean> {
  if (graphLocks[GRAPH_LOCK_MEMO_OWNER] !== session) {
    throw graphLockMemoRefusal(graphId);
  }
  const acquisition = graphLocks.get(graphId);
  if (acquisition === undefined) return false;
  await acquisition;
  return true;
}

/**
 * Whether {@link commitRecordedGraph} runs `entries` with the clock in one
 * statement on `target`. Where it does not, a caller allocates alone and
 * writes its rows itself.
 */
export function commitsRecordedRowsWithClock(
  target: Pick<RecordedClockBackend, "capabilities">,
): boolean {
  return resolveRecordedCommitExecution(target) === "single-statement";
}

/**
 * Runs a recorded commit in the fewest statements the engine declares
 * (`capabilities.recordedCommit`), or declines having written nothing: the
 * engine declares none, the rows are too much text for one statement
 * ({@link recordedCommitStatement}), or the clock is in a state the advance leaves to
 * {@link allocateRecordedCommitInSteps}, which alone starts a clock and its
 * origin and names what is wrong with an invalid row.
 */
async function commitAtomically(
  target: RecordedClockBackend,
  schema: SqlSchema,
  graphId: string,
  request: AtomicCommitRequest,
): Promise<AtomicCommitOutcome> {
  const execution = resolveRecordedCommitExecution(target);
  if (execution === "per-step") return { kind: "declined", clockFenced: false };
  const fused = execution === "single-statement";
  if (!fused && request.entries !== NO_COMMIT_ENTRIES) {
    throw new CompilerInvariantError(
      "Recorded rows were handed to a commit this backend cannot fuse.",
      { graphId, execution },
    );
  }
  const retainAnchor =
    request.retainAnchor && target.capabilities.recordedAnchorLookup === true;
  const fencing = await lockForAtomicCommit(
    target,
    graphId,
    fused && request.holdsGraphWriteLock,
  );
  const wallTime = nowIso();
  const statement =
    fused ?
      recordedCommitStatement(schema, target.dialect, {
        graphId,
        wallTime,
        entries: request.entries,
        retainAnchor,
        lock: fencing.kind === "embedded" ? fencing.lock : undefined,
      })
    : clockAdvanceStatement(schema, target.dialect, {
        graphId,
        wallTime,
      });
  if (statement === undefined)
    return { kind: "declined", clockFenced: fencing.kind === "acquired" };
  const [row] = await target.execute<ClockRow & RevisionOriginRow>(
    asCompiledWriteRowsSql(statement),
  );
  if (row === undefined) {
    return { kind: "declined", clockFenced: fencing.kind === "acquired" };
  }
  const revision = recordedClockRevision(row.revision);
  const recordedAt = recordedClockWallTime(row.recorded_at);
  const origin = revisionOriginFromRow(row, graphId);
  if (retainAnchor && !fused) {
    await executeStatement(
      target,
      retainAnchorStatement(schema, { graphId, origin, revision, recordedAt }),
    );
  }
  return {
    kind: "committed",
    commit: {
      instant: createRecordedInstant(
        revision,
        recordedAt,
        await recordedAnchorOwner(schema, origin),
      ),
      revision,
      recordedAt,
    },
  };
}

export type RecordedGraphCommitRequest = Readonly<{
  /** The rows to write with the clock, where {@link commitsRecordedRowsWithClock}. */
  entries: RecordedCommitEntries;
  /** See {@link holdsRecordedGraphWriteLock}. */
  holdsGraphWriteLock: boolean;
  /** Whether the transaction already owns SQLite's writer slot. */
  ownsWriteLock: boolean;
}>;

/**
 * Allocates a capture flush's commit and retains its anchor. `wroteEntries`
 * says whether `entries` went with it. When it is false none did, and the
 * caller writes them at the returned revision.
 */
export async function commitRecordedGraph(
  target: OperationBackend,
  schema: SqlSchema,
  graphId: string,
  request: RecordedGraphCommitRequest,
): Promise<
  Readonly<{ commit: AllocatedRecordedCommit; wroteEntries: boolean }>
> {
  const { entries, holdsGraphWriteLock, ownsWriteLock } = request;
  const outcome = await commitAtomically(target, schema, graphId, {
    entries,
    retainAnchor: true,
    holdsGraphWriteLock,
  });
  if (outcome.kind === "committed") {
    return {
      commit: outcome.commit,
      wroteEntries: entries !== NO_COMMIT_ENTRIES,
    };
  }
  const commit = await allocateRecordedCommitInSteps(
    target,
    schema,
    graphId,
    ownsWriteLock,
    undefined,
    true,
    outcome.clockFenced,
  );
  return { commit, wroteEntries: false };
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
  target: RecordedClockBackend,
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

async function allocateRecordedCommitInternal(
  target: RecordedClockBackend,
  schema: SqlSchema,
  graphId: string,
  ownsWriteLock: boolean,
  previousRevision: string | undefined,
  retainAnchor: boolean,
): Promise<AllocatedRecordedCommit> {
  // A stated previous revision replaces the stored one, so only the sequence
  // that compares the two can honor it.
  const outcome: AtomicCommitOutcome =
    previousRevision === undefined ?
      await commitAtomically(target, schema, graphId, {
        entries: NO_COMMIT_ENTRIES,
        retainAnchor,
        holdsGraphWriteLock: false,
      })
    : { kind: "declined", clockFenced: false };
  if (outcome.kind === "committed") return outcome.commit;
  return allocateRecordedCommitInSteps(
    target,
    schema,
    graphId,
    ownsWriteLock,
    previousRevision,
    retainAnchor,
    outcome.clockFenced,
  );
}

/** All allocator entry points translate missing upgraded relations consistently. */
export function allocateRecordedCommit(
  target: RecordedClockBackend,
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
    { dialect: target.dialect, surface: "recorded-allocation" },
  );
}

/** Built once for each shape a kind of the graph asks for. */
export type RecordedWritePrograms = Readonly<{
  write: (writes: RecordedWriteShape) => RecordedWriteProgram;
  nodeDelete: () => RecordedNodeDeleteProgram;
}>;

function writeShapeKey(writes: RecordedWriteShape): string {
  const counts =
    writes.entity === "edge" || writes.action === "createBatch" ? []
    : writes.action === "create" ? [writes.claims, writes.projections]
    : [writes.projections];
  return [writes.action, writes.entity, ...counts].join(":");
}

/**
 * The programs of the writes on `root` that commit themselves with their
 * history (`../../backend/capabilities/recorded-write`), when the engine can
 * fuse a recorded commit and its fence is a lock an expression can take.
 */
export function recordedWriteProgramsFor(
  root: GraphBackend,
  schema: SqlSchema,
  graphId: string,
): RecordedWritePrograms | undefined {
  if (!commitsRecordedRowsWithClock(root)) return undefined;
  const plan = resolveWriteFencePlan(root);
  if (plan.kind !== "lock") return undefined;
  const { advisoryLockExpression, isolationFactExpression } = plan.sql;
  if (
    advisoryLockExpression === undefined ||
    isolationFactExpression === undefined
  ) {
    return undefined;
  }
  const graph = {
    graphId,
    locks: {
      graph: advisoryLockExpression(
        RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
        graphId,
      ),
      clock: advisoryLockExpression(
        RECORDED_CLOCK_ADVISORY_LOCK_NAMESPACE,
        graphId,
      ),
      admitted: readCommittedPredicate(isolationFactExpression),
    },
    retainAnchor: root.capabilities.recordedAnchorLookup === true,
  };
  const programs = new Map<string, RecordedWriteProgram>();
  let nodeDelete: RecordedNodeDeleteProgram | undefined;
  return {
    write(writes) {
      const key = writeShapeKey(writes);
      const known = programs.get(key);
      if (known !== undefined) return known;
      const built = createRecordedWriteProgram(schema, root.dialect, {
        ...graph,
        writes,
      });
      programs.set(key, built);
      return built;
    },
    nodeDelete() {
      nodeDelete ??= createRecordedNodeDeleteProgram(
        schema,
        root.dialect,
        graph,
      );
      return nodeDelete;
    },
  };
}
