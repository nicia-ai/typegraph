/**
 * Store-bound entries to the dispatch facade (`src/backend/statements.ts`):
 * the operation a root Store call, one with no transaction in scope, sends
 * its statements through. `withRootWrite` is for a call whose body
 * dispatches a write; `withRootRead` for every other.
 */
import type { Operation } from "../backend/statements";
import type { GraphDef } from "../core/define-graph";
import { rootStatementOperation } from "./operation-scope";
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
