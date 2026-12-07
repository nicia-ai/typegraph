import type { KernelOperation } from "../../../src/backend/kernel/api";
import type { StatementSource } from "../../../src/backend/statements";
import type * as KernelBinding from "../../../src/store/kernel-binding";
import type * as OperationScope from "../../../src/store/operation-scope";

export type KernelDispatchRecord = Readonly<{
  operation: KernelOperation;
  call: KernelOperation["scope"]["call"];
  generation: KernelOperation["scope"]["generation"];
  key: string;
  args: readonly unknown[];
}>;

export type KernelStepRecord = Readonly<{
  source: StatementSource;
  operation: KernelOperation;
}>;

export type KernelResolutionRecord = Readonly<{
  source: StatementSource;
  operation: KernelOperation;
}>;

/** A dispatch belongs to this entered source's session and direct or step call. */
export function dispatchBelongsToSource(
  dispatch: KernelDispatchRecord,
  source: object,
  generation: KernelDispatchRecord["generation"] | undefined,
  resolutions: readonly KernelResolutionRecord[],
  steps: readonly KernelStepRecord[],
): boolean {
  if (generation === undefined || generation !== dispatch.generation)
    return false;
  function matches(record: KernelResolutionRecord | KernelStepRecord): boolean {
    return (
      record.source === source &&
      record.operation.scope.call === dispatch.call &&
      record.operation.scope.generation === dispatch.generation
    );
  }
  return (
    resolutions.some((record) => matches(record)) ||
    steps.some((record) => matches(record))
  );
}

const observers = new Set<(record: KernelDispatchRecord) => void>();
const stepObservers = new Set<(record: KernelStepRecord) => void>();
const resolutionObservers = new Set<(record: KernelResolutionRecord) => void>();
let forwardingKernelDispatch = 0;
const activeDispatches: KernelDispatchRecord[] = [];

export function isKernelDispatchInProgress(): boolean {
  return forwardingKernelDispatch > 0;
}

export function activeKernelDispatch(): KernelDispatchRecord | undefined {
  return activeDispatches.at(-1);
}

export function observeKernelDispatches(
  observer: (record: KernelDispatchRecord) => void,
): () => void {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}

export function clearKernelDispatchObservers(): void {
  observers.clear();
}

export function observeKernelSteps(
  observer: (record: KernelStepRecord) => void,
): () => void {
  stepObservers.add(observer);
  return () => {
    stepObservers.delete(observer);
  };
}

export function clearKernelStepObservers(): void {
  stepObservers.clear();
}

export function observeKernelResolutions(
  observer: (record: KernelResolutionRecord) => void,
): () => void {
  resolutionObservers.add(observer);
  return () => {
    resolutionObservers.delete(observer);
  };
}

export function clearKernelResolutionObservers(): void {
  resolutionObservers.clear();
}

/** A forwarding test module that names the source of each fresh kernel step. */
export function forwardingOperationScope(
  actual: typeof OperationScope,
): Readonly<Record<string, unknown>> {
  function withKernelStep<T>(
    source: StatementSource,
    step: (
      stepSource: StatementSource,
      operation: KernelOperation | undefined,
    ) => T,
  ): T {
    return actual.withKernelStep(source, (stepSource, operation) => {
      if (operation !== undefined && stepSource !== source) {
        for (const observer of stepObservers) observer({ source, operation });
      }
      return step(stepSource, operation);
    });
  }
  function kernelOperationOf(
    source: StatementSource,
  ): KernelOperation | undefined {
    const operation = actual.kernelOperationOf(source);
    if (operation !== undefined) {
      for (const observer of resolutionObservers)
        observer({ source, operation });
    }
    return operation;
  }
  return { ...actual, withKernelStep, kernelOperationOf };
}

/** The forwarding module used only by isolated routing test entries. */
export function forwardingKernelBinding(actual: typeof KernelBinding) {
  return {
    ...actual,
    STORE_KERNEL: {
      ...actual.STORE_KERNEL,
      dispatch: (...callArguments: unknown[]): unknown => {
        const [candidate, member, ...args] = callArguments;
        const record =
          (
            actual.STORE_KERNEL.isKernelOperation(candidate) &&
            typeof member === "string"
          ) ?
            {
              operation: candidate,
              call: candidate.scope.call,
              generation: candidate.scope.generation,
              key: member,
              args,
            }
          : undefined;
        if (record !== undefined) {
          for (const observer of observers) observer(record);
        }
        forwardingKernelDispatch += 1;
        if (record !== undefined) activeDispatches.push(record);
        try {
          return Reflect.apply(
            actual.STORE_KERNEL.dispatch,
            actual.STORE_KERNEL,
            callArguments,
          );
        } finally {
          if (record !== undefined) activeDispatches.pop();
          forwardingKernelDispatch -= 1;
        }
      },
    },
  };
}
