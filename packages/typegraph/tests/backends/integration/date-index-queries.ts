import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, ValidationError } from "../../../src";
import { defineNodeIndex } from "../../../src/indexes";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledStatementSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import {
  type InspectableStore,
  type IntegrationTestContext,
} from "./test-context";

/**
 * What queries return through a declared date index (#927), with the same
 * queries on a graph that declares no index as the oracle: PostgreSQL reads
 * the indexed property through the expression the index is built from, and the
 * other graph through the ordinary cast.
 */

const Reading = defineNode("IndexedDateReading", {
  schema: z.object({
    label: z.string(),
    at: z.date().optional(),
    info: z.object({ at: z.date() }).optional(),
  }),
});

/** Another kind in the same table, whose `at` is ordinary text. */
const Note = defineNode("IndexedDateNote", {
  schema: z.object({ at: z.string() }),
});

/** A kind of its own: once built, its index refuses a date with no offset. */
const Strict = defineNode("IndexedDateStrict", {
  schema: z.object({ label: z.string(), at: z.date() }),
});

const AT_INDEX = "idx_indexed_date_reading_at";
const STRICT_INDEX = "idx_indexed_date_strict_at";

const nodes = {
  IndexedDateReading: { type: Reading },
  IndexedDateNote: { type: Note },
};

const indexedGraph = defineGraph({
  id: "date_index_queries",
  nodes,
  edges: {},
  indexes: [
    defineNodeIndex(Reading, { name: AT_INDEX, fields: ["at"] }),
    defineNodeIndex(Reading, {
      name: "idx_indexed_date_reading_info_at",
      fields: [["info", "at"] as const],
    }),
  ],
});

const plainGraph = defineGraph({
  id: "date_index_queries_plain",
  nodes,
  edges: {},
});

const strictGraph = defineGraph({
  id: "date_index_queries_strict",
  nodes: { IndexedDateStrict: { type: Strict } },
  edges: {},
  indexes: [defineNodeIndex(Strict, { name: STRICT_INDEX, fields: ["at"] })],
});

type ReadingStore =
  InspectableStore<typeof indexedGraph> | InspectableStore<typeof plainGraph>;

const YEAR_BOUNDARIES = [
  "0001-01-01T00:00:00.000Z",
  "0099-12-31T23:59:59.999Z",
  "1969-12-31T23:59:59.999Z",
  "1970-01-01T00:00:00.000Z",
  "2023-12-31T23:59:59.999Z",
  "2024-01-01T00:00:00.000Z",
  "2024-01-01T00:00:00.001Z",
  "2024-02-29T12:00:00.000Z",
  "9999-12-31T23:59:59.999Z",
].map((text) => new Date(text));

const GENERATED = fc.sample(
  fc.oneof(
    fc.date({
      min: new Date("0001-01-02T00:00:00.000Z"),
      max: new Date("9999-12-30T00:00:00.000Z"),
      noInvalidDate: true,
    }),
    // Dense around one instant, so neighbours differ only in milliseconds.
    fc
      .integer({ min: -5, max: 5 })
      .map((offset) => new Date(Date.UTC(2024, 0, 1) + offset)),
  ),
  { seed: 927, numRuns: 40 },
);

const INSTANTS = [...YEAR_BOUNDARIES, ...GENERATED];

/** The text of an instant at `minutes` east of UTC, with `suffix` after it. */
function atOffset(instant: Date, minutes: number, suffix: string): string {
  const local = new Date(instant.getTime() + minutes * 60_000).toISOString();
  return `${local.slice(0, -1)}${suffix}`;
}

/**
 * Forms a release before 0.76 could leave in storage, each with an explicit
 * offset. They denote instants between, equal to and adjacent to `INSTANTS`.
 */
const OLD_FORMS = [
  "2024-01-01T00:00:00Z",
  "2024-01-01T00:00Z",
  "2024-01-01 00:00:00+00",
  "2024-01-01t00:00:00.5z",
  "2024-01-01T00:00:00.000500Z",
  "2024-01-01T00:00:00.0009999Z",
  atOffset(requireDefined(INSTANTS[5]), 330, "+05:30"),
  atOffset(requireDefined(INSTANTS[6]), -480, "-0800"),
  atOffset(requireDefined(INSTANTS[4]), 60, "+01"),
] as const;

async function plant(
  store: Readonly<{
    graphId: string;
    backend: InspectableStore<typeof plainGraph>["backend"];
  }>,
  id: string,
  props: Readonly<Record<string, unknown>>,
): Promise<void> {
  const executeStatement = requireDefined(store.backend.executeStatement);
  const { nodesTable } = createSqlSchema(store.backend.tableNames);
  await executeStatement(
    asCompiledStatementSql(
      sql`UPDATE ${nodesTable} SET props = ${JSON.stringify(props)} WHERE graph_id = ${store.graphId} AND id = ${id}`,
    ),
  );
}

async function seed(store: ReadingStore): Promise<void> {
  const readings = store.nodes.IndexedDateReading;
  await readings.bulkCreate([
    ...INSTANTS.map((at, index) => ({
      id: `i${index}`,
      props: { label: `i${index}`, at, info: { at } },
    })),
    { id: "missing", props: { label: "missing" } },
    { id: "null", props: { label: "null" } },
    ...OLD_FORMS.map((_, index) => ({
      id: `old${index}`,
      props: { label: `old${index}`, at: new Date(0) },
    })),
  ]);
  // eslint-disable-next-line unicorn/no-null -- the JSON null under test
  await plant(store, "null", { label: "null", at: null });
  for (const [index, at] of OLD_FORMS.entries()) {
    await plant(store, `old${index}`, { label: `old${index}`, at });
  }
  // The same property name on another kind holds text that is no date at all.
  await store.nodes.IndexedDateNote.create({ at: "tomorrow, maybe" });
}

/** The labels a query returns, sorted: what it matches, whatever the plan. */
async function labels(
  query: Readonly<{ execute: () => Promise<readonly string[]> }>,
): Promise<readonly string[]> {
  const rows = await query.execute();
  return rows.toSorted();
}

/** What `run` returns, or every message of the error it fails with. */
async function outcome(
  run: () => Promise<readonly string[]>,
): Promise<readonly string[] | string> {
  try {
    return await run();
  } catch (error) {
    const messages: string[] = [];
    let cause: unknown = error;
    while (cause instanceof Error) {
      messages.push(cause.message);
      cause = cause.cause;
    }
    return messages.join("\n");
  }
}

async function answers(store: ReadingStore) {
  const readings = () => store.query().from("IndexedDateReading", "r");
  const probes = [
    ...YEAR_BOUNDARIES,
    ...GENERATED.slice(0, 6),
    new Date("2024-01-01T00:00:00.500Z"),
  ];
  const byOperand: unknown[] = [];
  for (const [index, operand] of probes.entries()) {
    const other = requireDefined(probes[(index * 7 + 3) % probes.length]);
    const [low, high] = operand <= other ? [operand, other] : [other, operand];
    byOperand.push({
      operand,
      eq: await labels(
        readings()
          .whereNode("r", (r) => r.at.eq(operand))
          .select((c) => c.r.label),
      ),
      neq: await labels(
        readings()
          .whereNode("r", (r) => r.at.neq(operand))
          .select((c) => c.r.label),
      ),
      in: await labels(
        readings()
          .whereNode("r", (r) => r.at.in([operand, other]))
          .select((c) => c.r.label),
      ),
      lt: await labels(
        readings()
          .whereNode("r", (r) => r.at.lt(operand))
          .select((c) => c.r.label),
      ),
      gte: await labels(
        readings()
          .whereNode("r", (r) => r.at.gte(operand.toISOString()))
          .select((c) => c.r.label),
      ),
      between: await labels(
        readings()
          .whereNode("r", (r) => r.at.between(low, high))
          .select((c) => c.r.label),
      ),
      nested: await labels(
        readings()
          .whereNode("r", (r) => r.info.get("at").lte(operand))
          .select((c) => c.r.label),
      ),
    });
  }
  const ordered = (direction: "asc" | "desc") =>
    readings()
      .select((c) => ({ label: c.r.label, at: c.r.at }))
      .orderBy("r", "at", direction)
      .orderBy("r", "label", "asc");
  const firstPage = await ordered("asc").paginate({ first: 25 });
  const secondPage = await ordered("asc").paginate({
    first: 25,
    after: requireDefined(firstPage.nextCursor),
  });
  return {
    byOperand,
    isNull: await labels(
      readings()
        .whereNode("r", (r) => r.at.isNull())
        .select((c) => c.r.label),
    ),
    ascending: await ordered("asc").execute(),
    descending: await ordered("desc").execute(),
    firstFive: await ordered("asc").limit(5).execute(),
    pages: [firstPage.data, secondPage.data],
  };
}

export function registerDateIndexQueryIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("queries on an indexed date property (#927)", () => {
    it("return what they return without the index, before and after it is built, for every stored form", async () => {
      const plain = await context.createStore(plainGraph);
      const indexed = await context.createStore(indexedGraph);
      await seed(plain);
      await seed(indexed);

      const expected = await answers(plain);
      const declaredOnly = await answers(indexed);
      const { results } = await indexed.materializeIndexes();
      const built = await answers(indexed);

      expect(expected.ascending).toHaveLength(
        INSTANTS.length + OLD_FORMS.length + 2,
      );
      expect(results.map((entry) => [entry.status, entry.error])).toEqual([
        ["created", undefined],
        ["created", undefined],
      ]);
      expect(declaredOnly).toEqual(expected);
      expect(built).toEqual(expected);
    });

    it("orders canonical dates chronologically and filters them by instant", async () => {
      const store = await context.createStore(indexedGraph);
      await store.nodes.IndexedDateReading.bulkCreate(
        INSTANTS.map((at, index) => ({ props: { label: `i${index}`, at } })),
      );
      await store.materializeIndexes();
      const chronological = INSTANTS.map((at, index) => ({
        time: at.getTime(),
        label: `i${index}`,
      })).toSorted(
        (left, right) =>
          left.time - right.time || (left.label < right.label ? -1 : 1),
      );
      const pivot = new Date("2024-01-01T00:00:00.000Z");

      const rows = await store
        .query()
        .from("IndexedDateReading", "r")
        .select((c) => c.r.label)
        .orderBy("r", "at", "asc")
        .orderBy("r", "label", "asc")
        .execute();
      const after = await store
        .query()
        .from("IndexedDateReading", "r")
        .whereNode("r", (r) => r.at.gt(pivot))
        .select((c) => c.r.label)
        .execute();

      expect(rows).toEqual(chronological.map(({ label }) => label));
      expect(after).toHaveLength(
        chronological.filter(({ time }) => time > pivot.getTime()).length,
      );
    });

    it("leaves another kind free to store any text in a property of the same name", async () => {
      const store = await context.createStore(indexedGraph);
      await store.materializeIndexes();

      const note = await store.nodes.IndexedDateNote.create({ at: "noon" });
      const updated = await store.nodes.IndexedDateNote.update(note.id, {
        at: "2024-01-01",
      });

      expect(updated.at).toBe("2024-01-01");
    });

    it("never answers from a stored date whose text names no instant", async () => {
      const store = await context.createStore(strictGraph);
      const created = await store.nodes.IndexedDateStrict.create({
        label: "zoneless",
        at: new Date(0),
      });
      await plant(store, created.id, { label: "zoneless", at: "2024-01-01" });
      const dates = () =>
        store
          .query()
          .from("IndexedDateStrict", "s")
          .whereNode("s", (s) => s.at.gte(new Date("2023-01-01")))
          .select((c) => c.s.label)
          .execute();

      const queried = await outcome(dates);
      const { results } = await store.materializeIndexes();
      await store.nodes.IndexedDateStrict.update(created.id, {
        at: new Date("2024-01-01T00:00:00.000Z"),
      });
      const repaired = await outcome(dates);

      // PostgreSQL's ordinary cast would read the text in the session's time
      // zone; the index cannot, so the database refuses instead of guessing.
      // SQLite compares the text, with or without an index.
      const refused = store.backend.dialect === "postgres";
      const message =
        "an indexed date needs an explicit UTC offset, got: 2024-01-01";
      expect({
        queried: queried.includes(message) ? "refused" : queried,
        built: results.map((entry) => entry.status),
      }).toEqual(
        refused ?
          { queried: "refused", built: ["failed"] }
        : { queried: ["zoneless"], built: ["created"] },
      );
      expect(repaired).toEqual(["zoneless"]);
    });

    it("bulkFindByIndex finds rows by date, by canonical text and by absence", async () => {
      const store = await context.createStore(indexedGraph);
      const at = new Date("2024-01-01T00:00:00.001Z");
      await store.nodes.IndexedDateReading.bulkCreate([
        { props: { label: "match", at } },
        { props: { label: "near", at: new Date("2024-01-01T00:00:00.002Z") } },
        { props: { label: "missing" } },
      ]);

      const found = await store.nodes.IndexedDateReading.bulkFindByIndex(
        AT_INDEX,
        [
          { props: { at } },
          { props: { at: at.toISOString() as unknown as Date } },
          { props: {} },
          { props: { at: new Date("2025-01-01T00:00:00.000Z") } },
        ],
      );

      expect(
        found.map((matches) => matches.map((match) => match.label)),
      ).toEqual([["match"], ["match"], ["missing"], []]);
    });

    it("bulkFindByIndex refuses a date key no date predicate takes", async () => {
      const store = await context.createStore(indexedGraph);
      const refusals: unknown[] = [];
      for (const refused of [
        "2024-01-01",
        new Date("+010000-01-01T00:00:00.000Z"),
        new Date(Number.NaN),
        7,
      ]) {
        const error = await store.nodes.IndexedDateReading.bulkFindByIndex(
          AT_INDEX,
          [{ props: { at: refused as Date } }],
        ).catch((error_: unknown) => error_);
        refusals.push(error instanceof ValidationError ? "refused" : error);
      }

      expect(refusals).toEqual(["refused", "refused", "refused", "refused"]);
    });
  });
}
