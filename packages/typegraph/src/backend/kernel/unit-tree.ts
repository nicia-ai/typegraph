/**
 * The savepoint tree and what `GenerationView.units` retains of it: the
 * generation root, every unit not yet closed (`open`, `pending`, `aborted`,
 * `failed`), and every closed unit (`released`, `rolledBack`) whose parent is
 * a non-root unit not yet closed, since that parent's rollback still marks
 * it. A unit closed into the root, or whose parent has closed, leaves
 * `units`, so a top-level unit's full cycle returns the view to the state it
 * started from.
 */
import type { GenerationRecord, UnitRecord } from "./records";

export function isClosed(unit: UnitRecord): boolean {
  return unit.state === "released" || unit.state === "rolledBack";
}

/** `unit` leaves `units`, once no base invocation on it is in flight. */
function leaveView(generation: GenerationRecord, unit: UnitRecord): void {
  if (unit.pending > 0) {
    unit.detached = true;
    return;
  }
  generation.units.delete(unit.id);
}

/** A base invocation on `unit` settled: a detached unit leaves `units` once none is left. */
export function invocationSettled(
  generation: GenerationRecord,
  unit: UnitRecord,
): void {
  unit.pending -= 1;
  if (unit.detached && unit.pending === 0) generation.units.delete(unit.id);
}

/**
 * Every descendant of `unit` ends as `state`, and leaves `units` unless it is
 * a child of `unit` that `unit` (open, non-root) still retains.
 */
function closeDescendants(
  generation: GenerationRecord,
  unit: UnitRecord,
  state: "released" | "rolledBack",
  overwriteClosed: boolean,
  retainChildren: boolean,
): void {
  for (const child of unit.children ?? []) {
    if (!isClosed(child) || overwriteClosed) {
      child.state = child.state === "failed" ? "rolledBack" : state;
    }
    child.holder = undefined;
    closeDescendants(generation, child, state, overwriteClosed, false);
    if (!retainChildren) leaveView(generation, child);
  }
  if (!retainChildren) unit.children = undefined;
}

/** The unit's parent becomes the innermost unit not yet closed; the root's child frees the holder. */
function returnToParent(generation: GenerationRecord, unit: UnitRecord): void {
  const parent = unit.parentRecord;
  if (parent === undefined) return;
  generation.innermost = parent;
  if (parent.parentRecord === undefined) generation.unitHolder = undefined;
}

/**
 * [Release] `unit` and every descendant not yet closed are released (a
 * `failed` one closes as the spec's `rolledback`); the descendants leave
 * `units`, and so does `unit` when it closed into the root.
 */
export function releaseTree(
  generation: GenerationRecord,
  unit: UnitRecord,
): void {
  unit.state = unit.state === "failed" ? "rolledBack" : "released";
  unit.holder = undefined;
  closeDescendants(generation, unit, "released", false, false);
  returnToParent(generation, unit);
  if (unit.parentRecord?.parentRecord === undefined) {
    leaveView(generation, unit);
  }
}

/**
 * [RollbackTo] `unit` stays open at `epoch + 1` with its holder; every
 * descendant, released ones included, is rolled back. Its children stay in
 * `units`, which `unit` (non-root, open) retains; deeper ones leave.
 */
export function rollBackTree(
  generation: GenerationRecord,
  unit: UnitRecord,
): void {
  unit.epoch += 1;
  unit.state = "open";
  unit.path = Object.freeze([
    ...unit.path.slice(0, -1),
    Object.freeze({ unit: unit.id, epoch: unit.epoch }),
  ]);
  closeDescendants(generation, unit, "rolledBack", true, true);
  generation.innermost = unit;
}

/** `unit` and every descendant not yet closed become `failed`, with no statement. */
export function failTree(unit: UnitRecord): void {
  unit.state = "failed";
  for (const child of unit.children ?? []) {
    if (!isClosed(child)) failTree(child);
  }
}
