/**
 * `bulkFindByIndex` on server PostgreSQL: the statement the Store sends seeks
 * the declared index for present and missing values alike. The cross-backend
 * suite covers which rows it returns.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { defineNodeIndex } from "../../../src/indexes";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Product = defineNode("PlannedProbeProduct", {
  schema: z.object({
    sku: z.string().optional(),
    region: z.string(),
    size: z.number(),
  }),
});

const SKU_INDEX = "idx_planned_probe_sku";
const PAIR_INDEX = "idx_planned_probe_region_size";

const graph = defineGraph({
  id: "bulk_find_by_index_plan",
  nodes: { PlannedProbeProduct: { type: Product } },
  edges: {},
  indexes: [
    defineNodeIndex(Product, { name: SKU_INDEX, fields: ["sku"] }),
    defineNodeIndex(Product, { name: PAIR_INDEX, fields: ["region", "size"] }),
  ],
});

type Statement = Readonly<{ text: string; values: readonly unknown[] }>;

let pool: Pool | undefined;

beforeAll(async () => {
  if (process.env["POSTGRES_URL"] === undefined) return;
  pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await pool.query(generatePostgresMigrationSQL());
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
});

describe("bulkFindByIndex on PostgreSQL", () => {
  it("seeks the declared index for every probe, under a generic plan too", async (ctx) => {
    if (pool === undefined) {
      ctx.skip();
      return;
    }
    const activePool = pool;
    const [store] = await createStoreWithSchema(
      graph,
      createPostgresBackend(drizzle(activePool)),
    );
    const products = store.nodes.PlannedProbeProduct;
    await products.bulkCreate(
      Array.from({ length: 5000 }, (_, index) => ({
        props: {
          ...(index < 3 ? {} : { sku: `sku-${index}` }),
          region: `region-${index % 50}`,
          size: index,
        },
      })),
    );
    await store.materializeIndexes();
    await activePool.query("ANALYZE typegraph_nodes");

    async function probe(
      indexName: string,
      items: Parameters<typeof products.bulkFindByIndex>[1],
      limitPerInput?: number,
    ): Promise<Readonly<{ sizes: number[][]; statement: Statement }>> {
      const driverQuery = vi.spyOn(Client.prototype, "query");
      const found = await products.bulkFindByIndex(
        indexName,
        items,
        limitPerInput === undefined ? undefined : { limitPerInput },
      );
      const sent = driverQuery.mock.calls.map((call) => sentStatement(call));
      driverQuery.mockRestore();
      return {
        sizes: found.map((nodes) =>
          nodes.map((node) => node.size).toSorted((a, b) => a - b),
        ),
        statement: requireDefined(
          sent.find(({ text }) => text.includes("probe_idx")),
        ),
      };
    }

    const probes = {
      present: {
        index: SKU_INDEX,
        ...(await probe(SKU_INDEX, [
          { props: { sku: "sku-7", region: "", size: 0 } },
          { props: { sku: "sku-4000", region: "", size: 0 } },
          { props: { sku: "absent", region: "", size: 0 } },
        ])),
        expected: [[7], [4000], []],
      },
      presentAndMissing: {
        index: SKU_INDEX,
        ...(await probe(SKU_INDEX, [
          { props: { sku: "sku-7", region: "", size: 0 } },
          { props: { region: "", size: 0 } },
        ])),
        expected: [[7], [0, 1, 2]],
      },
      twoFields: {
        index: PAIR_INDEX,
        ...(await probe(PAIR_INDEX, [
          { props: { region: "region-9", size: 59 } },
          { props: { region: "region-9", size: 60 } },
        ])),
        expected: [[59], []],
      },
      limited: {
        index: SKU_INDEX,
        ...(await probe(
          SKU_INDEX,
          [{ props: { sku: "sku-7", region: "", size: 0 } }],
          1,
        )),
        expected: [[7]],
      },
    };

    for (const { sizes, expected } of Object.values(probes))
      expect(sizes).toEqual(expected);

    for (const mode of ["force_custom_plan", "force_generic_plan"]) {
      for (const [label, { index, statement }] of Object.entries(probes)) {
        const condition = await indexConditions(
          activePool,
          mode,
          statement,
          index,
        );
        // The kind alone also matches the index; the seek must read the probe.
        expect(condition, `${label} under ${mode}`).toContain("props");
      }
    }
  });
});

/** A driver call as `(text, values)` or as one config object. */
function sentStatement([query, values]: readonly unknown[]): Statement {
  return typeof query === "string" ?
      { text: query, values: (values ?? []) as readonly unknown[] }
    : {
        text: (query as Statement).text,
        values: (query as Partial<Statement>).values ?? [],
      };
}

/** The conditions the plan of `statement` seeks `indexName` with. */
async function indexConditions(
  pool: Pool,
  planCacheMode: string,
  statement: Statement,
  indexName: string,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("SELECT set_config('plan_cache_mode', $1, false)", [
      planCacheMode,
    ]);
    await client.query(`PREPARE probe_plan AS ${statement.text}`);
    const bound = statement.values.map((value) =>
      requireDefined(client.escapeLiteral(String(value))),
    );
    const { rows } = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (COSTS OFF) EXECUTE probe_plan(${bound.join(", ")})`,
    );
    const plan = rows.map((row) => row["QUERY PLAN"]);
    expect(plan.join("\n")).toContain(indexName);
    return plan.filter((line) => line.includes("Index Cond:")).join("\n");
  } finally {
    await client.query("DEALLOCATE ALL");
    await client.query("RESET plan_cache_mode");
    client.release();
  }
}
