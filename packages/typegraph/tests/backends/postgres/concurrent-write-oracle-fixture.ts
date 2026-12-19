import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  defineGraph,
  defineNode,
  type Store,
} from "../../../src";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { createGate } from "../../concurrency-utils";

const Counter = defineNode("Counter", {
  schema: z.object({ value: z.number() }),
});

export function counterGraph(id: string) {
  return defineGraph({ id, nodes: { Counter: { type: Counter } }, edges: {} });
}

export type CounterGraph = ReturnType<typeof counterGraph>;

export function counterId(id: string) {
  return asNodeId<typeof Counter>(id);
}

export function oraclePool(connectionString: string): Pool {
  return new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
    // The fixed test budget is only a watchdog. The barriers decide the order.
    options:
      "-c statement_timeout=10000 -c idle_in_transaction_session_timeout=15000",
  });
}

export function oracleStore(
  graph: CounterGraph,
  pool: Pool,
): Store<CounterGraph> {
  return createStore(graph, createPostgresBackend(drizzle(pool)));
}

export type CounterValue = Readonly<{ value: number; version: number }>;
export type CounterState = Readonly<Record<string, CounterValue>>;
type CounterRow = Readonly<{
  id: string;
  value: number;
  meta: Readonly<{ version: number }>;
}>;

export function counterValue(node: CounterRow | undefined): CounterValue {
  if (node === undefined) throw new Error("Expected the counter to exist");
  return { value: node.value, version: node.meta.version };
}

export function counterState(rows: readonly CounterRow[]): CounterState {
  return Object.fromEntries(rows.map((row) => [row.id, counterValue(row)]));
}

export function causeCodes(error: Error): readonly string[] {
  const codes: string[] = [];
  const seen = new Set<Error>();
  for (
    let cause: unknown = error.cause;
    cause instanceof Error && !seen.has(cause);
    cause = cause.cause
  ) {
    seen.add(cause);
    if ("code" in cause && typeof cause.code === "string")
      codes.push(cause.code);
  }
  return codes;
}

export function barrier() {
  return { arrived: createGate(), resume: createGate() };
}

export function settle<Value>(
  promise: Promise<Value>,
): Promise<PromiseSettledResult<Value>> {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (error: unknown) => ({ status: "rejected", reason: error }),
  );
}

export function earlyExit(promise: Promise<unknown>): Promise<never> {
  return promise.then(() => {
    throw new Error("The transaction ended before the required statement cut");
  });
}
