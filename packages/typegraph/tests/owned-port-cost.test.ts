import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type * as EdgeOperations from "../src/store/edge-operation-port";
import type * as NodeOperations from "../src/store/node-operation-port";
import type * as TransactionReceipt from "../src/store/transaction-receipt";

const { createReceiptRecorder, createNodePort, createEdgePort, writeGates } =
  vi.hoisted(() => ({
    createReceiptRecorder: vi.fn(),
    writeGates:
      vi.fn<(gate: TransactionReceipt.TransactionWriteGate) => void>(),
    createNodePort: vi.fn(),
    createEdgePort: vi.fn(),
  }));

vi.mock("../src/store/node-operation-port", async (importOriginal) => {
  const original = await importOriginal<typeof NodeOperations>();
  return {
    ...original,
    NodeOperationPort: new Proxy(original.NodeOperationPort, {
      construct(target, args, newTarget) {
        createNodePort();
        return Reflect.construct(target, args, newTarget) as object;
      },
    }),
  };
});

vi.mock("../src/store/edge-operation-port", async (importOriginal) => {
  const original = await importOriginal<typeof EdgeOperations>();
  return {
    ...original,
    EdgeOperationPort: new Proxy(original.EdgeOperationPort, {
      construct(target, args, newTarget) {
        createEdgePort();
        return Reflect.construct(target, args, newTarget) as object;
      },
    }),
  };
});

vi.mock("../src/store/transaction-receipt", async (importOriginal) => {
  const original = await importOriginal<typeof TransactionReceipt>();
  return {
    ...original,
    createTransactionWriteGate(
      ...args: Parameters<typeof original.createTransactionWriteGate>
    ) {
      const gate = original.createTransactionWriteGate(...args);
      writeGates(gate);
      return gate;
    },
    createTransactionReceiptRecorder(
      ...args: Parameters<typeof original.createTransactionReceiptRecorder>
    ) {
      createReceiptRecorder();
      return original.createTransactionReceiptRecorder(...args);
    },
  };
});

it.each([false, true])(
  "builds bundled Store transaction ports only when their collections are used (history=%s)",
  async (history) => {
    const Item = defineNode("Item", {
      schema: z.object({ value: z.number() }),
    });
    const links = defineEdge("links");
    const graph = defineGraph({
      id: "owned_port_cost",
      nodes: { Item: { type: Item } },
      edges: { links: { type: links, from: [Item], to: [Item] } },
    });
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history,
      });
      createNodePort.mockClear();
      createEdgePort.mockClear();

      await expect(store.transaction(() => Promise.resolve(42))).resolves.toBe(
        42,
      );
      expect(createNodePort).not.toHaveBeenCalled();
      expect(createEdgePort).not.toHaveBeenCalled();
      const node = await store.transaction(async (tx) => {
        const items = tx.nodes.Item;
        expect(createNodePort).toHaveBeenCalledTimes(1);
        expect(tx.nodes.Item).toBe(items);
        return items.create({ value: 1 }, { id: "first" });
      });
      expect(node.id).toBe("first");
      expect(createNodePort).toHaveBeenCalledTimes(1);
      expect(createEdgePort).not.toHaveBeenCalled();
      createNodePort.mockClear();

      const ref = { kind: "Item", id: node.id } as const;
      const { receipt } = await store.transactionWithReceipt(async (tx) => {
        const edges = tx.edges.links;
        expect(createEdgePort).toHaveBeenCalledTimes(1);
        expect(tx.edges.links).toBe(edges);
        await edges.create(ref, ref, {});
      });
      expect(receipt.writes.edges).toEqual({ links: 1 });
      expect(createNodePort).not.toHaveBeenCalled();
      expect(createEdgePort).toHaveBeenCalledTimes(1);
    } finally {
      await backend.close();
    }
  },
);

it("seals plain bundled transaction writes without constructing a receipt recorder", async () => {
  const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
  const graph = defineGraph({
    id: "untracked_owned_transaction",
    nodes: { Item: { type: Item } },
    edges: {},
  });
  const { backend } = createLocalSqliteBackend();
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    createReceiptRecorder.mockClear();
    writeGates.mockClear();
    const write = await store.transaction(async (tx) => {
      await tx.nodes.Item.create({ value: 1 }, { id: "kept" });
      return tx.nodes.Item.create;
    });
    expect(createReceiptRecorder).not.toHaveBeenCalled();
    // A later session check also rejects a retained method. Check the issuing
    // gate separately so that refusal cannot hide a missing seal here.
    expect(writeGates).toHaveBeenCalledTimes(1);
    const gate = writeGates.mock.calls[0]?.[0];
    expect(() => gate?.assertWritable("tx.nodes.Item.create()")).toThrow(
      expect.objectContaining({ code: "TRANSACTION_CLOSED" }),
    );
    await expect(write({ value: 2 })).rejects.toMatchObject({
      code: "TRANSACTION_CLOSED",
    });
  } finally {
    await backend.close();
  }
});

it("binds the coalescing option before the callback's first collection access", async () => {
  const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
  const graph = defineGraph({
    id: "owned_coalescing_at_entry",
    nodes: { Item: { type: Item } },
    edges: {},
  });
  const { backend } = createLocalSqliteBackend();
  const options = { history: true as const, coalesceUnchangedUpserts: false };
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, options);
    await store.nodes.Item.create({ value: 1 }, { id: "item" });
    const { receipt } = await store.transactionWithReceipt(async (tx) => {
      options.coalesceUnchangedUpserts = true;
      return tx.nodes.Item.upsertById("item", { value: 1 });
    });
    expect(receipt.writes.total).toBe(1);
    expect(receipt.recorded).toBeDefined();
  } finally {
    await backend.close();
  }
});

it("binds the temporal default before the callback's first collection access", async () => {
  const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
  const graph = defineGraph({
    id: "owned_temporal_at_entry",
    nodes: { Item: { type: Item } },
    edges: {},
  });
  const { backend } = createLocalSqliteBackend();
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    await store.nodes.Item.create(
      { value: 1 },
      {
        validFrom: "2020-01-01T00:00:00.000Z",
        validTo: "2021-01-01T00:00:00.000Z",
      },
    );
    const count = await store.transaction(async (tx) => {
      expect(Reflect.set(graph.defaults, "temporalMode", "includeEnded")).toBe(
        true,
      );
      return tx.nodes.Item.count();
    });
    expect(count).toBe(0);
  } finally {
    await backend.close();
  }
});
