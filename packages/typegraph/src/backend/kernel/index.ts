/**
 * The kernel's runtime entries, frozen at their signatures (`./api.ts`).
 * Every entry refuses until the kernel's implementation replaces it: Store
 * code reaches statements through the facades (`src/backend/statements.ts`,
 * `src/store/statements.ts`), which run over the operation layer until then.
 */
import { CompilerInvariantError } from "../../errors";
import type {
  EpochPath,
  GenerationView,
  Kernel,
  KernelOptions,
  KernelPredicates,
  KernelRefusal,
  UnitId,
} from "./api";

export type * from "./api";

const KERNEL_NOT_IMPLEMENTED =
  "The write-path kernel is not implemented yet: this entry is a frozen signature.";

function kernelNotImplemented(entry: string): never {
  throw new CompilerInvariantError(KERNEL_NOT_IMPLEMENTED, { entry });
}

/**
 * Frozen (N13). `createKernel` snapshots the table it is given and every
 * decision reads that snapshot; there is no other decision path. Pinned
 * defaults (N8): `doomOnCallEnd` = `KernelCoverage`'s `KernelDoom` (forced
 * choices as the contract forces them; an ok call never dooms; a non-ok call
 * with net `"unknown"` dooms; otherwise `doomed` is unchanged);
 * `recoveryFailureDooms` is `true`; unit epochs start at 0; `view.calls`
 * holds exactly the calls started and not yet ended.
 */
export const DEFAULT_KERNEL_PREDICATES: KernelPredicates = Object.freeze({
  admissionRefusal: () => kernelNotImplemented("admissionRefusal"),
  statementRefusal: () => kernelNotImplemented("statementRefusal"),
  unitOpenRefusal: () => kernelNotImplemented("unitOpenRefusal"),
  releaseRefusal: () => kernelNotImplemented("releaseRefusal"),
  recoveryFailureDooms: () => kernelNotImplemented("recoveryFailureDooms"),
  observeStatementFailure: () =>
    kernelNotImplemented("observeStatementFailure"),
  doomOnCallEnd: () => kernelNotImplemented("doomOnCallEnd"),
  drainBeforeSettle: () => kernelNotImplemented("drainBeforeSettle"),
  evidenceRefusal: () => kernelNotImplemented("evidenceRefusal"),
});

/**
 * THE path-currency decision (N2), shared by `statementRefusal` and
 * `evidenceRefusal`: walking `path` root first, and within a pair testing
 * `rolledBack` / `failed` before the epoch, the first stale pair decides.
 */
export function pathCurrency(
  _generation: GenerationView,
  _path: EpochPath,
): Readonly<{ stale: "closed" | "epoch"; unit: UnitId }> | undefined {
  return kernelNotImplemented("pathCurrency");
}

/** The one refusal reader (N12): the `KernelRefusal` a kernel entry threw, else `undefined`. */
export function kernelRefusalOf(_error: unknown): KernelRefusal | undefined {
  return kernelNotImplemented("kernelRefusalOf");
}

/** Production has one kernel (`KERNEL`); tests build their own with injected predicates. */
export function createKernel(_options?: KernelOptions): Kernel {
  return kernelNotImplemented("createKernel");
}
