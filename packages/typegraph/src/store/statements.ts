/**
 * Store-bound entries to the dispatch facade (`src/backend/statements.ts`):
 * the operation a root Store call, one with no transaction in scope, sends
 * its statements through. `withRootWrite` is for a call whose body
 * dispatches a write; `withRootRead` for every other.
 */
import type { Operation } from "../backend/statements";
import type { GraphBackend } from "../backend/types";
import type { GraphDef } from "../core/define-graph";
import { CompilerInvariantError } from "../errors";
import { STORE_KERNEL } from "./kernel-binding";
import {
  isRootBackend,
  type OperationEntry,
  rootStatementOperation,
} from "./operation-scope";
import {
  type STORE_RUNTIME,
  storeBackend,
  type StoreRuntimeHandle,
} from "./runtime-port";

/** A Store, as its root entries read it. */
export type StoreRoot<G extends GraphDef = GraphDef> = Readonly<{
  [STORE_RUNTIME]?: StoreRuntimeHandle<G>;
}>;

const ROOT_CALL_CHARGE = Object.freeze({
  effect: () => {
    // Root calls have no Store-side effect counter; the kernel owns the mark.
  },
});

/** Runs `fn` as one root read of `store`. */
export function withRootRead<T, G extends GraphDef>(
  store: StoreRoot<G>,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return withRootCall(storeBackend(store), "read", fn);
}

/** Runs `fn` as one root write of `store`. */
export function withRootWrite<T, G extends GraphDef>(
  store: StoreRoot<G>,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return withRootCall(storeBackend(store), "write", fn);
}

/** Runs `fn` as one read of a backend without a Store owner. */
export function withBackendRead<T>(
  backend: GraphBackend | Operation,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return isRootBackend(backend, "bare") ?
      withRootCall(backend, "read", fn)
    : fn(backend);
}

/** Runs `fn` as one write of a backend without a Store owner. */
export function withBackendWrite<T>(
  backend: GraphBackend | Operation,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return isRootBackend(backend, "bare") ?
      withRootCall(backend, "write", fn)
    : fn(backend);
}

async function withRootCall<T>(
  backend: GraphBackend,
  kind: "read" | "write",
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  const call = STORE_KERNEL.startCall(
    STORE_KERNEL.rootSession(backend),
    ROOT_CALL_CHARGE,
    kind,
  );
  const since = STORE_KERNEL.effectMark(call);
  const operation = rootStatementOperation(backend, call);
  let result: T;
  try {
    result = await fn(operation);
  } catch (error) {
    try {
      STORE_KERNEL.endCallSettled(
        call,
        "threw",
        STORE_KERNEL.effectMark(call) > since ? "yes" : "no",
      );
    } catch (settlementError) {
      try {
        if (error instanceof Error && error.cause === undefined) {
          error.cause = settlementError;
        }
      } catch {
        // A throwing getter or frozen error cannot replace the original failure.
      }
    }
    throw error;
  }
  STORE_KERNEL.endCallSettled(
    call,
    "returned",
    STORE_KERNEL.effectMark(call) > since ? "yes" : "no",
  );
  return result;
}

/**
 * Runs `fn` with the operation `entry`'s call already runs under: a session
 * operation as it is; a root backend as that root call's operation, the same
 * mint `withRootWrite` uses. C6 replaces the root arm with a kernel root call.
 */
export function withEntryOperation<T>(
  entry: OperationEntry,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return isRootBackend(entry, "bare") ?
      withRootCall(entry, "write", fn)
    : fn(entryOperation(entry));
}

/** Returns the operation already held by a session, or enters this root call. */
export function entryOperation(entry: OperationEntry): Operation {
  if (isRootBackend(entry, "bare")) {
    throw new CompilerInvariantError(
      "Enter a root call through withEntryOperation / withRoot* / withBackend*.",
    );
  }
  return entry;
}
