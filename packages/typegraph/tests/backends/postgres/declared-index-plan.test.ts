/**
 * Declared indexes over numbers, booleans and dates on server PostgreSQL: each
 * index expression equals the plain cast for every valid stored value, the
 * statements the Store sends are planned on the index, and an index over a
 * number that an earlier release built is reported until it is rebuilt.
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
  subClassOf,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { defineEdgeIndex, defineNodeIndex } from "../../../src/indexes";
import { getDialect } from "../../../src/query/dialect";
import { jsonPointer } from "../../../src/query/json-pointer";
import {
  renderSqlInline,
  sql,
  type SqlFragment,
} from "../../../src/query/sql-fragment";
import { sortedReplacer } from "../../../src/schema/canonical";
import { serializeIndexDeclaration } from "../../../src/schema/serializer";
import { type MaterializeIndexesResult } from "../../../src/store/materialize-indexes";
import { sha256Hex } from "../../../src/utils/hash";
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

const Meter = defineNode("PlannedMeter", {
  schema: z.object({ x: z.number().optional() }),
});
const Gauge = defineNode("PlannedGauge", {
  schema: z.object({ x: z.number().optional() }),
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

const numberIndex = defineNodeIndex(Reading, {
  name: NUMBER_INDEX,
  fields: ["x"],
});

const readingGraph = defineGraph({
  id: "number_index_plan",
  nodes: {
    PlannedMeter: { type: Meter },
    PlannedReading: { type: Reading },
    PlannedGauge: { type: Gauge },
    PlannedRemark: { type: Remark },
  },
  edges: { plannedWeighs: { type: weighs, from: [Reading], to: [Reading] } },
  ontology: [subClassOf(Reading, Meter), subClassOf(Gauge, Meter)],
  indexes: [
    numberIndex,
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

type IndexedStore = Readonly<{
  materializeIndexes: () => Promise<MaterializeIndexesResult>;
}>;

async function materializedStatuses(
  store: IndexedStore,
): Promise<readonly string[]> {
  const { results } = await store.materializeIndexes();
  return results.map((entry) => entry.status);
}

function inlinePostgres(fragment: SqlFragment): string {
  return renderSqlInline(fragment, "postgres");
}

/** Puts the number index back as releases up to 0.77 built and recorded it. */
async function restoreOldNumberIndex(pool: Pool): Promise<void> {
  await pool.query(`DROP INDEX "${NUMBER_INDEX}"`);
  await pool.query(
    `CREATE INDEX "${NUMBER_INDEX}" ON typegraph_nodes (graph_id, kind, (((props #>> ARRAY['x']))::numeric))`,
  );
  const signature = await sha256Hex(
    JSON.stringify(
      {
        dialect: "postgres",
        targetTableName: "typegraph_nodes",
        declaration: serializeIndexDeclaration(numberIndex),
      },
      sortedReplacer,
    ),
    16,
  );
  await pool.query(
    "UPDATE typegraph_index_materializations SET signature = $1 WHERE index_name = $2",
    [signature, NUMBER_INDEX],
  );
}

describe("PostgreSQL number and boolean indexes", () => {
  it("read every valid value as the plain cast does, and no other value", async (ctx) => {
    if (pool === undefined) {
      ctx.skip();
      return;
    }
    const dialect = getDialect("postgres");
    const props = sql.identifier("props");
    const x = jsonPointer(["x"]);
    const numbers = fc.sample(
      fc.oneof(
        fc.double({ noNaN: true, noDefaultInfinity: true }).map(String),
        fc.maxSafeInteger().map(String),
        fc.bigInt({ min: -(10n ** 60n), max: 10n ** 60n }).map(String),
        fc.stringMatching(
          /^-?(0|[1-9][0-9]{0,30})(\.[0-9]{1,30})?([eE][+-]?[0-9]{1,3})?$/,
        ),
        fc.constantFrom(
          "-0",
          "0.0",
          "-0.00",
          "1.50",
          "5e-324",
          "1.7976931348623157e308",
        ),
      ),
      { seed: 1123, numRuns: 20_000 },
    );
    const types = {
      number: {
        plain: inlinePostgres(dialect.jsonExtractNumber(props, x)),
        indexable: inlinePostgres(dialect.jsonExtractIndexableNumber(props, x)),
        valid: numbers,
        other: ["true", "false"],
      },
      boolean: {
        plain: inlinePostgres(dialect.jsonExtractBoolean(props, x)),
        indexable: inlinePostgres(
          dialect.jsonExtractIndexableBoolean(props, x),
        ),
        valid: ["true", "false"],
        other: ["0", "1", "1e400"],
      },
    };

    for (const { plain, indexable, valid, other } of Object.values(types)) {
      const compared = await pool.query<Record<string, unknown>>(
        `SELECT count(*)::int AS compared,
                count((${indexable}))::int AS present,
                count(*) FILTER (WHERE (${plain})::text IS DISTINCT FROM (${indexable})::text)::int AS different
           FROM (SELECT jsonb_build_object('x', stored::jsonb) AS props
                   FROM unnest($1::text[]) AS stored) AS forms`,
        [valid],
      );
      expect(compared.rows).toEqual([
        { compared: valid.length, present: valid.length, different: 0 },
      ]);

      const foreign = await pool.query<Record<string, unknown>>(
        `SELECT count((${indexable}))::int AS present
           FROM unnest($1::text[]) AS props_text,
                LATERAL (SELECT props_text::jsonb AS props) AS forms`,
        [
          [
            "{}",
            ...[
              ...other,
              "null",
              '""',
              '"hello"',
              '"12"',
              '"true"',
              '"NaN"',
              "[1]",
              "[true]",
              '{"x": 1}',
            ].map((value) => `{"x": ${value}}`),
          ],
        ],
      );
      expect(foreign.rows).toEqual([{ present: 0 }]);
    }
  });

  it("serve the Store's own statements under a generic plan too, and an old index is reported until it is rebuilt", async (ctx) => {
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
    await store.nodes.PlannedGauge.bulkCreate(
      Array.from({ length: 5000 }, (_, x) => ({ props: { x } })),
    );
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
    const meters = () =>
      store.query().from("PlannedMeter", "m", { expansion: "subclasses" });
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
      supertypeEquality: {
        index: NUMBER_INDEX,
        statement: meters()
          .whereNode("m", (m) => m.x.eq(100))
          .select((fields) => fields.m.x),
      },
      supertypeRange: {
        index: NUMBER_INDEX,
        statement: meters()
          .whereNode("m", (m) => m.x.between(100, 110))
          .select((fields) => fields.m.x),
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
    const absent = await probeStatement(activePool, () =>
      store.nodes.PlannedReading.bulkFindByIndex(NUMBER_INDEX, [{ props: {} }]),
    );
    const present = await probeStatement(activePool, () =>
      store.nodes.PlannedReading.bulkFindByIndex(NUMBER_INDEX, [
        { props: { x: 100 } },
      ]),
    );
    const expectServed = async (state: string) => {
      // Half of a boolean's values match an unknown operand, so only a custom
      // plan, which sees the rare value, prefers this index.
      expect(
        seeks(
          await explain(activePool, "force_custom_plan", rareBoolean.toSQL()),
          BOOLEAN_INDEX,
        ),
        `${state}: boolean`,
      ).toContain("'boolean'");
      for (const mode of ["force_custom_plan", "force_generic_plan"]) {
        for (const { statement } of [
          statements.ascending,
          statements.descending,
        ]) {
          const plan = await explain(activePool, mode, statement.toSQL());
          expect(plan, `${state}: ordered under ${mode}`).toContain(
            NUMBER_INDEX,
          );
          expect(plan, `${state}: ordered under ${mode}`).not.toContain(
            "Sort Key:",
          );
        }
        const {
          ascending: _ascending,
          descending: _descending,
          ...filtered
        } = statements;
        const seeking = {
          ...Object.fromEntries(
            Object.entries(filtered).map(([label, { index, statement }]) => [
              label,
              { index, statement: statement.toSQL() },
            ]),
          ),
          bulkFindByIndex: { index: NUMBER_INDEX, statement: present },
          bulkFindByIndexMissing: { index: NUMBER_INDEX, statement: absent },
        };
        for (const [label, { index, statement }] of Object.entries(seeking)) {
          const plan = await explain(activePool, mode, statement);
          expect(
            seeks(plan, index),
            `${state}: ${label} under ${mode}\n${plan}`,
          ).toContain("'number'");
        }
      }
    };
    const matches = async () => {
      const rows = await statements.supertypeRange.statement.execute();
      return rows.length;
    };
    const writeText = () => store.nodes.PlannedRemark.create({ x: "hello" });

    await expectServed("built");
    expect(await matches()).toBe(22);

    await restoreOldNumberIndex(activePool);
    // Reported on every run, not only the first.
    for (const run of ["first", "second"]) {
      const { results } = await store.materializeIndexes();
      const statuses = results.map((entry) => entry.status);
      expect({ run, statuses }).toEqual({
        run,
        statuses: ["failed", "alreadyMaterialized", "alreadyMaterialized"],
      });
      const message = results[0]?.error?.message;
      expect(message).toContain("is outdated");
      expect(message).toContain(`DROP INDEX CONCURRENTLY "${NUMBER_INDEX}"`);
    }
    expect(await matches()).toBe(22);
    await expect(writeText()).rejects.toThrow();
    // A store still opens over the outdated index.
    await createStoreWithSchema(
      readingGraph,
      createPostgresBackend(drizzle(activePool)),
    );

    // Renamed, the old index keeps serving the old release meanwhile.
    await activePool.query(
      `ALTER INDEX "${NUMBER_INDEX}" RENAME TO "${NUMBER_INDEX}_old"`,
    );
    expect(await materializedStatuses(store)).toEqual([
      "created",
      "alreadyMaterialized",
      "alreadyMaterialized",
    ]);
    await activePool.query(`DROP INDEX CONCURRENTLY "${NUMBER_INDEX}_old"`);
    await expectServed("rebuilt beside the renamed index");

    await restoreOldNumberIndex(activePool);
    await activePool.query(`DROP INDEX CONCURRENTLY "${NUMBER_INDEX}"`);
    expect(await materializedStatuses(store)).toEqual([
      "created",
      "alreadyMaterialized",
      "alreadyMaterialized",
    ]);
    await expectServed("rebuilt after a drop");
    expect(await materializedStatuses(store)).toEqual([
      "alreadyMaterialized",
      "alreadyMaterialized",
      "alreadyMaterialized",
    ]);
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

/**
 * The index conditions of every scan of `index` in `plan`. Naming the index is
 * not enough: a scan can use it for its graph and kind columns alone.
 */
function seeks(plan: string, index: string): string {
  const lines = plan.split("\n");
  return lines
    .filter(
      (line, position) =>
        line.includes("Index Cond:") &&
        lines
          .slice(Math.max(0, position - 1), position)
          .some((scan) => scan.includes(index)),
    )
    .join("\n");
}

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
