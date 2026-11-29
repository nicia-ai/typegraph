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
 * better-sqlite3's database object or a transaction object over it is
 * recorded as that exact handle object, so every adoption handed the same
 * object shares one state, and adoptions handed different objects over one
 * connection do not. A transaction whose backend recorded nothing (a
 * hand-written backend, one bound by another copy of this package), or whose
 * engine token has ended, resolves the state of its binding instead: every session over that transaction object or
 * a derivation of it shares one, and no other binding does. That is the scope
 * the savepoint-local state had before it moved here (keyed by the binding's
 * derivation root), so a unit on one such session still restores what
 * another session of the same binding wrote, and refuses its calls while it
 * is open.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction (a per-transaction driver handle, a per-BEGIN driver
 * transaction object, the engine's per-transaction token on a
 * connection-level handle, or a connection-level handle object itself), or,
 * without one, by the binding's derivation root, and holds either weakly. A
 * state is therefore dropped once the identity (or the binding) and its last
 * session are, and a token's state is never handed out once its transaction
 * has ended. A handle object, or a derivation root a hand-written backend
 * hands to transaction after transaction, outlives each transaction run on
 * it, so its state is shared by all of them in turn: every count and open
 * unit a call takes on it is released when the call settles, and every
 * checkpoint an adoption registers is released when the adoption ends, so
 * each transaction finds it balanced.
 *
 * What it holds is the transaction's savepoint bookkeeping: which root calls
 * are running on it and which one holds a savepoint unit open (`calls`, read
 * by the refusals in `operation-scope.ts`), and the savepoint-local state a
 * unit restores (`savepoints`, `savepoint-state.ts`). A savepoint is a fact of
 * the native transaction: whichever binding issues it, its rollback removes
 * every binding's writes since it opened.
 */
import { backendDerivationRoot } from "../backend/derive-backend";
import { resolveNativeTransactionHandle } from "../backend/native-transaction-handle";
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
export interface NativeTransactionCalls {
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
}>;

function createNativeTransactionState(): NativeTransactionState {
  return {
    [NATIVE_TRANSACTION_STATE]: true,
    calls: { inFlight: 0, unitDepth: 0, unitRoot: undefined },
    savepoints: createSavepointRegistry(),
  };
}

/**
 * The engine's identity of a native transaction, or the derivation root of a
 * binding the engine recorded none for → its sessions' state.
 */
const nativeTransactionStates = new WeakMap<object, NativeTransactionState>();

/**
 * The state of the native transaction `transaction` runs on, created by the
 * first session that asks; the state of `transaction`'s binding (its
 * derivation root) when the engine recorded no live native transaction for
 * `transaction` or any backend it derives from.
 */
export function resolveNativeTransactionState(
  transaction: object,
): NativeTransactionState {
  const key =
    resolveNativeTransactionHandle(transaction) ??
    backendDerivationRoot(transaction);
  const existing = nativeTransactionStates.get(key);
  if (existing !== undefined) return existing;
  const created = createNativeTransactionState();
  nativeTransactionStates.set(key, created);
  return created;
}
