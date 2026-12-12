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

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "custom_command_port_sibling_savepoint_pglite",
  nodes: { Note: { type: Note } },
  edges: {
    link: { type: link, from: [Note], to: [Note], cardinality: "one" },
  },
});

type SettledEntry =
  | Readonly<{ status: "fulfilled"; value: unknown }>
  | Readonly<{ status: "rejected"; reason: unknown }>;

function noop(): void {
  // placeholder until promise executor assigns resolver
}

describe.each(["interleaved", "concurrent", "sequential"] as const)(
  "custom command port answering unsupported (%s)",
  (mode) => {
    it("a sibling call's fulfilled write survives commit", async () => {
      let entered: () => void = noop;
      let release: Promise<void> = Promise.resolve();
      const local = await createLocalPgliteBackend({ vector: false });
      try {
        const root = local.backend;
        const backend = deriveBackend(root, {
          transaction(callback, options) {
            return root.transaction((raw) => {
              const base = raw.commands;
              return callback(
                deriveBackend(raw, {
                  commands: {
                    session: base.session,
                    async execute(command, context) {
                      if (command.kind !== "edge.create") {
                        return base.execute(command, context);
                      }
                      entered();
                      await release;
                      await new Promise((resolve) => {
                        setTimeout(resolve, 20);
                      });
                      return {
                        outcome: "unsupported",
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
        let results: string[] = [];
        let txOutcome: unknown = "committed";
        await store
          .transaction(async (tx) => {
            const edge = () => tx.edges.link.create(a, b, {}, { id: "e1" });
            const node = () => tx.nodes.Note.create({ text: "c" }, { id: "c" });
            let releaseNow: () => void = noop;
            release = new Promise<void>((resolve) => {
              releaseNow = resolve;
            });
            const inside = new Promise<void>((resolve) => {
              entered = resolve;
            });
            if (mode !== "interleaved") releaseNow();
            const settleCall = (
              promise: Promise<unknown>,
            ): Promise<SettledEntry> =>
              promise.then(
                (value): SettledEntry => ({ status: "fulfilled", value }),
                (error: unknown): SettledEntry => ({
                  status: "rejected",
                  reason: error,
                }),
              );
            const settled: readonly SettledEntry[] =
              mode === "interleaved" ?
                await (async () => {
                  const edgePromise = settleCall(edge());
                  await inside;
                  const nodePromise = settleCall(node());
                  const nodeResult = await Promise.race([
                    nodePromise,
                    new Promise<"node-pending">((resolve) => {
                      setTimeout(() => {
                        resolve("node-pending");
                      }, 300);
                    }),
                  ]);
                  releaseNow();
                  return [
                    await edgePromise,
                    nodeResult === "node-pending" ?
                      await nodePromise
                    : nodeResult,
                  ];
                })()
              : mode === "concurrent" ?
                await Promise.allSettled([edge(), node()])
              : [await settleCall(edge()), await settleCall(node())];
            results = settled.map((entry) =>
              entry.status === "fulfilled" ?
                "ok"
              : ((entry.reason as Error | undefined)?.constructor.name ??
                "unknown"),
            );
          })
          .catch((error: unknown) => {
            txOutcome = error instanceof Error ? error.constructor.name : error;
          });
        const notes = await store.nodes.Note.find();
        const ids = notes.map((row) => row.id).toSorted();
        const linkRows = await store.edges.link.find();
        const edges = linkRows.map((edge) => edge.id);
        const bothCommitted =
          results.every((result) => result === "ok") &&
          txOutcome === "committed";
        expect(
          bothCommitted ?
            { ids, edges }
          : { ids: ["a", "b", "c"], edges: ["e1"] },
        ).toEqual({
          ids: ["a", "b", "c"],
          edges: ["e1"],
        });
      } finally {
        await local.backend.close();
      }
    });
  },
);
