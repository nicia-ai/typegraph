/**
 * The savepoint units of an engine built over a caller's transaction.
 *
 * A backend built over a transaction the caller owns
 * (`createPostgresTransactionBackend(tx)`, or a SQLite backend over a Drizzle
 * transaction handle) cannot BEGIN: every transaction it opens for a Store
 * call is a savepoint on the caller's transaction handle. Every Store call on
 * such a backend that writes opens one, and each call opens its own
 * transaction session, so the refusals a session enforces between its own
 * calls (`operation-scope.ts`) never see two such calls side by side.
 *
 * The savepoint is still a unit of the caller's native transaction: anything
 * issued on the same handle while it is open runs inside it, and is rolled
 * back with it. A second call's savepoint nests inside the first; a read
 * reads the first call's uncommitted writes. So while one call holds an
 * engine savepoint open on a handle, another call on that handle is refused
 * before it issues any statement, with a {@link TransactionCallRefusedError}
 * (`"savepoint-open"`): when it would open its own savepoint, and when it
 * would issue a statement of its own on the handle. Nothing is queued: the
 * call that holds the unit may be awaiting the refused one.
 *
 * Every member of such an engine is admitted here before it runs
 * (`src/backend/drizzle/engine/root-call-admission.ts`): refused while a unit
 * is open on its handle. A read is also a call for its whole extent: from its
 * call until its promise settles it is in flight on the handle, and a unit
 * that would open meanwhile is refused (`"siblings-in-flight"`), so a read
 * never observes a savepoint that a later rollback removes, and never fails
 * half way because one opened.
 *
 * The bookkeeping belongs to the native transaction
 * ({@link NativeTransactionState.engineSavepointLevels}), so every backend
 * built over the same handle sees the same units. It is kept per handle: the
 * work a unit composes on its own savepoint handle (an engine built over the
 * savepoint, a savepoint nested in it) runs inside the unit and is not
 * refused. A handle that proves no native transaction gets a state of its
 * own, and its units refuse nothing.
 *
 * Statements the caller issues on its own transaction handle are not
 * TypeGraph calls and pass through no TypeGraph code, so they are never
 * refused: one issued while a unit is open runs inside its savepoint.
 */
import type { NativeHandle } from "../backend/native-transaction-handle";
import { TransactionCallRefusedError } from "../errors";
import {
  type NativeTransactionState,
  resolveNativeTransactionStateOfHandle,
} from "./native-transaction-state";

/**
 * THE decision of whether an engine built over `handle` may start a call,
 * a statement or a savepoint on it now: refused while a unit is open on that
 * handle and, for a savepoint (`opening`), while a read is in flight there.
 */
function engineSavepointRefusal(
  state: NativeTransactionState,
  handle: NativeHandle,
  opening: boolean,
): TransactionCallRefusedError | undefined {
  if (state.engineSavepointLevels.includes(handle.handle)) {
    return new TransactionCallRefusedError("savepoint-open");
  }
  return opening && state.engineReadsInFlight.includes(handle.handle) ?
      new TransactionCallRefusedError("siblings-in-flight")
    : undefined;
}

/**
 * The refusal of a statement an engine built over `handle` is about to issue
 * on it directly (not through a savepoint of its own): a
 * {@link TransactionCallRefusedError} (`"savepoint-open"`) while another
 * call's savepoint unit is open on the handle, `undefined` otherwise.
 */
export function rootStatementRefusal(
  handle: NativeHandle,
): TransactionCallRefusedError | undefined {
  return engineSavepointRefusal(
    resolveNativeTransactionStateOfHandle(handle),
    handle,
    false,
  );
}

/**
 * Runs `call`, one member of an engine built over `handle` that is not a
 * read, as a call of the handle's native transaction: rejected, before
 * `call` runs, while another call's unit is open on the handle
 * (`"savepoint-open"`) or a read is in flight there
 * (`"siblings-in-flight"`), as {@link runRootSavepointUnit} refuses a unit.
 * Such a member may open a unit after statements of its own (a schema
 * commit reads its preflight first), so it is refused at its entry, before
 * any of them, rather than at its savepoint. A member that opens a unit is
 * admitted again by {@link runRootSavepointUnit} when it does.
 */
export function admitRootCall<T>(
  handle: NativeHandle,
  call: () => Promise<T>,
): Promise<T> {
  const refusal = engineSavepointRefusal(
    resolveNativeTransactionStateOfHandle(handle),
    handle,
    true,
  );
  return refusal === undefined ? call() : Promise.reject(refusal);
}

/**
 * Runs `read`, a member of an engine built over `handle` that opens no
 * savepoint, as a call of the handle's native transaction for its whole
 * extent: admitted as {@link admitRootCall} admits a call, then in flight on
 * the handle until its promise settles, so a unit that would open on the
 * handle meanwhile is refused. The registration is synchronous, at the call.
 */
export function admitRootRead<T>(
  handle: NativeHandle,
  read: () => Promise<T>,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineSavepointRefusal(state, handle, false);
  if (refusal !== undefined) return Promise.reject(refusal);
  const inFlight = state.engineReadsInFlight;
  inFlight.push(handle.handle);
  // `read` is called synchronously, here; the read leaves the handle once
  // its promise settles, or at once when it throws.
  const inFlightRead = async (): Promise<T> => {
    try {
      return await read();
    } finally {
      inFlight.splice(inFlight.lastIndexOf(handle.handle), 1);
    }
  };
  return inFlightRead();
}

/**
 * Throws {@link rootStatementRefusal}'s refusal for a member of an engine
 * built over `handle` that is synchronous by contract.
 */
export function admitSynchronousRootCall(handle: NativeHandle): void {
  const refusal = rootStatementRefusal(handle);
  if (refusal !== undefined) throw refusal;
}

/**
 * Runs `open`, which opens one savepoint on `handle` and runs a Store call's
 * work in it, as a unit of the handle's native transaction. Refused with a
 * {@link TransactionCallRefusedError}, before `open` is called, while another
 * unit is open on the handle (`"savepoint-open"`) or a read is in flight on
 * it (`"siblings-in-flight"`). The check and the registration happen
 * synchronously, at the call, so of two calls started side by side exactly
 * one opens its savepoint.
 *
 * THE one owner of an engine savepoint on a handle: every savepoint an engine
 * opens on a transaction handle it was built over is opened through here
 * (`tests/root-savepoint-unit-ratchet.test.ts`).
 */
export async function runRootSavepointUnit<T>(
  handle: NativeHandle,
  open: () => Promise<T>,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineSavepointRefusal(state, handle, true);
  if (refusal !== undefined) throw refusal;
  const levels = state.engineSavepointLevels;
  levels.push(handle.handle);
  try {
    return await open();
  } finally {
    levels.splice(levels.lastIndexOf(handle.handle), 1);
  }
}
