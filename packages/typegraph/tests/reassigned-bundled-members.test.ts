import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "reassigned_bundled_members",
  nodes: { Note: { type: Note } },
  edges: {},
});

describe.each(["getNode", "getNodes"] as const)(
  "bundled tx backend with %s reassigned",
  (member) => {
    it("a side write made by the reassigned read must not commit after the call refuses", async () => {
      const root = createTestBackend();
      let armed = false;
      let sideWrites = 0;
      let assignError = "none";
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            const record = raw as unknown as Record<
              string,
              (...args: unknown[]) => Promise<unknown>
            >;
            const original = requireDefined(record[member]);
            const insertNode = requireDefined(raw.insertNode);
            try {
              record[member] = async (...args: unknown[]) => {
                if (armed && sideWrites === 0) {
                  sideWrites += 1;
                  await insertNode({
                    graphId: graph.id,
                    kind: "Note",
                    id: "side",
                    props: { text: "leak" },
                  });
                  throw new Error(`patched ${member} refused`);
                }
                return original(...args);
              };
            } catch (error) {
              assignError = (error as Error).message;
            }
            return callback(raw);
          }, options);
        },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Note.create({ text: "x" }, { id: "taken" });
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          let first: string;
          try {
            first = await tx.nodes.Note.create(
              { text: "dup" },
              { id: "taken" },
            ).then(
              () => "ok",
              (error: unknown) =>
                `rejected:${(error as Error).name}:${(error as Error).message}`,
            );
          } finally {
            armed = false;
          }
          const later = await tx.nodes.Note.create(
            { text: "l" },
            { id: "later" },
          ).then(
            () => "later-ok",
            (error: unknown) => `later-rejected:${(error as Error).name}`,
          );
          return { first, later };
        })
        .then(
          (value) => ({ committed: true, value }),
          (error: unknown) => ({
            committed: false,
            error: (error as Error).name,
          }),
        );
      const notes = await store.nodes.Note.find();
      const ids = notes.map((row) => row.id).toSorted();
      const summary = JSON.stringify({ assignError, sideWrites, outcome, ids });
      expect({ ids, summary }.ids).not.toContain("side");
    });
  },
);
