import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type TransactionContext,
} from "../src";
import * as trust from "../src/backend/bundled-member-trust";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import * as embeddings from "../src/store/embedding-sync";
import * as fulltext from "../src/store/fulltext-sync";
import * as inserts from "../src/store/insert-dispatch";
import * as capture from "../src/store/recorded-capture/write-touch";

const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
const links = defineEdge("links", { schema: z.object({ value: z.number() }) });
const graph = defineGraph({
  id: "execution_cost",
  nodes: { Item: { type: Item } },
  edges: { links: { type: links, from: [Item], to: [Item] } },
});

it.each(["owned", "adopted"] as const)(
  "binds one capture surface across typed %s operations",
  async (mode) => {
    const { backend } = createLocalSqliteBackend();
    const commands = vi.spyOn(trust, "createTransactionSurfaceView");
    const dispatchers = vi.spyOn(inserts, "nodeInsertDispatch");
    const syncEmbeddings = vi.spyOn(embeddings, "syncEmbeddings");
    const syncFulltext = vi.spyOn(fulltext, "syncFulltext");
    const views = vi.spyOn(capture, "buildRecordedWriteView");
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const run = async (tx: TransactionContext<typeof graph>) => {
        const before = views.mock.calls.length;
        expect(before).toBeGreaterThan(0);
        commands.mockClear();
        dispatchers.mockClear();
        syncEmbeddings.mockClear();
        syncFulltext.mockClear();
        const a = await tx.nodes.Item.create({ value: 1 });
        const b = await tx.nodes.Item.create({ value: 2 });
        expect(commands).not.toHaveBeenCalled();
        expect(dispatchers).not.toHaveBeenCalled();
        expect(syncEmbeddings).not.toHaveBeenCalled();
        expect(syncFulltext).not.toHaveBeenCalled();
        await tx.nodes.Item.update(a.id, { value: 3 });
        await tx.edges.links.create(a, b, { value: 4 });
        expect(views.mock.calls.length - before).toBe(0);
        return a.id;
      };
      const id =
        mode === "owned" ?
          await store.transaction(run)
        : await backend.transactionWithNative(async (_target, native) => {
            const receipt = await store.withRecordedTransaction(native, run);
            return receipt.result;
          });
      const instant = await store.recordedNow();
      if (instant === undefined) throw new Error("Missing recorded revision");
      const recorded = await store.asOfRecorded(instant).nodes.Item.getById(id);
      expect(recorded?.value).toBe(3);
    } finally {
      views.mockRestore();
      commands.mockRestore();
      dispatchers.mockRestore();
      syncEmbeddings.mockRestore();
      syncFulltext.mockRestore();
      await backend.close();
    }
  },
);
