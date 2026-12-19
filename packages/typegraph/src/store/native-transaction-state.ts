/**
 * State shared by every Store session of ONE native transaction.
 *
 * Each adoption of a native transaction binds a new engine transaction
 * backend, so one native transaction has several derivation roots and state
 * keyed by a root is per adoption. A {@link NativeTransactionState} is the one
 * place the sessions of a native transaction can share: the first session
 * opened over that transaction creates it, and every later session of the
 * same transaction resolves the same object (`session.native`).
 *
 * Which native transaction a session runs on is the engine's record
 * (`src/backend/native-transaction-handle.ts`), resolved along the
 * derivation chain of the transaction the session holds; nothing is looked up
 * from async context. Bindings share a state only on the proof that record
 * states. A caller-opened transaction on a connection-level handle such as
 * better-sqlite3's Drizzle database uses the observed open interval on the
 * handle's detected connection, so every adoption shares one state, whether
 * it was handed the same Drizzle wrapper or another over that connection. A
 * transaction whose backend recorded nothing (a
 * hand-written backend), or whose
 * engine token has ended, resolves the state of its binding instead: every session over that transaction object or
 * a derivation of it shares one, and no other binding does. That is the scope
 * the savepoint-local state had before it moved here (keyed by the binding's
 * derivation root), so a unit on one such session still restores what
 * another session of the same binding wrote, and refuses its calls while it
 * is open.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction (a per-transaction driver handle, a per-BEGIN driver transaction
 * object, the engine's per-transaction token on a connection-level handle, or
 * a detected connection's observed open interval), or, without one, by
 * the binding's derivation root (for an engine built over a caller's
 * transaction handle, by that handle object), and holds each weakly. A state
 * is therefore dropped once the identity (or the binding, or the handle) and
 * its last session are, and a token's state is never handed out once its
 * transaction has ended. A derivation root a hand-written backend hands to
 * transaction after transaction can outlive each
 * transaction run on it, so its state is shared by all of them in turn: every
 * count and open unit a call takes on it is released when the call settles,
 * and every checkpoint an adoption registers is released when the adoption
 * ends, so each transaction finds it balanced.
 *
 * What it holds is the transaction's savepoint bookkeeping: which root calls
 * are running on it and which one holds a savepoint unit open (`calls`, read
 * by the refusals in `operation-scope.ts`), and the savepoint-local state a
 * unit restores (`savepoints`, `savepoint-state.ts`). A savepoint is a fact of
 * the native transaction: whichever binding issues it, its rollback removes
 * every binding's writes since it opened. It also holds which handles of the
 * transaction have an engine savepoint unit open on them, and which have a
 * member of an engine built over them in flight (`root-savepoint-units.ts`),
 * and whether the transaction is doomed (`doom`): once a unit's savepoint
 * could not be rolled back, no session of the transaction may run a call or
 * commit through TypeGraph.
 */
import {
  backendDerivationChain,
  backendDerivationRoot,
} from "../backend/derive-backend";
import {
  boundTransactionProbe,
  canCloseNativeTransactionCalls,
  type NativeHandle,
  resolveNativeTransactionHandle,
  resolveNativeTransactionOfHandle,
} from "../backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../backend/native-transaction-registry";
import { type SchemaClearFenceMode } from "../backend/schema-clear-fence";
import { transactionRefusal } from "../backend/transaction-decision";
import { settingScopeOfTransaction } from "../backend/transaction-local-settings";
import {
  ConfigurationError,
  TransactionCallRefusedError,
  TransactionDoomedError,
  UnsupportedBackendCapabilityError,
} from "../errors";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import {
  createSavepointRegistry,
  type SavepointRegistry,
} from "./savepoint-state";

// Only this module builds a Store payload. Copies with the same native
// registry layout also agree on its brand.
const NATIVE_TRANSACTION_STATE: unique symbol = typeGraphGlobalSymbol(
  "native-transaction-state",
);

/**
 * Which root calls are running on one native transaction, across all of its
 * sessions, and whether one of them holds a savepoint unit open. Written only
 * by `operation-scope.ts` (`enterCall`, `exitCall`, `enterReadCall`,
 * `countReadCall`, `exitReadCall`, `openOperationUnit`, `closeOperationUnit`),
 * whose refusals read it.
 */
interface NativeTransactionCalls {
  /**
   * Root calls running on the transaction, reads included: those `enterCall`,
   * `enterReadCall` or `countReadCall` counted that `exitCall` or
   * `exitReadCall` has not released.
   */
  inFlight: number;
  /** Savepoint units open on the transaction, nested ones included. */
  unitDepth: number;
  /**
   * The root call whose units are open, while `unitDepth` is above 0: the
   * root `Operation` itself, held only for its identity (the refusals compare
   * it with `===`), so no operation can be read back out of the state.
   */
  unitRoot: object | undefined;
  /** Active root Operation when a single call is running, for zero-allocation effect attribution. */
  activeRoot?: object | undefined;
  /** Active Store read-only scopes on this native generation. */
  readOnlyScopes?: { graphId: string }[];
  /** Independent recording scopes active on this generation, by graph. */
  recordedGraphCaptures?: Set<string>;
  /** Running adoptions, including the time between their callback and flush. */
  adoptionsInFlight?: number;
  /** Present after the exact native transaction's owning callback settles. */
  ending?: { drain?: Promise<void>; resolve?: () => void };
  /** Graphs for which this native transaction has acquired a lower-order lock or written rows. */
  lowerOrderLockGraphs?: Set<string>;
  /** True once caller code obtained a raw SQL handle (`tx.sql`) on this native transaction. */
  externalSqlExposed?: true;
}

/**
 * Two independent captures cannot pick the same graph's next recorded anchor
 * or flush each other's live postimages. Hold across capture's callback and
 * flush. Other graphs on the same transaction retain separate ownership.
 */
export function holdRecordedGraphCapture(
  state: NativeTransactionState,
  graphId: string,
): () => void {
  const captures = (state.calls.recordedGraphCaptures ??= new Set());
  if (captures.has(graphId))
    throw new TransactionCallRefusedError("recorded-capture-active");
  captures.add(graphId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    captures.delete(graphId);
    if (captures.size === 0) delete state.calls.recordedGraphCaptures;
  };
}

/** Hold the access mode of a Store-owned callback on its native generation. */
export function holdReadOnlyTransaction(
  state: NativeTransactionState,
  graphId: string,
): () => void {
  const scopes = (state.calls.readOnlyScopes ??= []);
  const scope = { graphId };
  scopes.push(scope);
  nativeTransactionRegistry.activeReadOnlyScopes.count += 1;
  return () => {
    const index = scopes.indexOf(scope);
    if (index === -1) return;
    scopes.splice(index, 1);
    nativeTransactionRegistry.activeReadOnlyScopes.count -= 1;
    if (scopes.length === 0) delete state.calls.readOnlyScopes;
  };
}

export function nativeReadOnlyGraphId(
  state: NativeTransactionState,
): string | undefined {
  return state.calls.readOnlyScopes?.at(-1)?.graphId;
}

/** The typed refusal shared by Store and backend write admission. */
export function transactionWriteAccessRefusal(
  operation: string,
  graphId: string,
  suggestion: string,
): UnsupportedBackendCapabilityError {
  return new UnsupportedBackendCapabilityError(
    operation,
    "write transaction access",
    { graphId, accessMode: "read_only" },
    suggestion,
  );
}

export function nativeReadOnlyWriteRefusal(
  state: NativeTransactionState,
  operation: string | undefined,
): UnsupportedBackendCapabilityError | undefined {
  if (operation === undefined) return undefined;
  const graphId = nativeReadOnlyGraphId(state);
  return graphId === undefined ? undefined : (
      transactionWriteAccessRefusal(
        operation,
        graphId,
        'Open the transaction without accessMode: "read_only" when it must write.',
      )
    );
}

/** Identifies a full engine built over a caller's proven transaction. */
export function recordReadOnlyEngineHandle(
  target: object,
  handle: NativeHandle,
): void {
  nativeTransactionRegistry.readOnlyEngineHandles.set(target, handle);
}

/** Access evidence for a bound adapter that bypasses member admission. */
export function nativeBackendReadOnlyGraph(target: object): string | undefined {
  if (nativeTransactionRegistry.activeReadOnlyScopes.count === 0) {
    return undefined;
  }
  const binding = resolveNativeTransactionHandle(target);
  if (binding !== undefined)
    return nativeReadOnlyGraphId(stateKeyedBy(binding, false));
  const handle = callerTransactionHandle(target);
  return handle === undefined ? undefined : (
      nativeReadOnlyGraphId(resolveNativeTransactionStateOfHandle(handle))
    );
}

/** Only the adapter that actually opened over this handle can register it. */
export function callerTransactionHandle(
  target: object,
): NativeHandle | undefined {
  for (const backend of backendDerivationChain(target)) {
    const handle = nativeTransactionRegistry.readOnlyEngineHandles.get(backend);
    if (handle !== undefined) return handle;
  }
  return undefined;
}

/** One open TypeGraph-owned savepoint frame on a native transaction. */
export interface SavepointFrame {
  status: "open" | "pending" | "aborted";
  hasEffect: boolean;
  failure: Readonly<{ cause: unknown }> | undefined;
}

/** State every session of one native transaction shares. */
export type NativeTransactionState = Readonly<{
  [NATIVE_TRANSACTION_STATE]: true;
  /** The transaction's running calls and open unit (`operation-scope.ts`). */
  calls: NativeTransactionCalls;
  /** The transaction's savepoint-local state (`savepoint-state.ts`). */
  savepoints: SavepointRegistry;
  /**
   * The handles of this transaction (the caller's transaction object, or a
   * savepoint of it) on which an engine built over that handle holds a
   * savepoint unit open, one entry per open unit. Written only by
   * `root-savepoint-units.ts`.
   */
  engineSavepointLevels: object[];
  /** Acquired driver savepoints still responsible for rolling back their scope. */
  engineSavepointRecoveries: {
    failure: Readonly<{ cause: unknown }> | undefined;
  }[];
  /**
   * The handles of this transaction on which a read of an engine built over
   * that handle is in flight, one entry per read, from its call until its
   * promise settles. Written only by `root-savepoint-units.ts`.
   */
  engineReadsInFlight: object[];
  /**
   * The handles of this transaction on which a member of an engine built over
   * that handle, other than a read, is in flight, one entry per member, from
   * its call until its promise settles. Written only by
   * `root-savepoint-units.ts`.
   */
  engineCallsInFlight: object[];
  /**
   * The handles Store sessions of this transaction are bound over
   * (`TransactionSession.boundHandle`), one entry per root call of such a
   * session counted as running in {@link NativeTransactionCalls.inFlight}.
   * Written only by `operation-scope.ts`.
   */
  storeCallsInFlight: object[];
  /**
   * The handles of {@link storeCallsInFlight} entries whose root call is
   * running a schema-write adoption as its own work
   * (`store.withEvolvedTransaction()`), one entry per such adoption, until it
   * settles: the one Store call beside it the adoption does not refuse.
   * Written only by `operation-scope.ts`.
   */
  schemaWriteAdoptingCalls: object[];
  /**
   * The handles transaction backends of this transaction are bound over (an
   * adopted one, or one an engine opened), one entry per statement such a
   * backend has submitted and not yet settled, and one per member of an
   * adopted one from its call until it settles, from its first statement to
   * its last. Written only by `root-savepoint-units.ts`.
   */
  bindingStatementsInFlight: object[];
  /**
   * Whether the native transaction can still commit what TypeGraph wrote on
   * it. Written only by {@link doomNativeTransaction}; read by
   * {@link assertNativeTransactionLive}. `failure` is what doomed the
   * transaction, once something has: a TypeGraph-owned savepoint unit whose
   * rollback failed or left state it could not restore. The type is inline,
   * not named: the state is reached through the runtime port's
   * `TransactionSession`, so a named type would be one more forgotten export
   * on every entrypoint that renders the port.
   */
  doom: { failure: Readonly<{ cause: unknown }> | undefined };
  /**
   * Observed database engine state of this native transaction:
   * - `live`: engine accepts statements normally.
   * - `needs-probe`: an ambiguous failure occurred on a read/control statement;
   *   the gate must send `SELECT 1` before admitting the next statement.
   * - `aborted`: PostgreSQL entered the aborted-transaction state outside a
   *   savepoint unit; no further SQL may be sent.
   * - `ended`: the engine ended the transaction itself (e.g. SQLite
   *   `RAISE(ROLLBACK)`); not even savepoint cleanup SQL may be sent.
   */
  engine: {
    status: "live" | "needs-probe" | "aborted" | "ended";
    failure: Readonly<{ cause: unknown }> | undefined;
    /**
     * Set by a top-level bundled PostgreSQL transaction whose COMMIT settlement
     * is classified by `postgres-commit-outcome.ts`: when a read/control
     * SQLSTATE put PostgreSQL in the aborted state (with no write doom), commit
     * settlement lets `postgres-commit-outcome.ts` emit `TransactionRolledBackError`
     * (including retryable `40001` conflicts) or `TransactionOutcomeUnknownError`.
     */
    commitOutcomeManaged: boolean;
  };
  /** Stack of currently open TypeGraph-owned savepoint frames. */
  savepointFrames: SavepointFrame[];
}> & { untrustedRan: boolean };

function createNativeTransactionState(): NativeTransactionState {
  // The computed brand comes last: the literal's static fields are then laid
  // out in the object itself rather than added one by one after it.
  return {
    untrustedRan: false,
    calls: {
      inFlight: 0,
      unitDepth: 0,
      unitRoot: undefined,
      activeRoot: undefined,
    },
    savepoints: createSavepointRegistry(),
    engineSavepointLevels: [],
    engineSavepointRecoveries: [],
    engineReadsInFlight: [],
    engineCallsInFlight: [],
    storeCallsInFlight: [],
    schemaWriteAdoptingCalls: [],
    bindingStatementsInFlight: [],
    doom: { failure: undefined },
    engine: { status: "live", failure: undefined, commitOutcomeManaged: false },
    savepointFrames: [],
    [NATIVE_TRANSACTION_STATE]: true,
  };
}

/**
 * Dooms the native transaction `native` belongs to, with `cause` as what
 * doomed it: the recovery failure of a TypeGraph-owned savepoint unit
 * (`runRecordedTransactionSavepoint`), after which the transaction may still
 * hold statements of a call that was reported as failed; or a capture flush
 * refused or failed over writes it captured (`doomUnflushedCapture`), which
 * leaves live rows nothing records. Every later call
 * on the transaction, through any of its sessions, and every commit path
 * TypeGraph owns then raise {@link TransactionDoomedError} with `cause`
 * ({@link assertNativeTransactionLive}). The first cause is kept.
 *
 * The one place a recovery path marks its transaction doomed: a later
 * recovery path calls it with its own failure rather than keeping a doom
 * record of its own.
 */
export function doomNativeTransaction(
  native: NativeTransactionState,
  cause: unknown,
): void {
  native.doom.failure ??= { cause };
}

/**
 * Records that the database engine itself ended this native transaction
 * (for example, SQLite `RAISE(ROLLBACK)`). No further SQL — not even savepoint
 * cleanup — may be sent, and the transaction is doomed.
 */
export function markNativeTransactionEngineEnded(
  native: NativeTransactionState,
  cause: unknown,
): void {
  if (native.engine.status !== "ended") {
    native.engine.status = "ended";
    native.engine.failure ??= { cause };
  }
  doomNativeTransaction(native, cause);
}

/**
 * Marks that this native transaction's COMMIT settlement is owned by
 * `postgres-commit-outcome.ts` (a top-level bundled PostgreSQL transaction).
 */
export function markCommitOutcomeManaged(transaction: object): void {
  resolveNativeTransactionState(transaction).engine.commitOutcomeManaged = true;
}

/**
 * Records that the database engine put this native transaction into an aborted
 * state outside any savepoint unit (PostgreSQL statement error). No further
 * SQL may be sent. Does NOT set `doom.failure` on its own — effect-bearing
 * failures also call `doomNativeTransaction`, while read/control SQLSTATE
 * aborts on commit-outcome-managed PostgreSQL transactions settle through
 * `postgres-commit-outcome.ts` (`TransactionRolledBackError` /
 * `TransactionOutcomeUnknownError`).
 */
export function markNativeTransactionEngineAborted(
  native: NativeTransactionState,
  cause: unknown,
): void {
  if (native.engine.status !== "ended" && native.engine.status !== "aborted") {
    native.engine.status = "aborted";
    native.engine.failure ??= { cause };
  }
}

/**
 * Marks that an ambiguous error occurred on a read/control statement and the
 * gate must send `SELECT 1` before admitting the next statement.
 */
export function markNativeTransactionNeedsProbe(
  native: NativeTransactionState,
  cause: unknown,
): void {
  if (native.engine.status === "live") {
    native.engine.status = "needs-probe";
    native.engine.failure = { cause };
  } else if (native.engine.status === "needs-probe") {
    // A newer uncertainty: a fresh record, so a probe started for the older
    // one cannot clear it. The first cause stays the reported one.
    native.engine.failure = { cause: native.engine.failure?.cause ?? cause };
  }
}

/**
 * Clears the pending liveness uncertainty `pending` after a probe started for
 * it succeeded, only while `pending` is still the current uncertainty: never
 * over an ended, aborted or doomed transaction, and never over a newer
 * uncertainty recorded while the probe ran.
 */
export function clearNativeTransactionNeedsProbe(
  native: NativeTransactionState,
  pending: NativeTransactionState["engine"]["failure"],
): void {
  if (
    native.engine.status === "needs-probe" &&
    native.engine.failure === pending &&
    native.doom.failure === undefined
  ) {
    native.engine.status = "live";
    native.engine.failure = undefined;
  }
}

export function pushSavepointFrame(
  native: NativeTransactionState,
): SavepointFrame {
  const frame: SavepointFrame = {
    status: "open",
    hasEffect: false,
    failure: undefined,
  };
  native.savepointFrames.push(frame);
  return frame;
}

export function popSavepointFrame(
  native: NativeTransactionState,
  frame: SavepointFrame,
): void {
  const index = native.savepointFrames.lastIndexOf(frame);
  if (index !== -1) native.savepointFrames.splice(index, 1);
}

export function activeSavepointFrame(
  native: NativeTransactionState,
): SavepointFrame | undefined {
  return native.savepointFrames.at(-1);
}

/** One acquired driver savepoint's recovery record. */
export type EngineSavepointRecovery =
  NativeTransactionState["engineSavepointRecoveries"][number];

/**
 * Opens `recovery` as the innermost acquired driver savepoint of `native`:
 * driver rejections inside its scope record their failure on it.
 */
export function openEngineSavepointRecovery(
  native: NativeTransactionState,
  recovery: EngineSavepointRecovery,
): void {
  native.engineSavepointRecoveries.push(recovery);
}

/** Closes `recovery` once its driver savepoint is released or rolled back. */
export function closeEngineSavepointRecovery(
  native: NativeTransactionState,
  recovery: EngineSavepointRecovery,
): void {
  const index = native.engineSavepointRecoveries.indexOf(recovery);
  if (index !== -1) native.engineSavepointRecoveries.splice(index, 1);
}

/**
 * Records `cause` on the innermost acquired driver savepoint of `native`,
 * whose rollback then owns restoring it, or dooms the transaction when no
 * driver savepoint is open.
 */
export function recordRecoveryFailureOrDoom(
  native: NativeTransactionState,
  cause: unknown,
): void {
  const recovery = native.engineSavepointRecoveries.at(-1);
  if (recovery === undefined) doomNativeTransaction(native, cause);
  else recovery.failure ??= { cause };
}

/**
 * Records an effect-bearing failure no proof cleared on the active savepoint
 * frame of `native`, which may then only be rolled back. Returns whether a
 * frame was open to record it.
 */
export function recordFrameEffectFailure(
  native: NativeTransactionState,
  cause: unknown,
): boolean {
  const frame = native.savepointFrames.at(-1);
  if (frame === undefined) return false;
  if (frame.status === "open") frame.status = "pending";
  frame.hasEffect = true;
  frame.failure ??= { cause };
  return true;
}

/**
 * THE attribution of an effect-bearing failure no proof cleared to the
 * innermost unit that can restore it: the active savepoint frame, else the
 * innermost acquired driver savepoint, else the transaction itself (doom).
 */
export function attributeUnprovedEffectFailure(
  native: NativeTransactionState,
  cause: unknown,
): void {
  if (!recordFrameEffectFailure(native, cause)) {
    recordRecoveryFailureOrDoom(native, cause);
  }
}

/**
 * Records that the engine aborted the innermost unit of `native` with
 * `cause` (an engine SQLSTATE the driver reported): the active savepoint
 * frame, else the innermost acquired driver savepoint, else the transaction,
 * whose engine is then aborted.
 */
export function recordEngineAbort(
  native: NativeTransactionState,
  cause: unknown,
): void {
  const frame = native.savepointFrames.at(-1);
  if (frame !== undefined) {
    frame.status = "aborted";
    frame.failure ??= { cause };
    return;
  }
  const recovery = native.engineSavepointRecoveries.at(-1);
  if (recovery === undefined) markNativeTransactionEngineAborted(native, cause);
  else recovery.failure ??= { cause };
}

/**
 * Replaces each failure recorded on `native` (its doom, its engine failure
 * and its active savepoint frame's failure) with `failure` where `upgrades`
 * says the newer failure explains it better.
 */
export function upgradeRecordedTransactionFailures(
  native: NativeTransactionState,
  failure: unknown,
  upgrades: (recorded: unknown) => boolean,
): void {
  if (
    native.doom.failure !== undefined &&
    upgrades(native.doom.failure.cause)
  ) {
    native.doom.failure = { cause: failure };
  }
  if (
    native.engine.failure !== undefined &&
    upgrades(native.engine.failure.cause)
  ) {
    native.engine.failure = { cause: failure };
  }
  const frame = native.savepointFrames.at(-1);
  if (frame?.failure !== undefined && upgrades(frame.failure.cause)) {
    frame.failure = { cause: failure };
  }
}

/** Whether the engine itself ended the native transaction of `native`. */
export function isNativeTransactionEngineEnded(
  native: NativeTransactionState,
): boolean {
  return native.engine.status === "ended";
}

/**
 * Whether no recoverable unit is open on `native`: no TypeGraph savepoint
 * frame and no acquired driver savepoint, so a failure can only be the
 * transaction's own.
 */
export function isOutsideRecoverableUnits(
  native: NativeTransactionState,
): boolean {
  return (
    native.savepointFrames.length === 0 &&
    native.engineSavepointRecoveries.length === 0
  );
}

/**
 * The pending liveness uncertainty of `native`: the failure record a probe
 * is started for, which {@link clearNativeTransactionNeedsProbe} clears only
 * while it is still current.
 */
export function pendingLivenessUncertainty(
  native: NativeTransactionState,
): NativeTransactionState["engine"]["failure"] {
  return native.engine.failure;
}

/**
 * Raises {@link TransactionDoomedError}, with what doomed it as the cause,
 * when the transaction-level refusal of THE admission decision
 * (`transactionRefusal`, `transaction-decision.ts`) holds for the native
 * transaction of `native`. Called where a call enters the
 * transaction (`operation-scope.ts`), where a savepoint unit opens, and on
 * the commit path of a transaction TypeGraph owns, before its commit.
 */
export function assertNativeTransactionLive(
  native: NativeTransactionState,
): void {
  const refusal = transactionRefusal(native);
  if (refusal !== undefined) throw refusal;
}

/**
 * Commit-settlement gate: refuses commit with `TransactionDoomedError` whenever
 * the transaction is explicitly doomed (`doom.failure`) or ended by the engine,
 * or aborted on a backend without PostgreSQL commit-outcome classification.
 * When a top-level bundled PostgreSQL transaction was aborted only by a caught
 * read/control SQLSTATE (no write doom), lets `postgres-commit-outcome.ts`
 * classify the rollback as `TransactionRolledBackError` / retryable conflict /
 * `TransactionOutcomeUnknownError` per G4.
 */
export function assertCommitNotDoomed(native: NativeTransactionState): void {
  const failure =
    native.doom.failure ??
    native.engineSavepointRecoveries.at(-1)?.failure ??
    (native.engine.status === "ended" ? native.engine.failure
    : (
      native.engine.status === "aborted" && !native.engine.commitOutcomeManaged
    ) ?
      native.engine.failure
    : undefined);
  if (failure !== undefined) {
    throw new TransactionDoomedError({ cause: failure.cause });
  }
}

/** Whether the native owner has closed the transaction to new Store calls. */
export function isNativeTransactionEnding(
  native: NativeTransactionState,
): boolean {
  return native.calls.ending !== undefined;
}

function hasRunningWork(native: NativeTransactionState): boolean {
  const { calls } = native;
  return (
    calls.inFlight > 0 ||
    calls.unitDepth > 0 ||
    (calls.adoptionsInFlight ?? 0) > 0 ||
    native.engineCallsInFlight.length > 0 ||
    native.engineReadsInFlight.length > 0
  );
}

/** Wakes the owning callback once its Store calls, engine members and adoptions have finished. */
export function releaseNativeTransactionWork(
  native: NativeTransactionState,
): void {
  const ending = native.calls.ending;
  if (ending?.drain === undefined || hasRunningWork(native)) return;
  ending.resolve?.();
  delete ending.resolve;
  delete ending.drain;
}

/** An admitted adoption holds the transaction open through its capture flush. */
export function holdNativeTransactionEnd(
  native: NativeTransactionState,
): () => void {
  const calls = native.calls;
  calls.adoptionsInFlight = (calls.adoptionsInFlight ?? 0) + 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (calls.adoptionsInFlight ?? 1) - 1;
    if (remaining === 0) delete calls.adoptionsInFlight;
    else calls.adoptionsInFlight = remaining;
    releaseNativeTransactionWork(native);
  };
}

/**
 * Closes the known native transaction, leaving a driver's nested savepoint
 * and unproven or reused bindings alone.
 */
export function closeNativeTransactionCalls(
  transaction: object,
  native: NativeTransactionState,
): Promise<void> | undefined {
  if (!canCloseNativeTransactionCalls(transaction)) return undefined;
  const ending = (native.calls.ending ??= {});
  if (!hasRunningWork(native)) return undefined;
  return (ending.drain ??= new Promise<void>((resolve) => {
    ending.resolve = resolve;
  }));
}

const TYPEGRAPH_BODY = nativeTransactionRegistry.typeGraphTransactionBody;

/**
 * Records that caller code holds a route to send SQL text into `native` (a
 * transaction backend's SQL members, or the native handle itself), so the
 * transaction has run untrusted code before its next dispatch: SQLite's
 * engine-open reading must confirm it before every ordinary dispatch (D2′).
 */
export function markCallerHeldTransaction(
  native: NativeTransactionState,
): void {
  native.untrustedRan = true;
}

/**
 * Whose code a transaction opener runs as its body: TypeGraph's own
 * (`"typegraph"`, {@link openTypeGraphTransaction}) or a caller's
 * (`"caller"`), which holds the transaction backend and its SQL members.
 */
export type TransactionBody = "typegraph" | "caller";

/**
 * Calls `open`, which passes `body` to a bundled transaction opener in this
 * synchronous turn: that opener runs `body` as TypeGraph's own code. Any
 * other body an opener receives, including one a decorating layer wraps
 * around `body`, is the caller's.
 */
export function openTypeGraphTransaction<T>(body: object, open: () => T): T {
  const previous = TYPEGRAPH_BODY.current;
  TYPEGRAPH_BODY.current = body;
  try {
    return open();
  } finally {
    TYPEGRAPH_BODY.current = previous;
  }
}

/**
 * THE decision whose code `body`, the function a bundled transaction opener
 * received, is. Read synchronously when the opener is called.
 */
export function transactionBodyOf(body: object): TransactionBody {
  return body === TYPEGRAPH_BODY.current ? "typegraph" : "caller";
}

/**
 * Commit gate of a bundled driver. An owned native transaction stops
 * admitting new Store and engine calls once its callback settles. Earlier calls and
 * adoptions may finish before its statement queue closes and it commits or
 * rolls back. A nested driver savepoint leaves admission to the enclosing
 * owner and must not wait on that owner's pending work.
 */
export async function refuseDoomedCommit<T>(
  transaction: object,
  work: () => Promise<T>,
  endStatements: (() => Promise<void>) | undefined,
  body: TransactionBody,
): Promise<T> {
  const native = resolveNativeTransactionState(transaction);
  // A caller's body holds the transaction backend itself: its SQL members
  // forward caller SQL text, transaction control included.
  if (body === "caller") markCallerHeldTransaction(native);
  let result: T;
  try {
    result = await work();
  } finally {
    const draining = closeNativeTransactionCalls(transaction, native);
    if (draining !== undefined) await draining;
    if (endStatements !== undefined) await endStatements();
  }
  assertCommitNotDoomed(native);
  return result;
}

function isNativeTransactionState(
  value: object,
): value is NativeTransactionState {
  return Reflect.get(value, NATIVE_TRANSACTION_STATE) === true;
}

/**
 * The state registered under `key`, created by the first caller. A key that
 * `outlivesTransaction` (a binding's derivation root or handle object that
 * proves no transaction) is shared by every
 * transaction run on it in turn, and nothing reports which transaction a new
 * session joins. A doom belongs to the transaction it was raised in: the
 * sessions holding that state stay refused, and a new session gets a state of
 * its own once the doomed one is balanced, so the next transaction on the
 * connection is not refused for the last one's failure. A new adoption inside
 * the doomed transaction is therefore not refused either; its owner still
 * must roll it back. While a call, a unit or an engine member is still running
 * on the doomed state, the doomed transaction is still the one on the
 * connection, so a new session joins it and is refused.
 */
function stateKeyedBy(
  key: object,
  outlivesTransaction: boolean,
): NativeTransactionState {
  const existing = nativeTransactionRegistry.transactionStates.get(key);
  if (existing !== undefined && !isNativeTransactionState(existing)) {
    throw new ConfigurationError(
      "TypeGraph copies have incompatible native transaction state.",
    );
  }
  if (
    existing !== undefined &&
    !(outlivesTransaction && isRetiredDoomedState(existing))
  ) {
    return existing;
  }
  const created = createNativeTransactionState();
  nativeTransactionRegistry.transactionStates.set(key, created);
  return created;
}

/** A doomed state nothing runs on any more: no call, unit or engine member. */
function isRetiredDoomedState(state: NativeTransactionState): boolean {
  return (
    state.doom.failure !== undefined &&
    state.calls.inFlight === 0 &&
    state.calls.unitDepth === 0 &&
    (state.calls.adoptionsInFlight ?? 0) === 0 &&
    state.engineSavepointLevels.length === 0 &&
    state.engineSavepointRecoveries.length === 0 &&
    state.engineReadsInFlight.length === 0 &&
    state.engineCallsInFlight.length === 0 &&
    state.storeCallsInFlight.length === 0 &&
    state.bindingStatementsInFlight.length === 0 &&
    state.savepointFrames.length === 0
  );
}

/** Records that this native transaction may hold a shared or lower-order lock for `graphId`. */
export function markNativeTransactionLowerOrderLock(
  state: NativeTransactionState | undefined,
  graphId: string,
): void {
  if (state === undefined) return;
  const graphs = (state.calls.lowerOrderLockGraphs ??= new Set());
  graphs.add(graphId);
}

/** Whether this native transaction has already taken a shared or lower-order lock for `graphId`. */
function hasNativeTransactionLowerOrderLock(
  state: NativeTransactionState | undefined,
  graphId: string,
): boolean {
  return state?.calls.lowerOrderLockGraphs?.has(graphId) === true;
}

/** Records that caller code obtained a raw SQL handle on this native transaction. */
export function markNativeTransactionExternalSqlExposed(
  state: NativeTransactionState | undefined,
): void {
  if (state === undefined) return;
  state.calls.externalSqlExposed = true;
}

/** Whether caller code has obtained a raw SQL handle on this native transaction. */
function hasNativeTransactionExternalSqlExposed(
  state: NativeTransactionState | undefined,
): boolean {
  return state?.calls.externalSqlExposed === true;
}

/**
 * THE one owner of whether a Position 0 clear fence on `target` may acquire
 * blockingly (`"acquire"`) or must acquire nonblockingly (`"upgrade"`).
 *
 * Blocking acquisition is deadlock-free only when this transaction is known to
 * hold no lower-order lock (such as `FOR SHARE` on `schema_versions`, a graph
 * write lock, an identity lock, or row locks from an earlier write). Whenever
 * raw SQL was exposed (`tx.sql` or transaction adoption), TypeGraph did not
 * open the transaction itself
 * (`settingScopeOfTransaction(target) !== "transaction"`), or an earlier
 * TypeGraph operation already took a lower-order lock on this native
 * transaction for `graphId`, prior lock ownership is unknown — acquire
 * nonblockingly.
 */
export function resolveTransactionClearFenceMode(
  target: object,
  state: NativeTransactionState | undefined,
  graphId: string,
  options?: Readonly<{
    externalSqlExposed?: boolean;
  }>,
): SchemaClearFenceMode {
  if (
    options?.externalSqlExposed === true ||
    hasNativeTransactionExternalSqlExposed(state) ||
    settingScopeOfTransaction(target) !== "transaction"
  ) {
    return "upgrade";
  }
  return hasNativeTransactionLowerOrderLock(state, graphId) ? "upgrade" : (
      "acquire"
    );
}

/**
 * The state of the native transaction `transaction` runs on, created by the
 * first session that asks; the state of `transaction`'s binding (its
 * derivation root) when the engine recorded no live native transaction for
 * `transaction` or any backend it derives from.
 */
export function resolveNativeTransactionState(
  transaction: object,
): NativeTransactionState {
  const nativeTransaction = resolveNativeTransactionHandle(transaction);
  return stateKeyedBy(
    nativeTransaction ?? backendDerivationRoot(transaction),
    nativeTransaction === undefined,
  );
}

/**
 * The state of the native transaction the driver handle `handle` runs in, as
 * its dialect classified it: for an engine built over a caller's transaction
 * handle. When the handle proves no native transaction, the state of that
 * exact handle object: every backend built over the same object issues its
 * statements on it, inside whatever savepoint is open there, so they share
 * its units; no other handle, and no binding of a Store session, joins it.
 */
export function resolveNativeTransactionStateOfHandle(
  handle: NativeHandle,
): NativeTransactionState {
  return stateForHandle(handle, resolveNativeTransactionOfHandle(handle));
}

function stateForHandle(
  handle: NativeHandle,
  identity: object | undefined,
): NativeTransactionState {
  return stateKeyedBy(identity ?? handle.handle, identity === undefined);
}

/** Resolve both dispatch facts from a single observation of the driver. */
export function bindCallerTransactionState(handle: NativeHandle): Readonly<{
  native: NativeTransactionState;
  engineOpen: (() => boolean) | undefined;
}> {
  const identity = resolveNativeTransactionOfHandle(handle);
  return {
    native: stateForHandle(handle, identity),
    engineOpen: boundTransactionProbe(handle, identity),
  };
}
