/**
 * The plan of a subgraph walk in both directions, on PGlite's planner.
 *
 * Joining an edge's far end as an OR over both orientations made PostgreSQL
 * look every edge's far node up twice and estimate the join at every node of
 * the kind, so a walk of a few rows was priced high enough to be compiled
 * first, which took longer than running it. As an equality it is one lookup
 * estimated at one row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import { requireDefined } from "../../../src/utils/presence";

const Item = defineNode("Item", { schema: z.object({}) });
const links = defineEdge("links");
const graph = defineGraph({
  id: "subgraph_walk_plan",
  nodes: { Item: { type: Item } },
  edges: { links: { type: links, from: [Item], to: [Item] } },
});

const NODE_COUNT = 5000;
const SEED_SQL = `
INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, created_at, updated_at)
SELECT 'subgraph_walk_plan', 'Item', 'i' || i, '{}'::jsonb, 1, now(), now() FROM generate_series(0, ${NODE_COUNT - 1}) i;
INSERT INTO typegraph_edges (graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, created_at, updated_at)
SELECT 'subgraph_walk_plan', 'e' || i || '-' || j, 'links', 'Item', 'i' || i, 'Item', 'i' || ((i * 7919 + j * 131) % ${NODE_COUNT}), '{}'::jsonb, now(), now()
FROM generate_series(0, ${NODE_COUNT - 1}) i, generate_series(1, 4) j;
ANALYZE typegraph_nodes;
ANALYZE typegraph_edges;
`;

type PlanNode = Readonly<{
  "Node Type": string;
  "Relation Name"?: string;
  "Subplan Name"?: string;
  "Plan Rows": number;
  Plans?: readonly PlanNode[];
}>;

function planNodes(node: PlanNode): readonly PlanNode[] {
  return [
    node,
    ...(node.Plans ?? []).flatMap((child) => [...planNodes(child)]),
  ];
}

describe("a subgraph walk in both directions", () => {
  let opened: Awaited<ReturnType<typeof createLocalPgliteBackend>>;

  beforeEach(async () => {
    opened = await createLocalPgliteBackend();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await opened.backend.close();
  });

  it("looks each far end up once, estimated at one row", async () => {
    const { backend, client } = opened;
    const [store] = await createStoreWithSchema(graph, backend);
    await client.exec(SEED_SQL);
    const query = vi.spyOn(client, "query");
    await store.subgraph(
      { kind: "Item", id: asNodeId<typeof Item>("i1") },
      { edges: ["links"], maxDepth: 2, direction: "both" },
    );
    const [statement, params] = requireDefined(
      query.mock.calls.find(([text]) => text.includes("WITH RECURSIVE")),
    );
    query.mockRestore();

    const explained = await client.query<{
      "QUERY PLAN": readonly [Readonly<{ Plan: PlanNode }>];
    }>(`EXPLAIN (FORMAT JSON) ${statement}`, params);
    const { Plan: plan } = requireDefined(explained.rows[0])["QUERY PLAN"][0];
    const walk = requireDefined(
      planNodes(plan).find((node) => node["Subplan Name"] === "CTE reachable"),
    );
    const nodeLookups = planNodes(walk).filter(
      (node) => node["Relation Name"] === "typegraph_nodes",
    );

    // The root and the far end of an edge.
    expect(nodeLookups).toHaveLength(2);
    for (const lookup of nodeLookups) {
      expect(lookup["Node Type"]).toMatch(/^Index/u);
      expect(lookup["Plan Rows"]).toBe(1);
    }
  });
});
