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
import {
  hasWitnessedTransactionEnded,
  type NativeHandle,
  resolveBoundTransactionHandle,
} from "../backend/native-transaction-handle";
import {
  ownedSavepointCleanup,
  takeOwnedSavepointCleanup,
} from "../backend/session-savepoint";
import {
  TransactionCallRefusedError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../errors";
import {
  settleAll,
  type SettleBranch,
  type SettledValues,
} from "../utils/settle-all";
import { refusedAsAbortedTransaction } from "../utils/sql-errors";
import {
  isNativeTransactionEnding,
  nativeGenerationEndRefusal,
  nativeReadOnlyWriteRefusal,
  nativeTransactionDoomRefusal,
  type NativeTransactionState,
  resolveNativeTransactionState,
  resolveNativeTransactionStateOfHandle,
} from "./native-transaction-state";

/**
 * What an engine built over a handle is about to start on it: one statement
 * issued on it directly, a read member, any other member, a savepoint unit a
 * running member opens, an adoption that binds a session over the handle and
 * issues no statement on it (a Store's `withTransaction`, an engine's
 * `adoptTransaction`), or a schema-write adoption, which issues its probe,
 * fence and schema read on it.
 */
type RootStart =
  "statement" | "read" | "call" | "unit" | "adoption" | "schema-write-adoption";

/**
 * What is about to start on a native transaction, by the binding layer that
 * starts it, and at which handle of the transaction (`at`):
 *
 * - `engine`: a member, statement, unit or adoption of an engine built over
 *   the handle `at` (`root-call-admission.ts`, this module's admissions).
 * - `binding`: one statement of a transaction backend bound over `at` (one a
 *   backend's `adoptTransaction` returned, or one an engine opened).
 * - `store`: a Store call, read, savepoint unit or adoption of a session
 *   bound over `at` (`undefined` for a session the engine recorded no
 *   caller's handle for), as root call `root` (`undefined` for a new root
 *   call); `rootInFlight` says whether `root` is itself counted as running.
 */
export type NativeTransactionStart =
  | Readonly<{ layer: "engine"; kind: RootStart; at: object }>
  | Readonly<{ layer: "binding"; at: object; cleanup: boolean }>
  | Readonly<{
      layer: "store";
      kind: "call" | "read" | "unit" | "adoption";
      at: object | undefined;
      root: object | undefined;
      rootInFlight: boolean;
    }>;

/**
 * THE decision of whether `start` may begin now on the native transaction
 * with `state`, for every layer that binds it: engine members, statements,
 * units and adoptions, transaction backends' statements, and Store calls,
 * units and adoptions alike. `undefined` admits it; otherwise the error to
 * refuse it with, before it issues any statement:
 *
 * 1. {@link TransactionDoomedError}, once the transaction is doomed, for
 *    every start but an engine's statement inside an admitted member or a
 *    bound driver's cleanup of a savepoint its Store unit already opened.
 * 2. A Store unit of another root call is open on the transaction: every
 *    engine start and every Store start of another root call is refused
 *    (`"savepoint-open"`; an adoption `"adopted-under-savepoint"`). A
 *    transaction backend's statement is not: the unit's own statements go
 *    through one, and nothing tells which call issued it.
 * 3. An engine unit is open at `at`: every start there is refused, with the
 *    same two reasons. Work the unit composes on its own savepoint handle runs
 *    at another handle and is not.
 * 4. Siblings in flight at `at` (`"siblings-in-flight"`). Beside an engine
 *    member other than a read, an engine member, read or schema-write
 *    adoption and a Store call, read or unit are refused. Beside an engine
 *    read, an engine member other than a read, an engine unit, a
 *    schema-write adoption and a Store unit are. An engine member other than
 *    a read and a schema-write adoption are also refused beside a running
 *    Store call or transaction backend statement or member there, since the
 *    member may open a unit they would run inside, and the adoption opens
 *    its probe savepoint there, which would refuse their next statement
 *    after their first applied. The one Store call beside it a schema-write
 *    adoption is not refused by is the call running it as its own work
 *    ({@link NativeTransactionState.schemaWriteAdoptingCalls}). A Store unit
 *    is refused while another root call is running on the transaction.
 *
 * A start a recorded abort or engine end of the generation refuses, or a
 * failed TypeGraph unit, is not refused here: every statement it would send
 * is, by {@link nativeStatementRefusal}.
 *
 * What a start cannot tell is which running call it belongs to, so these
 * are not checked: an engine unit against Store calls and transaction
 * backend statements at `at` (an engine member that opens one was refused at
 * its entry beside them, and an adoption's own hold or a transaction
 * backend's own member may be what opens it), and a transaction backend's
 * statement against an engine member in flight (a schema-write adoption
 * issues its own statements through one bound over the handle it holds).
 */
export function nativeTransactionStartRefusal(
  state: NativeTransactionState,
  start: NativeTransactionStart,
): Error | undefined {
  if (start.at !== undefined && hasWitnessedTransactionEnded(start.at))
    return new TransactionClosedError();
  const engineKind = start.layer === "engine" ? start.kind : undefined;
  const admittedCleanup = start.layer === "binding" && start.cleanup;
  if (
    !admittedCleanup &&
    (start.layer !== "engine" || start.kind !== "statement")
  ) {
    const doomed = nativeTransactionDoomRefusal(state);
    if (doomed !== undefined) return doomed;
  }
  if (
    isNativeTransactionEnding(state) &&
    ((start.layer === "store" && start.root === undefined) ||
      engineKind === "adoption" ||
      engineKind === "schema-write-adoption")
  ) {
    return new TransactionClosedError();
  }
  const adoption =
    engineKind === "adoption" ||
    engineKind === "schema-write-adoption" ||
    (start.layer === "store" && start.kind === "adoption");
  const openReason = adoption ? "adopted-under-savepoint" : "savepoint-open";
  const calls = state.calls;
  if (calls.unitDepth > 0 && start.layer !== "binding") {
    const ownUnit =
      start.layer === "store" &&
      start.kind !== "adoption" &&
      start.root !== undefined &&
      start.root === calls.unitRoot;
    if (!ownUnit) return new TransactionCallRefusedError(openReason);
  }
  const at = start.at;
  if (at !== undefined && state.engineSavepointLevels.includes(at)) {
    return new TransactionCallRefusedError(openReason);
  }
  const engineCall = at !== undefined && state.engineCallsInFlight.includes(at);
  const engineRead = at !== undefined && state.engineReadsInFlight.includes(at);
  const otherLayer =
    at !== undefined &&
    (state.storeCallsInFlight.includes(at) ||
      state.bindingStatementsInFlight.includes(at));
  const storeSiblings =
    calls.unitDepth === 0 &&
    calls.inFlight > (start.layer === "store" && start.rootInFlight ? 1 : 0);
  const otherLayerBesideAdoption =
    engineKind === "schema-write-adoption" &&
    at !== undefined &&
    (state.bindingStatementsInFlight.includes(at) ||
      entriesAt(state.storeCallsInFlight, at) >
        entriesAt(state.schemaWriteAdoptingCalls, at));
  if (
    siblingsInFlight(start, {
      engineCall,
      engineRead,
      otherLayer,
      otherLayerBesideAdoption,
      storeSiblings,
    })
  )
    return new TransactionCallRefusedError("siblings-in-flight");
  return admittedCleanup ? undefined : engineUnitFailureRefusal(state);
}

/**
 * An engine savepoint unit whose recovery holds a failure Drizzle has yet to
 * roll back: refused with {@link TransactionDoomedError}, the failure as its
 * cause.
 */
function engineUnitFailureRefusal(
  state: NativeTransactionState,
): TransactionDoomedError | undefined {
  const failure = state.engineSavepointRecoveries.at(-1)?.failure;
  return failure === undefined ? undefined : (
      new TransactionDoomedError({ cause: failure.cause })
    );
}

/**
 * The unit half of the statement refusal: a savepoint unit failed and has not
 * been rolled back. An engine unit ({@link engineUnitFailureRefusal}), or a
 * TypeGraph unit the engine aborted or a failure left pending
 * (`NativeTransactionState.failedUnits`). Refused with
 * {@link TransactionDoomedError}, the failure as its cause; an aborted unit's
 * refusal is marked as the `25P02` the server would have answered
 * (`refusedAsAbortedTransaction`).
 */
function failedUnitRefusal(state: NativeTransactionState): Error | undefined {
  const engineFailure = engineUnitFailureRefusal(state);
  if (engineFailure !== undefined) return engineFailure;
  const unitFailure = state.failedUnits.at(-1);
  if (unitFailure === undefined) return undefined;
  const refusal = new TransactionDoomedError({ cause: unitFailure.cause });
  return unitFailure.state === "aborted" ?
      refusedAsAbortedTransaction(refusal)
    : refusal;
}

/**
 * THE decision of whether one statement may be sent now on the native
 * transaction with `state`, through `target`, a session bound over the
 * caller's handle `at` (`undefined` for none): every statement a Store
 * session dispatches through the write gateway
 * (`src/backend/transaction-gateway.ts`), reads included. `undefined` sends
 * it; otherwise the error the dispatch is refused with, before the
 * statement:
 *
 * 1. {@link TransactionClosedError} once the driver transaction at `at` has
 *    ended, and the end refusal once the engine ended or aborted the
 *    generation (`nativeGenerationEndRefusal`): no statement reaches it.
 * 2. {@link TransactionDoomedError} once the transaction is doomed, but for
 *    the owned cleanup of a TypeGraph unit (`executeOwnedSavepointCleanup`,
 *    as `query`), which a doomed transaction still rolls back and releases.
 * 3. While a savepoint unit failed and has not been rolled back
 *    (`failedUnitRefusal`), the unit refusal, but for the owned
 *    `ROLLBACK TO` of a TypeGraph unit, the one statement that recovers it.
 *
 * A live transaction with no failed unit is decided in a handful of field
 * reads, before anything else is looked up.
 */
export function nativeStatementRefusal(
  state: NativeTransactionState,
  at: object | undefined,
  query: unknown,
  target: object,
): Error | undefined {
  if (at !== undefined && hasWitnessedTransactionEnded(at))
    return new TransactionClosedError();
  const ended = nativeGenerationEndRefusal(state);
  if (ended !== undefined) return ended;
  const doomed = nativeTransactionDoomRefusal(state);
  const failedUnit = failedUnitRefusal(state);
  if (doomed === undefined && failedUnit === undefined) return undefined;
  const cleanup = ownedSavepointCleanup(query, target, state);
  if (cleanup === "rollback") return undefined;
  return failedUnit ?? (cleanup === "release" ? undefined : doomed);
}

/** How many entries of `inFlight` are `at`. */
function entriesAt(inFlight: readonly object[], at: object): number {
  let count = 0;
  for (const entry of inFlight) {
    if (entry === at) count += 1;
  }
  return count;
}

/** Rule 4 of {@link nativeTransactionStartRefusal}. */
function siblingsInFlight(
  start: NativeTransactionStart,
  running: Readonly<{
    engineCall: boolean;
    engineRead: boolean;
    otherLayer: boolean;
    /**
     * A Store call other than the one running the schema-write adoption
     * that starts, or a transaction backend statement or member, at `at`.
     */
    otherLayerBesideAdoption: boolean;
    storeSiblings: boolean;
  }>,
): boolean {
  const {
    engineCall,
    engineRead,
    otherLayer,
    otherLayerBesideAdoption,
    storeSiblings,
  } = running;
  switch (start.layer) {
    case "binding": {
      return false;
    }
    case "store": {
      if (start.kind === "adoption") return false;
      if (start.kind !== "unit") return engineCall;
      return engineCall || engineRead || storeSiblings;
    }
    case "engine": {
      switch (start.kind) {
        case "read": {
          return engineCall;
        }
        case "call": {
          return engineCall || engineRead || otherLayer;
        }
        case "schema-write-adoption": {
          return engineCall || engineRead || otherLayerBesideAdoption;
        }
        case "unit": {
          return engineRead;
        }
        case "statement":
        case "adoption": {
          return false;
        }
      }
    }
  }
}

/** {@link nativeTransactionStartRefusal} for an engine's `kind` at `at`. */
function engineStartRefusal(
  state: NativeTransactionState,
  at: object,
  kind: RootStart,
): Error | undefined {
  return nativeTransactionStartRefusal(state, { layer: "engine", kind, at });
}

/**
 * Runs `run` with `at` registered in `inFlight` from now until its promise
 * settles (at once, when it throws synchronously).
 */
async function inFlightAt<T>(
  inFlight: object[],
  at: object,
  run: () => Promise<T>,
): Promise<T> {
  inFlight.push(at);
  try {
    return await run();
  } finally {
    inFlight.splice(inFlight.lastIndexOf(at), 1);
  }
}

/** {@link inFlightAt} at the exact handle object of `handle`. */
function inFlightOn<T>(
  inFlight: object[],
  handle: NativeHandle,
  run: () => Promise<T>,
): Promise<T> {
  return inFlightAt(inFlight, handle.handle, run);
}

/**
 * The refusal of a statement an engine built over `handle` is about to issue
 * on it directly (not through a savepoint of its own): a
 * {@link TransactionCallRefusedError} (`"savepoint-open"`) while another
 * call's savepoint unit is open on the handle, `undefined` otherwise.
 */
export function rootStatementRefusal(handle: NativeHandle): Error | undefined {
  return engineStartRefusal(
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
  writeOperation?: string,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineStartRefusal(state, handle.handle, "call");
  const error = refusal ?? nativeReadOnlyWriteRefusal(state, writeOperation);
  if (error !== undefined) return Promise.reject(error);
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
  const refusal = engineStartRefusal(
    state,
    handle.handle,
    "schema-write-adoption",
  );
  const error =
    refusal ??
    nativeReadOnlyWriteRefusal(state, "backend.adoptSchemaWriteTransaction()");
  if (error !== undefined) return Promise.reject(error);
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
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineStartRefusal(
    state,
    handle.handle,
    "schema-write-adoption",
  );
  const error =
    refusal ??
    nativeReadOnlyWriteRefusal(state, "backend.adoptSchemaWriteTransaction()");
  return error === undefined ? adopt() : Promise.reject(error);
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
  writeOperation?: string,
): Promise<T> {
  const state = resolveNativeTransactionStateOfHandle(handle);
  const refusal = engineStartRefusal(state, handle.handle, "read");
  const error = refusal ?? nativeReadOnlyWriteRefusal(state, writeOperation);
  if (error !== undefined) return Promise.reject(error);
  return inFlightOn(state.engineReadsInFlight, handle, read);
}

/**
 * Throws the refusal {@link nativeTransactionStartRefusal} decides for
 * `adoptTransaction` of an engine, adopting `handle`: synchronous by
 * contract, and issuing no statement on the handle. A Store's adoption of
 * the same handle (`admitAdoptedSession`) decides by the same predicate, so
 * an adoption is refused with the same reason whichever is reached first.
 */
export function admitRootAdoption(handle: NativeHandle): void {
  const refusal = engineStartRefusal(
    resolveNativeTransactionStateOfHandle(handle),
    handle.handle,
    "adoption",
  );
  if (refusal !== undefined) throw refusal;
}

/**
 * Runs `statement`, one statement the transaction backend `backend` submits
 * (one a backend's `adoptTransaction` returned, or one an engine opened), as
 * a statement of its native transaction at the caller's handle it is bound
 * over: rejected before submission when the native transaction is doomed,
 * while an engine unit is open on that handle (`"savepoint-open"`), or when
 * an engine member other than a read is
 * in flight there (`"siblings-in-flight"`), then in flight on the handle
 * until it settles, so an engine member that would start there meanwhile is
 * refused. The state and the handle are resolved from `backend` exactly as
 * a Store session over it resolves them (`openTransactionSession`). A bind
 * on no caller's handle (an opener's own) is not checked.
 */
export function admitBindingStatement<T>(
  backend: object,
  statement: () => Promise<T>,
  query?: object,
): Promise<T> {
  const at = resolveBoundTransactionHandle(backend);
  if (at === undefined) return statement();
  const state = resolveNativeTransactionState(backend);
  const refusal = nativeTransactionStartRefusal(state, {
    layer: "binding",
    at,
    cleanup: takeOwnedSavepointCleanup(query, backend, state),
  });
  if (refusal !== undefined) return Promise.reject(refusal);
  return inFlightAt(state.bindingStatementsInFlight, at, statement);
}

/**
 * Holds `run`, one member of the transaction backend `backend`, as running
 * at the caller's handle `backend` is bound over from its call until what it
 * returns settles (at once, when it returns no promise or throws): a member
 * that issues several statements holds its admission from its first to its
 * last, so a start refused beside a running statement
 * ({@link nativeTransactionStartRefusal}) is refused between two of them too.
 * Each statement is still admitted on its own ({@link admitBindingStatement}).
 * Applied to every member of an adopted transaction backend by
 * `holdBindingMembers` (`root-call-admission.ts`).
 */
export function holdBindingCall(
  backend: object,
  run: () => unknown,
  writeOperation?: string,
): unknown {
  const at = resolveBoundTransactionHandle(backend);
  if (at === undefined && writeOperation === undefined) return run();
  const state = resolveNativeTransactionState(backend);
  const refusal = nativeReadOnlyWriteRefusal(state, writeOperation);
  if (refusal !== undefined) return Promise.reject(refusal);
  if (at === undefined) return run();
  const inFlight = state.bindingStatementsInFlight;
  inFlight.push(at);
  const release = (): void => {
    inFlight.splice(inFlight.lastIndexOf(at), 1);
  };
  let returned: unknown;
  try {
    returned = run();
  } catch (error) {
    release();
    throw error;
  }
  if (!(returned instanceof Promise)) {
    release();
    return returned;
  }
  return returned.finally(release);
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
  const refusal = engineStartRefusal(state, handle.handle, "unit");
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

/**
 * {@link settleAll} over branches that call members of the root backend
 * `backend`, where library code would fan them out for latency: on a backend
 * that admits one call at a time ({@link rootAdmitsConcurrentCalls} is
 * `false`) the branches run one after another, in order, and the first
 * failure stops the rest from starting and is what it rejects with;
 * elsewhere it is `settleAll`. The one owner of that choice: a fan-out of
 * root calls goes through here, never through `settleAll` or `Promise.all`
 * directly.
 */
export async function settleRootCalls<
  const Branches extends readonly SettleBranch[],
>(backend: object, branches: Branches): Promise<SettledValues<Branches>> {
  if (rootAdmitsConcurrentCalls(backend)) return settleAll(branches);
  const values: unknown[] = [];
  for (const branch of branches) {
    values.push(await branch());
  }
  return values as SettledValues<Branches>;
}
