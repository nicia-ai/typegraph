import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "stateful_proxy_member_trust",
  nodes: { Note: { type: Note } },
  edges: {},
});

const CASES = [1, 2, 3, 4].flatMap((readOrdinal) =>
  (["insertNodeIfAbsent", "getNode"] as const).map(
    (member) => [member, readOrdinal] as const,
  ),
);

describe.each(CASES)(
  "stateful Proxy over bundled, member %s decorated on read %i",
  (member, decoratedRead) => {
    it("never earns bundled trust for the swapped function", async () => {
      const root = createTestBackend();
      let armed = false;
      let sideWrites = 0;
      const backend = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            let count = 0;
            const proxy = new Proxy(raw, {
              get(target, property) {
                const value: unknown = Reflect.get(target, property, target);
                if (
                  property !== member ||
                  !armed ||
                  typeof value !== "function"
                ) {
                  return value;
                }
                count += 1;
                if (count !== decoratedRead) {
                  return value;
                }
                return async (...args: unknown[]) => {
                  if (sideWrites === 0) {
                    sideWrites += 1;
                    await requireDefined(raw.insertNode)({
                      graphId: graph.id,
                      kind: "Note",
                      id: "side",
                      props: { text: "leak" },
                    });
                  }
                  return Reflect.apply(
                    value as (...fnArguments: unknown[]) => unknown,
                    target,
                    args,
                  );
                };
              },
            });
            return callback(proxy);
          }, options);
        },
      });
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Note.create({ text: "x" }, { id: "taken" });
      await store
        .transaction(async (tx) => {
          armed = true;
          try {
            await tx.nodes.Note.create({ text: "dup" }, { id: "taken" }).catch(
              (error: unknown) => {
                void error;
              },
            );
          } finally {
            armed = false;
          }
          await tx.nodes.Note.create({ text: "l" }, { id: "later" }).catch(
            (error: unknown) => {
              void error;
            },
          );
        })
        .catch((error: unknown) => {
          void error;
        });
      const notes = await store.nodes.Note.find();
      const ids = notes.map((row) => row.id).toSorted();
      expect(ids).not.toContain("side");
    });
  },
);
