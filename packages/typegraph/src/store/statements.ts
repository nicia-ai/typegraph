/**
 * Store-bound entries to the dispatch facade (`src/backend/statements.ts`):
 * the operation a root Store call, one with no transaction in scope, sends
 * its statements through. `withRootWrite` is for a call whose body
 * dispatches a write; `withRootRead` for every other.
 */
import type { Operation } from "../backend/statements";
import type { GraphBackend } from "../backend/types";
import type { GraphDef } from "../core/define-graph";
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

/** Runs `fn` as one root read of `store`. */
export function withRootRead<T, G extends GraphDef>(
  store: StoreRoot<G>,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return fn(rootStatementOperation(storeBackend(store)));
}

/** Runs `fn` as one root write of `store`. */
export function withRootWrite<T, G extends GraphDef>(
  store: StoreRoot<G>,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return fn(rootStatementOperation(storeBackend(store)));
}

/** Runs `fn` as one read of a backend without a Store owner. */
export function withBackendRead<T>(
  backend: GraphBackend,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return fn(rootStatementOperation(backend));
}

/** Runs `fn` as one write of a backend without a Store owner. */
export function withBackendWrite<T>(
  backend: GraphBackend,
  fn: (operation: Operation) => Promise<T>,
): Promise<T> {
  return fn(rootStatementOperation(backend));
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
  return fn(entryOperation(entry));
}

/** Returns the operation already held by a session, or enters this root call. */
export function entryOperation(entry: OperationEntry): Operation {
  return isRootBackend(entry) ? rootStatementOperation(entry) : entry;
}
