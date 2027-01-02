/**
 * The claim release of a node delete never costs the square of its batch,
 * whatever PostgreSQL's statistics say about the tables: a lookup repeated for
 * each row carries one id, not the list, and no join compares every pair. On
 * tables without statistics for the graph it may read the kind once.
 */
import type { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";

import { buildAtomicDeletedNodeClaimReleaseWithSchemaFence } from "../src/backend/drizzle/operations/atomic-node-claims";
import { tables } from "../src/backend/drizzle/schema/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { requireDefined } from "../src/utils/presence";

const GRAPH = "claim_release_plan";
const KIND = "Person";
const TIMESTAMP = "2030-01-01T00:00:00.000Z";
/** Live nodes of the kind, each with one claim. */
const KIND_ROWS = 5000;
const DELETED = 200;
/** Rows one pass over the kind and one lookup per deleted node visit. */
const MAX_ROWS_VISITED = KIND_ROWS + DELETED;
const READ_TABLES = ["typegraph_node_uniques", "typegraph_nodes"] as const;

type PlanNode = Readonly<{
  "Node Type": string;
  "Relation Name"?: string;
  "Index Cond"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  Plans?: readonly PlanNode[];
}>;

function planNodes(node: PlanNode): readonly PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap((child) => planNodes(child))];
}

async function fill(
  client: PGlite,
  graphId: string,
  kind: string,
  count: number,
): Promise<void> {
  await client.query(
    `INSERT INTO typegraph_nodes
       (graph_id, kind, id, props, version, created_at, updated_at)
     SELECT $1, $2, md5(i::text), '{}', 1, now(), now()
     FROM generate_series(1, $3::int) AS i`,
    [graphId, kind, count],
  );
  await client.query(
    `INSERT INTO typegraph_node_uniques
       (graph_id, node_kind, constraint_name, key, node_id, concrete_kind)
     SELECT $1, $2, 'name', 'key-' || i, md5(i::text), $2
     FROM generate_series(1, $3::int) AS i`,
    [graphId, kind, count],
  );
}

let client: PGlite | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
});

describe("the claim release of a node delete", () => {
  it.each(["never", "before the load", "after the load"] as const)(
    "does not grow with the square of the batch on tables analyzed %s",
    async (analyzed) => {
      const local = await createLocalPgliteBackend({ vector: false });
      const engine = local.client;
      client = engine;
      if (analyzed === "before the load") {
        await fill(engine, "another_graph", "Other", KIND_ROWS);
        await engine.exec("ANALYZE");
      }
      await fill(engine, GRAPH, KIND, KIND_ROWS);
      if (analyzed === "after the load") await engine.exec("ANALYZE");
      await engine.query(
        `INSERT INTO typegraph_schema_versions
           (graph_id, version, schema_hash, schema_doc, created_at, is_active)
         VALUES ($1, 1, 'hash', '{}', now(), true)`,
        [GRAPH],
      );
      const deleted = await engine.query<{ id: string }>(
        `UPDATE typegraph_nodes SET deleted_at = $1
         WHERE graph_id = $2 AND id IN (
           SELECT id FROM typegraph_nodes WHERE graph_id = $2 ORDER BY id LIMIT $3
         ) RETURNING id`,
        [TIMESTAMP, GRAPH, DELETED],
      );
      const statement = new PgDialect().sqlToQuery(
        buildAtomicDeletedNodeClaimReleaseWithSchemaFence(
          tables,
          {
            graphId: GRAPH,
            kind: KIND,
            ids: deleted.rows.map((row) => row.id),
            timestamp: TIMESTAMP,
          },
          { graphId: GRAPH, expectedVersion: 1 },
          sql`FOR SHARE`,
        ),
      );
      const explained = await engine.query<{
        "QUERY PLAN": readonly Readonly<{ Plan: PlanNode }>[];
      }>(
        `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.sql}`,
        statement.params,
      );
      const plan = requireDefined(
        requireDefined(explained.rows[0])["QUERY PLAN"][0],
      ).Plan;
      const nodes = planNodes(plan);

      const released = await engine.query(
        "SELECT 1 FROM typegraph_node_uniques WHERE deleted_at IS NOT NULL",
      );
      expect(released.rows).toHaveLength(DELETED);

      // A lookup repeated for each row must not carry the list with it.
      const repeatedLists = nodes.filter(
        (node) =>
          node["Actual Loops"] > 1 &&
          (node["Index Cond"] ?? "").includes("ANY ("),
      );
      expect(repeatedLists).toEqual([]);
      const joinedAway = nodes.reduce(
        (total, node) => total + (node["Rows Removed by Join Filter"] ?? 0),
        0,
      );
      expect(joinedAway).toBe(0);
      for (const table of READ_TABLES) {
        const visited = nodes
          .filter((node) => node["Relation Name"] === table)
          .filter((node) => node["Node Type"] !== "ModifyTable")
          .reduce(
            (total, node) =>
              total +
              (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) *
                node["Actual Loops"],
            0,
          );
        expect(visited).toBeLessThanOrEqual(MAX_ROWS_VISITED);
      }
    },
  );
});
