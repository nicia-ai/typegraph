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
 * from async context. State is shared only on the proof that record states:
 * a transaction whose backend recorded none (a hand-written backend, one bound
 * by another copy of this package, a caller-opened transaction on a
 * connection-level handle such as better-sqlite3's database object or a
 * transaction object over it), or whose engine token has ended, gives every
 * session a state of its own.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction, which is never a connection (a per-transaction driver handle,
 * a per-BEGIN driver transaction object, or the engine's per-transaction token
 * on a connection-level handle), and holds it weakly. A state is therefore
 * dropped once the transaction's identity and its last session are, and a
 * token's state is never handed out once its transaction has ended.
 *
 * It holds whether the transaction is doomed (`doom`): once a unit's
 * savepoint could not be rolled back, no session of the transaction may run a
 * call or commit through TypeGraph.
 */
import { resolveNativeTransactionHandle } from "../backend/native-transaction-handle";
import { TransactionDoomedError } from "../errors";

// Module-private: only this module builds a state, so no other value (a
// session, an operation, an empty literal) is assignable to one.
const NATIVE_TRANSACTION_STATE: unique symbol = Symbol(
  "typegraph.nativeTransactionState",
);

/** State every session of one native transaction shares. */
export type NativeTransactionState = Readonly<{
  [NATIVE_TRANSACTION_STATE]: true;
  /**
   * Whether the native transaction can still commit what TypeGraph wrote on
   * it. Written only by {@link doomNativeTransaction}; read by
   * {@link assertNativeTransactionLive}. `failure` is what doomed the
   * transaction, once something has: a TypeGraph-owned savepoint unit whose
   * rollback failed, in its SQL or in restoring TypeGraph's own state. The type is inline, not named:
   * the state is reached through the runtime port's `TransactionSession`, so
   * a named type would be one more forgotten export on every entrypoint that
   * renders the port.
   */
  doom: { failure: Readonly<{ cause: unknown }> | undefined };
}>;

function createNativeTransactionState(): NativeTransactionState {
  return { [NATIVE_TRANSACTION_STATE]: true, doom: { failure: undefined } };
}

/**
 * Dooms the native transaction `native` belongs to, with `cause` as what
 * doomed it: the recovery failure of a TypeGraph-owned savepoint unit
 * (`runRecordedTransactionSavepoint`), after which the transaction may still
 * hold statements of a call that was reported as failed. Every later call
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
  const failure = native.doom.failure;
  if (failure !== undefined) {
    throw new TransactionDoomedError({ cause: failure.cause });
  }
}

/** The engine's identity of a native transaction → its sessions' state. */
const nativeTransactionStates = new WeakMap<object, NativeTransactionState>();

/**
 * The state of the native transaction `transaction` runs on, created by the
 * first session that asks; a state of its own when the engine recorded no
 * native transaction for `transaction` or any backend it derives from.
 */
export function resolveNativeTransactionState(
  transaction: object,
): NativeTransactionState {
  const nativeTransaction = resolveNativeTransactionHandle(transaction);
  if (nativeTransaction === undefined) return createNativeTransactionState();
  const existing = nativeTransactionStates.get(nativeTransaction);
  if (existing !== undefined) return existing;
  const created = createNativeTransactionState();
  nativeTransactionStates.set(nativeTransaction, created);
  return created;
}
