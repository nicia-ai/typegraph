import type { GraphDef } from "../core/define-graph";
import { createSqlSchema, type SqlSchema } from "../query/compiler/schema";
import type { StoreState } from "./store-state";

export function graphId<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
): string {
  return state.graph.id;
}

export function sqlSchema<G extends GraphDef, TNativeTransaction>(
  state: StoreState<G, TNativeTransaction>,
): SqlSchema {
  return state.schema ?? createSqlSchema(state.backend.tableNames);
}
