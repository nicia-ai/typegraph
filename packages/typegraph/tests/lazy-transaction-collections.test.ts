import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";

it.each(["empty", "node", "edge"] as const)(
  "builds only the requested collection operations in a bundled adoption (%s)",
  async (family) => {
    const Item = defineNode("Item", {
      schema: z.object({ value: z.number() }),
    });
    const links = defineEdge("links");
    const graph = defineGraph({
      id: "lazy_transaction_collections",
      nodes: { Item: { type: Item } },
      edges: { links: { type: links, from: [Item], to: [Item] } },
    });
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const node = await store.nodes.Item.create({ value: 0 }, { id: "seed" });
      const ref = { kind: "Item", id: node.id } as const;

      // Each collection operation builder reads the graph's default once.
      const temporalMode = graph.defaults.temporalMode;
      const readTemporalMode = vi.fn(() => temporalMode);
      Object.defineProperty(graph.defaults, "temporalMode", {
        get: readTemporalMode,
      });

      await backend.transactionWithNative(async (_target, native) => {
        await store.withRecordedTransaction(native, async (tx) => {
          expect(readTemporalMode).not.toHaveBeenCalled();
          const collection = () =>
            family === "node" ? tx.nodes.Item
            : family === "edge" ? tx.edges.links
            : undefined;
          const first = collection();
          const expected = family === "empty" ? 0 : 1;
          expect(readTemporalMode).toHaveBeenCalledTimes(expected);
          expect(collection()).toBe(first);
          if (family === "node")
            await tx.nodes.Item.create({ value: 1 }, { id: "other" });
          if (family === "edge") await tx.edges.links.create(ref, ref, {});
          expect(readTemporalMode).toHaveBeenCalledTimes(expected);
        });
      });
      expect(readTemporalMode).toHaveBeenCalledTimes(
        family === "empty" ? 0 : 1,
      );
    } finally {
      await backend.close();
    }
  },
);

it("retains the lazy read and SQL accessors when measuring through a frozen adoption", async () => {
  const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
  const graph = defineGraph({
    id: "frozen_adoption",
    nodes: { Item: { type: Item } },
    edges: {},
  });
  const { backend } = createLocalSqliteBackend();
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    await backend.transactionWithNative(async (_target, native) => {
      await store.withRecordedTransaction(native, async (tx) => {
        const { measure } = Object.freeze(tx);
        const projection = Object.getOwnPropertyDescriptor(tx, "backend");
        expect(projection).toHaveProperty("get", expect.any(Function));
        const result = await measure(async (scope) => {
          expect(Object.getOwnPropertyDescriptor(scope, "backend")).toEqual(
            projection,
          );
          expect(scope.backend).toBe(tx.backend);
          expect(() => {
            Reflect.get(scope, "sql");
          }).toThrow(
            expect.objectContaining({
              details: expect.objectContaining({
                code: "RECORDED_CAPTURE_RAW_SQL_DISABLED",
              }) as unknown,
            }),
          );
          return scope.nodes.Item.create({ value: 1 }, { id: "created" });
        });
        expect(result.receipt.writes.nodes).toEqual({ Item: 1 });
      });
    });
  } finally {
    await backend.close();
  }
});
