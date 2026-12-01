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
import { backendDerivationRoot } from "../backend/derive-backend";
import {
  type NativeHandle,
  resolveNativeTransactionHandle,
  resolveNativeTransactionOfHandle,
} from "../backend/native-transaction-handle";
import { nativeTransactionRegistry } from "../backend/native-transaction-registry";
import { ConfigurationError, TransactionDoomedError } from "../errors";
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
  /**
   * Counted root that took a unit and has not yet published its outcome and
   * left the call. Unit admission excludes a second root until this one
   * leaves, even after its last SQL savepoint closes.
   */
  pendingUnit?: {
    root: object;
    completion?: { promise: Promise<void>; resolve: () => void };
  };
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
}>;

function createNativeTransactionState(): NativeTransactionState {
  return {
    [NATIVE_TRANSACTION_STATE]: true,
    calls: { inFlight: 0, unitDepth: 0, unitRoot: undefined },
    savepoints: createSavepointRegistry(),
    engineSavepointLevels: [],
    engineSavepointRecoveries: [],
    engineReadsInFlight: [],
    engineCallsInFlight: [],
    storeCallsInFlight: [],
    schemaWriteAdoptingCalls: [],
    bindingStatementsInFlight: [],
    doom: { failure: undefined },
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
 * The commit gate of a transaction a bundled adapter opened: runs `work`,
 * everything the opener does on the transaction before its `COMMIT` (the
 * caller's callback and, where the adapter has one, the drain of its
 * statement queue), with `transaction` as the backend the opener bound on
 * it. When the native transaction is doomed ({@link doomNativeTransaction})
 * once `work` settles, rejects with the {@link TransactionDoomedError}
 * instead of returning, so the opener rolls the transaction back: a callback
 * that caught the failure that doomed it, through any session or adoption of
 * the transaction, cannot commit what that failure left applied.
 *
 * The state is resolved before `work` runs, inside the open transaction, so
 * it is the state every session of this transaction joins: a doomed state a
 * later resolution would retire (`stateKeyedBy`) is still the one read here.
 */
export async function refuseDoomedCommit<T>(
  transaction: object,
  work: () => Promise<T>,
): Promise<T> {
  const native = resolveNativeTransactionState(transaction);
  const result = await work();
  const refusal = nativeTransactionDoomRefusal(native);
  if (refusal !== undefined) throw refusal;
  return result;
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
    state.engineSavepointLevels.length === 0 &&
    state.engineSavepointRecoveries.length === 0 &&
    state.engineReadsInFlight.length === 0 &&
    state.engineCallsInFlight.length === 0 &&
    state.storeCallsInFlight.length === 0 &&
    state.bindingStatementsInFlight.length === 0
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
  const nativeTransaction = resolveNativeTransactionOfHandle(handle);
  return stateKeyedBy(
    nativeTransaction ?? handle.handle,
    nativeTransaction === undefined,
  );
}
