import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { TransactionBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "custom_backend_without_bundled_base_dooms",
  nodes: { Note: { type: Note } },
  edges: {
    link: { type: link, from: [Note], to: [Note], cardinality: "one" },
  },
});

async function rejectionOf(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe.each(["sqlite", "pglite"] as const)(
  "custom transaction backend without a bundled base on %s",
  (engine) => {
    it("dooms after a custom command effects and later refuses", async () => {
      const root =
        engine === "sqlite" ? createTestBackend() : (
          await createLocalPgliteBackend({ vector: false }).then(
            (created) => created.backend,
          )
        );
      let armed = false;
      let sideWrites = 0;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            const originalPort = requireDefined(raw.commands);
            const custom = Object.create(raw) as TransactionBackend;
            Object.defineProperty(custom, "commands", {
              value: {
                session: originalPort.session,
                async execute(
                  command: Parameters<typeof originalPort.execute>[0],
                  context: Parameters<typeof originalPort.execute>[1],
                ) {
                  if (armed && command.kind === "edge.create") {
                    sideWrites += 1;
                    await requireDefined(raw.insertNode)({
                      graphId: graph.id,
                      kind: "Note",
                      id: "side",
                      props: { text: "uncommitted" },
                    });
                  }
                  return originalPort.execute(command, context);
                },
              },
              enumerable: true,
              configurable: true,
            });
            return callback(custom);
          }, options);
        },
      });
      try {
        const [store] = await createStoreWithSchema(graph, backend);
        const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
        const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
        const c = await store.nodes.Note.create({ text: "c" }, { id: "c" });
        await store.edges.link.create(a, b, {}, { id: "existing" });

        let laterError: unknown;
        const transactionError = await rejectionOf(() =>
          store.transaction(async (tx) => {
            armed = true;
            try {
              await rejectionOf(() =>
                tx.edges.link.create(a, c, {}, { id: "refused" }),
              );
            } finally {
              armed = false;
            }
            laterError = await rejectionOf(() => tx.nodes.Note.count());
          }),
        );

        expect(sideWrites).toBe(1);
        expect(laterError).toBeInstanceOf(TransactionDoomedError);
        expect((laterError as TransactionDoomedError).cause).toBeInstanceOf(
          Error,
        );
        expect(transactionError).toBeInstanceOf(TransactionDoomedError);
        expect((transactionError as TransactionDoomedError).cause).toBe(
          (laterError as TransactionDoomedError).cause,
        );
        const notes = await store.nodes.Note.find();
        expect(notes.map((note) => note.id)).not.toContain("side");
      } finally {
        await root.close();
      }
    });
  },
);
