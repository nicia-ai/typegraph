/**
 * THE admission decision for a native transaction (D1, `admitMember`).
 *
 * Every gate path consumes {@link admission} and branches only on what it
 * returns: the member wrappers' fast paths, the slow member admission, the
 * physical dispatch admission (`admitDispatch`), the liveness probe and
 * `mayContinue`. None of them reads a field this decision reads, so a fast
 * path cannot drift from the slow path's verdict (the five wrappers once
 * skipped the engine-savepoint failure only `admitMember` checked).
 */
import { TransactionDoomedError } from "../errors";
import type { NativeTransactionState } from "../store/native-transaction-state";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";

/** Admissible with no frame attribution, cleanup grant or probe first. */
export const FAST = "fast";

/**
 * Admissible, but the caller needs the slow path first:
 * - `framed`: a TypeGraph savepoint frame is open, so effects attribute to it;
 * - `unit-cleanup`: the owning unit's own `ROLLBACK TO` / `RELEASE`;
 * - `needs-probe`: an ambiguous failure left liveness unknown; the probe decides.
 */
type SlowReason = "framed" | "unit-cleanup" | "needs-probe";

/** The refusal: built only when refusing. */
export type AdmissionRefusal = TransactionDoomedError;

export type Admission = typeof FAST | SlowReason | AdmissionRefusal;

/**
 * What the dispatch or member being admitted is:
 * - `undefined`: an ordinary statement or member;
 * - `"rollback"` / `"release"`: the owning unit's own cleanup, admitted while
 *   the transaction is aborted or doomed, but never once the engine ended it;
 * - `"open-guarded"`: opening a guarded savepoint, admitted as an ordinary
 *   statement but never on the fast path;
 * - `"probe"`: the liveness probe, admitted while liveness is unknown.
 */
export type AdmissionCleanup =
  "rollback" | "release" | "open-guarded" | "probe" | undefined;

/** Whether `decision` refuses. */
export function isAdmissionRefusal(
  decision: Admission,
): decision is AdmissionRefusal {
  return typeof decision === "object";
}

/**
 * The one admission decision. Returns {@link FAST} when every one of these
 * holds: no cleanup, no doom, the engine `live`, no open savepoint frame, and
 * no failure on the innermost engine savepoint recovery. Otherwise returns
 * the slow reason, or the refusal. Ended is checked before the cleanup grant,
 * aborted after it.
 */
export function admission(
  native: NativeTransactionState,
  cleanup: AdmissionCleanup,
): Admission {
  if (
    cleanup === undefined &&
    native.doom.failure === undefined &&
    native.engine.status === "live" &&
    native.savepointFrames.length === 0 &&
    (native.engineSavepointRecoveries.length === 0 ||
      native.engineSavepointRecoveries.at(-1)?.failure === undefined)
  ) {
    return FAST;
  }
  return slowAdmission(native, cleanup);
}

function slowAdmission(
  native: NativeTransactionState,
  cleanup: AdmissionCleanup,
): Admission {
  const { engine } = native;
  const ended = engineEndedRefusal(native);
  if (ended !== undefined) return ended;
  if (cleanup === "rollback" || cleanup === "release") return "unit-cleanup";
  if (cleanup === "probe") {
    if (native.doom.failure !== undefined) {
      return new TransactionDoomedError({ cause: native.doom.failure.cause });
    }
    if (engine.status === "aborted") {
      return new TransactionDoomedError({ cause: engine.failure?.cause });
    }
    return "needs-probe";
  }
  const refused = transactionRefusal(native);
  if (refused !== undefined) return refused;
  const frame = native.savepointFrames.at(-1);
  if (frame !== undefined && frame.status !== "open") {
    return new TransactionDoomedError({ cause: frame.failure?.cause });
  }
  if (engine.status === "needs-probe") return "needs-probe";
  if (cleanup === "open-guarded") return "unit-cleanup";
  return frame === undefined ? FAST : "framed";
}

/**
 * THE refusal {@link admission} gives an ordinary dispatch for the state of
 * the transaction itself, before any savepoint frame: the engine ended it,
 * the innermost engine savepoint recovery holds a failure, it is doomed, or
 * the engine aborted it. `undefined` while none holds. A call entry
 * consumes this before its sibling and unit rules; a pending TypeGraph
 * frame refuses only work inside its unit ({@link savepointUnitRefusal}).
 */
export function transactionRefusal(
  native: NativeTransactionState,
): TransactionDoomedError | undefined {
  const { engine } = native;
  const ended = engineEndedRefusal(native);
  if (ended !== undefined) return ended;
  const engineSavepointFailure =
    native.engineSavepointRecoveries.at(-1)?.failure;
  if (engineSavepointFailure !== undefined) {
    return new TransactionDoomedError({ cause: engineSavepointFailure.cause });
  }
  if (native.doom.failure !== undefined) {
    return new TransactionDoomedError({ cause: native.doom.failure.cause });
  }
  return engine.status === "aborted" ?
      engineAbortRefusal(engine.failure?.cause)
    : undefined;
}

/**
 * Cross-copy symbol marking the refusal {@link transactionRefusal} gives for
 * the one reason the engine itself aborted the transaction (PostgreSQL), with
 * nothing ended, doomed or held by an engine savepoint recovery.
 */
const ENGINE_ABORT_REFUSAL: unique symbol = typeGraphGlobalSymbol(
  "engine-abort-refusal-v1",
);

function engineAbortRefusal(cause: unknown): TransactionDoomedError {
  const refusal = new TransactionDoomedError({ cause });
  Object.defineProperty(refusal, ENGINE_ABORT_REFUSAL, {
    value: true,
    enumerable: false,
    configurable: false,
  });
  return refusal;
}

/**
 * Whether `error` is a statement refused, before the driver, only because the
 * engine had already aborted its transaction: TypeGraph's own counterpart of
 * the `25P02` the engine would have answered had the statement been sent. A
 * commit-outcome-managed PostgreSQL transaction classifies the two alike
 * (`postgres-commit-outcome.ts`), as `assertCommitNotDoomed` leaves such an
 * abort to it.
 */
export function isEngineAbortRefusal(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, ENGINE_ABORT_REFUSAL) === true
  );
}

/**
 * THE transaction-level continuation decision: whether work may go on in
 * `native` after a caught failure, which holds while its next ordinary
 * dispatch is admissible ({@link admission} refuses nothing). A pending
 * liveness probe does not refuse: it runs before that dispatch and either
 * clears the uncertainty or dooms. A probe establishes liveness only; it never
 * vouches for an effect-bearing failure, which the caller's own owner record
 * decides with proven no change (N) or a successful restore (R).
 */
export function mayContinueOn(native: NativeTransactionState): boolean {
  return !isAdmissionRefusal(admission(native, undefined));
}

/**
 * THE refusal of anything on a native transaction its engine ended itself
 * (with the engine's failure, else the doom, as the cause), `undefined`
 * while the engine has not ended it. Checked before any cleanup grant: not
 * even a unit's own `ROLLBACK TO` may reach an ended transaction.
 */
export function engineEndedRefusal(
  native: NativeTransactionState,
): TransactionDoomedError | undefined {
  const { engine } = native;
  return engine.status === "ended" ?
      new TransactionDoomedError({
        cause: engine.failure?.cause ?? native.doom.failure?.cause,
      })
    : undefined;
}

/**
 * THE refusal of a start inside the innermost recoverable unit of `native`
 * once that unit holds a failure only its rollback can clear: a TypeGraph
 * savepoint frame no longer open, else the innermost acquired driver
 * savepoint's recorded failure. `undefined` while that unit can take more
 * work. The unit's own cleanup is admitted by its grant, not here.
 */
export function savepointUnitRefusal(
  native: NativeTransactionState,
): TransactionDoomedError | undefined {
  const frame = native.savepointFrames.at(-1);
  if (frame !== undefined && frame.status !== "open") {
    return new TransactionDoomedError({ cause: frame.failure?.cause });
  }
  const pending = native.engineSavepointRecoveries.at(-1)?.failure;
  return pending === undefined ? undefined : (
      new TransactionDoomedError({ cause: pending.cause })
    );
}
