/**
 * Row timestamps on node-postgres are read from the text PostgreSQL sends,
 * without a `Date` in between. What a store returns must not depend on that:
 * not on the session's time zone, not on the precision of the stored value,
 * and not on the parsers an application gave its own pool.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig, types } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledReadRowsSql } from "../../../src/query/sql-intent";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "timestamp_text",
  nodes: { Item: { type: Item } },
  edges: {},
});

const INT8_OID = types.builtins.INT8;
/** Fractions PostgreSQL shortens, omits, and that go past a millisecond. */
const STORED = [
  "2026-12-30T09:51:00.120Z",
  "2026-12-30T09:51:00.000Z",
  "0044-03-15T12:00:00.007Z",
] as const;

const pools: Pool[] = [];

function openPool(options: PoolConfig = {}): Pool {
  const pool = new Pool({
    connectionString: TEST_DATABASE_URL,
    max: 1,
    ...options,
  });
  pools.push(pool);
  return pool;
}

async function storeOver(pool: Pool) {
  const [store] = await createStoreWithSchema(
    graph,
    createPostgresBackend(drizzle(pool)),
  );
  return store;
}

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "node-postgres row timestamps",
  () => {
    beforeAll(async () => {
      const setup = openPool();
      await runServerSuiteSetup("timestamp-text", pools, async () => {
        await setup.query(generatePostgresMigrationSQL());
        const store = await storeOver(setup);
        for (const [index, validFrom] of STORED.entries())
          await store.nodes.Item.create(
            { label: validFrom },
            { id: `item-${index}`, validFrom },
          );
      });
    });

    afterAll(async () => {
      for (const pool of pools) await pool.end();
    });

    it.each(["UTC", "Asia/Kolkata", "America/New_York"])(
      "are the stored instants in a session at %s",
      async (timeZone) => {
        const pool = openPool({ options: `-c timezone=${timeZone}` });
        const store = await storeOver(pool);
        // Twice: a pool answers for its parsers from the second query on.
        for (let round = 0; round < 2; round += 1) {
          const nodes = await store.nodes.Item.find();
          expect(
            nodes.map((node) => [node.meta.validFrom, node.label]),
          ).toEqual(nodes.map((node) => [node.label, node.label]));
          expect(nodes).toHaveLength(STORED.length);
        }
      },
    );

    it("cut what a millisecond cannot hold, as Date does", async () => {
      const pool = openPool();
      const backend = createPostgresBackend(drizzle(pool));
      const read = asCompiledReadRowsSql(
        sql`SELECT '2026-12-30 09:51:00.123987+00'::timestamptz AS instant, '2026-12-30 09:51:00.5+00'::timestamptz AS short`,
      );
      for (let round = 0; round < 2; round += 1)
        expect(await backend.execute(read)).toEqual([
          {
            instant: "2026-12-30T09:51:00.123Z",
            short: "2026-12-30T09:51:00.500Z",
          },
        ]);
    });

    it("keep the application's own parsers for other types", async () => {
      const pool = openPool();
      pool.on("connect", (client) => {
        client.setTypeParser(INT8_OID, (text) => `int8 ${text}`);
      });
      const backend = createPostgresBackend(drizzle(pool));
      const read = asCompiledReadRowsSql(sql`SELECT 7::int8 AS seven`);
      for (let round = 0; round < 2; round += 1)
        expect(await backend.execute(read)).toEqual([{ seven: "int8 7" }]);
    });
  },
);
