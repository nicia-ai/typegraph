/**
 * An entry point that dispatches on its `OperationEntry` reaches the same
 * backend object its operation's statements go through: inside a
 * transaction, the transaction's, never the Store's root.
 *
 * Recorded through `deriveBackend` overlays on the root and on every
 * transaction it opens, because SQLite's root and transaction share one
 * connection: a SQL log cannot tell them apart, the member a call reached can.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const linked = defineEdge("linked", { schema: z.object({}) });
const graph = defineGraph({
  id: "operation_entry_dispatch",
  nodes: { Item: { type: Item } },
  edges: { linked: { type: linked, from: [Item], to: [Item] } },
});

interface GateReads {
  root: string[];
  transaction: string[];
}

function recordGateReads(raw: GraphBackend, reads: GateReads): GraphBackend {
  return deriveBackend(raw, {
    getNode: (graphId, kind, id) => {
      reads.root.push(`getNode ${id}`);
      return raw.getNode(graphId, kind, id);
    },
    getEdge: (graphId, id) => {
      reads.root.push(`getEdge ${id}`);
      return raw.getEdge(graphId, id);
    },
    transaction: (fn, options) =>
      raw.transaction(
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              getNode: (graphId, kind, id) => {
                reads.transaction.push(`getNode ${id}`);
                return transaction.getNode(graphId, kind, id);
              },
              getEdge: (graphId, id) => {
                reads.transaction.push(`getEdge ${id}`);
                return transaction.getEdge(graphId, id);
              },
            }),
          ),
        options,
      ),
  });
}

async function seededStore() {
  const reads: GateReads = { root: [], transaction: [] };
  const { backend } = createLocalSqliteBackend();
  const [store] = await createStoreWithSchema(
    graph,
    recordGateReads(backend, reads),
  );
  const first = await store.nodes.Item.create({ name: "first" });
  const second = await store.nodes.Item.create({ name: "second" });
  const edge = await store.edges.linked.create(first, second, {});
  const lone = await store.nodes.Item.create({ name: "lone" });
  reads.root.length = 0;
  reads.transaction.length = 0;
  return { store, reads, lone, edge };
}

describe("an entry point dispatching on its OperationEntry", () => {
  it("reads a hard-deleted edge's gate row through the transaction, never the root", async () => {
    const { store, reads, edge } = await seededStore();

    const outcome = await store
      .transaction(async (tx) => {
        await tx.edges.linked.hardDelete(edge.id);
      })
      .then(
        () => "committed",
        (error: unknown) => error,
      );

    console.log("edge hardDelete reads", reads, "outcome", outcome);
    expect(reads.root).toEqual([]);
    expect(reads.transaction).toContain(`getEdge ${edge.id}`);
    expect(outcome).toBe("committed");
  });

  it("reads a hard-deleted node's gate row through the transaction, never the root", async () => {
    const { store, reads, lone } = await seededStore();

    const outcome = await store
      .transaction(async (tx) => {
        await tx.nodes.Item.hardDelete(lone.id);
      })
      .then(
        () => "committed",
        (error: unknown) => error,
      );

    console.log("node hardDelete reads", reads, "outcome", outcome);
    expect(reads.root).toEqual([]);
    expect(reads.transaction).toContain(`getNode ${lone.id}`);
    expect(outcome).toBe("committed");
  });
});
