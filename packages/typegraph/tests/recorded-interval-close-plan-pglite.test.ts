/**
 * A history commit finds the interval it closes by the entity's own key,
 * whatever the planner knows, so an update costs the same however much the
 * graph has recorded.
 *
 * PostgreSQL plans a prepared statement for any values and keeps that plan. On
 * a relation that was still small, every index looked equally cheap and it
 * could keep one that reads all the graph has recorded. SQLite, once analyzed,
 * read every open interval of the graph to close one edge's. Each case plans
 * what the store sent, and shows as a control that the same statement without
 * the part that decides the index does not get this plan.
 */
import { PGlite } from "@electric-sql/pglite";
import BetterSqlite3 from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import {
  generatePostgresDDL,
  generateSqliteDDL,
} from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { createSqliteBackend } from "../src/backend/sqlite";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const Tag = defineNode("Tag", { schema: z.object({ label: z.string() }) });
const links = defineEdge("links", { schema: z.object({ rank: z.number() }) });
const graph = defineGraph({
  id: "recorded_interval_close_plan",
  nodes: { Item: { type: Item }, Tag: { type: Tag } },
  edges: { links: { type: links, from: [Item], to: [Item] } },
  identity: { sameIdAcrossKinds: "ignore" },
});

/** Opens a history store holding `edgeCount` edges, and one more it returns. */
async function seed(backend: GraphBackend, edgeCount: number) {
  const [store] = await createStoreWithSchema(graph, backend, {
    history: true,
  });
  const from = await store.nodes.Item.create({ label: "from" });
  const to = await store.nodes.Item.create({ label: "to" });
  await store.edges.links.bulkInsert(
    Array.from({ length: edgeCount }, (_, rank) => ({
      from,
      to,
      props: { rank },
    })),
  );
  const edge = await store.edges.links.create(from, to, { rank: 0 });
  return { store, from, edge };
}

it("closes intervals by key on PostgreSQL when planned on empty relations", async () => {
  const client = await PGlite.create();
  try {
    await client.exec(generatePostgresDDL().join("\n\n"));
    const sent: string[] = [];
    const backend = createPostgresBackend(
      drizzlePglite(client, {
        logger: { logQuery: (text) => sent.push(text) },
      }),
      { vector: false },
    );
    const { store, from, edge } = await seed(backend, 0);
    sent.length = 0;
    await store.transaction(async (tx) => {
      const tag = await tx.nodes.Tag.create({ label: "tag" });
      await tx.nodes.Item.update(from.id, { label: "changed" });
      await tx.edges.links.update(edge.id, { rank: 1 });
      await tx.identity.assertSame(from, tag);
    });
    const commit = requireDefined(
      sent.find((text) => text.includes("recorded_commit AS")),
    );
    // A commit of many rows is the same statement, and so has the same plan.
    sent.length = 0;
    for (const count of [1, 40]) {
      await store.nodes.Item.bulkUpsertById(
        Array.from({ length: count }, (_, index) => ({
          id: `bulk${index}`,
          props: { label: `${count}` },
        })),
      );
    }
    const bulk = sent.filter((text) => text.includes("recorded_commit AS"));
    expect(bulk).toHaveLength(2);
    expect(new Set(bulk).size).toBe(1);
    await client.exec(`
      TRUNCATE typegraph_recorded_nodes, typegraph_recorded_edges,
        typegraph_recorded_identity_assertions
    `);
    async function indexesOf(text: string): Promise<readonly string[]> {
      // The extended protocol would ask for a value for every parameter.
      const [explained] = await client.exec(`EXPLAIN (GENERIC_PLAN) ${text}`);
      const plan = JSON.stringify(explained?.rows);
      return [
        ...new Set(
          [...plan.matchAll(/typegraph_(recorded_\w+_(?:idx|pkey))/g)].map(
            ([, index]) => requireDefined(index),
          ),
        ),
      ].toSorted();
    }
    const byKey = [
      "recorded_clock_pkey",
      "recorded_edges_entity_idx",
      "recorded_edges_pkey",
      "recorded_identity_assertions_entity_idx",
      "recorded_identity_assertions_pkey",
      "recorded_nodes_entity_idx",
      "recorded_nodes_pkey",
    ];
    expect(await indexesOf(commit)).toEqual(byKey);
    const unordered = commit.replaceAll(
      /ORDER BY candidate\.recorded_from DESC.*\n\s*LIMIT 1/g,
      "",
    );
    expect(unordered).not.toBe(commit);
    expect(await indexesOf(unordered)).not.toEqual(byKey);
  } finally {
    await client.close();
  }
}, 60_000);

it("closes an edge's interval by key on SQLite, analyzed or not", async () => {
  const client = new BetterSqlite3(":memory:");
  try {
    for (const ddl of generateSqliteDDL()) client.exec(ddl);
    const prepare = client.prepare.bind(client);
    const prepared: string[] = [];
    client.prepare = (text: string) => {
      prepared.push(text);
      return prepare(text);
    };
    const backend = createSqliteBackend(drizzleSqlite(client), {
      executionProfile: { isSync: true },
    });
    const { store, edge } = await seed(backend, 2000);
    await store.edges.links.update(edge.id, { rank: 1 });
    const close = requireDefined(
      prepared.findLast((text) =>
        text.includes('UPDATE "typegraph_recorded_edges"'),
      ),
    );
    const planOf = (text: string): string =>
      prepare(`EXPLAIN QUERY PLAN ${text}`)
        .all(...Array.from(text.matchAll(/\?/g), () => "value"))
        .map((row) => (row as Readonly<{ detail: string }>).detail)
        .join("\n");
    const byKey =
      /typegraph_recorded_edges_entity_idx \(graph_id=\? AND kind=\? AND id=\?\)/;
    expect(planOf(close)).toMatch(byKey);
    client.exec("ANALYZE");
    expect(planOf(close)).toMatch(byKey);
    const withoutKind = close.replace("AND kind = ?", "");
    expect(withoutKind).not.toBe(close);
    expect(planOf(withoutKind)).not.toMatch(byKey);
  } finally {
    client.close();
  }
});
