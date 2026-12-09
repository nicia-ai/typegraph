import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
} from "../src";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { withOverrides } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import * as nodeOperations from "../src/store/operations/node-operations";
import { withRootWrite } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";

const Whole = defineNode("Whole", { schema: z.object({}) });
const Part = defineNode("Part", { schema: z.object({ slug: z.string() }) });
const holds = defineEdge("holds", { schema: z.object({}) });
const graph = defineGraph({
  id: "composition_root_overlay_gates",
  nodes: {
    Whole: { type: Whole },
    Part: {
      type: Part,
      unique: [
        {
          name: "part_slug",
          fields: ["slug"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    holds: { type: holds, from: [Part], to: [Whole], cardinality: "one" },
  },
  ontology: [partOf(Part, Whole, { via: holds })],
});

const closers: (() => Promise<void>)[] = [];

function sqliteBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  closers.push(() => backend.close());
  return backend;
}

async function pgliteBackend(): Promise<GraphBackend> {
  const { backend } = await createLocalPgliteBackend();
  closers.push(() => backend.close());
  return backend;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closers.splice(0).map((close) => close()));
});

describe.each([
  ["SQLite", sqliteBackend],
  ["PGlite", pgliteBackend],
] as const)(
  "composition pre-write gates on root overlays (%s)",
  (_engine, open) => {
    it.each(["held postcondition", "reparent", "attachment write"] as const)(
      "%s dispatches its gate through the entry operation",
      async (site) => {
        const [store] = await createStoreWithSchema(graph, await open());
        const whole = await store.nodes.Whole.create({});
        const held = await store.nodes.Part.create({ slug: "held" });
        const unattached = await store.nodes.Part.create({
          slug: "unattached",
        });
        const reparent = vi.spyOn(nodeOperations, "executeNodeReparent");
        await store.nodes.Part.reparent(held.id, { whole });
        const ctx = requireDefined(reparent.mock.calls[0]?.[0]);

        await withRootWrite(store, async (operation) => {
          const reads = { getNode: 0, getNodes: 0, findEdgesConnectedTo: 0 };
          const overlay = withOverrides(
            operation,
            {
              getNode: (next, graphId, kind, id) => {
                reads.getNode += 1;
                return next(graphId, kind, id);
              },
              getNodes: (next, graphId, kind, ids) => {
                reads.getNodes += 1;
                return next(graphId, kind, ids);
              },
              findEdgesConnectedTo: (next, params) => {
                reads.findEdgesConnectedTo += 1;
                return next(params);
              },
            },
            "restate",
          );
          if (site === "held postcondition") {
            await nodeOperations.executeNodeGetOrCreateByConstraint(
              ctx,
              "Part",
              "part_slug",
              { slug: "held" },
              overlay,
              { partOf: { whole } },
            );
          } else if (site === "reparent") {
            await nodeOperations.executeNodeReparent(
              ctx,
              "Part",
              unattached.id,
              { whole },
              overlay,
              { onIncumbent: "replace" },
            );
          } else {
            await nodeOperations.executeNodeGetOrCreateByConstraint(
              ctx,
              "Part",
              "part_slug",
              { slug: "unattached" },
              overlay,
              { partOf: { whole } },
            );
          }
          const observedGateReads =
            site === "held postcondition" ? reads.findEdgesConnectedTo
            : site === "reparent" ? reads.getNode + reads.getNodes
            : reads.getNode;
          // Attachment also reads the claimed row before its live-row gate.
          expect(observedGateReads).toBeGreaterThan(
            site === "attachment write" ? 1 : 0,
          );
        });
      },
    );
  },
);
