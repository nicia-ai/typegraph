import { expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineEdge, defineGraph, defineNode } from "../../../src";
import { projectBackendWithout } from "../../../src/backend/derive-backend";
import { createInitializedStore, createTestBackend } from "../../test-utils";

const Part = defineNode("Part", { schema: z.object({}) });
const SecondaryPart = defineNode("Part\u0000Secondary", {
  schema: z.object({}),
});
const connects = defineEdge("connects", {
  schema: z.object({ weight: z.number() }),
});
const graph = defineGraph({
  id: "widest-path-identity",
  nodes: {
    Part: { type: Part },
    [SecondaryPart.kind]: { type: SecondaryPart },
  },
  edges: {
    connects: { type: connects, from: [Part], to: [Part, SecondaryPart] },
  },
});

it("preserves distinct SQLite identities with embedded NUL in the inline frontier", async () => {
  const backend = createTestBackend();
  const store = await createInitializedStore(graph, backend);
  const source = await store.nodes.Part.create({}, { id: "source" });
  const first = await store.nodes.Part.create({}, { id: "Secondary\u0000end" });
  const second = await store.nodes[SecondaryPart.kind].create(
    {},
    { id: "end" },
  );
  await store.edges.connects.create(source, first, { weight: 1 });
  await store.edges.connects.create(source, second, { weight: 2 });

  const inline = createStore(
    graph,
    projectBackendWithout(backend, ["executeTemporaryStatement"]),
  );
  const options = { edges: ["connects"], weightProperty: "weight" } as const;
  const expected = [
    { kind: first.kind, id: first.id, score: 1 },
    { kind: second.kind, id: second.id, score: 2 },
  ];

  await expect(
    store.algorithms.widestPathScores(source, options),
  ).resolves.toEqual(expected);
  await expect(
    inline.algorithms.widestPathScores(source, options),
  ).resolves.toEqual(expected);
});
