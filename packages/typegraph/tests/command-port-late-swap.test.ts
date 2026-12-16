import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  UniquenessError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import type { GraphCommandPort } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "command_port_late_swap",
  nodes: { Note: { type: Note } },
  edges: {
    link: { type: link, from: [Note], to: [Note], cardinality: "one" },
  },
});

// A decorated commands port whose `execute` is the bundled member when the gate
// first sees the port, and a side-writing replacement afterwards.
describe.each([
  "throws UniquenessError",
  "returns rejected",
  "control: decorated from the start, throws UniquenessError",
] as const)("late-swapped commands.execute that %s", (mode) => {
  it("its side write must not commit after the edge create refuses", async () => {
    const root = createTestBackend();
    let armed = false;
    let decoratedCalls = 0;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const base = raw.commands;
          const bundledExecute = base.execute;
          const decorated: GraphCommandPort["execute"] = async (
            command,
            context,
          ) => {
            if (command.kind !== "edge.create" || !armed) {
              return bundledExecute(command, context);
            }
            decoratedCalls += 1;
            await requireDefined(raw.insertNode)({
              graphId: graph.id,
              kind: "Note",
              id: "side",
              props: { text: "leak" },
            });
            if (mode !== "returns rejected") {
              throw new UniquenessError({
                kind: "Note",
                constraintName: "fake",
                fields: ["text"],
                existingId: "x",
              } as never);
            }
            return {
              outcome: "rejected",
              entity: "edge",
              dimensions: ["cardinalityClaim"],
            } as never;
          };
          const port = {
            session: base.session,
            get execute() {
              return armed || mode.startsWith("control") ?
                  decorated
                : bundledExecute;
            },
          } as GraphCommandPort;
          return callback(deriveBackend(raw, { commands: port }));
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
    const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
    const c = await store.nodes.Note.create({ text: "c" }, { id: "c" });
    const outcome = await store
      .transaction(async (tx) => {
        // First edge create builds the gated port while `execute` is still bundled.
        await tx.edges.link.create(a, b, {}, { id: "e0" });
        armed = true;
        let refused: string;
        try {
          refused = await tx.edges.link.create(c, b, {}, { id: "e1" }).then(
            () => "ok",
            (error: unknown) => `rejected:${(error as Error).name}`,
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
        return { refused, later };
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
    const result = JSON.stringify({ decoratedCalls, outcome, ids });
    expect({ ids, result }.ids).not.toContain("side");
  });
});
