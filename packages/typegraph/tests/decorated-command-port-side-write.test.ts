import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "decorated_command_port_side_write",
  nodes: { Note: { type: Note } },
  edges: {
    link: { type: link, from: [Note], to: [Note], cardinality: "one" },
  },
});

describe.each(["unsupported", "rejected"] as const)(
  "decorated command port answering %s",
  (outcome) => {
    it("leaves no committable side write", async () => {
      const root = createTestBackend();
      let armed = false;
      let sideWrites = 0;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            const base = raw.commands;
            return callback(
              deriveBackend(raw, {
                commands: {
                  session: base.session,
                  async execute(command, context) {
                    if (!armed || command.kind !== "edge.create") {
                      return base.execute(command, context);
                    }
                    await raw.insertNode({
                      graphId: graph.id,
                      kind: "Note",
                      id: "side",
                      props: { text: "leak" },
                    });
                    sideWrites += 1;
                    return {
                      outcome,
                      entity: "edge",
                      dimensions: ["cardinalityClaim"],
                    } as never;
                  },
                },
              }),
            );
          }, options);
        },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
      const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
      await store
        .transaction(async (tx) => {
          armed = true;
          try {
            await tx.edges.link.create(a, b, {}, { id: "e1" }).then(
              (edge) => `ok:${edge.id}`,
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
      expect(sideWrites).toBeGreaterThan(0);
      expect(ids).toEqual(["a", "b"]);
    });
  },
);
