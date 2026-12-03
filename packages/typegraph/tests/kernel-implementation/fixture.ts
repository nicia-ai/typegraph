/**
 * C1's own minimal transport for the kernel's self-check tests: a fake
 * backend whose members record each call and settle as the test says, and a
 * fake `GenerationStatements` that records the savepoint protocol.
 */
import {
  createKernel,
  type FailureClass,
  type GenerationStatements,
  type Kernel,
  type KernelOperation,
  type KernelOptions,
  kernelRefusalOf,
  type KernelSession,
} from "../../src/backend/kernel";
import type { TransactionBackend } from "../../src/backend/types";
import { SQLITE_CAPABILITIES } from "../../src/backend/types";

const NO_FAILURE_EFFECT: FailureClass = Object.freeze({
  abort: "none",
  effect: "none",
  engineEnded: false,
});

/** A failure the fake transport throws, carrying how the engine classified it. */
class FakeStatementFailure extends Error {
  readonly failure: FailureClass;

  constructor(failure: FailureClass) {
    super(`fake statement failure ${JSON.stringify(failure)}`);
    this.failure = failure;
  }
}

export type FakeTransport = Readonly<{
  backend: TransactionBackend;
  /** Every member invocation, in order, as `"<key>:<first argument>"`. */
  calls: string[];
  /** Every savepoint-protocol statement, in order. */
  statementsIssued: string[];
  statements: GenerationStatements;
  /** Makes the next `<key>` invocation reject with `failure`. */
  failNext: (key: "getNode" | "insertNode", failure: FailureClass) => void;
  /** Makes the next `rollbackTo` reject. */
  failNextRollback: () => void;
  /** Holds every `getNode` until `release()`. */
  holdReads: () => { release: () => void };
}>;

export function createFakeTransport(
  atomicBatch: "none" | "root" | "session" = "session",
): FakeTransport {
  const calls: string[] = [];
  const statementsIssued: string[] = [];
  const failures = new Map<string, FailureClass>();
  let rollbackFails = false;
  let held: Promise<void> | undefined;

  function member(key: "getNode" | "insertNode") {
    return async (first: unknown): Promise<unknown> => {
      calls.push(`${key}:${String(first)}`);
      if (key === "getNode" && held !== undefined) await held;
      const failure = failures.get(key);
      if (failure !== undefined) {
        failures.delete(key);
        throw new FakeStatementFailure(failure);
      }
      return { key, first };
    };
  }

  const backend = {
    capabilities: {
      ...SQLITE_CAPABILITIES,
      execution: { ...SQLITE_CAPABILITIES.execution, atomicBatch },
    },
    getNode: member("getNode"),
    insertNode: member("insertNode"),
  } as unknown as TransactionBackend;

  const statements: GenerationStatements = {
    savepoint: (name) => {
      statementsIssued.push(`SAVEPOINT ${name}`);
      return Promise.resolve();
    },
    release: (name) => {
      statementsIssued.push(`RELEASE ${name}`);
      return Promise.resolve();
    },
    rollbackTo: (name) => {
      statementsIssued.push(`ROLLBACK TO ${name}`);
      if (rollbackFails) {
        rollbackFails = false;
        return Promise.reject(new Error("fake ROLLBACK TO failure"));
      }
      return Promise.resolve();
    },
    commit: () => {
      statementsIssued.push("COMMIT");
      return Promise.resolve();
    },
    rollback: () => {
      statementsIssued.push("ROLLBACK");
      return Promise.resolve();
    },
    classifyFailure: (error) =>
      error instanceof FakeStatementFailure ? error.failure : NO_FAILURE_EFFECT,
  };

  return {
    backend,
    calls,
    statementsIssued,
    statements,
    failNext: (key, failure) => {
      failures.set(key, failure);
    },
    failNextRollback: () => {
      rollbackFails = true;
    },
    holdReads: () => {
      const gate: { open?: () => void } = {};
      held = new Promise<void>((resolve) => {
        gate.open = resolve;
      });
      return {
        release: () => {
          held = undefined;
          gate.open?.();
        },
      };
    },
  };
}

/** `dispatch` as the fake transport's two members take it: one labelled argument. */
export type FakeDispatch = (
  operation: KernelOperation,
  key: "getNode" | "insertNode",
  label: string,
) => unknown;

export function fakeDispatch(kernel: Kernel): FakeDispatch {
  return kernel.dispatch;
}

export const NO_CHARGE = Object.freeze({
  effect: () => {
    // The self-check tests read effect marks, not receipts.
  },
});

/** A kernel and one `"begin"` generation over a fresh fake transport. */
export function openFixture(
  atomicBatch: "none" | "root" | "session" = "session",
  options?: KernelOptions,
): Readonly<{
  kernel: Kernel;
  transport: FakeTransport;
  session: KernelSession;
  start: () => KernelOperation;
}> {
  const kernel = createKernel(options);
  const transport = createFakeTransport(atomicBatch);
  const session = kernel.openGeneration(
    transport.backend,
    "transaction",
    "typegraph",
    "begin",
    transport.statements,
  );
  return {
    kernel,
    transport,
    session,
    start: () => kernel.startCall(session, NO_CHARGE, "write"),
  };
}

/** The operation a successful `rollbackUnit` returned; a failed one fails the test. */
export function recoveredOperation(
  outcome: Awaited<ReturnType<Kernel["rollbackUnit"]>>,
): KernelOperation {
  if (outcome.result !== "ok") {
    throw new Error("rollbackUnit reported a failed recovery");
  }
  return outcome.operation;
}

/** The refusal code `run` threw, or a description of what it threw instead. */
export function refusalCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return describeThrown(error);
  }
  return undefined;
}

/** The refusal code `run` rejected with, or a description of what it rejected with instead. */
export async function asyncRefusalCode(
  run: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await run();
  } catch (error) {
    return describeThrown(error);
  }
  return undefined;
}

function describeThrown(error: unknown): string {
  return kernelRefusalOf(error)?.code ?? `not a refusal: ${String(error)}`;
}
