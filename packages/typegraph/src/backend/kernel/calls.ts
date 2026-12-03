/**
 * Calls (TLA `CallStart`, `CallEnd`, `StepFailedAfterEffect`) and the query
 * bracket (§15 ruling 10). A root call costs one operation and one call
 * record, which is also the operation's scope (s8 §6 H1).
 */
import type { TransactionBackend } from "../types";
import type {
  CallKind,
  CallResult,
  ChargeSink,
  EffectMark,
  KernelOperation,
  KernelRefusal,
  KernelSession,
  NetEffect,
} from "./api";
import { stepFailedAfterEffect } from "./failures";
import { notifyDrain } from "./generation";
import { ownedOperation, ownedSession } from "./ownership";
import { generationRefusesCalls } from "./predicates";
import {
  type CallRecord,
  type GenerationRecord,
  type KernelState,
  nextCallId,
  OperationRecord,
  type UnitRecord,
} from "./records";
import { REFUSAL, refuse } from "./refusals";
import { failTree } from "./unit-tree";

/** [CallStart] Always an operation (N7): `"refusing"` when admission refuses. */
export function startCall<B extends TransactionBackend>(
  kernel: KernelState,
  session: KernelSession<B>,
  charge: ChargeSink,
  kind: CallKind,
): KernelOperation<B> {
  const generation = ownedSession(kernel, session);
  const admission = kernel.predicates.admissionRefusal(generation);
  const state = admission === undefined ? "active" : "refusing";
  const { root, overlay } = generation;
  const call: CallRecord = {
    backend: generation.backend,
    session: generation.commandSession,
    generation: generation.generation,
    unit: root.id,
    call: nextCallId(),
    kind,
    path: root.path,
    state,
    admission,
    ended: false,
    effects: 0,
  };
  generation.calls.set(call.call, state);
  return new OperationRecord(
    kernel,
    call,
    overlay.tables,
    overlay.capabilities,
    charge,
    generation,
    call,
    root,
    overlay.resolved,
  ) as unknown as KernelOperation<B>;
}

/**
 * The refusal of an entry on `call` that the call's own state decides: after
 * its `endCall`, `CALL_ENDED`; on a `"refusing"` call, its admission code
 * (N7). Each entry places it in its own precedence.
 */
function callStateRefusal(call: CallRecord): KernelRefusal | undefined {
  if (call.ended) return REFUSAL.CALL_ENDED;
  return call.admission;
}

/** The top-level unit the generation's unit holder holds: the outermost of the chain not yet closed. */
function heldTopLevelUnit(generation: GenerationRecord): UnitRecord {
  let unit = generation.innermost;
  while (unit.parentRecord?.parentRecord !== undefined) {
    unit = unit.parentRecord;
  }
  return unit;
}

/** The held units fail with no statement and are held by no call: their holder ended. */
function failHeldUnits(generation: GenerationRecord): void {
  failTree(heldTopLevelUnit(generation));
  for (const unit of generation.units.values()) unit.holder = undefined;
  generation.unitHolder = undefined;
}

/** [CallEnd] At most once per call; N7's contradictions are refused and leave the call registered. */
export function endCall(
  kernel: KernelState,
  operation: KernelOperation,
  result: CallResult,
  net: NetEffect,
): void {
  const { callRecord: call, generationRecord: generation } = ownedOperation(
    kernel,
    operation,
  );
  if (call.ended) refuse(REFUSAL.CALL_ENDED);
  const contradicted =
    call.state === "refusing" ?
      result !== "refused" || net !== "no"
    : result === "refused" && !generationRefusesCalls(generation);
  if (contradicted) refuse(REFUSAL.CALL_RESULT_CONTRADICTED);
  // An autocommit generation is no transaction: nothing dooms it.
  if (generation.outcome === "open" && generation.kind !== "autocommit") {
    generation.doomed = kernel.predicates.doomOnCallEnd(
      generation,
      result,
      net,
    );
    // A call that still holds a unit ends anyway: refusing would deadlock
    // the drain. Its units fail with no statement and the generation dooms.
    if (generation.unitHolder === call.call) {
      failHeldUnits(generation);
      generation.doomed = true;
    }
  }
  call.ended = true;
  generation.calls.delete(call.call);
  notifyDrain(generation);
}

/** The operation's call's effect mark now (N6). */
export function effectMark(
  kernel: KernelState,
  operation: KernelOperation,
): EffectMark {
  return ownedOperation(kernel, operation).callRecord.effects as EffectMark;
}

/**
 * The innermost unit SQL still holds that opened at or before `since` (it
 * rolls back everything since), or the innermost of all for an unknown mark.
 */
function unitCovering(
  generation: GenerationRecord,
  since: EffectMark | "unknown",
): UnitRecord {
  let unit = generation.innermost;
  if (since === "unknown") return unit;
  while (unit.parentRecord !== undefined && unit.openedAt > since) {
    unit = unit.parentRecord;
  }
  return unit;
}

/**
 * [StepFailedAfterEffect] (N6) Marks unchanged since `since`: nothing.
 * Otherwise the unit that covers the step decides, through
 * `observeStatementFailure`. Enabled from pending / aborted units.
 */
export function failStep(
  kernel: KernelState,
  operation: KernelOperation,
  since: EffectMark | "unknown",
): void {
  const { callRecord: call, generationRecord: generation } = ownedOperation(
    kernel,
    operation,
  );
  if (generation.outcome !== "open") refuse(REFUSAL.GENERATION_ENDED);
  const refusal = callStateRefusal(call);
  if (refusal !== undefined) refuse(refusal);
  if (generation.kind === "autocommit") return;
  if (since !== "unknown" && call.effects === since) return;
  stepFailedAfterEffect(kernel, generation, unitCovering(generation, since));
}

/** How a thrown call ends (N7): refused only once the generation cannot continue. */
export function thrownCallResult(generation: GenerationRecord): CallResult {
  return generationRefusesCalls(generation) ? "refused" : "failure";
}

/**
 * The query bracket: a `"read"` call around `run`, ended exactly once with
 * the result it derives, net `"no"`. Rethrows the original error.
 */
export async function runQuery<B extends TransactionBackend, T>(
  kernel: KernelState,
  session: KernelSession<B>,
  charge: ChargeSink,
  run: (operation: KernelOperation<B>) => Promise<T>,
): Promise<T> {
  const operation = startCall(kernel, session, charge, "read");
  const { callRecord: call, generationRecord: generation } = ownedOperation(
    kernel,
    operation,
  );
  if (call.admission !== undefined) {
    endCall(kernel, operation, "refused", "no");
    refuse(call.admission);
  }
  let value: T;
  try {
    value = await run(operation);
  } catch (error) {
    endCall(kernel, operation, thrownCallResult(generation), "no");
    throw error;
  }
  endCall(kernel, operation, "ok", "no");
  return value;
}
