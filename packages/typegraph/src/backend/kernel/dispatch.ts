/**
 * `dispatch` (TLA `Read`, `Write`, `StatementError`, `StepFailedAfterEffect`):
 * the refusal before any override, the override chain, and the base
 * invocation, which re-evaluates the refusal (N9), counts itself in flight on
 * its unit, and observes its settlement with one continuation (s8 §6 H3).
 * The one kernel export that calls a backend member.
 */
import { ConfigurationError } from "../../errors";
import {
  bindCaptureOverrideContext,
  type CaptureOverrideSession,
  isSessionCaptureOverride,
} from "../capture-override-context";
import { rootDispatchBackendOf } from "../root-dispatch-backend";
import { dispatchStatementClass } from "../statement-class";
import {
  callStatementMember,
  hasStatementMember,
  statementMemberValue,
} from "../statement-members";
import type {
  Dispatch,
  // eslint-disable-next-line unicorn/name-replacements -- the frozen kernel API's type name
  DispatchArgs,
  DispatchKey,
  DispatchResult,
  EpochPath,
  GenerationView,
  KernelOperation,
  KernelRefusal,
  KernelStatementCallable,
  PlainDispatchKey,
} from "./api";
import { observeFailure } from "./failures";
import { notifyDrain } from "./generation";
import { ownedOperation } from "./ownership";
import type { KernelState, OperationRecord, Override } from "./records";
import { REFUSAL, refuse } from "./refusals";
import { invocationSettled } from "./unit-tree";

const BAG_KEY_SEPARATOR = ".";
const MEMBER_ABSENT_CODE = REFUSAL.MEMBER_ABSENT.code;

/** Refusals that N11 orders before `CALL_ENDED`. */
function precedesCallEnded(refusal: KernelRefusal): boolean {
  return (
    refusal.code === REFUSAL.GENERATION_ENDED.code ||
    refusal.code === REFUSAL.ENGINE_ENDED.code
  );
}

/**
 * N11 for an entry on `operation`'s call, around the entry's own decision:
 * a `"refusing"` call refuses with its admission code, fixed when it started
 * (N7), and `decide` is not consulted. Otherwise `decide` rules, except that
 * an ended call refuses `CALL_ENDED` unless the generation itself ended
 * first.
 */
export function callRefusal(
  operation: OperationRecord,
  decide: (
    generation: GenerationView,
    path: EpochPath,
  ) => KernelRefusal | undefined,
): KernelRefusal | undefined {
  const call = operation.callRecord;
  if (!call.ended && call.admission !== undefined) return call.admission;
  const decided = decide(operation.generationRecord, operation.scope.path);
  if (!call.ended) return decided;
  return decided !== undefined && precedesCallEnded(decided) ?
      decided
    : REFUSAL.CALL_ENDED;
}

/** The refusal of a statement on `operation` now: `statementRefusal`, under `callRefusal`. */
export function operationRefusal(
  kernel: KernelState,
  operation: OperationRecord,
): KernelRefusal | undefined {
  return callRefusal(operation, kernel.predicates.statementRefusal);
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Readonly<{ then?: unknown }>).then === "function"
  );
}

/** `callStatementMember`'s own refusal of a member that is not a function at the call. */
function isMemberAbsentRefusal(error: unknown, key: DispatchKey): boolean {
  return (
    error instanceof ConfigurationError &&
    error.details["code"] === MEMBER_ABSENT_CODE &&
    error.details["key"] === key
  );
}

/** The member a dispatch of `key` is classified by: a port's key for a port member. */
function classifiedMember(key: DispatchKey): string {
  const separator = key.indexOf(BAG_KEY_SEPARATOR);
  return separator === -1 ? key : key.slice(0, separator);
}

/** A base invocation settled: an effect-bearing one is marked and charged. */
function statementSettled(
  operation: OperationRecord,
  key: DispatchKey,
  args: readonly unknown[],
): void {
  if (dispatchStatementClass(classifiedMember(key), args) !== "effect") return;
  operation.callRecord.effects += 1;
  operation.charge.effect(key);
}

function statementLeftFlight(operation: OperationRecord): void {
  invocationSettled(operation.generationRecord, operation.unitRecord);
  notifyDrain(operation.generationRecord);
}

/** One base invocation of `key` on the operation's own backend object. */
function invokeBase(
  kernel: KernelState,
  operation: OperationRecord,
  key: DispatchKey,
  args: readonly unknown[],
  recheck: boolean,
  directMember?: unknown,
): unknown {
  if (recheck) {
    const refusal = operationRefusal(kernel, operation);
    if (refusal !== undefined) refuse(refusal, key);
  }
  operation.unitRecord.pending += 1;
  let result: unknown;
  try {
    const backend = rootDispatchBackendOf(operation) ?? operation.scope.backend;
    result =
      (
        backend === operation.scope.backend &&
        typeof directMember === "function"
      ) ?
        Reflect.apply(directMember, backend, args)
      : callStatementMember(backend, key, args);
  } catch (error) {
    statementLeftFlight(operation);
    if (isMemberAbsentRefusal(error, key)) {
      refuse(REFUSAL.MEMBER_ABSENT, key, error);
    }
    observeFailure(kernel, operation.generationRecord, error);
    throw error;
  }
  if (!isPromiseLike(result)) {
    statementLeftFlight(operation);
    statementSettled(operation, key, args);
    return result;
  }
  return result.then(
    (value) => {
      statementLeftFlight(operation);
      statementSettled(operation, key, args);
      return value;
    },
    (error: unknown) => {
      statementLeftFlight(operation);
      observeFailure(kernel, operation.generationRecord, error);
      throw error;
    },
  );
}

/**
 * `chain[index]`, whose `next` leads to the next-outer override; past the
 * outermost, the base, re-checked (N9).
 */
function invokeOverride(
  kernel: KernelState,
  operation: OperationRecord,
  key: DispatchKey,
  chain: readonly Override[],
  index: number,
  args: readonly unknown[],
  directMember: unknown,
): unknown {
  const override = chain[index];
  if (override === undefined) {
    return invokeBase(kernel, operation, key, args, true, directMember);
  }
  const next = (...forwarded: unknown[]): unknown =>
    invokeOverride(
      kernel,
      operation,
      key,
      chain,
      index + 1,
      forwarded,
      directMember,
    );
  if (isSessionCaptureOverride(override)) {
    bindCaptureOverrideContext(
      next,
      operation.generationRecord as unknown as CaptureOverrideSession,
    );
  }
  return override(next, ...args);
}

/**
 * [Read / Write / StatementError / StepFailedAfterEffect] The refusal (N11),
 * then the innermost override for `key`, whose `next` leads outward to the
 * base. With no override the refusal just decided is the base's.
 */
export function dispatchOperation(
  kernel: KernelState,
  operation: KernelOperation,
  key: DispatchKey,
  args: readonly unknown[],
): unknown {
  const owned = ownedOperation(kernel, operation);
  const refusal = operationRefusal(kernel, owned);
  if (refusal !== undefined) refuse(refusal, key);
  const chain = owned.resolved?.get(key);
  if (chain === undefined) {
    return invokeBase(kernel, owned, key, args, false);
  }
  if (classifiedMember(key) === key) {
    const member = statementMemberValue(owned.scope.backend, key);
    if (typeof member !== "function") refuse(REFUSAL.MEMBER_ABSENT, key);
    return invokeOverride(kernel, owned, key, chain, 0, args, member);
  }
  if (!hasStatementMember(owned.scope.backend, key)) {
    refuse(REFUSAL.MEMBER_ABSENT, key);
  }
  return invokeOverride(kernel, owned, key, chain, 0, args, undefined);
}

/** `typeof <member> === "function"` on the operation's own backend object, read once. */
export function operationHasStatement(
  kernel: KernelState,
  operation: KernelOperation,
  key: DispatchKey,
): boolean {
  return hasStatementMember(
    ownedOperation(kernel, operation).scope.backend,
    key,
  );
}

/** Bind once; every call uses the dispatch path and its current refusal decision. */
export function operationStatementMember<K extends PlainDispatchKey>(
  kernel: KernelState,
  operation: KernelOperation,
  key: K,
  dispatch: Dispatch,
): KernelStatementCallable<K> | undefined {
  if (!operationHasStatement(kernel, operation, key)) return undefined;
  return (...args: DispatchArgs<K>): DispatchResult<K> =>
    // eslint-disable-next-line no-restricted-syntax -- a bound kernel member re-enters the same dynamic-key dispatch as an unbound call
    dispatch(operation, key, ...args);
}
