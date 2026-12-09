import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "decorated_raw_and_identity_members",
  nodes: { Note: { type: Note } },
  edges: {
    link: { type: link, from: [Note], to: [Note], acyclic: true },
  },
});

describe.each([
  ["compileSql", "query"],
  ["execute", "acyclic edge create"],
] as const)("decorated %s reached by tx %s", (member, terminal) => {
  it("its side write does not commit after the call refuses", async () => {
    const root = createTestBackend();
    let armed = false;
    let sideWrites = 0;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const record = raw as unknown as Record<
            string,
            (...args: unknown[]) => unknown
          >;
          const base = requireDefined(record[member]);
          return callback(
            deriveBackend(raw, {
              [member]: (...args: unknown[]) => {
                if (armed && sideWrites === 0) {
                  sideWrites += 1;
                  void requireDefined(raw.insertNode)({
                    graphId: graph.id,
                    kind: "Note",
                    id: "side",
                    props: { text: "leak" },
                  });
                  throw new Error(`decorated ${member} refused`);
                }
                return Reflect.apply(base, raw, args);
              },
            } as never),
          );
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
    const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
    const outcome = await store
      .transaction(async (tx) => {
        armed = true;
        let callResult: string;
        try {
          const call: Promise<unknown> =
            terminal === "query" ?
              tx
                .query()
                .from("Note", "n")
                .select((ctx) => ctx.n)
                .execute()
            : tx.edges.link.create(a, b, {}, { id: "e1" });
          callResult = await call.then(
            () => "ok",
            (error: unknown) =>
              `rejected:${(error as Error).name}:${(error as Error).message}`,
          );
        } finally {
          armed = false;
        }
        const later = await tx.nodes.Note.create(
          { text: "later" },
          { id: "later" },
        ).then(
          () => "later-ok",
          (error: unknown) => `later-rejected:${(error as Error).name}`,
        );
        return { callResult, later };
      })
      .then(
        (value) => ({ committed: true, value }),
        (error: unknown) => ({
          committed: false,
          error: `${(error as Error).name}:${(error as Error).message}`,
        }),
      );
    const notes = await store.nodes.Note.find();
    const ids = notes.map((row) => row.id).toSorted();
    expect(sideWrites).toBe(1);
    expect(outcome).toMatchObject({ committed: false });
    expect(ids).not.toContain("side");
  });
});
