/**
 * THE admission decision for a native transaction (R1-SPEC D1, `admitMember`).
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

/** Admissible with no frame attribution, cleanup grant or probe first. */
export const FAST = "fast";

/**
 * Admissible, but the caller needs the slow path first:
 * - `framed`: a TypeGraph savepoint frame is open, so effects attribute to it;
 * - `unit-cleanup`: the owning unit's own `ROLLBACK TO` / `RELEASE`;
 * - `needs-probe`: an ambiguous failure left liveness unknown; the probe decides.
 */
export type SlowReason = "framed" | "unit-cleanup" | "needs-probe";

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
  if (engine.status === "ended") {
    return new TransactionDoomedError({
      cause: engine.failure?.cause ?? native.doom.failure?.cause,
    });
  }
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
  const engineSavepointFailure =
    native.engineSavepointRecoveries.at(-1)?.failure;
  if (engineSavepointFailure !== undefined) {
    return new TransactionDoomedError({ cause: engineSavepointFailure.cause });
  }
  if (native.doom.failure !== undefined) {
    return new TransactionDoomedError({ cause: native.doom.failure.cause });
  }
  if (engine.status === "aborted") {
    return new TransactionDoomedError({ cause: engine.failure?.cause });
  }
  const frame = native.savepointFrames.at(-1);
  if (frame !== undefined && frame.status !== "open") {
    return new TransactionDoomedError({ cause: frame.failure?.cause });
  }
  if (engine.status === "needs-probe") return "needs-probe";
  if (cleanup === "open-guarded") return "unit-cleanup";
  return frame === undefined ? FAST : "framed";
}
