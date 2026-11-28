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
 * What it holds is the transaction's savepoint bookkeeping: which root calls
 * are running on it and which one holds a savepoint unit open (`calls`, read
 * by the refusals in `operation-scope.ts`), and the savepoint-local state a
 * unit restores (`savepoints`, `savepoint-state.ts`). A savepoint is a fact of
 * the native transaction: whichever binding issues it, its rollback removes
 * every binding's writes since it opened.
 */
import { resolveNativeTransactionHandle } from "../backend/native-transaction-handle";
import type { Operation } from "./operation-scope";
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
  /** The root call whose units are open, while `unitDepth` is above 0. */
  unitRoot: Operation | undefined;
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
