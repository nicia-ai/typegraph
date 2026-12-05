/**
 * The Store's kernel: the one `createKernel()` this module copy builds
 * (production has one kernel; the kernel's own tests build theirs). The only
 * Store module that imports a value from `src/backend/kernel`.
 */
import {
  type ChargeSink,
  createKernel,
  type GenerationStatements,
  type Kernel,
  kernelRefusalOf,
} from "../backend/kernel";
import type { DispatchKey, KernelRefusalCode } from "../backend/kernel/api";
import { gatewayNativeStatementRefusal } from "../backend/transaction-gateway";
import { CompilerInvariantError } from "../errors";
import {
  type Operation,
  operationCallRefusal,
  operationSession,
  sessionBackendForNarrowing,
} from "./operation-scope";

export const STORE_KERNEL: Kernel = createKernel();

const NATIVE_REFUSAL_CODES: ReadonlySet<KernelRefusalCode> = new Set([
  "GENERATION_DOOMED",
  "ENGINE_ENDED",
  "UNIT_FAILED",
  "SETTLING",
  "GENERATION_ENDED",
]);

let kernelOnlyRefusals = 0;

/** @internal The Store/kernel refusal drift seen in this module copy. */
export function kernelDriftCounts(): Readonly<{
  kernelOnly: number;
}> {
  return { kernelOnly: kernelOnlyRefusals };
}

/** Today's error for a kernel-refused statement, using the native and call owners. */
export function storeStatementError(
  error: Error,
  operation: Operation,
  _key: DispatchKey,
  args: readonly unknown[],
): Error {
  const refusal = kernelRefusalOf(error);
  if (refusal === undefined || !NATIVE_REFUSAL_CODES.has(refusal.code)) {
    return error;
  }
  const native = gatewayNativeStatementRefusal(
    sessionBackendForNarrowing(operationSession(operation)),
    args[0],
  );
  if (native !== undefined) return native;
  const call = operationCallRefusal(operation);
  if (call !== undefined) return call;
  kernelOnlyRefusals += 1;
  return error;
}

/**
 * Receipt attribution for one root call: `onEffect` runs once per settled
 * effect-bearing statement.
 */
export function rootCallCharge(onEffect: () => void): ChargeSink {
  return {
    effect: () => {
      onEffect();
    },
  };
}

function unroutedGenerationStatement(
  member: keyof GenerationStatements,
): () => never {
  return () => {
    throw new CompilerInvariantError(
      "The kernel issued a generation statement the Store does not route through it yet.",
      { member },
    );
  };
}

/**
 * The statements of a generation whose control statements the Store does not
 * route through the kernel yet: every member refuses, so a kernel call that
 * would issue one fails loudly instead of issuing nothing.
 */
export const UNROUTED_GENERATION_STATEMENTS: GenerationStatements = {
  savepoint: unroutedGenerationStatement("savepoint"),
  release: unroutedGenerationStatement("release"),
  rollbackTo: unroutedGenerationStatement("rollbackTo"),
  commit: unroutedGenerationStatement("commit"),
  rollback: unroutedGenerationStatement("rollback"),
  classifyFailure: unroutedGenerationStatement("classifyFailure"),
};
