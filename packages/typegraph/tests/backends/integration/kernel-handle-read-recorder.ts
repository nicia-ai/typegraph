import { deriveTransactionSessionBackendByMember } from "../../../src/backend/derive-backend";
import { GRAPH_BACKEND_PROJECTION_KEYS } from "../../../src/backend/graph-backend-keys";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../../../src/backend/member-classes";
import { dispatchesNoStatement } from "../../../src/backend/statement-class";
import type * as TransactionGateway from "../../../src/backend/transaction-gateway";
import type { TransactionBackend } from "../../../src/backend/types";
import type * as OperationScope from "../../../src/store/operation-scope";

export type HandleStatementRead = Readonly<{
  member: string;
  frame: string;
  acquisition: string;
  route: "kernel" | "direct";
}>;

const NON_STATEMENT_KEYS: ReadonlySet<string> = new Set([
  ...GRAPH_BACKEND_MEMBER_CLASSES.identity,
  ...GRAPH_BACKEND_MEMBER_CLASSES.lifecycle,
]);
const STATEMENT_KEYS: ReadonlySet<string> = new Set(
  GRAPH_BACKEND_PROJECTION_KEYS.filter(
    (key) => !NON_STATEMENT_KEYS.has(key) && !dispatchesNoStatement(key),
  ),
);
const observers = new Set<(read: HandleStatementRead) => void>();
const acquisitionSlots = new WeakMap<object, { frame: string }>();
const originalGetters = new Map<object, Map<string, PropertyDescriptor>>();

function relativeSourceFrame(frame: string): string {
  const packageMarker = "/packages/typegraph/";
  const source = frame.indexOf(packageMarker);
  if (source === -1) return frame;
  const open = frame.lastIndexOf("(", source);
  const prefix = open === -1 ? "at " : frame.slice(0, open + 1);
  const relative = frame.slice(source + packageMarker.length);
  return `${prefix}${relative}`.replace(/:(\d+):\d+(\))?$/, ":$1$2");
}

function acquisitionFrame(): string {
  const previousStackTraceLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const frames =
    new Error("Handle acquisition").stack
      ?.split("\n")
      .map((line) => line.trim()) ?? [];
  Error.stackTraceLimit = previousStackTraceLimit;
  const getter = frames.findIndex((line) =>
    /at get (backend|control)\b/.test(line),
  );
  const frame =
    frames
      .slice(getter + 1)
      .find(
        (line) =>
          line.includes("/src/") &&
          !/at (?:Proxy\.)?operationEntry(Backend|Control)\b/.test(line),
      ) ?? "<no acquisition frame>";
  return relativeSourceFrame(frame);
}

function observeOperationGetters(operation: object): void {
  const prototype: unknown = Object.getPrototypeOf(operation);
  if (
    typeof prototype !== "object" ||
    prototype === null ||
    originalGetters.has(prototype)
  )
    return;
  const descriptors = new Map<string, PropertyDescriptor>();
  for (const name of ["backend", "control"]) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (descriptor?.get === undefined) continue;
    descriptors.set(name, descriptor);
    Object.defineProperty(prototype, name, {
      ...descriptor,
      get(this: object): unknown {
        const binding: unknown = descriptor.get?.call(this);
        if (typeof binding === "object" && binding !== null) {
          const slot = acquisitionSlots.get(binding);
          if (slot !== undefined && observers.size > 0)
            slot.frame = acquisitionFrame();
        }
        return binding;
      },
    });
  }
  if (descriptors.size > 0) originalGetters.set(prototype, descriptors);
}

export function restoreHandleAcquisitionGetters(): void {
  for (const [prototype, descriptors] of originalGetters)
    for (const [name, descriptor] of descriptors)
      Object.defineProperty(prototype, name, descriptor);
  originalGetters.clear();
}

function readProvenance(): Pick<HandleStatementRead, "frame" | "route"> {
  const previousStackTraceLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const frames =
    new Error("Statement member read").stack
      ?.split("\n")
      .map((line) => line.trim()) ?? [];
  Error.stackTraceLimit = previousStackTraceLimit;
  return {
    route:
      frames.some((line) => line.includes("/src/backend/kernel/")) ? "kernel"
      : "direct",
    frame:
      frames.find(
        (line) =>
          line.includes("/src/") &&
          !line.includes("/src/backend/derive-backend.ts:") &&
          !line.includes("/src/backend/statement-members.ts:") &&
          !line.includes("/src/backend/transaction-gateway.ts:"),
      ) ?? "<no source frame>",
  };
}

export function observeHandleStatementReads(
  observer: (read: HandleStatementRead) => void,
): () => void {
  observers.add(observer);
  return () => {
    observers.delete(observer);
  };
}

export function clearHandleStatementReadObservers(): void {
  observers.clear();
}

/** A test-only derivation that preserves the call layer and records its reads. */
export function forwardingTransactionGateway(
  actual: typeof TransactionGateway,
): Readonly<Record<string, unknown>> {
  function bindGatewayCharge<T extends TransactionBackend>(
    gateway: T,
    charge: Parameters<typeof actual.bindGatewayCharge>[1],
    beforeDispatch?: Parameters<typeof actual.bindGatewayCharge>[2],
  ): T {
    const binding = actual.bindGatewayCharge(gateway, charge, beforeDispatch);
    const slot = { frame: acquisitionFrame() };
    const recording = deriveTransactionSessionBackendByMember(
      binding,
      (key, value) => {
        if (
          observers.size > 0 &&
          typeof key === "string" &&
          STATEMENT_KEYS.has(key) &&
          typeof value === "function"
        ) {
          const read = {
            member: key,
            acquisition: slot.frame,
            ...readProvenance(),
          };
          for (const observer of observers) observer(read);
        }
        return value;
      },
      binding,
    );
    acquisitionSlots.set(recording, slot);
    return recording;
  }
  return { ...actual, bindGatewayCharge };
}

export function forwardingOperationScopeForAcquisitions(
  actual: typeof OperationScope,
): Readonly<Record<string, unknown>> {
  return {
    ...actual,
    enterOperation: (...args: Parameters<typeof actual.enterOperation>) => {
      const operation = actual.enterOperation(...args);
      observeOperationGetters(operation);
      return operation;
    },
    enterTransactionOperation: (
      transaction: Parameters<typeof actual.enterTransactionOperation>[0],
    ) => {
      const operation = actual.enterTransactionOperation(transaction);
      observeOperationGetters(operation);
      return operation;
    },
  };
}

export function allowedHandleStatementRead(
  read: HandleStatementRead,
): "flushTarget" | "auditConstraintFences" | undefined {
  if (
    read.acquisition.includes("createRecordedTransactionScope") &&
    read.acquisition.includes("src/store/recorded-capture.ts:1406")
  )
    return "flushTarget";
  if (read.frame.includes("/src/store/claims/verify.ts:"))
    return "auditConstraintFences";
  return undefined;
}
