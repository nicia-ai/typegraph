/**
 * The Store's kernel: the one `createKernel()` this module copy builds
 * (production has one kernel; the kernel's own tests build theirs). The only
 * Store module that imports a value from `src/backend/kernel`.
 */
import {
  type ChargeSink,
  createKernel,
  type FailureClass,
  type GenerationStatements,
  type Kernel,
  kernelRefusalOf,
} from "../backend/kernel";
import type {
  DispatchKey,
  EffectMark,
  FailStepOutcome,
  KernelRefusalCode,
} from "../backend/kernel/api";
import {
  abortedSavepointUnit,
  readStatementFailureEvidence,
} from "../backend/statement-failure-evidence";
import {
  gatewayFailureCounted,
  gatewayNativeStatementRefusal,
} from "../backend/transaction-gateway";
import type { TransactionBackend } from "../backend/types";
import {
  CompilerInvariantError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../errors";
import type { NativeTransactionState } from "./native-transaction-state";
import { recordNativeGenerationEnd } from "./native-transaction-state";
import {
  enterOperation,
  kernelSessionOf,
  openTransactionSession,
  type Operation,
  operationCallRefusal,
  operationSession,
  sessionBackendForNarrowing,
  type SessionKernelOperation,
  type StoreTransactionBackend,
  type TransactionSession,
} from "./operation-scope";

export const STORE_KERNEL: Kernel = createKernel();

/** Runs one direct callback in the transaction's own operation. */
export async function withDirectSession<
  T,
  Engine extends TransactionBackend = TransactionBackend,
>(
  transaction: StoreTransactionBackend<Engine>,
  run: (operation: Operation<Engine>) => Promise<T>,
): Promise<T> {
  const session = openTransactionSession(transaction, "begin");
  const operation = enterOperation(session);
  return run(operation);
}

/** A refused step already has a kernel decision; the Store keeps the original failure. */
export function failStoreStep(
  operation: SessionKernelOperation,
  since: EffectMark | "unknown",
): FailStepOutcome | undefined {
  try {
    return STORE_KERNEL.failStep(operation, since);
  } catch (error) {
    if (kernelRefusalOf(error) !== undefined) return undefined;
    throw error;
  }
}

const NATIVE_REFUSAL_CODES: ReadonlySet<KernelRefusalCode> = new Set([
  "GENERATION_DOOMED",
  "ENGINE_ENDED",
  "UNIT_FAILED",
  "SETTLING",
  "GENERATION_ENDED",
]);

let kernelOnlyRefusals = 0;
let gatewayBackstopRefusals = 0;
let failureUnreceipted = 0;
let storeOnlyEffects = 0;

/** Counts a failed step whose Store receipt is not in the kernel effect mark. */
export function recordStoreOnlyEffect(): void {
  storeOnlyEffects += 1;
}

/** @internal The Store/kernel refusal drift seen in this module copy. */
export function kernelDriftCounts(): Readonly<{
  gatewayBackstop: number;
  kernelOnly: number;
  failureUnreceipted: number;
  storeOnlyEffect: number;
}> {
  return {
    gatewayBackstop: gatewayBackstopRefusals,
    kernelOnly: kernelOnlyRefusals,
    failureUnreceipted,
    storeOnlyEffect: storeOnlyEffects,
  };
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

/** Records a confirmed probe abort in the native and kernel generations. */
export function recordProbedAbort(
  session: TransactionSession,
  cause: unknown,
): void {
  recordNativeGenerationEnd(session.native, "aborted", cause);
  STORE_KERNEL.engineEnded(kernelSessionOf(session), "aborted");
}

/** The gateway's settled effect decision, with missing object receipts counted. */
function failedStatementEffect(error: unknown): FailureClass["effect"] {
  switch (gatewayFailureCounted(error)) {
    case "counted": {
      return "possible";
    }
    case "uncounted": {
      return "none";
    }
    case "unrecorded": {
      failureUnreceipted += 1;
      return "possible";
    }
    case "not-an-object": {
      return "possible";
    }
  }
}

/** The native state and gateway receipt for one failed Operation dispatch. */
export function classifyStoreFailure(
  session: TransactionSession,
  error: unknown,
): FailureClass {
  return classifyNativeStoreFailure(session.native, error);
}

/** The one Store failure decision, also installed on each kernel generation. */
function classifyNativeStoreFailure(
  native: NativeTransactionState,
  error: unknown,
): FailureClass {
  const effect = failedStatementEffect(error);
  if (
    error instanceof TransactionClosedError ||
    error instanceof TransactionDoomedError
  ) {
    gatewayBackstopRefusals += 1;
  }
  const evidence = readStatementFailureEvidence(error, native);
  const abortedUnit =
    evidence?.kind === "aborted" && evidence.level.scope === "unit" ?
      abortedSavepointUnit(native, evidence.level)
    : undefined;
  return {
    abort:
      native.generation.end?.state === "aborted" ? "transaction"
      : abortedUnit === undefined ? "none"
      : "unit",
    effect,
    engineEnded: native.generation.end !== undefined,
  };
}

/** The generation's live failure classifier, sharing the Store's one decision. */
export function storeGenerationStatements(
  native: NativeTransactionState,
  issueUnitStatement: (
    statement: string,
    cleanup?: "rollback" | "release",
  ) => Promise<void>,
): GenerationStatements {
  return {
    ...UNROUTED_GENERATION_STATEMENTS,
    savepoint: (name) => issueUnitStatement(`SAVEPOINT ${name}`),
    release: (name) =>
      issueUnitStatement(`RELEASE SAVEPOINT ${name}`, "release"),
    rollbackTo: (name) =>
      issueUnitStatement(`ROLLBACK TO SAVEPOINT ${name}`, "rollback"),
    classifyFailure: (error) => classifyNativeStoreFailure(native, error),
  };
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
const UNROUTED_GENERATION_STATEMENTS: GenerationStatements = {
  savepoint: unroutedGenerationStatement("savepoint"),
  release: unroutedGenerationStatement("release"),
  rollbackTo: unroutedGenerationStatement("rollbackTo"),
  commit: unroutedGenerationStatement("commit"),
  rollback: unroutedGenerationStatement("rollback"),
  classifyFailure: unroutedGenerationStatement("classifyFailure"),
};
