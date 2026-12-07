/**
 * A streamed export reads every node and edge page through the operation of
 * its one snapshot transaction, never through the Store's root.
 *
 * Recorded through `deriveBackend` overlays on the root and on every
 * transaction it opens, because SQLite's root and snapshot share one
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
import { exportGraph } from "../src/interchange";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const linked = defineEdge("linked", { schema: z.object({}) });
const graph = defineGraph({
  id: "export_operation_reads",
  nodes: { Item: { type: Item } },
  edges: { linked: { type: linked, from: [Item], to: [Item] } },
});

interface PageReads {
  root: string[];
  transaction: string[];
}

function recordPageReads(raw: GraphBackend, reads: PageReads): GraphBackend {
  return deriveBackend(raw, {
    findNodesByKind: (params) => {
      reads.root.push(`findNodesByKind ${params.kind}`);
      return raw.findNodesByKind(params);
    },
    findEdgesByKind: (params) => {
      reads.root.push(`findEdgesByKind ${params.kind}`);
      return raw.findEdgesByKind(params);
    },
    transaction: (fn, options) =>
      raw.transaction(
        (transaction) =>
          fn(
            deriveBackend(transaction, {
              findNodesByKind: (params) => {
                reads.transaction.push(`findNodesByKind ${params.kind}`);
                return transaction.findNodesByKind(params);
              },
              findEdgesByKind: (params) => {
                reads.transaction.push(`findEdgesByKind ${params.kind}`);
                return transaction.findEdgesByKind(params);
              },
            }),
          ),
        options,
      ),
  });
}

describe("a streamed export's page reads", () => {
  it("go through the snapshot transaction's operation, never the root", async () => {
    const reads: PageReads = { root: [], transaction: [] };
    const { backend } = createLocalSqliteBackend();
    const [store] = await createStoreWithSchema(
      graph,
      recordPageReads(backend, reads),
    );
    const first = await store.nodes.Item.create({ name: "first" });
    const second = await store.nodes.Item.create({ name: "second" });
    await store.edges.linked.create(first, second, {});
    reads.root.length = 0;
    reads.transaction.length = 0;

    let failure: unknown;
    const data = await exportGraph(store).catch((error: unknown) => {
      failure = error;
      return;
    });

    expect(reads.root).toEqual([]);
    expect(reads.transaction).toEqual(
      expect.arrayContaining([
        "findNodesByKind Item",
        "findEdgesByKind linked",
      ]),
    );
    expect(failure).toBeUndefined();
    expect(data?.nodes).toHaveLength(2);
    expect(data?.edges).toHaveLength(1);
  });
});
