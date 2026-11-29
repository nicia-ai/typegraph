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
 * states. A transaction whose backend recorded none (a hand-written backend,
 * one bound by another copy of this package, a caller-opened transaction on a
 * connection-level handle such as better-sqlite3's database object or a
 * transaction object over it), or whose engine token has ended, resolves the
 * state of its binding instead: every session over that transaction object or
 * a derivation of it shares one, and no other binding does. That is the scope
 * the savepoint-local state had before it moved here (keyed by the binding's
 * derivation root), so a unit on one such session still restores what
 * another session of the same binding wrote, and refuses its calls while it
 * is open.
 *
 * Lifetime: the registry is keyed by the engine's identity of the native
 * transaction, which is never a connection (a per-transaction driver handle,
 * a per-BEGIN driver transaction object, or the engine's per-transaction token
 * on a connection-level handle), or, without one, by the binding's derivation
 * root (for an engine built over a caller's transaction handle, by that
 * handle object), and holds each weakly. A state is therefore dropped once the
 * transaction's identity (or the binding, or the handle) and its last session
 * are, and a
 * token's state is never handed out once its transaction has ended.
 *
 * What it holds is the transaction's savepoint bookkeeping: which root calls
 * are running on it and which one holds a savepoint unit open (`calls`, read
 * by the refusals in `operation-scope.ts`), and the savepoint-local state a
 * unit restores (`savepoints`, `savepoint-state.ts`). A savepoint is a fact of
 * the native transaction: whichever binding issues it, its rollback removes
 * every binding's writes since it opened. It also holds which handles of the
 * transaction have an engine savepoint unit open on them, and which have a
 * member of an engine built over them in flight (`root-savepoint-units.ts`).
 */
import { backendDerivationRoot } from "../backend/derive-backend";
import {
  type NativeHandle,
  resolveNativeTransactionHandle,
  resolveNativeTransactionOfHandle,
} from "../backend/native-transaction-handle";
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
}>;

function createNativeTransactionState(): NativeTransactionState {
  return {
    [NATIVE_TRANSACTION_STATE]: true,
    calls: { inFlight: 0, unitDepth: 0, unitRoot: undefined },
    savepoints: createSavepointRegistry(),
    engineSavepointLevels: [],
    engineReadsInFlight: [],
    engineCallsInFlight: [],
  };
}

/**
 * The engine's identity of a native transaction, the derivation root of a
 * binding the engine recorded none for, or the exact transaction handle an
 * engine was built over when that handle proves none → its sessions' state.
 */
const nativeTransactionStates = new WeakMap<object, NativeTransactionState>();

/** The state registered under `key`, created by the first caller. */
function stateKeyedBy(key: object): NativeTransactionState {
  const existing = nativeTransactionStates.get(key);
  if (existing !== undefined) return existing;
  const created = createNativeTransactionState();
  nativeTransactionStates.set(key, created);
  return created;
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
  return stateKeyedBy(
    resolveNativeTransactionHandle(transaction) ??
      backendDerivationRoot(transaction),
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
  return stateKeyedBy(
    resolveNativeTransactionOfHandle(handle) ?? handle.handle,
  );
}
