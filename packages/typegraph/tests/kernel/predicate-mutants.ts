/** KT-3 public predicate mutants, paired with KernelCoverage's named spec mutants. */
import { DEFAULT_KERNEL_PREDICATES } from "../../src/backend/kernel";
import type {
  KernelPredicates,
  KernelRefusal,
} from "../../src/backend/kernel/api";

export function admitWhenDoomed(
  generation: Parameters<KernelPredicates["admissionRefusal"]>[0],
): KernelRefusal | undefined {
  return generation.doomed ? undefined : (
      DEFAULT_KERNEL_PREDICATES.admissionRefusal(generation)
    );
}

export function admitAfterSettle(
  generation: Parameters<KernelPredicates["admissionRefusal"]>[0],
): KernelRefusal | undefined {
  return generation.settle === "running" ?
      DEFAULT_KERNEL_PREDICATES.admissionRefusal(generation)
    : undefined;
}

export function ignoreEngineAbort(
  generation: Parameters<KernelPredicates["admissionRefusal"]>[0],
): KernelRefusal | undefined {
  return generation.gen === "aborted" ?
      undefined
    : DEFAULT_KERNEL_PREDICATES.admissionRefusal(generation);
}

export function ignoreEngineEnd(
  generation: Parameters<KernelPredicates["admissionRefusal"]>[0],
): KernelRefusal | undefined {
  return generation.gen === "ended" ?
      undefined
    : DEFAULT_KERNEL_PREDICATES.admissionRefusal(generation);
}

export function openUnitBesideSibling(
  generation: Parameters<KernelPredicates["unitOpenRefusal"]>[0],
  call: Parameters<KernelPredicates["unitOpenRefusal"]>[1],
  parent: Parameters<KernelPredicates["unitOpenRefusal"]>[2],
): KernelRefusal | undefined {
  const refusal = DEFAULT_KERNEL_PREDICATES.unitOpenRefusal(
    generation,
    call,
    parent,
  );
  return refusal?.code === "UNIT_BESIDE_SIBLING" ? undefined : refusal;
}

export function ignoreRecoveryFailure(): boolean {
  return false;
}

export function ignorePartialWrite(
  generation: Parameters<KernelPredicates["doomOnCallEnd"]>[0],
  result: Parameters<KernelPredicates["doomOnCallEnd"]>[1],
  net: Parameters<KernelPredicates["doomOnCallEnd"]>[2],
): boolean {
  return result !== "ok" && net === "yes" ?
      false
    : DEFAULT_KERNEL_PREDICATES.doomOnCallEnd(generation, result, net);
}

export function ignoreLateFailure(
  generation: Parameters<KernelPredicates["doomOnCallEnd"]>[0],
  result: Parameters<KernelPredicates["doomOnCallEnd"]>[1],
  net: Parameters<KernelPredicates["doomOnCallEnd"]>[2],
): boolean {
  return (
      generation.settle !== "running" &&
        (result === "failure" || result === "refusal") &&
        net !== "yes"
    ) ?
      false
    : DEFAULT_KERNEL_PREDICATES.doomOnCallEnd(generation, result, net);
}

export function doomRefusals(
  generation: Parameters<KernelPredicates["doomOnCallEnd"]>[0],
  result: Parameters<KernelPredicates["doomOnCallEnd"]>[1],
  net: Parameters<KernelPredicates["doomOnCallEnd"]>[2],
): boolean {
  return (
      result === "refusal" &&
        net === "no" &&
        generation.gen === "live" &&
        generation.settle === "running"
    ) ?
      true
    : DEFAULT_KERNEL_PREDICATES.doomOnCallEnd(generation, result, net);
}

export function skipDrain(): boolean {
  return false;
}

export function releaseWithPending(
  generation: Parameters<KernelPredicates["releaseRefusal"]>[0],
  unit: Parameters<KernelPredicates["releaseRefusal"]>[1],
): KernelRefusal | undefined {
  const refusal = DEFAULT_KERNEL_PREDICATES.releaseRefusal(generation, unit);
  return refusal?.code === "RELEASE_WITH_PENDING" ? undefined : refusal;
}

export function swallowRowFailure(): "none" {
  return "none";
}

export function minimalDoom(
  _generation: Parameters<KernelPredicates["doomOnCallEnd"]>[0],
  result: Parameters<KernelPredicates["doomOnCallEnd"]>[1],
  net: Parameters<KernelPredicates["doomOnCallEnd"]>[2],
): boolean {
  return result !== "ok" && net === "yes";
}

export const PREDICATE_MUTANT_CASES = [
  ["admit-when-doomed", "admissionRefusal", admitWhenDoomed],
  ["admit-after-settle", "admissionRefusal", admitAfterSettle],
  ["ignore-engine-abort", "admissionRefusal", ignoreEngineAbort],
  ["ignore-engine-end", "admissionRefusal", ignoreEngineEnd],
  ["open-unit-beside-sibling", "unitOpenRefusal", openUnitBesideSibling],
  ["ignore-recovery-failure", "recoveryFailureDooms", ignoreRecoveryFailure],
  ["ignore-partial-write", "doomOnCallEnd", ignorePartialWrite],
  ["ignore-late-failure", "doomOnCallEnd", ignoreLateFailure],
  ["doom-refusals", "doomOnCallEnd", doomRefusals],
  ["skip-drain", "drainBeforeSettle", skipDrain],
  ["release-with-pending", "releaseRefusal", releaseWithPending],
  ["swallow-row-failure", "observeStatementFailure", swallowRowFailure],
  ["minimal-doom", "doomOnCallEnd", minimalDoom],
] as const;
