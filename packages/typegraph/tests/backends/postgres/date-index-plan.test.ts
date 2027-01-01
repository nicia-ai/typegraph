/**
 * A declared date index on server PostgreSQL (#927): its expression equals the
 * `timestamptz` cast for every stored form with an explicit offset, in any
 * session time zone, and the statements the Store sends are planned on it.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { defineNodeIndex } from "../../../src/indexes";
import { getDialect } from "../../../src/query/dialect";
import { jsonPointer } from "../../../src/query/json-pointer";
import { renderSqlInline, sql } from "../../../src/query/sql-fragment";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Event = defineNode("PlannedDateEvent", {
  schema: z.object({ at: z.date(), label: z.string() }),
});

const INDEX_NAME = "idx_planned_date_event_at";

const graph = defineGraph({
  id: "date_index_plan",
  nodes: { PlannedDateEvent: { type: Event } },
  edges: {},
  indexes: [defineNodeIndex(Event, { name: INDEX_NAME, fields: ["at"] })],
});

let pool: Pool | undefined;

beforeAll(async () => {
  if (process.env["POSTGRES_URL"] === undefined) return;
  // One connection, so the plan the test reads is the one its statement got.
  pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await pool.query(generatePostgresMigrationSQL());
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
});

function digits(value: number, length = 2): string {
  return String(value).padStart(length, "0");
}

const storedForm = fc
  .record({
    year: fc.oneof(
      fc.integer({ min: 1, max: 9999 }),
      fc.constantFrom(1, 1970, 2024, 9999),
    ),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
    hour: fc.integer({ min: 0, max: 23 }),
    minute: fc.integer({ min: 0, max: 59 }),
    second: fc.integer({ min: 0, max: 60 }),
    fraction: fc.stringMatching(/^[0-9]{1,12}$/),
    precision: fc.constantFrom("minute", "second", "fraction"),
    separator: fc.constantFrom("T", "t", " "),
    offset: fc.oneof(
      fc.constantFrom("Z", "z", "+00", "-15:59", "+1559"),
      fc.stringMatching(/^[+-](0[0-9]|1[0-5])(:?[0-5][0-9])?$/),
    ),
  })
  .map((parts) => {
    const time = `${digits(parts.hour)}:${digits(parts.minute)}`;
    const precise =
      parts.precision === "minute" ? time
      : parts.precision === "second" ? `${time}:${digits(parts.second)}`
      : `${time}:${digits(Math.min(parts.second, 59))}.${parts.fraction}`;
    return `${digits(parts.year, 4)}-${digits(parts.month)}-${digits(parts.day)}${parts.separator}${precise}${parts.offset}`;
  });

const canonicalForm = fc
  .date({
    min: new Date("0001-01-01T00:00:00.000Z"),
    max: new Date("9999-12-31T23:59:59.999Z"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());

describe("PostgreSQL date index", () => {
  it("reads every stored form with an offset as the timestamptz cast does, in any session time zone", async (ctx) => {
    if (pool === undefined) {
      ctx.skip();
      return;
    }
    const expression = renderSqlInline(
      getDialect("postgres").jsonExtractIndexableDate(
        sql.identifier("props"),
        jsonPointer(["at"]),
      ),
      "postgres",
    );
    const texts = fc.sample(fc.oneof(storedForm, canonicalForm), {
      seed: 927,
      numRuns: 20_000,
    });
    const client = await pool.connect();
    try {
      for (const zone of ["UTC", "America/New_York", "Asia/Kathmandu"]) {
        await client.query("SELECT set_config('TimeZone', $1, false)", [zone]);
        const { rows } = await client.query<Record<string, unknown>>(
          `SELECT count(*)::int AS compared,
                  count(*) FILTER (WHERE (stored::timestamptz) IS DISTINCT FROM (${expression}))::int AS different,
                  min(stored) FILTER (WHERE (stored::timestamptz) IS DISTINCT FROM (${expression})) AS example
             FROM (SELECT stored, jsonb_build_object('at', stored) AS props
                     FROM unnest($1::text[]) AS stored) AS forms`,
          [texts],
        );
        // eslint-disable-next-line unicorn/no-null -- the driver's SQL NULL
        const none = null;
        expect(rows).toEqual([
          { compared: texts.length, different: 0, example: none },
        ]);
      }
      const absent = await client.query<Record<string, unknown>>(
        `SELECT count(${expression})::int AS present FROM (VALUES ('{}'::jsonb), ('{"at": null}'::jsonb)) AS forms(props)`,
      );
      expect(absent.rows).toEqual([{ present: 0 }]);
    } finally {
      await client.query("RESET TimeZone");
      client.release();
    }
  });

  it("serves the Store's own range, equality and order-with-limit statements, under a generic plan too", async (ctx) => {
    if (pool === undefined) {
      ctx.skip();
      return;
    }
    const activePool = pool;
    const [store] = await createStoreWithSchema(
      graph,
      createPostgresBackend(drizzle(activePool)),
    );
    const start = Date.UTC(2020, 0, 1);
    const hours = Array.from(
      { length: 5000 },
      (_, index) => (index * 1237) % 5000,
    );
    const labelAt = (hour: number) => `event ${hours.indexOf(hour)}`;
    await store.nodes.PlannedDateEvent.bulkCreate(
      hours.map((hour, index) => ({
        props: {
          label: `event ${index}`,
          at: new Date(start + hour * 3_600_000),
        },
      })),
    );
    const { results } = await store.materializeIndexes();
    expect(results.map((entry) => entry.status)).toEqual(["created"]);

    const events = () => store.query().from("PlannedDateEvent", "e");
    const from = new Date(start + 100 * 3_600_000);
    const until = new Date(start + 110 * 3_600_000);
    const statements = {
      range: events()
        .whereNode("e", (event) => event.at.between(from, until))
        .select((fields) => fields.e.label),
      equality: events()
        .whereNode("e", (event) => event.at.eq(from))
        .select((fields) => fields.e.label),
      orderWithLimit: events()
        .select((fields) => fields.e.label)
        .orderBy("e", "at", "asc")
        .limit(3),
      orderDescending: events()
        .select((fields) => fields.e.label)
        .orderBy("e", "at", "desc")
        .limit(3),
    };

    const inRange = await statements.range.execute();

    expect({
      range: inRange.length,
      equality: await statements.equality.execute(),
      orderWithLimit: await statements.orderWithLimit.execute(),
    }).toEqual({
      range: 11,
      equality: [labelAt(100)],
      orderWithLimit: [labelAt(0), labelAt(1), labelAt(2)],
    });

    for (const mode of ["force_custom_plan", "force_generic_plan"]) {
      for (const [label, query] of Object.entries(statements)) {
        const plan = await explain(activePool, mode, query.toSQL());
        expect(plan, `${label} under ${mode}`).toContain(INDEX_NAME);
        expect(plan, `${label} under ${mode}`).not.toContain("Sort Key:");
      }
    }
  });
});

/** The plan of `statement` prepared and executed as a driver sends it. */
async function explain(
  pool: Pool,
  planCacheMode: string,
  statement: Readonly<{ sql: string; params: readonly unknown[] }>,
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("SELECT set_config('plan_cache_mode', $1, false)", [
      planCacheMode,
    ]);
    await client.query(`PREPARE date_index_plan AS ${statement.sql}`);
    const bound = statement.params.map((value) =>
      requireDefined(client.escapeLiteral(String(value))),
    );
    const { rows } = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (COSTS OFF) EXECUTE date_index_plan(${bound.join(", ")})`,
    );
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("DEALLOCATE ALL");
    await client.query("RESET plan_cache_mode");
    client.release();
  }
}
