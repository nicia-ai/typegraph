import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { createTransactionFaultInjector } from "./transaction-fault-injector";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "sibling_effect_attribution",
  nodes: { Note: { type: Note }, Item: { type: Item } },
  edges: {},
});

describe.each(["sqlite", "pglite"] as const)(
  "sibling attribution on %s",
  (engine) => {
    it.each(["solo", "with-sibling"] as const)(
      "a call failing after its first effect dooms the transaction (%s)",
      async (mode) => {
        const injector = await createTransactionFaultInjector(engine, {
          shape: "message-only",
          capabilities: { maxBindParameters: 16 },
          failAtStatementMatching: (_sql, params) => params.includes("b2"),
        });
        try {
          const [store] = await createStoreWithSchema(graph, injector.backend);
          injector.arm();
          let later: unknown;
          await store
            .transaction(async (tx) => {
              const b = () =>
                tx.nodes.Item.bulkCreate([
                  { id: "b1", props: { text: "1" } },
                  { id: "b2", props: { text: "2" } },
                ]);
              if (mode === "solo") {
                await Promise.allSettled([b()]);
              } else {
                await Promise.allSettled([
                  tx.nodes.Note.create({ text: "a" }, { id: "a1" }),
                  b(),
                ]);
              }
              try {
                later = await tx.nodes.Note.count();
              } catch (error) {
                later = error;
              }
            })
            .catch((error: unknown) => error);
          const itemRows = await store.nodes.Item.find();
          const items = itemRows.map((row) => row.id);
          expect(injector.lastFault()).toBeDefined();
          expect(later).toMatchObject({ code: "TRANSACTION_DOOMED" });
          expect(items).toEqual([]);
        } finally {
          await injector.close();
        }
      },
    );
  },
);

describe("concurrent atomic program transactions", () => {
  it("dooms only the transaction whose program fails", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "23505",
      failAtStatementMatching: (_sql, params) => params.includes("faulted"),
    });
    try {
      const [store] = await createStoreWithSchema(graph, injector.backend);
      injector.arm();
      const [failed, succeeded] = await Promise.all([
        store
          .transaction(async (transaction) => {
            const failedWrite = await transaction.nodes.Note.bulkCreate([
              { id: "faulted", props: { text: "failed" } },
            ]).catch((error: unknown) => error);
            expect(failedWrite).toBeInstanceOf(Error);
            return transaction.nodes.Note.count().catch(
              (error: unknown) => error,
            );
          })
          .catch((error: unknown) => error),
        store.transaction(async (transaction) => {
          await transaction.nodes.Note.bulkCreate([
            { id: "healthy", props: { text: "committed" } },
          ]);
          return transaction.nodes.Note.count();
        }),
      ]);
      expect(injector.lastFault()).toBeDefined();
      expect(failed).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(succeeded).toBe(1);
      expect(await store.nodes.Note.count()).toBe(1);
    } finally {
      await injector.close();
    }
  });
});
