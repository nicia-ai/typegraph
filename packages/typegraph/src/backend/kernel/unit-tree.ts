/**
 * The savepoint tree and what `GenerationView` keeps of it. `units` holds
 * the generation root, every unit not yet closed, and every closed unit
 * whose parent is a non-root unit not yet closed, since that parent's
 * rollback still marks it. A unit closed into the root, or whose parent has
 * closed, leaves `units`, so a top-level unit's full cycle returns `units`
 * to the state it started from. Closure, not state, decides retention.
 *
 * N16: a unit that leaves `units` after it was recovered (epoch ≥ 1) or
 * while `failed` keeps its final `{ state, epoch }` in `retiredUnits`, so
 * leaving never makes an old epoch current again.
 */
import type { GenerationRecord, RetiredUnit, UnitRecord } from "./records";

/** The state a closed unit leaves `units` with. */
function closedState(unit: UnitRecord): RetiredUnit["state"] {
  if (unit.state === "released" || unit.state === "rolledBack") {
    return unit.state;
  }
  return "failed";
}

/** N16: the unit left `units`; a recovered or failed one keeps its final state and epoch. */
function retire(generation: GenerationRecord, unit: UnitRecord): void {
  generation.units.delete(unit.id);
  if (generation.outcome !== "open") return;
  if (unit.epoch >= 1 || unit.state === "failed") {
    generation.retiredUnits.set(unit.id, {
      state: closedState(unit),
      epoch: unit.epoch,
    });
  }
}

/** `unit` leaves `units`, once no base invocation on it is in flight (N9). */
function leaveView(generation: GenerationRecord, unit: UnitRecord): void {
  if (unit.pending > 0) {
    unit.detached = true;
    return;
  }
  retire(generation, unit);
}

/** A base invocation on `unit` settled: a detached unit leaves `units` once none is left. */
export function invocationSettled(
  generation: GenerationRecord,
  unit: UnitRecord,
): void {
  unit.pending -= 1;
  if (unit.detached && unit.pending === 0) {
    unit.detached = false;
    retire(generation, unit);
  }
}

/** `unit` no longer exists in SQL, in `state`, and no call holds it. */
function close(unit: UnitRecord, state: UnitRecord["state"]): void {
  unit.state = state;
  unit.closed = true;
  unit.holder = undefined;
}

/**
 * Every descendant of `unit` closes: as `state`, or, for `releasing`, a
 * not-yet-closed descendant keeps `failed` if it is. Each leaves `units`,
 * except the children a still-open `unit` retains.
 */
function closeDescendants(
  generation: GenerationRecord,
  unit: UnitRecord,
  state: "released" | "rolledBack" | "failed",
  mode: "releasing" | "rollingBack",
  retainChildren: boolean,
): void {
  for (const child of unit.children ?? []) {
    if (mode === "rollingBack") {
      close(child, state);
    } else if (!child.closed) {
      close(child, child.state === "failed" ? "failed" : state);
    }
    closeDescendants(generation, child, state, mode, false);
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
 * [Release] `unit` and every descendant not yet closed close: `released`,
 * or `failed` when `unit` is `failed` (N10, S13). The descendants leave
 * `units`, and so does `unit` when it closed into the root or closed
 * `failed`.
 */
export function releaseTree(
  generation: GenerationRecord,
  unit: UnitRecord,
): void {
  const state = unit.state === "failed" ? "failed" : "released";
  close(unit, state);
  closeDescendants(generation, unit, state, "releasing", false);
  returnToParent(generation, unit);
  // A closed `failed` unit leaves at once, whatever its parent (S15), so
  // `failed` in `units` always means not yet closed.
  if (state === "failed" || unit.parentRecord?.parentRecord === undefined) {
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
  closeDescendants(generation, unit, "rolledBack", "rollingBack", true);
  generation.innermost = unit;
}

/** `unit` and every descendant not yet closed become `failed`, with no statement; closed ones are unchanged. */
export function failTree(unit: UnitRecord): void {
  unit.state = "failed";
  for (const child of unit.children ?? []) {
    if (!child.closed) failTree(child);
  }
}
