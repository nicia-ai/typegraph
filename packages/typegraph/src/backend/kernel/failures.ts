/**
 * What a failed statement does to its generation (N5): the transaction
 * entry's `classifyFailure` reports the engine's receipts, and the kernel
 * decides among engine end (TLA `EngineEnded`), statement error
 * (`StatementError`) and failure after effect (`StepFailedAfterEffect`).
 */
import type { FailStepOutcome, FailureClass } from "./api";
import { removeSessionOverrides } from "./overrides";
import { generationRefusal } from "./predicates";
import type { GenerationRecord, KernelState, UnitRecord } from "./records";

/** A generation with no statements of its own has no receipts to read: the failure changes nothing. */
const UNCLASSIFIED_FAILURE: FailureClass = Object.freeze({
  abort: "none",
  effect: "none",
  engineEnded: false,
});

/** [EngineEnded / LockOrderLost] The engine ended or aborted a live generation. */
export function endEngine(
  generation: GenerationRecord,
  how: "ended" | "aborted",
): void {
  if (generation.outcome !== "open" || generation.gen !== "live") return;
  generation.gen = how;
  removeSessionOverrides(generation);
}

/**
 * [StepFailedAfterEffect] An effect may have landed in `unit`, or below the
 * generation's root: `observeStatementFailure` decides pending, doom, or (a
 * mutant) nothing. Enabled only on a live, undoomed generation.
 */
export function stepFailedAfterEffect(
  kernel: KernelState,
  generation: GenerationRecord,
  unit: UnitRecord,
): FailStepOutcome {
  if (generationRefusal(generation) !== undefined) return "unchanged";
  switch (
    kernel.predicates.observeStatementFailure(generation, unit.id, true)
  ) {
    case "doom": {
      generation.doomed = true;
      return "doomed";
    }
    case "unit-pending": {
      unit.state = "pending";
      return "unit-pending";
    }
    case "none": {
      return "unchanged";
    }
  }
}

/**
 * [StatementError] The engine rejected a statement and aborted the innermost
 * savepoint (when it is open and has its recovery left) or the transaction.
 */
function statementAborted(
  generation: GenerationRecord,
  abort: "unit" | "transaction",
): void {
  if (generation.gen !== "live") return;
  const unit = generation.innermost;
  if (
    abort === "unit" &&
    unit.parentRecord !== undefined &&
    unit.state === "open" &&
    unit.epoch === 0
  ) {
    unit.state = "aborted";
    return;
  }
  generation.gen = "aborted";
}

/** Applies what a statement's failure did, as `classifyFailure` reports it. */
export function observeFailure(
  kernel: KernelState,
  generation: GenerationRecord,
  error: unknown,
): void {
  if (generation.outcome !== "open") return;
  const failure =
    generation.statements?.classifyFailure(error) ?? UNCLASSIFIED_FAILURE;
  if (failure.engineEnded) {
    endEngine(generation, "ended");
    return;
  }
  if (failure.abort !== "none") {
    statementAborted(generation, failure.abort);
    return;
  }
  if (failure.effect === "possible") {
    stepFailedAfterEffect(kernel, generation, generation.innermost);
  }
}
