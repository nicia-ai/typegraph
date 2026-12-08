/**
 * `createKernel`: one kernel over a snapshot of its predicate table (N13).
 * Production has one kernel; tests build their own with injected predicates.
 */
import type {
  Dispatch,
  DispatchKey,
  Kernel,
  KernelOperation,
  KernelOptions,
  KernelStatementCallable,
  PlainDispatchKey,
} from "./api";
import {
  effectMark,
  endCall,
  endCallSettled,
  failStep,
  runQuery,
  startCall,
} from "./calls";
import {
  dispatchOperation,
  operationHasStatement,
  operationStatementMember,
} from "./dispatch";
import { checkEvidence, mintEvidence, presentFenceEvidence } from "./evidence";
import {
  commit,
  engineEnded,
  openGeneration,
  reject,
  rootSession,
  settle,
  view,
} from "./generation";
import {
  installSessionCaptureOverrides,
  installSessionOverrides,
  unoverlaid,
  withOverrides,
} from "./overrides";
import { DEFAULT_KERNEL_PREDICATES } from "./predicates";
import { type KernelState, OperationRecord } from "./records";
import { narrowSessionBackend, sessionSurface } from "./surface";
import { openUnit, releaseUnit, rollbackUnit } from "./units";

export function createKernel(options?: KernelOptions): Kernel {
  const kernel: KernelState = {
    predicates: Object.freeze({
      ...(options?.predicates ?? DEFAULT_KERNEL_PREDICATES),
    }),
    rootSessions: new WeakMap(),
  };
  const api: Kernel = Object.freeze({
    openGeneration: (backend, owner, kind, statements) =>
      openGeneration(kernel, backend, owner, kind, statements),
    rootSession: (backend) => rootSession(kernel, backend),
    startCall: (session, charge, kind) =>
      startCall(kernel, session, charge, kind),
    endCall: (operation, result, net) => {
      endCall(kernel, operation, result, net);
    },
    endCallSettled: (operation, settled, net) => {
      endCallSettled(kernel, operation, settled, net);
    },
    dispatch: ((
      operation: KernelOperation,
      key: DispatchKey,
      ...args: unknown[]
    ) => dispatchOperation(kernel, operation, key, args)) as Dispatch,
    statementMember: <K extends PlainDispatchKey>(
      operation: KernelOperation,
      key: K,
    ): KernelStatementCallable<K> | undefined =>
      operationStatementMember(kernel, operation, key, api.dispatch),
    hasStatement: (operation, key) =>
      operationHasStatement(kernel, operation, key),
    withOverrides: (operation, table, attestation) =>
      withOverrides(kernel, operation, table, attestation) as typeof operation,
    installSessionOverrides: (session, table, attestation) => {
      installSessionOverrides(kernel, session, table, attestation);
    },
    installSessionCaptureOverrides: (session, table) => {
      installSessionCaptureOverrides(kernel, session, table);
    },
    narrowSessionBackend: (session, projection) => {
      narrowSessionBackend(kernel, session, projection);
    },
    sessionSurface: (session) => sessionSurface(kernel, session),
    isKernelOperation: (value): value is KernelOperation =>
      OperationRecord.isOwnedBy(value, kernel),
    unoverlaid: (operation) =>
      unoverlaid(kernel, operation) as typeof operation,
    openUnit: async (operation, name) =>
      (await openUnit(kernel, operation, name)) as typeof operation,
    releaseUnit: (child) => releaseUnit(kernel, child),
    rollbackUnit: async (child) => {
      const outcome = await rollbackUnit(kernel, child);
      return outcome.result === "ok" ?
          { result: "ok", operation: outcome.operation as typeof child }
        : outcome;
    },
    effectMark: (operation) => effectMark(kernel, operation),
    failStep: (operation, since) => failStep(kernel, operation, since),
    runQuery: (session, charge, run) => runQuery(kernel, session, charge, run),
    // Records at once; a misuse rejects rather than throwing synchronously.
    settle: (session, how) =>
      new Promise<void>((resolve) => {
        settle(kernel, session, how);
        resolve();
      }),
    commit: (session) => commit(kernel, session),
    reject: (session) => reject(kernel, session),
    engineEnded: (session, how) => {
      engineEnded(kernel, session, how);
    },
    mintEvidence: (operation, graphId, kind, acquisition) =>
      mintEvidence(kernel, operation, graphId, kind, acquisition),
    checkEvidence: (operation, evidence, graphId) =>
      checkEvidence(kernel, operation, evidence, graphId),
    presentFenceEvidence: (operation, evidence, graphId, question) =>
      presentFenceEvidence(kernel, operation, evidence, graphId, question),
    view: (session) => view(kernel, session),
  } satisfies Kernel);
  return api;
}
