import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import {
  resolveAtomicMutationPrograms,
  withAtomicMutationProgramDispatchObserver,
} from "../src/backend/capabilities/atomic-mutation-program";
import { deriveBackend } from "../src/backend/derive-backend";
import { givenRows } from "./helpers/given-rows";
import { createTransactionFaultInjector } from "./transaction-fault-injector";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "sibling_effect_attribution",
  nodes: { Note: { type: Note }, Item: { type: Item } },
  edges: {},
});

/** Whether a statement inserts the node `id`, bound apart or in given rows. */
function namesId(params: readonly unknown[], id: string): boolean {
  return (
    params.includes(id) || givenRows(params).some((row) => row["id"] === id)
  );
}

describe.each(["sqlite", "pglite"] as const)(
  "sibling attribution on %s",
  (engine) => {
    it.each(["solo", "with-sibling"] as const)(
      "a call failing after its first effect dooms the transaction (%s)",
      async (mode) => {
        const injector = await createTransactionFaultInjector(engine, {
          shape: "message-only",
          capabilities: { maxBindParameters: 16 },
          failAtStatementMatching: (_sql, params) => namesId(params, "b2"),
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

describe("sequential atomic program transactions", () => {
  it("does not leak failure attribution across cached sessions", async () => {
    const injector = await createTransactionFaultInjector("pglite", {
      shape: "23505",
      failAtStatementMatching: (_sql, params) => namesId(params, "faulted"),
    });
    try {
      const dispatched: string[][] = [];
      const observedBackend = deriveBackend(injector.backend, {
        transaction: (fn, options) =>
          injector.backend.transaction((raw) => {
            expect(resolveAtomicMutationPrograms(raw)).toBeDefined();
            const variants: string[] = [];
            dispatched.push(variants);
            return withAtomicMutationProgramDispatchObserver(
              raw,
              (variant) => {
                variants.push(variant);
              },
              () => fn(raw),
            );
          }, options),
      });
      const [store] = await createStoreWithSchema(graph, observedBackend);
      await store.nodes.Note.bulkCreate([
        { id: "failed-existing", props: { text: "before failure" } },
        { id: "healthy-existing", props: { text: "before success" } },
      ]);
      injector.arm();
      dispatched.length = 0;
      const failed = await store
        .transaction(async (transaction) => {
          await transaction.nodes.Note.bulkUpsertById([
            { id: "failed-existing", props: { text: "updated" } },
            { id: "failed-program-new", props: { text: "new" } },
          ]);
          const failedWrite = await transaction.nodes.Note.bulkCreate([
            { id: "faulted", props: { text: "failed" } },
          ]).catch((error: unknown) => error);
          expect(failedWrite).toBeInstanceOf(Error);
          return transaction.nodes.Note.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      const succeeded = await store.transaction(async (transaction) => {
        await transaction.nodes.Note.bulkUpsertById([
          { id: "healthy-existing", props: { text: "updated" } },
          { id: "healthy-program-new", props: { text: "new" } },
        ]);
        await transaction.nodes.Note.bulkCreate([
          { id: "healthy", props: { text: "committed" } },
        ]);
        return transaction.nodes.Note.count();
      });
      expect(injector.lastFault()).toBeDefined();
      expect(failed).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(succeeded).toBe(4);
      expect(dispatched).toEqual([["mutateNodes"], ["mutateNodes"]]);
      expect(await store.nodes.Note.count()).toBe(4);
    } finally {
      await injector.close();
    }
  });
});
