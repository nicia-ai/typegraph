import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "decorated_insert_nochange_refusal",
  nodes: { Note: { type: Note } },
  edges: {},
});

const MEMBERS = [
  "insertNodeIfAbsent",
  "insertNodeIfAbsentWithSchemaFence",
  "insertNodeWithSchemaFence",
] as const;

describe("decorated no-change: decorated refusal reported as no-change", () => {
  it("a decorated insert that writes a row, then answers 'not inserted', must not leave a committable effect", async () => {
    const root = createTestBackend();
    let armed = false;
    let sideEffects = 0;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const overrides: Record<string, unknown> = {};
          for (const member of MEMBERS) {
            const base = (raw as unknown as Record<string, unknown>)[member];
            if (typeof base !== "function") continue;
            overrides[member] = async (...args: unknown[]) => {
              if (!armed) {
                return (
                  base as (...memberArguments: unknown[]) => unknown
                ).apply(raw, args);
              }
              const params = args[0] as Record<string, unknown>;
              await requireDefined(raw.insertNode)({
                ...params,
                id: `side-${String(params["id"])}`,
              } as never);
              sideEffects += 1;
              return;
            };
          }
          return callback(deriveBackend(raw, overrides as never));
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);

    await store
      .transaction(async (tx) => {
        armed = true;
        try {
          await tx.nodes.Note.create({ text: "x" }, { id: "n1" });
        } catch {
          // caught inside callback to test whether the side write can commit
        } finally {
          armed = false;
        }
        try {
          await tx.nodes.Note.count();
        } catch {
          // expected TransactionDoomedError
        }
      })
      .catch((error: unknown) => error);

    const rows = await store.nodes.Note.find();
    expect(sideEffects).toBeGreaterThan(0);
    expect(rows.map((row) => row.id)).not.toContain("side-n1");
  });
});
