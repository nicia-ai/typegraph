import { statementExecutionMembers } from "../backend/capabilities/bind";
import {
  type BATCH_POINT_READ,
  type STATEMENT_EXECUTION,
} from "../backend/capabilities/bundle-registry";
import {
  batchPointReadVerdict,
  type BundleVerdictOf,
} from "../backend/capabilities/resolve";
import {
  assertGraphCommandExecutionContext,
  executeAuthoritativeGraphCommand,
  type GraphCommandExecutionContext,
} from "../backend/command-contract";
import {
  deriveBackend,
  isBackendDerivedFrom,
  projectGraphBackend,
} from "../backend/derive-backend";
import { hasFactoryCommandGroup } from "../backend/lazy-backend";
import {
  executeOwnedSavepointCleanup,
  resolveDriverSavepointScope,
  resolveSavepointGuard,
  runSessionSavepoint,
  type SavepointDecision,
  SavepointRecoveryFailure,
} from "../backend/session-savepoint";
import { RESOLVED_VOID_PROMISE } from "../backend/sync-promise";
import {
  clearGateSavepointCleanup,
  markGateSavepointCleanup,
  resolveDecoratedSavepointGuard,
  settleMember,
} from "../backend/transaction-gate";
import {
  type DeleteEdgesBatchParams,
  type EdgeRow,
  type GraphBackend,
  type GraphCommand,
  type GraphCommandResult,
  type HardDeleteNodesBatchParams,
  type HardDeleteNodesBatchResult,
  type HeterogeneousNodeUpsertParams,
  type InsertEdgeParams,
  type InsertNodeParams,
  type InternalTransactionOptions,
  type NodeRow,
  type SchemaWriteFenceParams,
  type TransactionBackend,
  type UpdateEdgePropsBatchParams,
} from "../backend/types";
import { type GraphDef } from "../core/define-graph";
import { CompilerInvariantError, ConfigurationError } from "../errors";
import { type IdentityTarget } from "../identity/sql-target";
import { type IdentityAssertionStorageRow } from "../identity/storage-types";
import {
  type IdentityDecisionProvenance,
  type IdentityTransitionDraft,
  type IdentityTransitionNote,
} from "../identity/transition-log";
import { type SqlSchema } from "../query/compiler/schema";
import { sql as portableSql } from "../query/sql-fragment";
import { asCompiledControlStatementSql } from "../query/sql-intent";
import { groupBy } from "../utils/array";
import { requireDefined } from "../utils/presence";
import {
  edgeInsertDispatch,
  nodeInsertDispatch,
  runInsertBatch,
  runInsertBatchReturning,
  runInsertNoReturn,
} from "./insert-dispatch";
import {
  activeSavepointFrame,
  assertNativeTransactionLive,
  holdRecordedGraphCapture,
  type NativeTransactionState,
  openTypeGraphTransaction,
  popSavepointFrame,
  pushSavepointFrame,
  type SavepointFrame,
  type TransactionBody,
  transactionBodyOf,
} from "./native-transaction-state";
import {
  assertTransactionSessionOpen,
  closeOperationUnit,
  createOperationLayer,
  enterOperation,
  markOperationEffectApplied,
  openAttemptUnit,
  openBoundTransactionSession,
  openOperationUnit,
  openTransactionSession,
  type Operation,
  type OperationBackend,
  type OperationEntry,
  operationEntryBackend,
  operationEntryControl,
  operationEntrySession,
  operationSession,
  sessionSurfaceMembers,
  type StatementBackend,
  type StoreTransactionBackend,
  type TransactionSession,
  withSessionOpener,
} from "./operation-scope";
import { bindRecordedAutocommit } from "./recorded-capture/autocommit";
import {
  createRecordedGraphLockMemo,
  ensureCaptureIsolationEvidence,
  graphLockReportsIsolation,
  holdsRecordedGraphWriteLock,
  lockRecordedGraphWrite,
  owesCaptureIsolationEvidence,
  type RecordedGraphLockMemo,
} from "./recorded-capture/clock";
import {
  entityKey,
  flushRecordedGraph,
  queryConnectedEdges,
  type TouchedEntity,
  withEarlierTouch,
} from "./recorded-capture/flush";
import {
  assertCapturableBackend,
  assertRecordedCaptureTransactionIsolation,
  assertRequestedRecordedIsolation,
  rawWriteGuards,
  requireCaptureStatements,
  requireRecordedSchema,
  withRecordedRelationsPrecondition,
} from "./recorded-capture/guards";
import {
  buildRecordedCommandsPort,
  buildRecordedWriteMembers,
  buildRecordedWriteView,
  createRecordedWriteSurfaceSlot,
  issueRecordedMembers,
  recordedWriteMemberKeys,
  type RecordedWriteSurfaceSlot,
  resolveRecordedWriteSurface,
  type WriteMemberHooks,
  type WriteTouchSink,
} from "./recorded-capture/write-touch";
import { isOwnStore } from "./runtime-port";
import { registerSavepointState, withSavepointState } from "./savepoint-state";
import type { Store } from "./store";

export {
  advanceRevisionClock,
  ensureRevisionOrigin,
  ensureRevisionOriginRow,
  ensureRevisionOriginsRelation,
  lockRecordedGraphDecision,
  lockRecordedGraphWrite,
  lockRecordedGraphWriteOfAdoption,
  readNextRecordedRevision,
  readRecordedClock,
  readRecordedErasureFloor,
  readRecordedHistory,
  readRevisionOrigin,
  recordedClockAdvisoryLockSql,
  recordedGraphWriteAdvisoryLockSql,
  recordedGraphWriteLockWrites,
  resetRevisionOrigin,
} from "./recorded-capture/clock";
export {
  decodeErasureFloor,
  type ErasureFloor,
  precedesErasureFloor,
  recordedErasureFloorValue,
} from "./recorded-capture/erasure-floor";
export { closeRecordedHardDeletedKind } from "./recorded-capture/flush";
export {
  assertRecordedCaptureTransactionIsolation,
  assertRevisionTrackableBackend,
  recordedCaptureRequiresCallbackTransactionError,
  throwHistoryUnsafeSqlAccess,
  throwRevisionTrackingUnsafeSqlAccess,
  withRecordedRelationsPrecondition,
} from "./recorded-capture/guards";
export {
  changesInReadSet,
  changesSinceIncludingIdentity,
  encodeRecordedLineageRevision,
  mintsOriginNamespacedAnchor,
  type ReadSetRegion,
  type RecordedLineageStore,
  recordedRelationsLineage,
  resolveLineage,
} from "./recorded-capture/lineage";
export {
  graphCapturesRecordedHistory,
  RECORDED_EDGE_COLUMNS,
  RECORDED_NODE_COLUMNS,
} from "./recorded-capture/relations";
export { assertCurrentRecordedSchema } from "./recorded-capture/schema-version";
export {
  RECORDED_OPTIONAL_WRITE_METHODS,
  RECORDED_REQUIRED_WRITE_METHODS,
} from "./recorded-capture/write-surface";
export { createMutationWitness } from "./recorded-capture/write-touch";

type RecordedCaptureSession = Readonly<{
  /**
   * Throws if the session is sealed. Called at the TOP of every overlay write
   * method, *before* the live write runs, so a write through a context retained
   * past its `withRecordedTransaction` callback fails loud instead of committing
   * an uncaptured live row. (`touch*` also re-checks after the write; this is
   * the pre-write guard that actually prevents the live mutation.)
   */
  assertOpen: () => void;
  touchNode: (
    graphId: string,
    kind: string,
    id: string,
    afterImage?: NodeRow,
  ) => void;
  touchEdge: (graphId: string, id: string, afterImage?: EdgeRow) => void;
  touchRemovedEdge: (
    graphId: string,
    id: string,
    kind: string | undefined,
  ) => void;
  touchIdentityAssertion: (
    graphId: string,
    id: string,
    afterImage?: IdentityAssertionStorageRow,
  ) => void;
  /**
   * Buffers one identity-transition note, stamping it with the graph id and
   * the session's current ambient decision (see {@link withIdentityDecision}).
   * Alongside `touched` in {@link checkpoint} / {@link restore}, and sealed by
   * `flush` exactly as every other touch is.
   */
  noteIdentityTransition: (
    graphId: string,
    note: IdentityTransitionDraft,
  ) => void;
  /**
   * Runs `fn` and returns the withdrawal of the notes it buffered: calling it
   * removes exactly those notes, so a note describing a row write that is
   * then refused never reaches the flush.
   */
  collectIdentityTransitionNotes: (
    fn: () => Promise<void>,
  ) => Promise<IdentityTransitionNoteWithdrawal>;
  /**
   * Sets the ambient decision provenance every `noteIdentityTransition` call
   * takes for the duration of `fn`, then restores the PREVIOUS ambient value —
   * a plain save/restore, not a push/pop stack, so an exception inside `fn`
   * cannot leak a decision into a later, unrelated write.
   */
  withIdentityDecision: <T>(
    decision: IdentityDecisionProvenance,
    fn: () => Promise<T>,
  ) => Promise<T>;
  forceGraphRevision: (graphId: string) => void;
  /** Discards buffered touches, forced revisions, and transition notes for `graphId`. */
  clearGraph: (graphId: string) => void;
  /** Whether identity transition notes for `graphId` are buffered for the flush. */
  hasIdentityTransitionNotes: (graphId: string) => boolean;
  /** Whether this graph has touches or a requested revision awaiting flush. */
  hasPendingGraphWrites: (graphId: string) => boolean;
  /** Whether the scope must record a live effect before relinquishing capture. */
  hasPendingLiveEffects: () => boolean;
  checkpoint: () => RecordedCaptureCheckpoint;
  restore: (checkpoint: RecordedCaptureCheckpoint) => void;
  flush: (
    target: OperationBackend,
    batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
    schema: SqlSchema,
    ownsWriteLock: boolean,
    holdsGraphWriteLock: (graphId: string) => Promise<boolean>,
  ) => Promise<RecordedFlushInstants>;
}>;

type RecordedCaptureCheckpoint = Readonly<{
  touched: ReadonlyMap<string, TouchedEntity>;
  forcedGraphRevisions: ReadonlySet<string>;
  identityTransitionNotes: readonly IdentityTransitionNote[];
}>;

/** Whether the live capture or its checkpoint holds nothing a flush would write. */
function isEmptyCapture({
  touched,
  forcedGraphRevisions,
  identityTransitionNotes,
}: RecordedCaptureCheckpoint): boolean {
  return (
    touched.size === 0 &&
    forcedGraphRevisions.size === 0 &&
    identityTransitionNotes.length === 0
  );
}

/**
 * One graph's outcome from a recorded-capture flush: the allocated recorded
 * instant, and how many identity transition notes this flush wrote for that
 * graph (`0` when identity is disabled, opened without `history: true`, or
 * nothing in the transaction changed a class) — the count `IdentityWriteSummary
 * .transitions` is drawn from, so the receipt never re-derives it from a
 * second reading of the notes buffer.
 */
type RecordedGraphFlushResult = Readonly<{
  recordedAt: string;
  identityTransitions: number;
}>;

export type RecordedFlushInstants = ReadonlyMap<
  string,
  RecordedGraphFlushResult
>;

type RecordedFlushObserver = (instants: RecordedFlushInstants) => void;

const RECORDED_FLUSH_OBSERVER = Symbol("typegraph.recordedFlushObserver");
const TRANSACTION_PRE_COMMIT_HOOK = Symbol(
  "typegraph.transactionPreCommitHook",
);

/**
 * @internal Work that runs exactly once on the still-open transaction session
 * after every write-side bookkeeping step — the recorded-time capture flush or
 * the revision-clock advance — and before COMMIT, so it observes the state the
 * commit will publish. A throw rolls the whole transaction back.
 *
 * It receives the operation of the layer that fires it, and runs in that
 * operation: a Store runtime port member it calls is handed the same one.
 */
export type TransactionPreCommitHook = (operation: Operation) => Promise<void>;

/**
 * One transaction attempt's pre-commit hook and which layer answers for firing
 * it. `pending` hooks are fired by the Store itself; the recorded-capture
 * backend `claim`s the hook instead when it runs the transaction, because only
 * it knows when its capture flush has finished. Every attempt fires its hook
 * exactly once.
 */
interface PreCommitHookSlot {
  readonly hook: TransactionPreCommitHook;
  state: "pending" | "claimed" | "fired";
}

type RecordedFlushOptions = InternalTransactionOptions &
  Readonly<{
    [RECORDED_FLUSH_OBSERVER]?: RecordedFlushObserver;
    [TRANSACTION_PRE_COMMIT_HOOK]?: PreCommitHookSlot;
  }>;

function readRecordedFlushObserver(
  options: InternalTransactionOptions | undefined,
): RecordedFlushObserver | undefined {
  return (options as RecordedFlushOptions | undefined)?.[
    RECORDED_FLUSH_OBSERVER
  ];
}

function readPreCommitHookSlot(
  options: InternalTransactionOptions | undefined,
): PreCommitHookSlot | undefined {
  return (options as RecordedFlushOptions | undefined)?.[
    TRANSACTION_PRE_COMMIT_HOOK
  ];
}

async function firePreCommitHook(
  slot: PreCommitHookSlot,
  operation: Operation,
): Promise<void> {
  if (slot.state === "fired") {
    throw new CompilerInvariantError(
      "A transaction pre-commit hook was fired twice.",
    );
  }
  slot.state = "fired";
  await slot.hook(operation);
}

/**
 * @internal Options for ONE transaction attempt: a retried transaction reuses
 * its options, and each attempt must fire the hook again, so the Store renews
 * the hook's fired/claimed state per attempt.
 */
export function beginPreCommitHookAttempt(
  options: InternalTransactionOptions | undefined,
): InternalTransactionOptions | undefined {
  const slot = readPreCommitHookSlot(options);
  if (slot === undefined) return options;
  return {
    ...options,
    [TRANSACTION_PRE_COMMIT_HOOK]: { hook: slot.hook, state: "pending" },
  } as RecordedFlushOptions;
}

/**
 * @internal The recorded-capture backend's claim on the transaction's
 * pre-commit hook: it returns the function that fires the hook once the capture
 * flush has run, or `undefined` when there is no hook or another layer already
 * answers for it. A claimed hook is not fired by {@link settleTransactionPreCommitHook}.
 */
export function claimTransactionPreCommitHook(
  options: InternalTransactionOptions | undefined,
): ((operation: Operation) => Promise<void>) | undefined {
  const slot = readPreCommitHookSlot(options);
  if (slot?.state !== "pending") return undefined;
  slot.state = "claimed";
  return (operation) => firePreCommitHook(slot, operation);
}

/**
 * @internal The Store's end-of-callback step for the transaction's pre-commit
 * hook, on the still-open transaction session: fires the hook unless a lower
 * layer claimed it. Whichever layer runs the transaction, the hook therefore
 * runs exactly once BEFORE COMMIT, so a layer that never sees or never honors
 * the hook option cannot let the transaction commit without it.
 */
export async function settleTransactionPreCommitHook(
  options: InternalTransactionOptions | undefined,
  operation: Operation,
): Promise<void> {
  const slot = readPreCommitHookSlot(options);
  if (slot?.state === "pending") await firePreCommitHook(slot, operation);
}

function stripRecordedFlushOptions(
  options: InternalTransactionOptions | undefined,
): InternalTransactionOptions | undefined {
  if (options === undefined) return undefined;
  // Omit only the flush symbols; every other (current or future)
  // TransactionOptions field passes through to the wrapped backend untouched.
  const {
    [RECORDED_FLUSH_OBSERVER]: _observer,
    [TRANSACTION_PRE_COMMIT_HOOK]: _hook,
    ...backendOptions
  } = options as RecordedFlushOptions;
  return backendOptions;
}

export function withRecordedFlushObserver(
  options: InternalTransactionOptions | undefined,
  observer: RecordedFlushObserver,
): InternalTransactionOptions {
  return {
    ...options,
    [RECORDED_FLUSH_OBSERVER]: observer,
  } as RecordedFlushOptions;
}

/**
 * @internal Attaches a {@link TransactionPreCommitHook} to the options of a
 * transaction `store` opens. It runs once per transaction attempt, after the
 * capture flush for a recorded-capture Store and after the write-transaction
 * session otherwise (see {@link claimTransactionPreCommitHook} and
 * {@link settleTransactionPreCommitHook}).
 *
 * The hook travels under this module's private key, which only a Store this
 * copy of TypeGraph built reads. A Store another copy built would run the
 * transaction without it and commit without the hook's writes, so it is
 * refused here ({@link isOwnStore}) before the transaction opens.
 */
export function withTransactionPreCommitHook<G extends GraphDef>(
  store: Store<G>,
  options: InternalTransactionOptions | undefined,
  hook: TransactionPreCommitHook,
): InternalTransactionOptions {
  if (!isOwnStore(store)) {
    throw new ConfigurationError(
      "A transaction pre-commit hook cannot be attached to a Store another copy of TypeGraph built: that Store would commit without running it.",
      { code: "STORE_FROM_ANOTHER_COPY" },
      {
        suggestion:
          "Call this function from the copy of TypeGraph that built the Store.",
      },
    );
  }
  return {
    ...options,
    [TRANSACTION_PRE_COMMIT_HOOK]: { hook, state: "pending" },
  } as RecordedFlushOptions;
}

/**
 * Whether the opener of a capture scope has already established that the
 * session runs at an isolation capture admits (`"established"`: by a statement
 * of its own, by the fence of the schema write it runs under, or because the
 * transaction is read-only), or leaves the scope to take that evidence from
 * its first graph lock (`"owed"`). A scope that owes it takes it before its
 * first write and, for work no graph lock precedes, before its flush.
 */
type CaptureIsolation = "established" | "owed";

export type RecordedTransactionScope = Readonly<{
  backend: OperationBackend;
  /**
   * Flushes capture through the flush target bound when the scope was
   * created (see {@link createRecordedTransactionScope}).
   */
  flush: () => Promise<RecordedFlushInstants>;
  /**
   * Withdraws the scope's savepoint checkpoint from its native transaction's
   * state, as `flush` does, for a scope whose transaction context ended
   * without flushing (a callback or lock that failed, a refused flush): that
   * state can outlive the context (`native-transaction-state.ts`).
   * Idempotent.
   */
  release: () => void;
  /**
   * For a scope whose flush was refused before it began (its call's
   * admission): releases it, and dooms its native transaction with `cause`
   * when the scope holds captured writes the flush would have recorded
   * ({@link doomUnflushedCapture}). `flush` does the same itself when the
   * flush fails.
   */
  abandon: (cause: unknown) => void;
}>;

export function recordedCaptureSealedError(
  details: Record<string, unknown>,
): ConfigurationError {
  return new ConfigurationError(
    "Recorded-time capture session is sealed: it cannot admit more graph work.",
    details,
    {
      suggestion:
        "Perform all writes inside the withRecordedTransaction callback; do not reuse the transaction context after it returns.",
    },
  );
}

function createRecordedCaptureSession(): RecordedCaptureSession {
  const touched = new Map<string, TouchedEntity>();
  const forcedGraphRevisions = new Set<string>();
  const identityTransitionNotes: IdentityTransitionNote[] = [];
  // Ambient decision for `noteIdentityTransition`. A plain variable, not a
  // stack: `withIdentityDecision` always restores it in a `finally`, so
  // nesting still resolves to whichever call is innermost while it runs, and
  // an exception cannot leave a stale decision attached to a later write.
  let currentDecision: IdentityDecisionProvenance | undefined;
  // Sealed by flush(): a scope flushes exactly once, at its terminal point, so
  // any touch afterward means a graph write happened after capture lost its
  // flush window (e.g. a caller reused the withRecordedTransaction context after
  // it returned). Fail loud rather than let that write commit uncaptured and
  // silently diverge history from live state.
  let sealed = false;

  function touch(entity: TouchedEntity): void {
    if (sealed) {
      throw recordedCaptureSealedError({
        entity: entity.entity,
        graphId: entity.graphId,
        id: entity.id,
      });
    }
    const key = entityKey(entity);
    touched.set(key, withEarlierTouch(entity, touched.get(key)));
  }

  return {
    assertOpen(): void {
      if (sealed) throw recordedCaptureSealedError({});
    },

    touchNode(
      graphId: string,
      kind: string,
      id: string,
      afterImage?: NodeRow,
    ): void {
      touch({ entity: "node", graphId, kind, id, afterImage });
    },

    touchEdge(graphId: string, id: string, afterImage?: EdgeRow): void {
      touch({ entity: "edge", graphId, id, afterImage, removedUnder: [] });
    },

    touchRemovedEdge(
      graphId: string,
      id: string,
      kind: string | undefined,
    ): void {
      touch({ entity: "edge", graphId, id, removedUnder: [kind] });
    },

    touchIdentityAssertion(
      graphId: string,
      id: string,
      afterImage?: IdentityAssertionStorageRow,
    ): void {
      touch({ entity: "identity", graphId, id, afterImage });
    },

    noteIdentityTransition(
      graphId: string,
      note: IdentityTransitionDraft,
    ): void {
      if (sealed) {
        throw recordedCaptureSealedError({
          entity: "identity-transition",
          graphId,
        });
      }
      identityTransitionNotes.push({
        ...note,
        graphId,
        decision: currentDecision,
      });
    },

    async collectIdentityTransitionNotes(
      fn: () => Promise<void>,
    ): Promise<IdentityTransitionNoteWithdrawal> {
      const firstCollected = identityTransitionNotes.length;
      await fn();
      const collected = identityTransitionNotes.slice(firstCollected);
      return () => {
        if (sealed) {
          throw recordedCaptureSealedError({ entity: "identity-transition" });
        }
        for (const note of collected) {
          const index = identityTransitionNotes.lastIndexOf(note);
          if (index !== -1) identityTransitionNotes.splice(index, 1);
        }
      };
    },

    async withIdentityDecision<T>(
      decision: IdentityDecisionProvenance,
      fn: () => Promise<T>,
    ): Promise<T> {
      const previous = currentDecision;
      currentDecision = decision;
      try {
        return await fn();
      } finally {
        currentDecision = previous;
      }
    },

    forceGraphRevision(graphId: string): void {
      if (sealed) throw recordedCaptureSealedError({ graphId });
      forcedGraphRevisions.add(graphId);
    },

    clearGraph(graphId: string): void {
      if (sealed) throw recordedCaptureSealedError({ graphId });
      for (const [key, entity] of touched) {
        if (entity.graphId === graphId) touched.delete(key);
      }
      forcedGraphRevisions.delete(graphId);
      for (
        let index = identityTransitionNotes.length - 1;
        index >= 0;
        index--
      ) {
        if (identityTransitionNotes[index]?.graphId === graphId) {
          identityTransitionNotes.splice(index, 1);
        }
      }
    },

    hasIdentityTransitionNotes(graphId: string): boolean {
      if (sealed) throw recordedCaptureSealedError({});
      return identityTransitionNotes.some((note) => note.graphId === graphId);
    },

    hasPendingGraphWrites(graphId: string): boolean {
      if (sealed) throw recordedCaptureSealedError({});
      if (forcedGraphRevisions.has(graphId)) return true;
      for (const entity of touched.values()) {
        if (entity.graphId === graphId) return true;
      }
      return false;
    },

    hasPendingLiveEffects(): boolean {
      if (sealed) throw recordedCaptureSealedError({});
      // A revision request alone has no live effect to leave unrecorded.
      return touched.size > 0 || identityTransitionNotes.length > 0;
    },

    checkpoint(): RecordedCaptureCheckpoint {
      if (sealed) throw recordedCaptureSealedError({});
      return {
        touched: new Map(touched),
        forcedGraphRevisions: new Set(forcedGraphRevisions),
        identityTransitionNotes: [...identityTransitionNotes],
      };
    },

    restore(checkpoint: RecordedCaptureCheckpoint): void {
      if (sealed) {
        // Nothing was pending when the checkpoint was taken, so everything
        // the flush wrote history for lies inside the rolled-back savepoint
        // and the engine discarded it with the live writes: no state is lost.
        if (isEmptyCapture(checkpoint)) return;
        throw recordedCaptureSealedError({});
      }
      touched.clear();
      for (const [key, entity] of checkpoint.touched) touched.set(key, entity);
      forcedGraphRevisions.clear();
      for (const graphId of checkpoint.forcedGraphRevisions) {
        forcedGraphRevisions.add(graphId);
      }
      identityTransitionNotes.length = 0;
      identityTransitionNotes.push(...checkpoint.identityTransitionNotes);
    },

    async flush(
      target: OperationBackend,
      batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
      schema: SqlSchema,
      ownsWriteLock: boolean,
      holdsGraphWriteLock: (graphId: string) => Promise<boolean>,
    ): Promise<RecordedFlushInstants> {
      if (sealed) {
        throw new ConfigurationError(
          "Recorded-time capture session was already flushed.",
          {},
          {
            suggestion:
              "A capture scope flushes once at its terminal point; do not flush it twice.",
          },
        );
      }
      // Seal before the early-return so a no-write scope is sealed too, and
      // before any awaits so a re-entrant touch during flush also fails loud.
      // flush() writes recorded rows directly (never via touch), so sealing here
      // does not block its own work.
      sealed = true;
      if (
        isEmptyCapture({
          touched,
          forcedGraphRevisions,
          identityTransitionNotes,
        })
      )
        return new Map();
      const recordedByGraph = new Map<string, RecordedGraphFlushResult>();
      const byGraph = groupBy(touched.values(), (entity) => entity.graphId);
      for (const graphId of forcedGraphRevisions) {
        if (!byGraph.has(graphId)) byGraph.set(graphId, []);
      }
      const notesByGraph = groupBy(
        identityTransitionNotes,
        (note) => note.graphId,
      );
      for (const graphId of notesByGraph.keys()) {
        if (!byGraph.has(graphId)) byGraph.set(graphId, []);
      }
      for (const [graphId, entities] of byGraph) {
        const graphNotes = notesByGraph.get(graphId) ?? [];
        const recordedCommit = await flushRecordedGraph(
          target,
          batchPointRead,
          schema,
          {
            graphId,
            entities,
            identityTransitions: graphNotes,
            holdsGraphWriteLock: await holdsGraphWriteLock(graphId),
            ownsWriteLock,
          },
        );
        recordedByGraph.set(graphId, {
          recordedAt: recordedCommit.instant,
          identityTransitions: graphNotes.length,
        });
      }
      touched.clear();
      forcedGraphRevisions.clear();
      identityTransitionNotes.length = 0;
      return recordedByGraph;
    },
  };
}

type TransactionControlTarget = Readonly<
  Pick<OperationBackend, "executeStatement">
>;

// Module-private: only this module builds a recorded binding, so no other
// value a session's opaque slot could hold reads back as one.
const RECORDED_SESSION_BINDING: unique symbol = Symbol(
  "typegraph.recordedSessionBinding",
);

/**
 * What binds a session's writes to recorded capture
 * (`TransactionSession.recorded`). Every binding can answer "is this
 * identity write touched"; `capture` carries the state only a TypeGraph-owned
 * capture scope has. The engine-native mutation witness binds with `capture`
 * absent: its mutation flag is checkpointed through the savepoint-state
 * registry and it takes no advisory lock.
 */
type RecordedSessionBinding = Readonly<{
  [RECORDED_SESSION_BINDING]: true;
  assertOpen: () => void;
  sink: WriteTouchSink;
  capture?: Readonly<{
    session: RecordedCaptureSession;
    graphLocks: RecordedGraphLockMemo;
  }>;
}>;

/** Whether `value`, a session's recorded slot, holds a binding of this module. */
function isRecordedSessionBinding(
  value: unknown,
): value is RecordedSessionBinding {
  return (
    typeof value === "object" &&
    value !== null &&
    RECORDED_SESSION_BINDING in value
  );
}

/**
 * The recorded-capture binding of the session `entry` belongs to: the capture
 * scope or engine-native mutation witness bound to it, or `undefined` for the
 * root backend and for a session nothing bound.
 *
 * Only {@link bindRecordedSession} writes the slot, so it holds a binding of
 * this module or nothing. Anything else in it is refused rather than read as
 * "not bound", which would silently skip capture for every write of the
 * session.
 */
function recordedSessionBinding(
  entry: OperationEntry,
): RecordedSessionBinding | undefined {
  const session = operationEntrySession(entry);
  return session === undefined ? undefined : boundRecordedSession(session);
}

/** {@link recordedSessionBinding}, for a session the caller holds. */
function boundRecordedSession(
  session: TransactionSession,
): RecordedSessionBinding | undefined {
  const binding = session.recorded.binding;
  if (binding === undefined || isRecordedSessionBinding(binding))
    return binding;
  throw new CompilerInvariantError(
    "A transaction session's recorded-capture slot holds a value recorded capture did not bind.",
  );
}

/**
 * THE statement target of a recorded control statement — a savepoint, a fence
 * that must bypass row capture, a recorded identity write — run by the call
 * that entered `entry` while holding `held`: beneath a recorded binding, the
 * operation's undecorated holding ({@link Operation.control}), whose
 * statements the capture surface neither refuses nor records; otherwise
 * `held` itself.
 */
function recordedControlStatementTarget<T extends object>(
  entry: OperationEntry,
  binding: RecordedSessionBinding | undefined,
  held: T,
): T | StatementBackend {
  return binding === undefined ? held : operationEntryControl(entry);
}

/**
 * Binds `session` to a capture scope or an engine-native mutation witness:
 * the one write of a session's recorded slot (`TransactionSession.recorded`).
 * A later binding replaces an earlier one, as a schema commit's preflight
 * steps each bind their own scope in turn, and as an evolved callback's
 * lifetime extends the binding it found.
 */
function bindRecordedSession(
  session: TransactionSession,
  binding: RecordedSessionBinding,
): void {
  session.recorded.binding = binding;
}

/**
 * Extends the recorded binding of `session` with the lifetime of the
 * callback-owned surface the session hands out (`execution-lifetime.ts`): once
 * `assertScopeOpen` throws, so does every recorded control statement and
 * identity write the session's operations issue.
 */
export function guardRecordedSessionLifetime(
  session: TransactionSession,
  assertScopeOpen: () => void,
): void {
  const binding = boundRecordedSession(session);
  if (binding === undefined) return;
  bindRecordedSession(session, {
    ...binding,
    assertOpen: () => {
      assertScopeOpen();
      binding.assertOpen();
    },
  });
}

/**
 * Runs one TypeGraph-owned savepoint without letting recorded state drift from
 * live state. A rollback restores every piece of transaction state registered
 * with `savepoint-state.ts` (a capture scope registers its pending capture and
 * graph-lock memo there), and reports savepoint-local successes through their
 * error hooks with the rollback cause.
 * Callers never receive the raw transaction target, so they cannot roll back
 * SQL while forgetting the TypeGraph sidecars that mirror it.
 *
 * `entry` is the operation the call entered, and `target` what it holds: the
 * savepoint statements go through the operation's undecorated holding beneath
 * a recorded binding ({@link Operation.control}), and through `target`
 * otherwise.
 *
 * This is deliberately the only supported savepoint seam for recorded writes.
 * Savepoints issued directly through an adopted backend remain outside the
 * capture contract because TypeGraph cannot observe their rollback boundary.
 *
 * A unit whose rollback fails raises `SavepointRecoveryFailure` and dooms its
 * native transaction (`doomNativeTransaction`), whichever part failed: the
 * SQL rollback or release (an adapter that rejects the statement leaves the
 * unit's writes applied), or the restore of a capture scope (a scope that
 * flushed inside the unit over writes it captured before the unit opened
 * leaves live writes without their history). No later call may then run on
 * the transaction and no commit TypeGraph owns may commit it. The doom is set
 * before the unit's discarded operations are reported to their error hooks.
 * A unit on a doomed transaction is refused before its savepoint statement.
 */
export async function runRecordedTransactionSavepoint<T>(
  entry: OperationEntry,
  target: TransactionControlTarget,
  statementExecution: Extract<
    BundleVerdictOf<typeof STATEMENT_EXECUTION>,
    { supported: true }
  >,
  savepoint: string,
  fn: () => Promise<SavepointDecision<T>>,
  purpose?: "s4-attempt",
): Promise<T> {
  const session = operationEntrySession(entry);
  const native = session?.native;
  if (session !== undefined) assertTransactionSessionOpen(session);
  // The unit's admission (`openOperationUnit`) refuses a doomed transaction
  // too; checked here first so a doom outranks the recorded binding's own
  // refusal of a sealed capture session, which the doom may have caused.
  if (native !== undefined) assertNativeTransactionLive(native);
  const binding = recordedSessionBinding(entry);
  binding?.assertOpen();
  const control = recordedControlStatementTarget(entry, binding, target);
  const { executeStatement } = statementExecutionMembers(
    control,
    statementExecution,
  );
  const decoratedGuard = resolveDecoratedSavepointGuard(control);
  // S4 attempts run without a unit if admission refuses one beside a sibling.
  // Member settlement then supplies the only continuation proof: a trusted
  // no-change refusal may continue; an unproved failure reaches S6 and dooms.
  // Non-attempt callers retain the ordinary unit refusal.
  if (purpose === "s4-attempt" && !openAttemptUnit(entry)) {
    // S4 has no restore proof here. The member outcome settles on the call's
    // owner; mayContinue and settleCall decide whether its failure dooms it.
    const decision = await fn();
    if (decision.action === "rollback") {
      throw (
        decision.cause ??
        new Error("An attempt without a savepoint cannot roll back.")
      );
    }
    return decision.value;
  }
  if (purpose !== "s4-attempt") openOperationUnit(entry);
  try {
    const runInnerSavepoint = async (): Promise<
      Readonly<{ value: T; rolledBack: boolean }>
    > => {
      let rolledBack = false;
      const value = await withSavepointState(native, async (restoreState) => {
        let frame: SavepointFrame | undefined;
        try {
          const innerValue = await runSessionSavepoint(
            {
              executeControl: async (statement) => {
                const query = asCompiledControlStatementSql(
                  portableSql.raw(statement),
                );
                const isGuardedOpen =
                  decoratedGuard !== undefined &&
                  native !== undefined &&
                  statement.startsWith("SAVEPOINT ");
                if (isGuardedOpen) {
                  markGateSavepointCleanup(query, "open-guarded", native);
                }
                try {
                  if (isGuardedOpen) {
                    await executeOwnedSavepointCleanup(
                      query,
                      control,
                      native,
                      executeStatement,
                    );
                  } else {
                    await executeStatement(query);
                  }
                } finally {
                  if (isGuardedOpen) {
                    clearGateSavepointCleanup(query);
                  }
                }
                if (
                  native !== undefined &&
                  statement.startsWith("SAVEPOINT ")
                ) {
                  frame = pushSavepointFrame(native);
                }
              },
              ...(native === undefined ?
                {}
              : {
                  executeCleanup: async (statement) => {
                    const query = asCompiledControlStatementSql(
                      portableSql.raw(statement),
                    );
                    const cleanupKind =
                      statement.startsWith("ROLLBACK") ? "rollback" : "release";
                    markGateSavepointCleanup(query, cleanupKind, native);
                    try {
                      await executeOwnedSavepointCleanup(
                        query,
                        control,
                        native,
                        executeStatement,
                      );
                    } finally {
                      clearGateSavepointCleanup(query);
                    }
                  },
                }),
              enterDriverScope: resolveDriverSavepointScope(control),
              guardSavepoint: resolveSavepointGuard(control),
            },
            savepoint,
            async () => {
              const decision = await fn();
              if (
                decision.action === "release" &&
                frame !== undefined &&
                frame.status !== "open"
              ) {
                throw frame.failure?.cause ?? new Error("Savepoint aborted.");
              }
              return decision;
            },
            (cause) => {
              rolledBack = true;
              if (native !== undefined && frame !== undefined) {
                popSavepointFrame(native, frame);
                frame = undefined;
              }
              restoreState(cause);
            },
          );
          if (native !== undefined && frame !== undefined) {
            popSavepointFrame(native, frame);
            if (frame.hasEffect) {
              const enclosing = activeSavepointFrame(native);
              if (enclosing === undefined) {
                markOperationEffectApplied(entry);
              } else {
                settleMember(
                  native,
                  "recorded-savepoint",
                  "effect",
                  undefined,
                  false,
                  {
                    status: "frame-effect",
                    frame: enclosing,
                    hasEffect: true,
                  },
                );
              }
            }
            frame = undefined;
          }
          return innerValue;
        } catch (error) {
          if (native !== undefined && frame !== undefined) {
            popSavepointFrame(native, frame);
          }
          // The unit's rollback failed: its SQL rollback (or the release after
          // it) did not complete, or a capture scope could not be restored over
          // it. Either way the transaction may hold writes of a unit reported as
          // failed, so nothing TypeGraph wrote on it may commit and no later call
          // may run on it. Doomed here, inside the savepoint state, so the
          // discarded operations' error hooks `withSavepointState` notifies next
          // already see a doomed transaction.
          if (
            native !== undefined &&
            error instanceof SavepointRecoveryFailure
          ) {
            settleMember(
              native,
              "recorded-savepoint",
              "effect",
              undefined,
              false,
              {
                status: "unrecoverable",
                error,
              },
            );
          }
          throw error;
        }
      });
      return { value, rolledBack };
    };

    if (decoratedGuard === undefined || native === undefined) {
      const innerResult = await runInnerSavepoint();
      return innerResult.value;
    }

    // Wrap a decorated `executeStatement` savepoint inside an outer bundled
    // guard savepoint so any side-write made by the decorator before or during
    // SAVEPOINT / ROLLBACK TO / RELEASE is rolled back on failure while the
    // decorated `executeStatement` still observes every control statement.
    let guardFrame: SavepointFrame | undefined;
    let innerRecoveryFailure: SavepointRecoveryFailure | undefined;
    try {
      const guardedValue = await runSessionSavepoint<T>(
        {
          executeControl: (statement) => {
            const query = asCompiledControlStatementSql(
              portableSql.raw(statement),
            );
            const result = decoratedGuard.executeControlStatement(query);
            if (result === RESOLVED_VOID_PROMISE) {
              if (statement.startsWith("SAVEPOINT ")) {
                guardFrame = pushSavepointFrame(native);
              }
              return RESOLVED_VOID_PROMISE;
            }
            return result.then(() => {
              if (statement.startsWith("SAVEPOINT ")) {
                guardFrame = pushSavepointFrame(native);
              }
            });
          },
          executeCleanup: async (statement) => {
            const query = asCompiledControlStatementSql(
              portableSql.raw(statement),
            );
            const cleanupKind =
              statement.startsWith("ROLLBACK") ? "rollback" : "release";
            markGateSavepointCleanup(query, cleanupKind, native);
            try {
              await executeOwnedSavepointCleanup(
                query,
                decoratedGuard.savepointTarget,
                native,
                (ownedQuery) =>
                  decoratedGuard.executeCleanupStatement(
                    ownedQuery,
                    cleanupKind,
                  ),
              );
            } finally {
              clearGateSavepointCleanup(query);
            }
          },
          enterDriverScope: resolveDriverSavepointScope(
            decoratedGuard.savepointTarget,
          ),
          guardSavepoint: resolveSavepointGuard(decoratedGuard.savepointTarget),
        },
        `${savepoint}_guard`,
        async () => {
          try {
            const outcome = await runInnerSavepoint();
            if (outcome.rolledBack) {
              return {
                action: "rollback",
                value: outcome.value,
                cause: new Error("Inner decorated savepoint rolled back."),
              };
            }
            return { action: "release", value: outcome.value };
          } catch (innerError) {
            if (innerError instanceof SavepointRecoveryFailure) {
              innerRecoveryFailure = innerError;
            }
            throw innerError;
          }
        },
        () => {
          if (guardFrame !== undefined) {
            popSavepointFrame(native, guardFrame);
            guardFrame = undefined;
          }
        },
      );
      if (guardFrame !== undefined) {
        popSavepointFrame(native, guardFrame);
        if (guardFrame.hasEffect) {
          const enclosing = activeSavepointFrame(native);
          if (enclosing === undefined) {
            markOperationEffectApplied(entry);
          } else {
            settleMember(
              native,
              "recorded-savepoint",
              "effect",
              undefined,
              false,
              {
                status: "frame-effect",
                frame: enclosing,
                hasEffect: true,
              },
            );
          }
        }
        guardFrame = undefined;
      }
      return guardedValue;
    } catch (error) {
      if (guardFrame !== undefined) {
        popSavepointFrame(native, guardFrame);
        guardFrame = undefined;
      }
      if (innerRecoveryFailure !== undefined) {
        throw innerRecoveryFailure;
      }
      if (error instanceof SavepointRecoveryFailure) {
        settleMember(native, "recorded-savepoint", "effect", undefined, false, {
          status: "unrecoverable",
          error,
        });
      }
      throw error;
    }
  } finally {
    closeOperationUnit(entry);
  }
}

/**
 * Internal fence/control statements bypass row capture but retain its
 * lifetime guard: the operation's undecorated holding beneath a recorded
 * binding, and its handle otherwise.
 */
export function recordedTransactionControlTarget(
  entry: OperationEntry,
): StatementBackend {
  const binding = recordedSessionBinding(entry);
  binding?.assertOpen();
  const held = operationEntryBackend(entry);
  return recordedControlStatementTarget(entry, binding, held);
}

/** The capture session of `entry`'s session, after its liveness check. */
function liveCaptureSession(
  entry: OperationEntry,
): RecordedCaptureSession | undefined {
  const binding = recordedSessionBinding(entry);
  binding?.assertOpen();
  return binding?.capture?.session;
}

/** Pending capture is not yet visible in the durable revision clock. */
export function hasPendingRecordedGraphWrites(
  entry: OperationEntry,
  graphId: string,
): boolean {
  return liveCaptureSession(entry)?.hasPendingGraphWrites(graphId) ?? false;
}

/**
 * Whether the capture session of `entry`'s session holds identity transition
 * notes for `graphId` that its flush has yet to write to the transition log:
 * exactly the session a transaction's identity writes noted into.
 */
export function hasPendingIdentityTransitionNotes(
  entry: OperationEntry,
  graphId: string,
): boolean {
  const session = recordedSessionBinding(entry)?.capture?.session;
  if (session === undefined) return false;
  return session.hasIdentityTransitionNotes(graphId);
}

/** Forces one revision allocation when this capture transaction flushes. */
export function forceRecordedGraphRevision(
  entry: OperationEntry,
  graphId: string,
): boolean {
  const session = liveCaptureSession(entry);
  if (session === undefined) return false;
  session.forceGraphRevision(graphId);
  return true;
}

/**
 * Discards pending recorded-capture state for `graphId` after a transactional
 * `tx.clear()` has wiped the graph's live and recorded rows. Otherwise entities
 * touched before `tx.clear()` in the same transaction would still carry their
 * buffered after-images into `scope.flush()` and re-create stale history rows.
 * Mutates the same session collections `checkpoint()`/`restore()` cover, so a
 * savepoint rollback across `tx.clear()` restores them automatically.
 */
export function clearPendingRecordedGraphWrites(
  entry: OperationEntry,
  graphId: string,
): void {
  liveCaptureSession(entry)?.clearGraph(graphId);
}

/**
 * The single-flight graph-lock memo of the capture scope bound to `entry`'s
 * session, so a lock taken through any operation of the session shares it.
 */
export function recordedGraphLockMemoOf(
  entry: OperationEntry,
): RecordedGraphLockMemo | undefined {
  return recordedSessionBinding(entry)?.capture?.graphLocks;
}

function ignoreIdentityTouch(): void {
  return;
}

function ignoreIdentityTransitionNote(): void {
  return;
}

/**
 * The callback `withRecordedIdentityMutationTarget` hands its caller for
 * recording one class-membership transition, scoped to the graph the caller
 * names — matching the `touch(graphId, id, afterImage)` calling convention.
 * A no-op capture session (no history, or a non-capturing backend) resolves
 * to {@link ignoreIdentityTransitionNote}, so every note site can call this
 * unconditionally.
 */
export type IdentityTransitionNoteFunction = (
  graphId: string,
  note: IdentityTransitionDraft,
) => void;

/**
 * Runs one identity write of the call that entered `entry`, holding `target`.
 * Beneath a recorded binding, `fn` receives the operation's undecorated
 * holding ({@link Operation.control}) as the handle its identity STATEMENTS
 * run against, and the binding's touch and note callbacks; otherwise `target`
 * itself and callbacks that record nothing.
 *
 * Both sides are {@link IdentityTarget}, not the backend union: what this hands
 * `fn` is the handle identity statements run against, which satisfies that
 * projection. Typing it this way is what lets a write frame's row work — whose
 * handle is the read-only `WriteTarget` — reach the identity fold at all.
 */
export async function withRecordedIdentityMutationTarget<T>(
  entry: OperationEntry,
  target: IdentityTarget,
  fn: (
    rawTarget: IdentityTarget,
    touch: (
      graphId: string,
      id: string,
      afterImage?: IdentityAssertionStorageRow,
    ) => void,
    noteTransition: IdentityTransitionNoteFunction,
  ) => Promise<T>,
): Promise<T> {
  const binding = recordedSessionBinding(entry);
  if (binding === undefined) {
    return fn(target, ignoreIdentityTouch, ignoreIdentityTransitionNote);
  }
  binding.assertOpen();
  return fn(
    recordedControlStatementTarget(entry, binding, target),
    (graphId, id, afterImage) => {
      binding.sink.touchIdentity(graphId, id, afterImage);
    },
    (graphId, note) => {
      binding.capture?.session.noteIdentityTransition(graphId, note);
    },
  );
}

/** Removes the identity-transition notes one collection gathered. */
export type IdentityTransitionNoteWithdrawal = () => void;

function nothingToWithdraw(): void {
  // No capture session buffered anything for this target.
}

/**
 * Runs `fn` — the identity half of a row write, which notes the transition
 * that write will cause — and returns the withdrawal of whatever it noted.
 * The caller invokes the withdrawal when the row write is then refused, so a
 * refusal caught inside an enclosing transaction that goes on to commit
 * leaves no transition, and allocates no recorded revision, for a change that
 * never happened.
 *
 * The collection spans `fn` alone, which issues only the identity half's own
 * reads. A session with no capture scope buffers nothing and withdraws
 * nothing.
 */
export async function collectRecordedIdentityTransitionNotes(
  entry: OperationEntry,
  target: IdentityTarget,
  fn: () => Promise<void>,
): Promise<IdentityTransitionNoteWithdrawal> {
  const session = recordedSessionBinding(entry)?.capture?.session;
  if (session === undefined) {
    await fn();
    return nothingToWithdraw;
  }
  return session.collectIdentityTransitionNotes(fn);
}

/**
 * Runs `fn` with every `noteIdentityTransition` call inside it stamped with
 * `decision` — the seam `applyIdentityChangesForContext` (reconcile) uses so a
 * governed merge apply's transitions carry the plan/review digests and branch
 * ancestry that produced them. A session with no capture scope (no history)
 * simply runs `fn` — there is no ambient decision to attach to a note that
 * will never be written.
 */
export async function withRecordedIdentityDecision<T>(
  entry: OperationEntry,
  target: IdentityTarget,
  decision: IdentityDecisionProvenance,
  fn: () => Promise<T>,
): Promise<T> {
  const session = recordedSessionBinding(entry)?.capture?.session;
  if (session === undefined) return fn();
  return session.withIdentityDecision(decision, fn);
}

/**
 * Binds an engine-native mutation witness's sink to `session` (the session
 * whose surface the witness's `wrap` overlays) through the same binding seam
 * {@link createRecordedTransactionScope} binds a TypeGraph-owned capture
 * session's sink through — so an identity assertion issued through any
 * operation of the session flips the witness's `mutated` flag the same way a
 * real node or edge write does. There is no session to assert open (the
 * witness never seals) and no capture-only session/lock state to carry, so
 * this binding's `capture` stays absent.
 */
export function registerRecordedIdentityMutationWitness(
  session: TransactionSession,
  sink: WriteTouchSink,
): void {
  bindRecordedSession(session, {
    [RECORDED_SESSION_BINDING]: true,
    assertOpen: () => {
      /* An engine-native mutation witness never seals. */
    },
    sink,
  });
}

/**
 * Runs one opaque node program against the session that owns recorded capture
 * and publishes its returned after-images to that same session. The closed
 * heterogeneous CTE cannot pass through per-method write overlays.
 */
export async function withRecordedNodeMutationTarget(
  entry: Operation,
  graphId: string,
  run: (target: OperationBackend) => Promise<readonly NodeRow[]>,
): Promise<readonly NodeRow[]> {
  const binding = recordedSessionBinding(entry);
  if (binding === undefined) return run(entry.backend);
  binding.assertOpen();
  if (binding.capture !== undefined) {
    await lockRecordedGraphWrite(
      entry.control,
      graphId,
      binding.capture.graphLocks,
    );
  }
  const rows = await run(entry.control);
  for (const row of rows) {
    binding.sink.touchNode(row.graph_id, row.kind, row.id, row);
  }
  return rows;
}

function createRecordedTransactionBackend(
  target: OperationBackend,
  session: RecordedCaptureSession,
  schema: SqlSchema,
  owner: TransactionSession,
  surfaceSlot: RecordedWriteSurfaceSlot | undefined,
  heldBinding: object | undefined,
  isolation: CaptureIsolation,
): Readonly<{ overlay: OperationBackend; binding: RecordedSessionBinding }> {
  // One advisory-lock round trip per graph per transaction: the memo is
  // the binding's, so a lock path taken through any operation of the bound
  // session dedupes against the same single-flight promises — including
  // concurrent same-transaction writers.
  const graphLocks = createRecordedGraphLockMemo(
    owner,
    isolation === "established",
  );

  // The per-member "did this write actually change a row" decision, and the
  // member enumeration it covers, live in `write-touch.ts` — shared with the
  // engine-native mutation witness rather than re-implemented here. Capture's
  // sink collects the after-image every touched entity needs for its history
  // row; its hooks are the session-liveness assertion and the advisory lock
  // this factory always took inline.
  const sink: WriteTouchSink = {
    touchNode: session.touchNode,
    touchEdge: session.touchEdge,
    touchRemovedEdge: session.touchRemovedEdge,
    touchIdentity: session.touchIdentityAssertion,
  };
  // A Store's unmutated bundled base has a long-lived write surface: this
  // transaction gets a view of it carrying this transaction's state, and the
  // members the view hands out. Any other base builds its members for this
  // transaction, as before; both run the same member functions.
  const surface =
    surfaceSlot === undefined ? undefined : (
      resolveRecordedWriteSurface(surfaceSlot, target, heldBinding)
    );
  // A reusable held binding proved its exact gate and frozen command port
  // in resolveRecordedWriteSurface. A direct gate needs a factory-owned
  // port. Snapshot configurable ports before any call can run.
  const commandBinding =
    (
      surface !== undefined &&
      (heldBinding !== undefined || hasFactoryCommandGroup(target))
    ) ?
      "deferred"
    : "snapshot";
  // Discover a custom surface once when the binding opens, just as the
  // reusable surface does for a factory. Only the delegate changes per call.
  const bindingSurface =
    surface === undefined ?
      {
        guards: rawWriteGuards(target, "tx.backend"),
        keys: recordedWriteMemberKeys(target),
      }
    : undefined;
  function bindHooks(delegate: OperationBackend): WriteMemberHooks {
    async function lockGraph(graphId: string): Promise<void> {
      await lockRecordedGraphWrite(delegate, graphId, graphLocks);
    }

    async function lockGraphs(
      params: readonly Readonly<{ graphId: string }>[],
    ): Promise<void> {
      // Codepoint sort, NOT localeCompare: every process must acquire
      // multi-graph locks in the same order, and locale-sensitive collation
      // varies with the host's ICU configuration — two processes sorting the
      // same ids differently would take the same lock pair in opposite
      // orders and deadlock.
      const graphIds = [
        ...new Set(params.map((parameter) => parameter.graphId)),
      ].toSorted();
      for (const graphId of graphIds) {
        await lockRecordedGraphWrite(delegate, graphId, graphLocks);
      }
    }

    return {
      beforeOne: async (graphId) => {
        session.assertOpen();
        await lockGraph(graphId);
      },
      beforeMany: async (params) => {
        session.assertOpen();
        await lockGraphs(params);
      },
      connectedEdgesForHardDelete: (params) =>
        queryConnectedEdges(delegate, schema, params),
    };
  }

  const overlay = createOperationLayer(target, (delegate, dispatch) => {
    const hooks = bindHooks(delegate);
    const state = { target: delegate, sink, hooks };
    const overlayMembers =
      surface === undefined ?
        {
          capabilities: delegate.capabilities,
          ...requireDefined(bindingSurface).guards,
          ...buildRecordedWriteMembers(
            requireDefined(bindingSurface).keys,
            delegate,
            sink,
            hooks,
          ),
          commands: buildRecordedCommandsPort(delegate, sink, hooks),
        }
      : dispatch === "collection" && commandBinding === "deferred" ?
        issueRecordedMembers(surface, state)
      : buildRecordedWriteView(surface, state, commandBinding);
    // The surface is owner's alone, including when another copy re-enters it.
    return deriveBackend(
      delegate,
      sessionSurfaceMembers(owner, overlayMembers),
    );
  });
  return {
    overlay,
    binding: {
      [RECORDED_SESSION_BINDING]: true,
      assertOpen: session.assertOpen,
      sink,
      capture: { session, graphLocks },
    },
  };
}

/**
 * The one owner of "does the transaction handed to
 * {@link createRecordedTransactionScope} already hold a SQLite write lock"
 * (its `ownsWriteLock` parameter) — every caller that cannot otherwise prove
 * it structurally (i.e. is not itself inside a known `BEGIN IMMEDIATE` path)
 * calls this instead of re-spelling the dialect comparison inline. PostgreSQL
 * has no equivalent lock a schema-commit transaction could already be
 * holding at this call, so `false` there is correct, not a stand-in for "not
 * yet implemented".
 */
export function transactionOwnsSqliteWriteLock(
  target: OperationBackend,
): boolean {
  return target.dialect === "sqlite";
}

/**
 * Binds a recorded-time capture scope to the session `operation` belongs to:
 * a capture session, and the capture surface over `target` whose writes
 * touch it. From then on every operation of that session finds the scope's
 * binding (its touch sink, its pending capture, its graph-lock memo), and the
 * scope's pending capture and graph-lock memo roll back with every savepoint
 * unit on `target`'s transaction until the scope flushes.
 *
 * `target` is what the surface decorates: the session's own holding, or
 * `operation`'s handle. The flush's statements go through `operation`'s
 * handle, which must be `target` or derived from it; anything else is refused
 * here, before any statement, so a scope can never write history into a
 * transaction other than the one whose writes it captured.
 */
export function createRecordedTransactionScope<
  Engine extends TransactionBackend,
>(
  operation: Operation<Engine>,
  target: OperationBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  schema?: SqlSchema,
  // True only when the enclosing transaction already holds a SQLite write lock
  // (the bundled BEGIN IMMEDIATE paths), letting clock allocation skip the
  // redundant seed-UPSERT. Defaults to false so an adopted (possibly deferred)
  // external transaction still seeds the lock — the safe choice.
  ownsWriteLock = false,
  // The Store's long-lived recorded write surfaces. Absent, every
  // transaction builds its own write members.
  surfaceSlot?: RecordedWriteSurfaceSlot,
  heldBinding?: object,
  isolation: CaptureIsolation = "established",
): RecordedTransactionScope {
  const flushTarget: OperationBackend = operation.backend;
  if (flushTarget !== target && !isBackendDerivedFrom(flushTarget, target)) {
    throw new ConfigurationError(
      "A recorded-time capture scope's flush target is not of the transaction whose writes it captures.",
      { surface: "capture-flush" },
    );
  }
  // Fail fast — before any write runs in the adopted/opened transaction — if
  // the transaction target cannot execute the statements capture flush needs,
  // rather than throwing mid-flush after the live write has already happened.
  requireCaptureStatements(target);
  const session = createRecordedCaptureSession();
  // Table names are fixed for the transaction's lifetime, so resolve the schema
  // once and thread it through capture instead of rebuilding it per flush. The
  // store passes its resolved schema so capture targets the same recorded
  // relations recorded reads do; the fallback covers standalone capture.
  const resolvedSchema = schema ?? requireRecordedSchema(target);
  const owner = operationSession(operation);
  const { overlay, binding } = createRecordedTransactionBackend(
    target,
    session,
    resolvedSchema,
    owner,
    surfaceSlot,
    heldBinding,
    isolation,
  );
  bindRecordedSession(owner, binding);
  const graphLocks = requireDefined(binding.capture).graphLocks;
  // The scope's pending capture and graph-lock memo mirror the writes and
  // locks on this transaction, so a savepoint unit that rolls back restores
  // them. The flush stops every savepoint opened later from checkpointing the
  // scope (`unregisterCheckpoint`). A savepoint open before the flush can
  // still roll back over it, and what that leaves depends on when the
  // savepoint first saw the scope:
  //
  // - The savepoint was already open when the scope was created, and the
  //   scope joined it here (`joining`). Everything the scope captured and
  //   flushed is inside the savepoint, so the engine discards all of it. The
  //   sealed session has nothing pending to restore and stays sealed. The
  //   memo is still restored, because the rollback released every graph lock
  //   taken after the savepoint opened.
  // - The savepoint opened after the scope and checkpointed it then. Writes
  //   the scope captured before the savepoint survive the rollback, but the
  //   history rows the flush wrote for them do not. `restore` refuses the
  //   sealed session, so the unit fails with `SavepointRecoveryFailure`
  //   rather than leaving a transaction that commits live writes without
  //   their history. A scope that had captured nothing when the savepoint
  //   opened has nothing outside it to lose, so its sealed session restores
  //   to that empty checkpoint and the unit recovers.
  let flushed = false;
  let joining = true;
  const captureCheckpoint = (): (() => void) => {
    const joinedOpenSavepoint = joining;
    const captured = session.checkpoint();
    const locks = new Map(graphLocks);
    return () => {
      if (!(flushed && joinedOpenSavepoint)) {
        session.restore(captured);
      }
      graphLocks.clear();
      for (const [graphId, lock] of locks) graphLocks.set(graphId, lock);
    };
  };
  // `registerSavepointState` checkpoints the scope into every savepoint that
  // is already open synchronously, before it returns.
  const unregisterCheckpoint = registerSavepointState(
    owner.native,
    captureCheckpoint,
  );
  joining = false;
  const holdsUnflushedCapture = (): boolean =>
    !flushed && session.hasPendingLiveEffects();
  return {
    backend: overlay,
    async flush(): Promise<RecordedFlushInstants> {
      const unflushed = holdsUnflushedCapture();
      // Work a graph lock did not precede (a revision request, an identity
      // note) still allocates the clock: it needs the evidence too.
      const owesIsolation =
        !flushed &&
        owesCaptureIsolationEvidence(flushTarget, graphLocks) &&
        !isEmptyCapture(session.checkpoint());
      flushed = true;
      unregisterCheckpoint();
      // By flush time the live write has committed within this transaction, so a
      // missing-table error can only be a recorded relation — surface it as the
      // typed precondition the constructor gate could not check.
      try {
        if (owesIsolation) {
          await ensureCaptureIsolationEvidence(flushTarget, graphLocks);
        }
        return await withRecordedRelationsPrecondition(
          session.flush(
            flushTarget,
            batchPointRead,
            resolvedSchema,
            ownsWriteLock,
            (graphId) =>
              holdsRecordedGraphWriteLock(owner, graphId, graphLocks),
          ),
          { dialect: flushTarget.dialect, surface: "capture-flush" },
        );
      } catch (error) {
        doomUnflushedCapture(owner.native, unflushed, error);
        throw error;
      }
    },
    release: unregisterCheckpoint,
    abandon: (cause) => {
      const unflushed = holdsUnflushedCapture();
      unregisterCheckpoint();
      doomUnflushedCapture(owner.native, unflushed, cause);
    },
  };
}

/**
 * THE decision of a capture flush that did not complete: refused before it
 * began, or failed partway. When the scope held captured writes, their live
 * rows are written and nothing records them, so the native transaction is
 * doomed with `cause` (`doomNativeTransaction`), as a failed savepoint
 * recovery dooms it: a transaction TypeGraph owns rolls back, and every later
 * call on a caller-owned one is refused until its owner rolls it back. A scope
 * that captured nothing leaves nothing unrecorded and dooms nothing.
 */
function doomUnflushedCapture(
  native: NativeTransactionState,
  unflushed: boolean,
  cause: unknown,
): void {
  if (unflushed) {
    settleMember(native, "recorded-capture", "effect", undefined, false, {
      status: "unrecoverable",
      error: cause,
    });
  }
}

/**
 * How a capture unit that opened its transaction learns the session's
 * isolation. The requested isolation is no evidence: the server's default can
 * differ from it. When the unit's writes all take the graph lock through the
 * scope (`locksThroughScope`) and that lock reports the isolation, the lock is
 * the evidence and nothing is sent here: a transaction that writes nothing
 * pays nothing, and one that writes is refused at its first write, which
 * leaves nothing behind because the unit rolls back. Any other unit is judged
 * here, before its first statement.
 */
async function openingCaptureIsolation(
  target: OperationBackend,
  locksThroughScope: boolean,
): Promise<CaptureIsolation> {
  if (locksThroughScope && graphLockReportsIsolation(target)) return "owed";
  await assertRecordedCaptureTransactionIsolation(target);
  return "established";
}

/**
 * Establishes, before a call that writes without taking the graph lock through
 * its capture scope first (`tx.clear()`), that the scope's session runs at an
 * isolation capture admits. No statement when a lock already reported it, and
 * none for an operation no capture scope is bound to.
 */
export async function ensureRecordedCaptureIsolation(
  entry: OperationEntry,
): Promise<void> {
  const graphLocks = recordedGraphLockMemoOf(entry);
  if (graphLocks === undefined) return;
  await ensureCaptureIsolationEvidence(
    operationEntryControl(entry),
    graphLocks,
  );
}

async function runCapturedAutocommit<T>(
  backend: GraphBackend,
  schema: SqlSchema | undefined,
  graphId: string | undefined,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  surfaceSlot: RecordedWriteSurfaceSlot,
  fn: (target: OperationBackend) => Promise<T>,
  options?: InternalTransactionOptions,
): Promise<T> {
  assertRequestedRecordedIsolation(backend, options);
  return backend.transaction(async (transaction: StoreTransactionBackend) => {
    // The capture unit opened this transaction: its session opens here, and
    // the write and the flush run as one operation of it.
    const operation = enterOperation(openTransactionSession(transaction));
    const target = operation.backend;
    const releaseGraphCapture =
      graphId === undefined ? undefined : (
        holdRecordedGraphCapture(operationSession(operation).native, graphId)
      );
    try {
      // Every member an autocommitted write calls takes the graph lock first.
      const isolation = await openingCaptureIsolation(target, true);
      // The bundled transaction opened BEGIN IMMEDIATE, so it owns the writer slot.
      const scope = createRecordedTransactionScope(
        operation,
        target,
        batchPointRead,
        schema,
        true,
        surfaceSlot,
        undefined,
        isolation,
      );
      try {
        const result = await fn(scope.backend);
        await scope.flush();
        return result;
      } finally {
        // Failing writes must withdraw the capture's savepoint checkpoint.
        scope.release();
      }
    } finally {
      releaseGraphCapture?.();
    }
  }, options);
}

export function createRecordedBackend(
  backend: GraphBackend,
  schema?: SqlSchema,
  graphId?: string,
  // One slot covers both ways the Store opens capture, including adoption.
  surfaceSlot = createRecordedWriteSurfaceSlot(),
): GraphBackend {
  assertCapturableBackend(backend);
  // Resolved ONCE, here, into a closure local threaded to every capture path
  // this overlay opens (ruling B8 spec item 2): the autocommit-wrapped single
  // write below and the multi-statement `transaction` override further down.
  const batchPointRead = batchPointReadVerdict(backend);
  const capture = <T>(
    fn: (target: OperationBackend) => Promise<T>,
  ): Promise<T> =>
    runCapturedAutocommit(
      backend,
      schema,
      graphId,
      batchPointRead,
      surfaceSlot,
      fn,
    );

  /**
   * The capture overlay's transaction: it opens the transaction and its one
   * session, binds the session over the capture surface, and hands `fn` that
   * session and surface. The isolation check, the capture flush and the
   * pre-commit hook run as one operation of the session, entered before it
   * was bound, so they go through the transaction itself; every later
   * operation of it hands out the capture surface. The Store the callback
   * belongs to receives the session itself through `openRootTransaction`, and
   * opens no second one over the surface.
   */
  async function runRecordedTransaction<T>(
    fn: (session: TransactionSession, surface: OperationBackend) => Promise<T>,
    options: InternalTransactionOptions | undefined,
    body: TransactionBody,
  ): Promise<T> {
    const observer = readRecordedFlushObserver(options);
    const firePreCommitHook = claimTransactionPreCommitHook(options);
    const backendOptions = stripRecordedFlushOptions(options);
    assertRequestedRecordedIsolation(backend, backendOptions);
    const recorded = async (transaction: StoreTransactionBackend) => {
      let releaseGraphCapture: (() => void) | undefined;
      try {
        const {
          session,
          binding: { operation, scope },
        } = await openBoundTransactionSession(
          transaction,
          async (opened, held) => {
            const operation = enterOperation(opened);
            const readOnly = backendOptions?.accessMode === "read_only";
            if (!readOnly && graphId !== undefined) {
              releaseGraphCapture = holdRecordedGraphCapture(
                opened.native,
                graphId,
              );
            }
            const isolation =
              readOnly ? "established" : (
                await openingCaptureIsolation(
                  operation.backend,
                  body === "typegraph",
                )
              );
            const scope = createRecordedTransactionScope(
              operation,
              held,
              batchPointRead,
              schema,
              !readOnly,
              surfaceSlot,
              undefined,
              isolation,
            );
            return { statements: scope.backend, binding: { operation, scope } };
          },
        );
        // A callback or flush that fails leaves the scope unflushed. Its
        // native savepoint checkpoint is withdrawn whichever way it settles.
        try {
          const result = await fn(session, scope.backend);
          // The owned transaction rolls back when a savepoint failure doomed
          // it, even if the callback caught the original error.
          assertNativeTransactionLive(session.native);
          const instants = await scope.flush();
          observer?.(instants);
          await firePreCommitHook?.(operation);
          return result;
        } finally {
          scope.release();
        }
      } finally {
        releaseGraphCapture?.();
      }
    };
    const open = () => backend.transaction(recorded, backendOptions);
    return body === "typegraph" ?
        openTypeGraphTransaction(recorded, open)
      : open();
  }

  const projectedBackend = projectGraphBackend(backend);
  const recordedBackend = deriveBackend(projectedBackend, {
    // Restated: the `updateNode` and `updateResolvedNodesBatch` below hand
    // their params unchanged to the captured target, so the read-row predicate
    // the source declares it applies (`nodeUpdatePrecondition`) still is.
    capabilities: projectedBackend.capabilities,
    ...rawWriteGuards(backend, "backend"),

    async insertNode(params) {
      return capture((target) => target.insertNode(params));
    },

    ...(backend.insertNodeIfAbsent === undefined ?
      {}
    : {
        async insertNodeIfAbsent(
          params: InsertNodeParams,
        ): Promise<NodeRow | undefined> {
          return capture((target) =>
            requireDefined(target.insertNodeIfAbsent)(params),
          );
        },
      }),

    ...(backend.insertNodeIfAbsentWithSchemaFence === undefined ?
      {}
    : {
        async insertNodeIfAbsentWithSchemaFence(
          params: InsertNodeParams,
          schemaFence: SchemaWriteFenceParams,
        ): Promise<NodeRow | undefined> {
          return capture((target) =>
            requireDefined(target.insertNodeIfAbsentWithSchemaFence)(
              params,
              schemaFence,
            ),
          );
        },
      }),

    ...(backend.insertNodeWithSchemaFence === undefined ?
      {}
    : {
        async insertNodeWithSchemaFence(
          params: InsertNodeParams,
          schemaFence: SchemaWriteFenceParams,
        ): Promise<NodeRow | undefined> {
          return capture((target) =>
            requireDefined(target.insertNodeWithSchemaFence)(
              params,
              schemaFence,
            ),
          );
        },
      }),

    commands: {
      session: "root",
      execute: async (
        command: GraphCommand,
        context: GraphCommandExecutionContext,
      ): Promise<GraphCommandResult> => {
        assertGraphCommandExecutionContext(context);
        if (context.session !== "root") {
          throw new CompilerInvariantError(
            "A recorded root command received a transaction execution context.",
            { contextSession: context.session },
          );
        }
        const result = await capture((target) =>
          executeAuthoritativeGraphCommand(target.commands, command),
        );
        return result;
      },
    },

    ...(backend.insertNodeNoReturn === undefined ?
      {}
    : {
        async insertNodeNoReturn(params: InsertNodeParams): Promise<void> {
          await capture((target) =>
            runInsertNoReturn(nodeInsertDispatch(target), params),
          );
        },
      }),

    ...(backend.insertNodesBatch === undefined ?
      {}
    : {
        async insertNodesBatch(
          params: readonly InsertNodeParams[],
        ): Promise<void> {
          await capture((target) =>
            runInsertBatch(nodeInsertDispatch(target), params),
          );
        },
      }),

    ...(backend.insertNodesBatchReturning === undefined ?
      {}
    : {
        async insertNodesBatchReturning(
          params: readonly InsertNodeParams[],
        ): Promise<readonly NodeRow[]> {
          return capture((target) =>
            runInsertBatchReturning(nodeInsertDispatch(target), params),
          );
        },
      }),

    async updateNode(params) {
      return capture((target) => target.updateNode(params));
    },

    ...(backend.upsertHeterogeneousNodes === undefined ?
      {}
    : {
        async upsertHeterogeneousNodes(
          params: HeterogeneousNodeUpsertParams,
        ): Promise<readonly NodeRow[]> {
          return capture((target) => {
            const upsert = target.upsertHeterogeneousNodes;
            if (upsert === undefined) {
              throw new ConfigurationError(
                "Recorded heterogeneous node upsert capability disappeared inside a transaction.",
                { operation: "upsertHeterogeneousNodes" },
              );
            }
            return upsert(params);
          });
        },
      }),

    ...(backend.updateResolvedNodesBatch === undefined ?
      {}
    : {
        async updateResolvedNodesBatch(params) {
          return capture((target) => {
            const updateResolvedNodesBatch = target.updateResolvedNodesBatch;
            if (updateResolvedNodesBatch === undefined) {
              throw new ConfigurationError(
                "Recorded resolved node update batch capability disappeared inside a transaction",
                { operation: "updateResolvedNodesBatch" },
              );
            }
            return updateResolvedNodesBatch(params);
          });
        },
      }),

    ...(backend.updateNodeSet === undefined ?
      {}
    : {
        async updateNodeSet(params) {
          return capture((target) => {
            const updateNodeSet = target.updateNodeSet;
            if (updateNodeSet === undefined) {
              throw new ConfigurationError(
                "Recorded updateNodeSet capability disappeared inside a transaction",
                { operation: "updateNodeSet" },
              );
            }
            return updateNodeSet(params);
          });
        },
      }),

    ...(backend.compareAndSetNode === undefined ?
      {}
    : {
        async compareAndSetNode(params) {
          return capture((target) => {
            const compareAndSetNode = target.compareAndSetNode;
            if (compareAndSetNode === undefined) {
              throw new ConfigurationError(
                "Recorded compareAndSetNode capability disappeared inside a transaction",
                { operation: "compareAndSetNode" },
              );
            }
            return compareAndSetNode(params);
          });
        },
      }),

    async deleteNode(params) {
      await capture((target) => target.deleteNode(params));
    },

    async hardDeleteNode(params) {
      await capture((target) => target.hardDeleteNode(params));
    },

    ...(backend.hardDeleteNodesBatch === undefined ?
      {}
    : {
        async hardDeleteNodesBatch(
          params: HardDeleteNodesBatchParams,
        ): Promise<HardDeleteNodesBatchResult> {
          return capture((target) =>
            requireDefined(target.hardDeleteNodesBatch)(params),
          );
        },
      }),

    async insertEdge(params) {
      return capture((target) => target.insertEdge(params));
    },

    ...(backend.insertEdgeNoReturn === undefined ?
      {}
    : {
        async insertEdgeNoReturn(params: InsertEdgeParams): Promise<void> {
          await capture((target) =>
            runInsertNoReturn(edgeInsertDispatch(target), params),
          );
        },
      }),

    ...(backend.insertEdgesBatch === undefined ?
      {}
    : {
        async insertEdgesBatch(
          params: readonly InsertEdgeParams[],
        ): Promise<void> {
          await capture((target) =>
            runInsertBatch(edgeInsertDispatch(target), params),
          );
        },
      }),

    ...(backend.insertEdgesBatchReturning === undefined ?
      {}
    : {
        async insertEdgesBatchReturning(
          params: readonly InsertEdgeParams[],
        ): Promise<readonly EdgeRow[]> {
          return capture((target) =>
            runInsertBatchReturning(edgeInsertDispatch(target), params),
          );
        },
      }),

    ...(backend.insertEdgesDurableBatchReturning === undefined ?
      {}
    : {
        async insertEdgesDurableBatchReturning(
          params: readonly InsertEdgeParams[],
        ): Promise<readonly EdgeRow[]> {
          return capture((target) =>
            requireDefined(target.insertEdgesDurableBatchReturning)(params),
          );
        },
      }),

    async updateEdge(params) {
      return capture((target) => target.updateEdge(params));
    },

    async deleteEdge(params) {
      await capture((target) => target.deleteEdge(params));
    },

    async hardDeleteEdge(params) {
      return capture((target) => target.hardDeleteEdge(params));
    },

    ...(backend.updateEdgePropsBatch === undefined ?
      {}
    : {
        async updateEdgePropsBatch(
          params: UpdateEdgePropsBatchParams,
        ): Promise<readonly EdgeRow[]> {
          return capture((target) =>
            requireDefined(target.updateEdgePropsBatch)(params),
          );
        },
      }),

    ...(backend.deleteEdgesBatch === undefined ?
      {}
    : {
        async deleteEdgesBatch(params: DeleteEdgesBatchParams): Promise<void> {
          await capture((target) =>
            requireDefined(target.deleteEdgesBatch)(params),
          );
        },
      }),

    ...(backend.hardDeleteEdgesBatch === undefined ?
      {}
    : {
        async hardDeleteEdgesBatch(
          params: DeleteEdgesBatchParams,
        ): Promise<readonly string[]> {
          return capture((target) =>
            requireDefined(target.hardDeleteEdgesBatch)(params),
          );
        },
      }),

    transaction: withSessionOpener(
      (fn, options) =>
        runRecordedTransaction(
          (_session, surface) => fn(surface),
          options,
          transactionBodyOf(fn),
        ),
      // The session opener's `fn` is `openRootTransaction`'s own body.
      (fn, options) =>
        runRecordedTransaction((session) => fn(session), options, "typegraph"),
    ),
  });
  if (schema !== undefined && graphId !== undefined) {
    bindRecordedAutocommit(recordedBackend, backend, schema, graphId);
  }
  return recordedBackend;
}
