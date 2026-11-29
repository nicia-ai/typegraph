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
 * (`src/backend/drizzle/engine/root-call-admission.ts`), and is a call of the
 * handle for its whole extent: from its call until its promise settles it is
 * in flight on the handle. While one is, a unit, a read or another call that
 * would start on the handle is refused (`"siblings-in-flight"`), and while a
 * unit is open there every one is (`"savepoint-open"`). Reads alone run side
 * by side. So a member that issues several statements is never interleaved
 * with another call: a read never observes a savepoint a later rollback
 * removes, a member never fails half way because a unit opened between its
 * statements, and a member's own statements never land in another call's
 * savepoint. The units a member opens itself (`runRootSavepointUnit`) are
 * that member's own work, and are not refused by its being in flight.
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
import { backendDerivationChain } from "../backend/derive-backend";
import type { NativeHandle } from "../backend/native-transaction-handle";
import { TransactionCallRefusedError } from "../errors";
import {
  type NativeTransactionState,
  resolveNativeTransactionStateOfHandle,
} from "./native-transaction-state";

/**
 * What is about to start on a handle: one statement issued on it directly, a
 * read member, any other member, a savepoint unit a running member opens, an
 * adoption that binds a session over the handle and issues no statement on
 * it (a Store's `withTransaction`, an engine's `adoptTransaction`), or a
 * schema-write adoption, which issues its probe, fence and schema read on it.
 */
type RootStart =
  "statement" | "read" | "call" | "unit" | "adoption" | "schema-write-adoption";

/**
 * THE decision of whether an engine built over `handle` may start `start`
 * on it now. Everything is refused while a unit is open on the handle
 * (`"savepoint-open"`). Beside a member in flight there, a read or another
 * member is refused (`"siblings-in-flight"`); beside a read in flight, a
 * member or a unit is. A unit is opened by the member in flight itself, so
 * that member does not refuse it.
 */
function engineSavepointRefusal(
  state: NativeTransactionState,
  at: object,
  start: RootStart,
): TransactionCallRefusedError | undefined {
  if (state.engineSavepointLevels.includes(at)) {
    return new TransactionCallRefusedError(
      start === "adoption" || start === "schema-write-adoption" ?
        "adopted-under-savepoint"
      : "savepoint-open",
    );
  }
  const besideCall =
    (start === "read" ||
      start === "call" ||
      start === "schema-write-adoption") &&
    state.engineCallsInFlight.includes(at);
  const besideRead =
    (start === "call" ||
      start === "unit" ||
      start === "schema-write-adoption") &&
    state.engineReadsInFlight.includes(at);
  return besideCall || besideRead ?
      new TransactionCallRefusedError("siblings-in-flight")
    : undefined;
}

/**
 * Runs `run` with `handle` registered in `inFlight` from now until its
 * promise settles (at once, when it throws synchronously).
 */
async function inFlightOn<T>(
  inFlight: object[],
  handle: NativeHandle,
  run: () => Promise<T>,
): Promise<T> {
  inFlight.push(handle.handle);
  try {
    return await run();
  } finally {
    inFlight.splice(inFlight.lastIndexOf(handle.handle), 1);
  }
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
    handle.handle,
    "statement",
  );
}

/**
 * Runs `call`, one member of an engine built over `handle` that is not a
 * read, as a call of the handle's native transaction for its whole extent:
 * rejected, before `call` runs, while a unit is open on the handle
 * (`"savepoint-open"`) or another call or a read is in flight there
 * (`"siblings-in-flight"`); then in flight on the handle until its promise
 * settles, so a unit, a read or a call another caller starts on the handle
 * meanwhile is refused before any statement of its own. The check and the
 * registration are synchronous, at the call. A unit `call` opens itself
 * ({@link runRootSavepointUnit}) is not refused by `call` being in flight.
 *
 * Also the one way a member reached outside the admission overlay holds the
 * handle across several statements of its own (schema-write adoption, from
 * its liveness probe until it has read the active schema under its fence).
 */
export function admitRootCall<T>(
  handle: NativeHandle,
  call: () => Promise<T>,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineSavepointRefusal(state, handle.handle, "call");
  if (refusal !== undefined) return Promise.reject(refusal);
  return inFlightOn(state.engineCallsInFlight, handle, call);
}

/**
 * Runs `adopt`, a schema-write adoption of `handle` by a backend that is
 * not built over it (a pooled root), as one call of the handle's native
 * transaction from its liveness probe until it has read the active schema
 * under its fence: refused, before `adopt` runs, as
 * {@link checkRootSchemaWriteAdoption} refuses it, then in flight on the
 * handle until its promise settles, as {@link admitRootCall} holds a member.
 */
export function admitRootSchemaWriteAdoption<T>(
  handle: NativeHandle,
  adopt: () => Promise<T>,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineSavepointRefusal(
    state,
    handle.handle,
    "schema-write-adoption",
  );
  if (refusal !== undefined) return Promise.reject(refusal);
  return inFlightOn(state.engineCallsInFlight, handle, adopt);
}

/**
 * Runs `adopt`, a schema-write adoption of `handle`, after the check
 * {@link admitRootCall} makes for a member, without holding the handle: the
 * adoption holds the handle it adopts itself, over exactly the statements
 * that must not interleave. Rejected while a unit is open on the handle
 * (`"adopted-under-savepoint"`, as every adoption is) or a member or a read
 * is in flight there (`"siblings-in-flight"`).
 */
export function checkRootSchemaWriteAdoption<T>(
  handle: NativeHandle,
  adopt: () => Promise<T>,
): Promise<T> {
  const refusal = engineSavepointRefusal(
    resolveNativeTransactionStateOfHandle(handle),
    handle.handle,
    "schema-write-adoption",
  );
  return refusal === undefined ? adopt() : Promise.reject(refusal);
}

/**
 * Runs `read`, a member of an engine built over `handle` that opens no
 * savepoint, as a call of the handle's native transaction for its whole
 * extent: rejected while a unit is open on the handle (`"savepoint-open"`)
 * or another member is in flight there (`"siblings-in-flight"`), then in
 * flight on the handle until its promise settles, so a unit or a member that
 * would start on the handle meanwhile is refused. Reads run side by side.
 * The registration is synchronous, at the call.
 */
export function admitRootRead<T>(
  handle: NativeHandle,
  read: () => Promise<T>,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineSavepointRefusal(state, handle.handle, "read");
  if (refusal !== undefined) return Promise.reject(refusal);
  return inFlightOn(state.engineReadsInFlight, handle, read);
}

/**
 * THE refusal of an adoption that binds a session over the driver handle
 * `boundHandle` on the native transaction with `state`, and issues no
 * statement on it: a {@link TransactionCallRefusedError}
 * (`"adopted-under-savepoint"`) while an engine built over that handle holds
 * a savepoint unit open on it, `undefined` otherwise. A Store's adoption
 * (`admitAdoptedSession`) and an engine's `adoptTransaction` member
 * ({@link admitRootAdoption}) both decide here, so an adoption is refused
 * with the same reason whichever of them is reached first.
 */
export function rootAdoptionRefusal(
  state: NativeTransactionState,
  boundHandle: object | undefined,
): TransactionCallRefusedError | undefined {
  return boundHandle === undefined ? undefined : (
      engineSavepointRefusal(state, boundHandle, "adoption")
    );
}

/**
 * The refusal of a Store operation of a session whose binding runs over the
 * driver handle `boundHandle` (`resolveBoundTransactionHandle`), on the
 * native transaction with `state`: a {@link TransactionCallRefusedError}
 * (`"savepoint-open"`) while an engine built over that same handle holds a
 * savepoint unit open on it, `undefined` otherwise. A Store context adopted
 * on a caller's transaction is a binding of that handle like any other: its
 * statements would run inside the unit's savepoint and be rolled back with
 * it, after the operation reported success. A session bound over the unit's
 * own savepoint handle runs inside the unit and is not refused.
 */
export function boundHandleRefusal(
  state: NativeTransactionState,
  boundHandle: object | undefined,
): TransactionCallRefusedError | undefined {
  return boundHandle === undefined ? undefined : (
      engineSavepointRefusal(state, boundHandle, "statement")
    );
}

/**
 * Throws {@link rootAdoptionRefusal}'s refusal for `adoptTransaction` of an
 * engine, adopting `handle`: synchronous by contract, and issuing no
 * statement on the handle.
 */
export function admitRootAdoption(handle: NativeHandle): void {
  const refusal = rootAdoptionRefusal(
    resolveNativeTransactionStateOfHandle(handle),
    handle.handle,
  );
  if (refusal !== undefined) throw refusal;
}

/**
 * Runs `open`, which opens one savepoint on `handle` and runs a Store call's
 * work in it, as a unit of the handle's native transaction. Refused with a
 * {@link TransactionCallRefusedError}, before `open` is called, while another
 * unit is open on the handle (`"savepoint-open"`) or a read is in flight on
 * it (`"siblings-in-flight"`). The check and the registration happen
 * synchronously, at the call, so of two calls started side by side exactly
 * one opens its savepoint. It is called by the member in flight on the handle
 * ({@link admitRootCall}), whose own unit it is, so that member does not
 * refuse it; any other caller's member is refused at its entry.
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
  const refusal = engineSavepointRefusal(state, handle.handle, "unit");
  if (refusal !== undefined) throw refusal;
  return inFlightOn(state.engineSavepointLevels, handle, open);
}

/**
 * The engines built over a caller's transaction whose every member is
 * admitted as a call of that transaction (`root-call-admission.ts`), by the
 * exact object `createSqlBackend` returns.
 */
const ONE_CALL_AT_A_TIME_ROOTS = new WeakSet<object>();

/**
 * Records `backend`, an engine whose members are admitted as calls of the
 * caller's transaction it was built over: a member other than a read
 * started beside another member is refused there. Called once, by
 * `createSqlBackend`, on the backend it returns.
 */
export function markOneCallAtATimeRoot(backend: object): void {
  ONE_CALL_AT_A_TIME_ROOTS.add(backend);
}

/**
 * THE decision of whether library code may fan out calls on `backend`
 * concurrently: `false` for an engine built over a caller's transaction, or
 * any backend derived from one, where a member other than a read started
 * beside another member is refused (`"siblings-in-flight"`), so a fan-out
 * would refuse its own second branch. Every internal fan-out of root calls
 * that may write runs its branches one after another where this is `false`.
 */
export function rootAdmitsConcurrentCalls(backend: object): boolean {
  return !backendDerivationChain(backend).some((link) =>
    ONE_CALL_AT_A_TIME_ROOTS.has(link),
  );
}
