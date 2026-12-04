/**
 * Every decision the TLA model names, one owner each (N13), as pure functions
 * of a `GenerationView`, plus the one path-currency decision (N2) they share.
 * `createKernel` snapshots the table it is given; production uses
 * `DEFAULT_KERNEL_PREDICATES`.
 */
import type {
  CallId,
  CallResult,
  EpochPath,
  Evidence,
  EvidenceRefusal,
  GenerationView,
  KernelPredicates,
  KernelRefusal,
  NetEffect,
  UnitId,
  UnitState,
} from "./api";
import { evidenceRefusal, REFUSAL } from "./refusals";

/** A unit not yet closed: what a sibling may not open beside (N10). */
function isNotYetClosed(state: UnitState): boolean {
  return state !== "released" && state !== "rolledBack";
}

/** A unit whose next statement must be its `ROLLBACK TO`. */
function mustRollBack(state: UnitState): boolean {
  return state === "pending" || state === "aborted";
}

/** What a unit on a path was when it was last seen. */
type UnitFinal = Readonly<{ state: UnitState; epoch: number }>;

/** A unit found in neither map closed by a clean `RELEASE` at epoch 0 (N16). */
const RELEASED_AT_EPOCH_ZERO: UnitFinal = Object.freeze({
  state: "released",
  epoch: 0,
});

/** Each unit read from `units`, else `retiredUnits` (N16): one lookup, never a scan. */
function unitFinal(generation: GenerationView, unit: UnitId): UnitFinal {
  return (
    generation.units.get(unit) ??
    generation.retiredUnits.get(unit) ??
    RELEASED_AT_EPOCH_ZERO
  );
}

/**
 * The walk both path checks share: root first, within a pair `rolledBack` /
 * `failed` before the epoch, the first stale pair deciding. `ownPath`: the
 * last pair is the operation's own unit, not tested for `failed`.
 */
function pathStaleness(
  generation: GenerationView,
  path: EpochPath,
  ownPath: boolean,
): Readonly<{ stale: "closed" | "epoch"; unit: UnitId }> | undefined {
  const last = path.length - 1;
  for (const [index, { unit, epoch }] of path.entries()) {
    const final = unitFinal(generation, unit);
    const failedCounts = !ownPath || index !== last;
    if (
      final.state === "rolledBack" ||
      (final.state === "failed" && failedCounts)
    ) {
      return { stale: "closed", unit };
    }
    if (final.epoch !== epoch) return { stale: "epoch", unit };
  }
  return undefined;
}

/**
 * THE path-currency decision (N2), shared by `statementRefusal` and
 * `evidenceRefusal`: walking `path` root first, and within a pair testing
 * `rolledBack` / `failed` before the epoch, the first stale pair decides.
 * Each unit is read from `units`, else `retiredUnits` (N16), else it is a
 * unit released at epoch 0. For an operation's own path, the last pair (its
 * own unit) is not tested for `failed`: that is the entry's own unit-state
 * case (`releaseUnit` closes it). A `failed` proper ancestor is stale
 * (`UNIT_CLOSED`); on an evidence path any `failed` unit is.
 */
export function pathCurrency(
  generation: GenerationView,
  path: EpochPath,
): Readonly<{ stale: "closed" | "epoch"; unit: UnitId }> | undefined {
  return pathStaleness(generation, path, true);
}

/**
 * The generation's own refusal, in N11 order: over (`GENERATION_ENDED`), TLA
 * `gen # "live"` (`ENGINE_ENDED`), then `doomed` (`GENERATION_DOOMED`). No
 * statement may be sent, and `StepFailedAfterEffect` is not enabled.
 */
export function generationRefusal(
  generation: GenerationView,
): KernelRefusal | undefined {
  if (generation.outcome !== "open") return REFUSAL.GENERATION_ENDED;
  if (generation.gen !== "live") return REFUSAL.ENGINE_ENDED;
  if (generation.doomed) return REFUSAL.GENERATION_DOOMED;
  return undefined;
}

/** TLA `MustRefuse`: doomed, engine ended or aborted, settling, or another call holds the unit. */
function admissionRefusal(
  generation: GenerationView,
): KernelRefusal | undefined {
  const refusal = generationRefusal(generation);
  if (refusal !== undefined) return refusal;
  if (generation.settle !== "running") return REFUSAL.SETTLING;
  if (generation.unitHolder !== undefined) return REFUSAL.UNIT_BESIDE_SIBLING;
  return undefined;
}

/**
 * The first unit of the generation that must roll back before anything else
 * runs. TLA `Sendable` refuses every statement of the holding call while its
 * unit is pending or aborted, its root-level statements included.
 */
function unitAwaitingRollback(
  generation: GenerationView,
): UnitView | undefined {
  if (generation.unitHolder === undefined) return undefined;
  for (const unit of generation.units.values()) {
    if (mustRollBack(unit.state)) return unit;
  }
  return undefined;
}

type UnitView = NonNullable<ReturnType<GenerationView["units"]["get"]>>;

/** TLA `Sendable` for an operation minted at `path`. */
function statementRefusal(
  generation: GenerationView,
  path: EpochPath,
): KernelRefusal | undefined {
  const refusal = generationRefusal(generation);
  if (refusal !== undefined) return refusal;
  const stale = pathCurrency(generation, path);
  if (stale !== undefined) {
    return stale.stale === "closed" ?
        REFUSAL.UNIT_CLOSED
      : REFUSAL.UNIT_EPOCH_ADVANCED;
  }
  // The operation's own unit: a statement runs only in a unit still open in
  // SQL, which `units` holds; released, rolled back or failed ones refuse.
  const own = path.at(-1);
  const ownState =
    own === undefined ? undefined : generation.units.get(own.unit)?.state;
  if (
    ownState === undefined ||
    ownState === "released" ||
    ownState === "rolledBack" ||
    ownState === "failed"
  ) {
    return REFUSAL.UNIT_CLOSED;
  }
  return unitAwaitingRollback(generation) === undefined ? undefined : (
      REFUSAL.UNIT_FAILED
    );
}

function isDescendantOrSelf(
  generation: GenerationView,
  candidate: UnitId,
  ancestor: UnitId,
): boolean {
  let current: UnitId | undefined = candidate;
  while (current !== undefined) {
    if (current === ancestor) return true;
    current = generation.units.get(current)?.parent;
  }
  return false;
}

/**
 * TLA `SavepointOpen`: no unit beside another active call of the generation
 * (the spec's `beside`), nor beside a child of `parent` not yet closed (SQL
 * would nest a second savepoint; N10). Reads only the units the view retains.
 */
function unitOpenRefusal(
  generation: GenerationView,
  call: CallId,
  parent: UnitId,
): KernelRefusal | undefined {
  for (const [sibling, state] of generation.calls) {
    if (sibling !== call && state === "active") {
      return REFUSAL.UNIT_BESIDE_SIBLING;
    }
  }
  for (const unit of generation.units.values()) {
    if (unit.parent === parent && isNotYetClosed(unit.state)) {
      return REFUSAL.UNIT_BESIDE_SIBLING;
    }
  }
  return undefined;
}

/**
 * TLA `Release`: no release while `unit` or a unit inside it is `pending` or
 * `aborted` (its `UnitState`). Base invocations in flight (the count
 * `pending`, N9) never refuse: the closing unit stays in `units` until they
 * settle (S14).
 */
function releaseRefusal(
  generation: GenerationView,
  unit: UnitId,
): KernelRefusal | undefined {
  for (const [id, candidate] of generation.units) {
    if (
      mustRollBack(candidate.state) &&
      isDescendantOrSelf(generation, id, unit)
    ) {
      return REFUSAL.RELEASE_WITH_PENDING;
    }
  }
  return undefined;
}

/** TLA `RollbackToFailed`: a failed recovery dooms. */
function recoveryFailureDooms(): boolean {
  return true;
}

/**
 * TLA `StepFailedAfterEffect`: inside an open unit that has not used its
 * recovery the failure is pending; anywhere else it dooms. A failure with no
 * effect changes nothing.
 */
function observeStatementFailure(
  generation: GenerationView,
  unit: UnitId,
  afterEffect: boolean,
): "doom" | "unit-pending" | "none" {
  if (!afterEffect) return "none";
  const record = generation.units.get(unit);
  return (
      record?.parent !== undefined &&
        record.state === "open" &&
        record.epoch === 0
    ) ?
      "unit-pending"
    : "doom";
}

/**
 * `KernelCoverage`'s `KernelDoom`: the contract's forced choices
 * (`DoomChoices`) as it forces them; where it leaves a choice, an ok call
 * never dooms and a non-ok call with net `"unknown"` dooms.
 */
function doomOnCallEnd(
  generation: GenerationView,
  result: CallResult,
  net: NetEffect,
): boolean {
  const late = generation.settle !== "running";
  const admittedFailure = result === "refusal" || result === "failure";
  const mustDoom =
    (result !== "ok" && net === "yes") ||
    (result !== "ok" && generation.gen === "aborted") ||
    (admittedFailure && late);
  if (mustDoom) return true;
  const mustNotDoom =
    (result === "refusal" || result === "refused") &&
    net === "no" &&
    generation.gen === "live" &&
    !late;
  if (mustNotDoom) return generation.doomed;
  return generation.doomed || (result !== "ok" && net === "unknown");
}

/** Whether the generation must still drain: a call registered, or a base invocation in flight. */
function drainBeforeSettle(generation: GenerationView): boolean {
  if (generation.calls.size > 0) return true;
  for (const unit of generation.units.values()) {
    if (unit.pending > 0) return true;
  }
  return false;
}

function pathEvidenceRefusal(
  generation: GenerationView,
  path: EpochPath,
  ownPath: boolean,
): EvidenceRefusal | undefined {
  const stale = pathStaleness(generation, path, ownPath);
  if (stale === undefined) return undefined;
  return evidenceRefusal(
    stale.stale === "closed" ?
      "EVIDENCE_UNIT_ROLLED_BACK"
    : "EVIDENCE_EPOCH_ADVANCED",
    stale.unit,
  );
}

/**
 * The minting unit, followed up through units released into their parents
 * (the evidence path names each parent), reaches an open unit that is
 * ancestor-or-self of the presenting unit.
 */
function evidenceReaches(
  generation: GenerationView,
  minted: EpochPath,
  presenting: EpochPath,
): boolean {
  for (let index = minted.length - 1; index >= 0; index -= 1) {
    const unit = minted[index]?.unit;
    if (unit === undefined) return false;
    const { state } = unitFinal(generation, unit);
    if (state === "open") {
      return presenting.some((pair) => pair.unit === unit);
    }
    if (state !== "released") return false;
  }
  return false;
}

/**
 * Precedence (N11): generation → (graph, decided by the kernel, which alone
 * holds the presented graph) → the presenter's own path → `evidence.path` →
 * reachability. A path names its generation by its root unit.
 */
function evidenceRefusalOf(
  generation: GenerationView,
  evidence: Evidence,
  presenting: EpochPath,
): EvidenceRefusal | undefined {
  if (evidence.path[0]?.unit !== presenting[0]?.unit) {
    return evidenceRefusal("EVIDENCE_OTHER_GENERATION", undefined);
  }
  if (generation.outcome !== "open" || generation.gen !== "live") {
    return evidenceRefusal("EVIDENCE_GENERATION_ENDED", undefined);
  }
  const own = pathEvidenceRefusal(generation, presenting, true);
  if (own !== undefined) return own;
  const minted = pathEvidenceRefusal(generation, evidence.path, false);
  if (minted !== undefined) return minted;
  return evidenceReaches(generation, evidence.path, presenting) ? undefined : (
      evidenceRefusal("EVIDENCE_NOT_ON_PATH", evidence.path.at(-1)?.unit)
    );
}

/**
 * Frozen (N13). Pinned defaults (N8): `doomOnCallEnd` = `KernelCoverage`'s
 * `KernelDoom`; `recoveryFailureDooms` is `true`; unit epochs start at 0;
 * `view.calls` holds exactly the calls started and not yet ended.
 */
export const DEFAULT_KERNEL_PREDICATES: KernelPredicates = Object.freeze({
  admissionRefusal,
  statementRefusal,
  unitOpenRefusal,
  releaseRefusal,
  recoveryFailureDooms,
  observeStatementFailure,
  doomOnCallEnd,
  drainBeforeSettle,
  evidenceRefusal: evidenceRefusalOf,
});

/**
 * N7: an active call may end `"refused"` only once the generation cannot
 * continue. `endCall` refuses any other `"refused"`, and the query bracket and
 * the session surface end a thrown call `"refused"` exactly when this holds.
 */
export function generationRefusesCalls(generation: GenerationView): boolean {
  return generationRefusal(generation) !== undefined;
}
