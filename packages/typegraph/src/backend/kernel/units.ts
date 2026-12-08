/**
 * Savepoint units (TLA `SavepointOpen`, `Release`, `RollbackTo`,
 * `RollbackToFailed`), with SQL epoch semantics (§15 ruling 9, N1/N3/N10):
 * a successful `ROLLBACK TO U` keeps U open at `epoch + 1` for one retry
 * through the operation it returns, and closes every descendant.
 *
 * Release and rollback follow the spec's enabling: neither refuses
 * `ENGINE_ENDED` or `GENERATION_DOOMED`, since both are how a call gets out
 * of a unit. Their precedence: `GENERATION_ENDED` → `CALL_ENDED` → path
 * currency → their own unit-state codes.
 */
import { CompilerInvariantError } from "../../errors";
import type { KernelOperation } from "./api";
import { operationRefusal } from "./dispatch";
import { observeFailure } from "./failures";
import { ownedOperation } from "./ownership";
import { pathCurrency } from "./predicates";
import {
  createUnit,
  type GenerationRecord,
  type KernelState,
  OperationRecord,
  type UnitRecord,
  unitScope,
} from "./records";
import { REFUSAL, refuse } from "./refusals";
import { failTree, releaseTree, rollBackTree } from "./unit-tree";

/** The generation's statements, which every generation but autocommit has. */
function transactionStatements(generation: GenerationRecord, entry: string) {
  const { statements } = generation;
  if (statements === undefined) {
    throw new CompilerInvariantError(
      `The autocommit generation has no savepoint units (${entry}).`,
      { entry },
    );
  }
  return statements;
}

/** The operation's own unit, which is never the generation's root. */
function nonRootUnit(operation: OperationRecord, entry: string): UnitRecord {
  const unit = operation.unitRecord;
  if (unit.parentRecord === undefined) {
    throw new CompilerInvariantError(
      `The generation's root unit has no ${entry}: it ends with the generation.`,
      { entry },
    );
  }
  return unit;
}

/**
 * The refusals `releaseUnit` and `rollbackUnit` share, in their precedence:
 * `GENERATION_ENDED` → `CALL_ENDED` → path currency (whose own-unit pair is
 * not tested for `failed`) → a closed own unit (`UNIT_CLOSED`).
 */
function refuseClosedUnit(operation: OperationRecord): void {
  const { generationRecord: generation, callRecord: call } = operation;
  if (generation.outcome !== "open") refuse(REFUSAL.GENERATION_ENDED);
  if (call.ended) refuse(REFUSAL.CALL_ENDED);
  if (call.admission !== undefined) refuse(call.admission);
  const stale = pathCurrency(generation, operation.scope.path);
  if (stale !== undefined) {
    refuse(
      stale.stale === "closed" ?
        REFUSAL.UNIT_CLOSED
      : REFUSAL.UNIT_EPOCH_ADVANCED,
    );
  }
  if (operation.unitRecord.closed) refuse(REFUSAL.UNIT_CLOSED);
}

/** An operation on `unit` for `operation`'s call, charge and whole override stack. */
function operationOnUnit(
  kernel: KernelState,
  operation: OperationRecord,
  unit: UnitRecord,
): OperationRecord {
  return new OperationRecord(
    kernel,
    unitScope(operation.callRecord, operation.scope.backend, unit),
    operation.overrides,
    operation.capabilities,
    operation.charge,
    operation.generationRecord,
    operation.callRecord,
    unit,
    operation.resolved,
  );
}

/**
 * [SavepointOpen] The child operation, bound to the new unit at epoch 0.
 * Precedence: `dispatch`'s in full, then `UNIT_BESIDE_SIBLING`.
 */
export async function openUnit(
  kernel: KernelState,
  operation: KernelOperation,
  name?: string,
): Promise<KernelOperation> {
  const owned = ownedOperation(kernel, operation);
  const {
    generationRecord: generation,
    callRecord: call,
    unitRecord: parent,
  } = owned;
  const statements = transactionStatements(generation, "openUnit");
  const refusal = operationRefusal(kernel, owned);
  if (refusal !== undefined) refuse(refusal);
  const beside = kernel.predicates.unitOpenRefusal(
    generation,
    call.call,
    parent.id,
  );
  if (beside !== undefined) refuse(beside);
  const child = createUnit(parent, call.call, call.effects, name);
  generation.units.set(child.id, child);
  // The root never closes, so it tracks no children: a top-level unit's
  // full cycle leaves nothing behind.
  if (parent.parentRecord === undefined) {
    generation.unitHolder = call.call;
  } else {
    (parent.children ??= []).push(child);
  }
  generation.innermost = child;
  try {
    await statements.savepoint(child.name);
  } catch (error) {
    generation.units.delete(child.id);
    parent.children = parent.children?.filter((sibling) => sibling !== child);
    generation.innermost = parent;
    if (parent.parentRecord === undefined) generation.unitHolder = undefined;
    observeFailure(kernel, generation, error);
    throw error;
  }
  return operationOnUnit(kernel, owned, child);
}

/**
 * [Release] (N10) `open` → `RELEASE`; `pending` / `aborted` →
 * `RELEASE_WITH_PENDING`; `failed` → closes, with every descendant not yet
 * closed, all `failed`, with no statement; released / rolled back / closed
 * `failed` → `UNIT_CLOSED`. When `gen !== "live"` the unit closes with no
 * `RELEASE`.
 */
export async function releaseUnit(
  kernel: KernelState,
  child: KernelOperation,
): Promise<void> {
  const owned = ownedOperation(kernel, child);
  const unit = nonRootUnit(owned, "release");
  const generation = owned.generationRecord;
  const statements = transactionStatements(generation, "releaseUnit");
  refuseClosedUnit(owned);
  if (unit.state !== "failed") {
    const pending = kernel.predicates.releaseRefusal(generation, unit.id);
    if (pending !== undefined) refuse(pending);
    if (generation.gen === "live") {
      try {
        await statements.release(unit.name);
      } catch (error) {
        observeFailure(kernel, generation, error);
        throw error;
      }
    }
  }
  releaseTree(generation, unit);
}

/**
 * [RollbackTo / RollbackToFailed] (§15 ruling 9, N1/N3) `"ok"`: U open at
 * `epoch + 1`, same holder, every descendant rolled back, and the call's
 * effect mark `min(mark, mark when U opened)` (S10). `"failed"`: U and its
 * descendants not yet closed are `failed`, the mark is unchanged, and
 * `recoveryFailureDooms` decides the generation. Issues `ROLLBACK TO`
 * whatever `gen` is; the reply alone decides. A `failed` U refuses
 * `UNIT_RECOVERED`: its failed `ROLLBACK TO` was its recovery.
 */
export async function rollbackUnit(
  kernel: KernelState,
  child: KernelOperation,
): Promise<
  | Readonly<{ result: "ok"; operation: KernelOperation }>
  | Readonly<{ result: "failed" }>
> {
  const owned = ownedOperation(kernel, child);
  const unit = nonRootUnit(owned, "rollback");
  const { generationRecord: generation, callRecord: call } = owned;
  const statements = transactionStatements(generation, "rollbackUnit");
  refuseClosedUnit(owned);
  // A failed unit's one recovery was its failed `ROLLBACK TO`.
  if (unit.epoch > 0 || unit.state === "failed") {
    refuse(REFUSAL.UNIT_RECOVERED);
  }
  try {
    await statements.rollbackTo(unit.name);
  } catch {
    failTree(unit);
    generation.innermost = unit;
    if (kernel.predicates.recoveryFailureDooms(generation, unit.id)) {
      generation.doomed = true;
    }
    return { result: "failed" };
  }
  rollBackTree(generation, unit);
  call.effects = Math.min(call.effects, unit.openedAt);
  return { result: "ok", operation: operationOnUnit(kernel, owned, unit) };
}
