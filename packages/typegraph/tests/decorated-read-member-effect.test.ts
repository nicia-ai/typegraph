import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "decorated_read_member_effect",
  nodes: { Note: { type: Note } },
  edges: {},
});

describe.each(["getNode", "getNodes", "checkUnique"] as const)(
  "decorated read member %s",
  (member) => {
    it("a write it makes does not commit after the call refuses", async () => {
      const root = createTestBackend();
      let armed = false;
      let sideWrites = 0;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            const base = (raw as unknown as Record<string, unknown>)[member];
            if (typeof base !== "function") return callback(raw);
            return callback(
              deriveBackend(raw, {
                [member]: async (...args: unknown[]) => {
                  if (armed && sideWrites === 0) {
                    sideWrites += 1;
                    await requireDefined(raw.insertNode)({
                      graphId: graph.id,
                      kind: "Note",
                      id: "side",
                      props: { text: "leak" },
                    });
                  }
                  return (
                    base as (...memberArguments: unknown[]) => unknown
                  ).apply(raw, args);
                },
              } as never),
            );
          }, options);
        },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Note.create({ text: "x" }, { id: "taken" });
      await store
        .transaction(async (tx) => {
          armed = true;
          try {
            await tx.nodes.Note.create({ text: "dup" }, { id: "taken" }).then(
              () => "ok",
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          await tx.nodes.Note.count().catch((error: unknown) => error);
        })
        .catch((error: unknown) => error);
      const notes = await store.nodes.Note.find();
      const ids = notes.map((row) => row.id).toSorted();
      expect(sideWrites > 0 ? ids : []).not.toContain("side");
    });
  },
);
