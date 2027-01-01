/**
 * Declared indexes limited to their own kind on server PostgreSQL: the
 * statements the Store sends are planned on them, and an index over a number
 * that a release before the kind condition built keeps working until it is
 * rebuilt. For dates (#927), the index expression also equals the
 * `timestamptz` cast for every stored form with an explicit offset, in any
 * session time zone.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { defineEdgeIndex, defineNodeIndex } from "../../../src/indexes";
import { getDialect } from "../../../src/query/dialect";
import { jsonPointer } from "../../../src/query/json-pointer";
import { renderSqlInline, sql } from "../../../src/query/sql-fragment";
import { type MaterializeIndexesResult } from "../../../src/store/materialize-indexes";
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

const Reading = defineNode("PlannedReading", {
  schema: z.object({
    x: z.number().optional(),
    on: z.boolean(),
    label: z.string(),
  }),
});
const Remark = defineNode("PlannedRemark", {
  schema: z.object({ x: z.string() }),
});
const weighs = defineEdge("plannedWeighs", {
  schema: z.object({ w: z.number() }),
});

const NUMBER_INDEX = "idx_planned_reading_x";
const BOOLEAN_INDEX = "idx_planned_reading_on";
const EDGE_INDEX = "idx_planned_weighs_w";

const readingGraph = defineGraph({
  id: "number_index_plan",
  nodes: { PlannedReading: { type: Reading }, PlannedRemark: { type: Remark } },
  edges: { plannedWeighs: { type: weighs, from: [Reading], to: [Reading] } },
  indexes: [
    defineNodeIndex(Reading, { name: NUMBER_INDEX, fields: ["x"] }),
    defineNodeIndex(Reading, { name: BOOLEAN_INDEX, fields: ["on"] }),
    defineEdgeIndex(weighs, {
      name: EDGE_INDEX,
      fields: ["w"],
      direction: "out",
    }),
  ],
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

type SentStatement = Readonly<{ text: string; values: readonly unknown[] }>;

/** The probe statement `run` sends, as the driver received it. */
async function probeStatement(
  pool: Pool,
  run: () => Promise<unknown>,
): Promise<Readonly<{ sql: string; params: readonly unknown[] }>> {
  const query = vi.spyOn(pool, "query");
  try {
    await run();
    const sent = query.mock.calls
      .map(([statement]) => statement as unknown as SentStatement)
      .find((statement) => statement.text.includes("probe_idx"));
    const { text, values } = requireDefined(sent);
    return { sql: text, params: values };
  } finally {
    query.mockRestore();
  }
}

async function materializedStatuses(
  store: Readonly<{
    materializeIndexes: () => Promise<MaterializeIndexesResult>;
  }>,
): Promise<readonly string[]> {
  const { results } = await store.materializeIndexes();
  return results.map((entry) => entry.status);
}

describe("PostgreSQL number and boolean indexes", () => {
  it("serve the Store's own statements under a generic plan too, before and after an old index is rebuilt", async (ctx) => {
    if (pool === undefined) {
      ctx.skip();
      return;
    }
    const activePool = pool;
    const [store] = await createStoreWithSchema(
      readingGraph,
      createPostgresBackend(drizzle(activePool)),
    );
    const readings = await store.nodes.PlannedReading.bulkCreate(
      Array.from({ length: 5000 }, (_, index) => ({
        props: {
          x: (index * 1237) % 5000,
          on: index % 500 === 0,
          label: `reading ${index}`,
        },
      })),
    );
    await store.nodes.PlannedReading.create({ on: false, label: "no x" });
    const hub = requireDefined(readings[0]);
    await store.edges.plannedWeighs.bulkCreate(
      readings.map((to, w) => ({ from: hub, to, props: { w } })),
    );
    expect(await materializedStatuses(store)).toEqual([
      "created",
      "created",
      "created",
    ]);

    const query = () => store.query().from("PlannedReading", "r");
    const fromHub = () =>
      query()
        .whereNode("r", (r) => r.id.eq(hub.id))
        .traverse("plannedWeighs", "e", { expand: "none" })
        .whereEdge("e", (edge) => edge.w.eq(7));
    const rareBoolean = query()
      .whereNode("r", (r) => r.on.eq(true))
      .select((fields) => fields.r.label);
    const statements = {
      equality: {
        index: NUMBER_INDEX,
        statement: query()
          .whereNode("r", (r) => r.x.eq(100))
          .select((fields) => fields.r.label),
      },
      range: {
        index: NUMBER_INDEX,
        statement: query()
          .whereNode("r", (r) => r.x.between(100, 110))
          .select((fields) => fields.r.label),
      },
      ascending: {
        index: NUMBER_INDEX,
        statement: query()
          .select((fields) => fields.r.label)
          .orderBy("r", "x", "asc")
          .limit(3),
      },
      descending: {
        index: NUMBER_INDEX,
        statement: query()
          .select((fields) => fields.r.label)
          .orderBy("r", "x", "desc")
          .limit(3),
      },
      edge: {
        index: EDGE_INDEX,
        statement: fromHub()
          .to("PlannedReading", "t")
          .select((fields) => fields.t.label),
      },
      recursiveEdge: {
        index: EDGE_INDEX,
        statement: fromHub()
          .recursive({ maxHops: 2 })
          .to("PlannedReading", "t")
          .select((fields) => fields.t.label),
      },
    };
    const expectServed = async (state: string) => {
      const absent = await probeStatement(activePool, () =>
        store.nodes.PlannedReading.bulkFindByIndex(NUMBER_INDEX, [
          { props: {} },
        ]),
      );
      // Half of a boolean's values match an unknown operand, so only a custom
      // plan, which sees the rare value, prefers this index.
      expect(
        await explain(activePool, "force_custom_plan", rareBoolean.toSQL()),
        `${state}: boolean`,
      ).toContain(BOOLEAN_INDEX);
      for (const mode of ["force_custom_plan", "force_generic_plan"]) {
        for (const statement of [statements.ascending, statements.descending]) {
          expect(
            await explain(activePool, mode, statement.statement.toSQL()),
            `${state}: ordered under ${mode}`,
          ).not.toContain("Sort Key:");
        }
        for (const [label, { index, statement }] of Object.entries(
          statements,
        )) {
          const plan = await explain(activePool, mode, statement.toSQL());
          expect(plan, `${state}: ${label} under ${mode}`).toContain(index);
        }
        expect(
          await explain(activePool, mode, absent),
          `${state}: bulkFindByIndex under ${mode}`,
        ).toContain(NUMBER_INDEX);
      }
    };

    await expectServed("built");

    // The definition every release before the kind condition built.
    await activePool.query(`DROP INDEX "${NUMBER_INDEX}"`);
    await activePool.query(
      `CREATE INDEX "${NUMBER_INDEX}" ON typegraph_nodes (graph_id, kind, (((props #>> ARRAY['x']))::numeric))`,
    );
    await activePool.query("ANALYZE typegraph_nodes");
    const writeText = () => store.nodes.PlannedRemark.create({ x: "hello" });

    expect(await materializedStatuses(store)).toEqual([
      "alreadyMaterialized",
      "alreadyMaterialized",
      "alreadyMaterialized",
    ]);
    await expectServed("old definition");
    await expect(writeText()).rejects.toThrow();

    await activePool.query(`DROP INDEX CONCURRENTLY "${NUMBER_INDEX}"`);
    expect(await materializedStatuses(store)).toEqual([
      "created",
      "alreadyMaterialized",
      "alreadyMaterialized",
    ]);
    await expectServed("rebuilt");
    const written = await writeText();
    expect(written.x).toBe("hello");
  });
});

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
    await client.query(`PREPARE declared_index_plan AS ${statement.sql}`);
    const bound = statement.params.map((value) =>
      requireDefined(client.escapeLiteral(String(value))),
    );
    const { rows } = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (COSTS OFF) EXECUTE declared_index_plan(${bound.join(", ")})`,
    );
    // Only this one: the driver still holds the Store's own statements.
    await client.query("DEALLOCATE declared_index_plan");
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("RESET plan_cache_mode");
    client.release();
  }
}
