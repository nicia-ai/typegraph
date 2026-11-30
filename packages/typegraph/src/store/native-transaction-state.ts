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
 * better-sqlite3's Drizzle database is recorded as the connection detected
 * on the handle's client, so every adoption of it shares one state, whether
 * it was handed the same Drizzle wrapper or another over that connection. A
 * transaction whose backend recorded nothing (a
 * hand-written backend, one bound by another copy of this package), or whose
 * engine token has ended, resolves the state of its binding instead: every session over that transaction object or
 * a derivation of it shares one, and no other binding does. That is the scope
 * the savepoint-local state had before it moved here (keyed by the binding's
 * derivation root), so a unit on one such session still restores what
 * another session of the same binding wrote, and refuses its calls while it
 * is open.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction, which is never a connection's lifetime unless the engine
 * detected the connection itself (a per-transaction driver handle, a
 * per-BEGIN driver transaction object, the engine's per-transaction token on
 * a connection-level handle, or a detected connection), or, without one, by
 * the binding's derivation root (for an engine built over a caller's
 * transaction handle, by that handle object), and holds each weakly. A state
 * is therefore dropped once the identity (or the binding, or the handle) and
 * its last session are, and a token's state is never handed out once its
 * transaction has ended. A detected connection, or a derivation root a
 * hand-written backend hands to transaction after transaction, outlives each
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
 * commit through TypeGraph. And it holds where the transaction is in its end
 * (`end`): {@link settleTransactionCallback} is the one owner of that.
 */
import { backendDerivationRoot } from "../backend/derive-backend";
import {
  isConnectionTransactionIdentity,
  isEngineSavepointBinding,
  type NativeHandle,
  resolveNativeTransactionHandle,
  resolveNativeTransactionOfHandle,
} from "../backend/native-transaction-handle";
import { TransactionDoomedError } from "../errors";
import {
  createSavepointRegistry,
  type SavepointRegistry,
} from "./savepoint-state";

// Module-private: only this module builds a state, so no other value (a
// session, an operation, an empty literal) is assignable to one.
const NATIVE_TRANSACTION_STATE: unique symbol = Symbol(
  "typegraph.nativeTransactionState",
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
   * Where the transaction is in its end, for every layer that binds it: the
   * Store's call admission and the statement view of the transaction's
   * owner (`transaction-view.ts`) read this one record. Written only by
   * this module ({@link settleTransactionCallback},
   * {@link endTransactionStatements}) and, for its statement set, by the
   * view's admission. The type is inline for the reason `doom`'s is.
   */
  end: {
    /**
     * `open` admits calls and statements. `ending`: the callback that owns
     * the transaction has settled, so no new call is admitted
     * (`TransactionCallRefusedError`, `"closed"`), while the calls already
     * running finish and their statements are still admitted. `ended`: the
     * owner's runner has closed the transaction's statement view, which
     * refuses every later statement (`TransactionClosedError`), before its
     * `COMMIT` or `ROLLBACK`.
     */
    phase: "open" | "ending" | "ended";
    /**
     * Whether the bind that opened this transaction registered it as the
     * transaction its runner ends (`openTransactionView`), so a proven
     * adoption admits its statements through the same view.
     */
    owned: boolean;
    /** Statements admitted through the transaction's view, not yet settled. */
    statements: Set<Promise<void>>;
    /**
     * Adoptions of the transaction admitted and not yet settled
     * ({@link holdTransactionEnd}).
     */
    adoptionsRunning: number;
    /**
     * Resolvers of drains waiting for every admitted call on the transaction
     * to settle ({@link hasAdmittedWorkRunning}).
     */
    waiters: (() => void)[];
  };
}>;

function createNativeTransactionState(): NativeTransactionState {
  return {
    [NATIVE_TRANSACTION_STATE]: true,
    calls: { inFlight: 0, unitDepth: 0, unitRoot: undefined },
    savepoints: createSavepointRegistry(),
    engineSavepointLevels: [],
    engineReadsInFlight: [],
    engineCallsInFlight: [],
    storeCallsInFlight: [],
    schemaWriteAdoptingCalls: [],
    bindingStatementsInFlight: [],
    doom: { failure: undefined },
    end: {
      phase: "open",
      owned: false,
      statements: new Set<Promise<void>>(),
      adoptionsRunning: 0,
      waiters: [],
    },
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
 * Raises {@link TransactionDoomedError}, with what doomed it as the cause,
 * when the native transaction of `native` is doomed
 * ({@link doomNativeTransaction}). Called where a call enters the
 * transaction (`operation-scope.ts`), where a savepoint unit opens, and on
 * the commit path of a transaction TypeGraph owns, before its commit.
 */
export function assertNativeTransactionLive(
  native: NativeTransactionState,
): void {
  const refusal = nativeTransactionDoomRefusal(native);
  if (refusal !== undefined) throw refusal;
}

/**
 * THE end of a transaction callback: the one owner of what happens between
 * the moment the callback that owns a transaction settles (returns or
 * rejects) and the moment its owner may commit, roll back or release the
 * connection. Every end site calls it: the Store's transaction attempt, a
 * call that opened its own transaction (`openRootTransaction`), and the
 * runner of every transaction a bundled adapter opens
 * ({@link settleOwnedTransaction}).
 *
 * Runs `callback`. When it settles, the transaction first admits no new call
 * ({@link closeTransactionCalls}: a call started from then on is refused with
 * `TransactionCallRefusedError`, `"closed"`, before any statement), then
 * waits for every call already admitted on it, through any of its sessions,
 * to settle, its child operations, savepoint rollback or release, receipt
 * accounting and capture included. Nothing is queued or serialised: the wait
 * only orders the end after work that was legitimately admitted. With no call
 * running it adds no statement and no wait. Then `endStatements`, when given,
 * closes the transaction's statement view ({@link endTransactionStatements}).
 *
 * When the callback rejected, its failure is what this rejects with, after
 * the wait. When it returned, the transaction must still be able to honour
 * what it reported: a doomed transaction ({@link doomNativeTransaction}),
 * including one a drained call doomed by failing after the callback returned
 * (`failCall`, `operation-scope.ts`), rejects with
 * {@link TransactionDoomedError} instead, so the owner rolls back.
 */
export async function settleTransactionCallback<T>(
  native: NativeTransactionState,
  callback: () => Promise<T>,
  endStatements?: () => Promise<void>,
  ends: TransactionEndScope = "transaction",
): Promise<T> {
  let result: T;
  try {
    result = await callback();
  } catch (error) {
    await settleEnd(native, endStatements, ends);
    throw error;
  }
  await settleEnd(native, endStatements, ends);
  assertNativeTransactionLive(native);
  return result;
}

/**
 * What a runner's end ends: the native transaction itself, or a savepoint
 * an engine opened inside a transaction another bind owns. A savepoint's end
 * closes its own statement view and reads the doom of the transaction it is
 * in, and never closes that transaction's call admission or waits for its
 * calls: the enclosing transaction's owner does, at its own end, and the
 * unit the savepoint runs as is itself one of the calls it would wait for.
 */
export type TransactionEndScope = "savepoint" | "transaction";

/** The close and drain {@link settleTransactionCallback} runs once its callback settled. */
async function settleEnd(
  native: NativeTransactionState,
  endStatements: (() => Promise<void>) | undefined,
  ends: TransactionEndScope,
): Promise<void> {
  if (ends === "transaction") {
    const draining = closeTransactionCalls(native);
    if (draining !== undefined) await draining;
  }
  if (endStatements !== undefined) await endStatements();
}

/**
 * {@link settleTransactionCallback} for the runner of a transaction a bundled
 * adapter opened, or of a savepoint it opened inside one
 * ({@link transactionEndScopeOf}): `work` is everything the runner does on the transaction
 * before its `COMMIT` (the caller's callback), `transaction` the backend the
 * runner bound on it, and `endStatements` the close of the transaction's
 * statement view (`drainAndClose`). Rejects instead of returning when the
 * transaction cannot commit, so the runner rolls it back: a callback that
 * caught the failure that doomed it, through any session or adoption of the
 * transaction, cannot commit what that failure left applied.
 *
 * The state is resolved before `work` runs, inside the open transaction, so
 * it is the state every session of this transaction joins: a state a later
 * resolution would retire (`stateKeyedBy`) is still the one read here.
 */
export function settleOwnedTransaction<T>(
  transaction: object,
  endStatements: () => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  return settleTransactionCallback(
    resolveNativeTransactionState(transaction),
    work,
    endStatements,
    transactionEndScopeOf(transaction),
  );
}

/**
 * THE decision of what the end of `transaction`, a transaction backend an
 * opener handed its callback, ends ({@link TransactionEndScope}): a savepoint
 * when the engine recorded its bind as one over a savepoint it opened, the
 * native transaction otherwise. Read by every end site
 * ({@link settleOwnedTransaction}, the Store's `openRootTransaction` and
 * transaction attempt, through `TransactionSession.endScope`).
 */
export function transactionEndScopeOf(
  transaction: object,
): TransactionEndScope {
  return isEngineSavepointBinding(transaction) ? "savepoint" : "transaction";
}

/**
 * Closes call admission on the transaction of `native` (`open` → `ending`;
 * idempotent) and returns a promise that settles once every call admitted on
 * it has settled, or `undefined` when none is running, so the common path
 * awaits nothing. Only {@link settleTransactionCallback} calls it.
 */
function closeTransactionCalls(
  native: NativeTransactionState,
): Promise<void> | undefined {
  if (native.end.phase === "open") native.end.phase = "ending";
  if (!hasAdmittedWorkRunning(native)) return undefined;
  return new Promise<void>((resolve) => {
    native.end.waiters.push(resolve);
  });
}

/**
 * Wakes the drains waiting on `native` once nothing runs on it any more.
 * Every writer of a running count calls it after it releases one (`exitCall`,
 * `exitReadCall`, `closeOperationUnit`, the in-flight registrations of
 * `root-savepoint-units.ts`).
 */
export function releaseNativeTransactionWork(
  native: NativeTransactionState,
): void {
  const waiters = native.end.waiters;
  if (waiters.length === 0 || hasAdmittedWorkRunning(native)) return;
  native.end.waiters = [];
  for (const wake of waiters) wake();
}

/**
 * Whether the transaction of `native` admits a new call: `false` once the
 * callback that owns it has settled ({@link settleTransactionCallback}). Read
 * by the start predicate every binding shares (`root-savepoint-units.ts`).
 */
export function isNativeTransactionAdmitting(
  native: NativeTransactionState,
): boolean {
  return native.end.phase === "open";
}

/**
 * Closes the statement view of the transaction whose end record is `end`
 * (`ending` or `open` → `ended`): every later statement is refused, and this
 * settles once every statement admitted before has settled. Never rejects: a
 * statement's outcome belongs to its own caller. Idempotent. Called by the
 * view's owner (`transaction-view.ts`), from `endStatements` of
 * {@link settleTransactionCallback}, after the drain of calls.
 */
export async function endTransactionStatements(
  end: NativeTransactionState["end"],
): Promise<void> {
  end.phase = "ended";
  // An admitted statement cannot admit another once ended, so the set only
  // shrinks from here.
  // Each entry never rejects (the view records a statement's settlement,
  // not its outcome), so awaiting them one after another waits exactly as
  // long as the slowest.
  while (end.statements.size > 0) {
    for (const settled of end.statements) await settled;
  }
}

/**
 * The end record of a statement view no native transaction state holds: a
 * root queue's, a savepoint's, or an adoption proven to run on no
 * transaction TypeGraph opened (`transaction-view.ts`).
 */
export function createDetachedTransactionEnd(): NativeTransactionState["end"] {
  return createNativeTransactionState().end;
}

/**
 * The state registered under `nativeTransaction`, the engine's identity of a
 * transaction a bind is opening or adopting (`identifyNativeTransaction`, or
 * an opener's token), created by the first caller: the state the Store's
 * sessions of that transaction resolve, so its end record is the one their
 * call admission reads (`openTransactionView`).
 */
export function nativeTransactionStateOfIdentity(
  nativeTransaction: object,
): NativeTransactionState {
  return stateKeyedBy(nativeTransaction, false);
}

/**
 * The state already registered under `nativeTransaction`, without creating
 * one; `undefined` when no bind or session has registered one.
 */
export function existingNativeTransactionState(
  nativeTransaction: object,
): NativeTransactionState | undefined {
  return nativeTransactionStates.get(nativeTransaction);
}

/**
 * THE doom decision: the {@link TransactionDoomedError} a start on the native
 * transaction of `native` is refused with once it is doomed (with what doomed
 * it as the cause), `undefined` while it is live. Read by
 * {@link assertNativeTransactionLive} and by the start predicate every
 * binding of the transaction shares (`root-savepoint-units.ts`).
 */
export function nativeTransactionDoomRefusal(
  native: NativeTransactionState,
): TransactionDoomedError | undefined {
  const failure = native.doom.failure;
  return failure === undefined ? undefined : (
      new TransactionDoomedError({ cause: failure.cause })
    );
}

/**
 * The engine's identity of a native transaction, the derivation root of a
 * binding the engine recorded none for, or the exact transaction handle an
 * engine was built over when that handle proves none → its sessions' state.
 */
const nativeTransactionStates = new WeakMap<object, NativeTransactionState>();

/**
 * The state registered under `key`, created by the first caller. A key that
 * `outlivesTransaction` (a detected connection, a binding's derivation root,
 * or a handle object that proves no transaction) is shared by every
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
  const existing = nativeTransactionStates.get(key);
  if (
    existing !== undefined &&
    !(outlivesTransaction && isRetiredState(existing))
  ) {
    return existing;
  }
  const created = createNativeTransactionState();
  nativeTransactionStates.set(key, created);
  return created;
}

/**
 * A state whose transaction is over, doomed or past its callback's end
 * ({@link settleTransactionCallback}), that nothing runs on any more: the
 * sessions holding it stay refused, and a new session on a key that outlives
 * the transaction gets a state of its own.
 */
function isRetiredState(state: NativeTransactionState): boolean {
  return (
    (state.doom.failure !== undefined || state.end.phase !== "open") &&
    isNativeTransactionBalanced(state)
  );
}

/**
 * THE predicate the end of a transaction waits on: whether a call admitted on
 * it is still running, a Store call, read or savepoint unit through any of
 * its sessions, or an adoption of it that has not settled (its callback and
 * its flush, {@link holdTransactionEnd}). An engine member, unit or read, and
 * a transaction backend's own statement or member, are not calls: a
 * statement of theirs is stopped by the transaction's view once it closes,
 * and an engine savepoint whose callback awaits the transaction's end must
 * not hold that end open.
 */
function hasAdmittedWorkRunning(state: NativeTransactionState): boolean {
  return (
    state.calls.inFlight > 0 ||
    state.calls.unitDepth > 0 ||
    state.end.adoptionsRunning > 0
  );
}

/**
 * Holds the end of the transaction of `native` open from now until the
 * returned release is called: for an adoption of the transaction, from the
 * moment it is admitted until its callback and its flush have settled. The
 * adoption's own operation is not counted as a running call while its
 * callback runs (each call the callback makes is a call of its own, and a
 * unit it opens must not be refused beside the adoption), so this is what
 * keeps a transaction from ending under an adoption it did not await.
 */
export function holdTransactionEnd(native: NativeTransactionState): () => void {
  native.end.adoptionsRunning += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    native.end.adoptionsRunning -= 1;
    releaseNativeTransactionWork(native);
  };
}

/**
 * Whether nothing runs on the transaction of `state`: no call, read or unit
 * of a Store session, no engine member, unit or read, and no statement or
 * member of a transaction backend bound over a caller's handle. THE predicate
 * a drain waits for and a retired state requires.
 */
function isNativeTransactionBalanced(state: NativeTransactionState): boolean {
  return (
    state.calls.inFlight === 0 &&
    state.calls.unitDepth === 0 &&
    state.engineSavepointLevels.length === 0 &&
    state.engineReadsInFlight.length === 0 &&
    state.engineCallsInFlight.length === 0 &&
    state.storeCallsInFlight.length === 0 &&
    state.bindingStatementsInFlight.length === 0 &&
    state.end.adoptionsRunning === 0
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
    nativeTransaction === undefined ||
      isConnectionTransactionIdentity(nativeTransaction),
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
  const nativeTransaction = resolveNativeTransactionOfHandle(handle);
  return stateKeyedBy(
    nativeTransaction ?? handle.handle,
    nativeTransaction === undefined ||
      isConnectionTransactionIdentity(nativeTransaction),
  );
}
