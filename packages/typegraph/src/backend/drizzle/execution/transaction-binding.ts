/**
 * The transaction gate's entry points into the execution module: it binds a
 * transaction backend's execution to the native transaction its session
 * opened, and reads the liveness-probe capability that execution carries.
 * Both take the backend, never an execution, and send no SQL. Kept apart
 * from `index.ts` so the gate, a portable module, never reaches Drizzle.
 */
import type { NativeTransactionState } from "../../../store/native-transaction-state";
import {
  bindTransactionExecution,
  executionProbe,
  transactionExecutionOf,
} from "./transaction-execution";

/**
 * Binds the transaction execution kept on `backend`, when it has one, to
 * `native`, the transaction the Store gate opened its session on.
 */
export function bindBackendExecution(
  backend: object,
  native: NativeTransactionState,
): void {
  const execution = transactionExecutionOf(backend);
  if (execution !== undefined) bindTransactionExecution(execution, native);
}

/**
 * The liveness probe's view of the transaction execution kept on `backend`
 * when it admits on `native` and has a probe capability (see
 * `executionProbe`); `undefined` otherwise, and the probe then fails closed.
 */
export function backendExecutionProbe(
  backend: object,
  native: NativeTransactionState,
): ReturnType<typeof executionProbe> {
  return executionProbe(transactionExecutionOf(backend), native);
}
