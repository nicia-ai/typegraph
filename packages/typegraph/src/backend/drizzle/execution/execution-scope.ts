/**
 * The one decision of which execution an execution adapter is built on, from
 * the scope its factory is given. Only this module chooses: an adapter over a
 * database dispatches on the root execution, and an adapter over a
 * transaction handle must name the transaction it dispatches for, so no
 * adapter runs a transaction handle's statements as the root execution.
 */
import { CompilerInvariantError } from "../../../errors";
import type { NativeHandle } from "../../native-transaction-handle";
import {
  adoptCallerTransaction,
  type Execution,
  mintTransactionExecution,
  requireTransactionExecution,
  ROOT_EXECUTION,
} from "./transaction-execution";

/**
 * The transaction an adapter over a transaction handle dispatches for:
 *
 * - `caller-transaction`: the caller's own transaction `handle` names,
 *   adopted (`adoptCallerTransaction`);
 * - `transaction-backend`: the execution kept on the transaction backend
 *   `backend` (its trusted import's private adapter);
 * - `opening-transaction`: the transaction backend being built over the
 *   handle, which binds it (`bindTransactionAdapter`,
 *   `bindTransactionSession`); until then every dispatch is refused.
 */
export type AdapterScope =
  | Readonly<{ kind: "caller-transaction"; handle: NativeHandle }>
  | Readonly<{ kind: "transaction-backend"; backend: object }>
  | Readonly<{ kind: "opening-transaction" }>;

/**
 * The execution an adapter built with `scope` dispatches on. Without a scope
 * it is the root execution, and `transactionHandle` (the adapter's handle is
 * a Drizzle transaction object) is refused.
 */
export function executionForScope(
  scope: AdapterScope | undefined,
  transactionHandle: boolean,
): Execution {
  if (scope === undefined) {
    if (transactionHandle) {
      throw new CompilerInvariantError(
        "An execution adapter over a transaction handle was built without the transaction it dispatches for.",
      );
    }
    return ROOT_EXECUTION;
  }
  switch (scope.kind) {
    case "caller-transaction": {
      return adoptCallerTransaction(scope.handle);
    }
    case "transaction-backend": {
      return requireTransactionExecution(scope.backend);
    }
    case "opening-transaction": {
      return mintTransactionExecution(undefined, undefined, undefined);
    }
  }
}
