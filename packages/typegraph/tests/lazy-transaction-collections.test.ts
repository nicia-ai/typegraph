import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type * as BackendTypes from "../src/backend/types";

const projectionBuilds = vi.hoisted(() => vi.fn());
vi.mock("../src/backend/types", async (importOriginal) => {
  const original = await importOriginal<typeof BackendTypes>();
  return {
    ...original,
    createTransactionReadBackend(
      ...args: Parameters<typeof original.createTransactionReadBackend>
    ) {
      projectionBuilds();
      return original.createTransactionReadBackend(...args);
    },
  };
});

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

it.each([false, true])(
  "leaves the explicit read projection unbuilt until requested (history=%s)",
  async (history) => {
    const Item = defineNode("Item", {
      schema: z.object({ value: z.number() }),
    });
    const graph = defineGraph({
      id: "lazy_owned_reads",
      nodes: { Item: { type: Item } },
      edges: {},
    });
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history,
      });
      projectionBuilds.mockClear();
      const late = await store.transaction(async (tx) => {
        await tx.nodes.Item.create({ value: 1 }, { id: "written" });
        return () => tx.backend;
      });
      expect(projectionBuilds).not.toHaveBeenCalled();
      await store.transactionWithReceipt(async (tx) => {
        const { measure } = Object.freeze(tx);
        await measure(async (scoped) => {
          expect(projectionBuilds).not.toHaveBeenCalled();
          const view = scoped.backend;
          expect(view).toBe(tx.backend);
          expect(Object.isFrozen(view)).toBe(true);
          expect(projectionBuilds).toHaveBeenCalledTimes(1);
          const { getNode } = view;
          expect(await getNode(graph.id, "Item", "written")).toMatchObject({
            id: "written",
          });
        });
        const old = late();
        expect(old).not.toBe(tx.backend);
        expect(old).toBe(late());
        await expect(
          old.getNode(graph.id, "Item", "written"),
        ).rejects.toMatchObject({ code: "TRANSACTION_CLOSED" });
      });
      expect(projectionBuilds).toHaveBeenCalledTimes(2);
    } finally {
      await backend.close();
    }
  },
);

it.each([false, true])(
  "snapshots custom optional read members before the Store callback (history=%s)",
  async (history) => {
    const Item = defineNode("Item", {
      schema: z.object({ value: z.number() }),
    });
    const graph = defineGraph({
      id: "eager_custom_reads",
      nodes: { Item: { type: Item } },
      edges: {},
    });
    const { backend } = createLocalSqliteBackend();
    const observeGetEdges = vi.fn();

    function observe(target: BackendTypes.TransactionBackend) {
      return deriveBackend(target, {
        get getEdges() {
          observeGetEdges();
          const getEdges = target.getEdges;
          if (getEdges === undefined) throw new Error("Expected getEdges");
          return getEdges;
        },
      });
    }

    const custom = deriveBackend(backend, {
      transaction(callback, options) {
        return backend.transaction(
          (target) => callback(observe(target)),
          options,
        );
      },
      transactionWithNative(callback, options) {
        return backend.transactionWithNative(
          (target, native) => callback(observe(target), native),
          options,
        );
      },
    });
    try {
      const [store] = await createAdapterStoreWithSchema(graph, custom, {
        history,
      });
      observeGetEdges.mockClear();
      await store.transaction(async (tx) => {
        expect(observeGetEdges).toHaveBeenCalledTimes(1);
        const { getEdges } = tx.backend;
        expect(observeGetEdges).toHaveBeenCalledTimes(1);
        expect(await getEdges?.(graph.id, [])).toEqual([]);
      });
    } finally {
      await backend.close();
    }
  },
);
