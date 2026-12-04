/**
 * Heap probe for `tests/lazy-backend-heap.test.ts`. Run with
 * `node --expose-gc --import tsx`; prints one JSON line.
 *
 * Writes through one Store on an in-memory SQLite backend, samples the heap
 * after a full collection every {@link SAMPLE_EVERY} operations, and reports
 * whether two per-transaction backend objects of a second backend, the first
 * and the hundredth it built, were collected.
 */
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../src";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import type { GraphBackend } from "../../src/backend/types";

const WARM_UP_WRITES = 2000;
const SINGLE_WRITES = 20_000;
const TRANSACTION_WRITES = 5000;
const SAMPLE_EVERY = 1000;
const EXTRA_TRANSACTIONS = 200;
const WATCHED_TRANSACTIONS = [0, 99] as const;

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "lazy_backend_heap",
  nodes: { Item: { type: Item } },
  edges: {},
});

function collect(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc === undefined) throw new Error("run with --expose-gc");
  gc();
}

async function collectedHeap(): Promise<number> {
  // A WeakRef target stays alive until the job that read it ends.
  await delay(0);
  collect();
  return process.memoryUsage().heapUsed;
}

/** Weak references to the watched transaction backends `backend` builds. */
async function watchTransactionBackends(
  backend: GraphBackend,
): Promise<WeakRef<object>[]> {
  const watched: WeakRef<object>[] = [];
  for (let index = 0; index < EXTRA_TRANSACTIONS; index += 1) {
    await backend.transaction(async (txBackend) => {
      if ((WATCHED_TRANSACTIONS as readonly number[]).includes(index)) {
        watched.push(new WeakRef(txBackend));
      }
      await txBackend.getNode(graph.id, "Item", `missing-${index}`);
    });
  }
  return watched;
}

const { backend } = createLocalSqliteBackend();
// Stays open until the report is printed: a closed, unreachable backend would
// take every context its transaction factory retained with it.
const { backend: watchedBackend } = createLocalSqliteBackend();
const store = createStore(graph, backend);
try {
  // Both measured shapes warm up, so neither phase starts by growing caches.
  for (let index = 0; index < WARM_UP_WRITES; index += 1) {
    await (index % 2 === 0 ?
      store.nodes.Item.create({ name: `warm-${index}` })
    : store.transaction((tx) =>
        tx.nodes.Item.create({ name: `warm-${index}` }),
      ));
  }

  const samples: { operations: number; heapUsed: number }[] = [];
  let operations = 0;
  async function counted(write: () => Promise<unknown>): Promise<void> {
    await write();
    operations += 1;
    if (operations % SAMPLE_EVERY === 0) {
      samples.push({ operations, heapUsed: await collectedHeap() });
    }
  }
  for (let index = 0; index < SINGLE_WRITES; index += 1) {
    await counted(() => store.nodes.Item.create({ name: `single-${index}` }));
  }
  for (let index = 0; index < TRANSACTION_WRITES; index += 1) {
    await counted(() =>
      store.transaction((tx) => tx.nodes.Item.create({ name: `tx-${index}` })),
    );
  }

  // A fresh backend, so the first watched object is the one its transaction
  // factory builds eagerly to record the key map.
  const watched = await watchTransactionBackends(watchedBackend);
  await collectedHeap();
  await collectedHeap();

  console.log(
    JSON.stringify({
      samples,
      collected: watched.map((reference) => reference.deref() === undefined),
    }),
  );
} finally {
  await watchedBackend.close();
  await backend.close();
}
