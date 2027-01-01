import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  count,
  defineEdge,
  defineGraph,
  defineNode,
  max,
  subClassOf,
  sum,
} from "../../../src";
import {
  andWhere,
  defineEdgeIndex,
  defineNodeIndex,
} from "../../../src/indexes";
import { type IndexDeclaration } from "../../../src/indexes/types";
import {
  type InspectableStore,
  type IntegrationTestContext,
} from "./test-context";

/**
 * A declared index that reads a number or boolean property must leave every
 * other kind free to store text under the same property name: all kinds share
 * one table, and PostgreSQL extracts these properties with a cast that fails on
 * such text unless it is guarded. Date indexes are covered by `date-index-queries.ts`.
 */

const Quantity = defineNode("IndexedQuantity", {
  schema: z.object({ x: z.number().optional() }),
});
const Measured = defineNode("IndexedMeasured", {
  schema: z.object({
    label: z.string(),
    x: z.number().optional(),
    on: z.boolean().optional(),
  }),
});
const Sampled = defineNode("IndexedSampled", {
  schema: z.object({ label: z.string(), x: z.number().optional() }),
});
const Note = defineNode("IndexedNote", {
  schema: z.object({ label: z.string(), x: z.string(), on: z.string() }),
});
const rated = defineEdge("indexedRated", {
  schema: z.object({ w: z.number(), ok: z.boolean(), label: z.string() }),
});
const remarked = defineEdge("indexedRemarked", {
  schema: z.object({ w: z.string(), ok: z.string(), label: z.string() }),
});

function buildGraph(id: string, indexes: readonly IndexDeclaration[]) {
  return defineGraph({
    id,
    nodes: {
      IndexedQuantity: { type: Quantity },
      IndexedMeasured: { type: Measured },
      IndexedSampled: { type: Sampled },
      IndexedNote: { type: Note },
    },
    edges: {
      indexedRated: { type: rated, from: [Measured], to: [Measured] },
      indexedRemarked: { type: remarked, from: [Note], to: [Note] },
    },
    ontology: [subClassOf(Measured, Quantity), subClassOf(Sampled, Quantity)],
    indexes: [...indexes],
  });
}

type IndexedGraph = ReturnType<typeof buildGraph>;

const DECLARATIONS: readonly Readonly<{
  label: string;
  build: (name: string) => IndexDeclaration;
}>[] = [
  {
    label: "a number key",
    build: (name) => defineNodeIndex(Measured, { name, fields: ["x"] }),
  },
  {
    label: "a boolean key",
    build: (name) => defineNodeIndex(Measured, { name, fields: ["on"] }),
  },
  {
    label: "an ordered number key",
    build: (name) =>
      defineNodeIndex(Measured, {
        name,
        keys: [{ field: "x", direction: "desc" }],
      }),
  },
  {
    label: "a number covering field",
    build: (name) =>
      defineNodeIndex(Measured, {
        name,
        fields: ["label"],
        coveringFields: ["x"],
      }),
  },
  {
    label: "a number where operand",
    build: (name) =>
      defineNodeIndex(Measured, {
        name,
        fields: ["label"],
        where: (where) => andWhere(where.deletedAt.isNull(), where.x.gt(5)),
      }),
  },
  {
    label: "a boolean where operand",
    build: (name) =>
      defineNodeIndex(Measured, {
        name,
        fields: ["label"],
        where: (where) => where.on.eq(true),
      }),
  },
  {
    label: "a number key across the graph",
    build: (name) =>
      defineNodeIndex(Measured, { name, fields: ["x"], scope: "graph" }),
  },
  {
    label: "a number key on an edge",
    build: (name) =>
      defineEdgeIndex(rated, { name, fields: ["w"], direction: "out" }),
  },
  {
    label: "a boolean where operand on an edge",
    build: (name) =>
      defineEdgeIndex(rated, {
        name,
        fields: ["label"],
        where: (where) => where.ok.eq(true),
      }),
  },
];

let sequence = 0;

function uniqueName(): string {
  sequence += 1;
  return `idx_number_boolean_${Date.now().toString(36)}_${sequence}`;
}

/** Writes text under every indexed property name, on other kinds. */
async function writeForeignText(
  store: InspectableStore<IndexedGraph>,
): Promise<void> {
  const note = await store.nodes.IndexedNote.create({
    label: "note",
    x: "hello",
    on: "perhaps",
  });
  await store.nodes.IndexedNote.update(note.id, { x: "12 apples" });
  await store.edges.indexedRemarked.create(note, note, {
    w: "heavy",
    ok: "perhaps",
    label: "remark",
  });
}

const VALUES = [3, 0, -2.5, 10, 9, 1e21, 0.1, 3] as const;

async function seed(store: InspectableStore<IndexedGraph>): Promise<void> {
  const created = await store.nodes.IndexedMeasured.bulkCreate([
    ...VALUES.map((x, index) => ({
      props: { label: `m${index}`, x, on: index % 2 === 0 },
    })),
    { props: { label: "missing" } },
  ]);
  await store.nodes.IndexedSampled.bulkCreate(
    VALUES.map((x, index) => ({ props: { label: `s${index}`, x } })),
  );
  const [first, ...others] = created;
  if (first === undefined) throw new Error("no seed rows");
  await store.edges.indexedRated.bulkCreate(
    others.map((to, index) => ({
      from: first,
      to,
      props: { w: index, ok: index % 2 === 0, label: `r${index}` },
    })),
  );
}

/** What a query returns, as sorted text: what it matches, whatever the plan. */
async function sorted(
  query: Readonly<{ execute: () => Promise<readonly unknown[]> }>,
): Promise<readonly string[]> {
  const rows = await query.execute();
  return rows.map(String).toSorted();
}

async function outcome(
  run: () => Promise<unknown>,
): Promise<"stored" | "refused"> {
  try {
    await run();
    return "stored";
  } catch {
    return "refused";
  }
}

/** Every page of an order by the indexed number, two rows at a time. */
async function pagedLabels(
  store: InspectableStore<IndexedGraph>,
): Promise<readonly string[]> {
  const query = store
    .query()
    .from("IndexedMeasured", "m")
    .whereNode("m", (m) => m.x.isNotNull())
    .select((c) => ({ label: c.m.label, x: c.m.x }))
    .orderBy("m", "x", "asc")
    .orderBy("m", "label", "asc");
  const labels: string[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await query.paginate({
      first: 2,
      ...(after === undefined ? {} : { after }),
    });
    labels.push(...page.data.map(({ label }) => label));
    if (!page.hasNextPage || page.nextCursor === undefined) return labels;
    after = page.nextCursor;
  }
}

async function answers(store: InspectableStore<IndexedGraph>) {
  const measured = () => store.query().from("IndexedMeasured", "m");
  return {
    equal: await sorted(
      measured()
        .whereNode("m", (m) => m.x.eq(3))
        .select((c) => c.m.label),
    ),
    range: await sorted(
      measured()
        .whereNode("m", (m) => m.x.between(-3, 9))
        .select((c) => c.m.label),
    ),
    missing: await sorted(
      measured()
        .whereNode("m", (m) => m.x.isNull())
        .select((c) => c.m.label),
    ),
    boolean: await sorted(
      measured()
        .whereNode("m", (m) => m.on.eq(true))
        .select((c) => c.m.label),
    ),
    ordered: await measured()
      .select((c) => c.m.label)
      .orderBy("m", "x", "desc")
      .orderBy("m", "label", "asc")
      .limit(4)
      .execute(),
    supertype: await sorted(
      store
        .query()
        .from("IndexedQuantity", "q", { expansion: "subclasses" })
        .whereNode("q", (q) => q.x.gte(9))
        .select((c) => `${c.q.kind} ${c.q.x}`),
    ),
    supertypeOrdered: await store
      .query()
      .from("IndexedQuantity", "q", { expansion: "subclasses" })
      .whereNode("q", (q) => q.x.lt(5))
      .select((c) => c.q.x)
      .orderBy("q", "x", "desc")
      .limit(5)
      .execute(),
    paged: await pagedLabels(store),
    aggregated: await measured()
      .groupByNode("m")
      .aggregate({
        total: count("m"),
        on: count("m", { where: (m) => m.on.eq(true) }),
        sum: sum("m", "x", { where: (m) => m.x.lt(100) }),
        max: max("m", "x"),
      })
      .execute()
      .then((rows) => rows.map((row) => JSON.stringify(row)).toSorted()),
    traversed: await sorted(
      measured()
        .traverse("indexedRated", "r", { expand: "none" })
        .whereEdge("r", (r) => r.w.lt(3))
        .to("IndexedMeasured", "t")
        .select((c) => `${c.r.label} ${c.t.label}`),
    ),
    recursive: await sorted(
      measured()
        .traverse("indexedRated", "r", { expand: "none" })
        .whereEdge("r", (r) => r.w.lt(3))
        .recursive({ maxHops: 2 })
        .to("IndexedMeasured", "t")
        .select((c) => c.t.label),
    ),
  };
}

export function registerNumberBooleanIndexIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("indexes over number and boolean properties", () => {
    for (const { label, build } of DECLARATIONS) {
      it(`${label} accepts text in another kind's property of the same name`, async () => {
        const store = await context.createStore(
          buildGraph("number_boolean_indexes", [build(uniqueName())]),
        );

        const { results } = await store.materializeIndexes();
        await writeForeignText(store);

        expect(results.map((entry) => [entry.status, entry.error])).toEqual([
          ["created", undefined],
        ]);
        expect(await store.nodes.IndexedNote.count()).toBe(1);
        expect(await store.edges.indexedRemarked.count()).toBe(1);
      });

      it(`${label} builds over another kind's existing text`, async () => {
        const store = await context.createStore(
          buildGraph("number_boolean_indexes", [build(uniqueName())]),
        );
        await writeForeignText(store);

        const { results } = await store.materializeIndexes();

        expect(results.map((entry) => [entry.status, entry.error])).toEqual([
          ["created", undefined],
        ]);
      });
    }

    it("queries return what they return without the indexes, before and after they are built", async () => {
      const plain = await context.createStore(
        buildGraph("number_boolean_indexes_plain", []),
      );
      const indexed = await context.createStore(
        buildGraph(
          "number_boolean_indexes",
          DECLARATIONS.map(({ build }) => build(uniqueName())),
        ),
      );
      await seed(plain);
      await seed(indexed);

      const expected = await answers(plain);
      const declaredOnly = await answers(indexed);
      const { results } = await indexed.materializeIndexes();
      const built = await answers(indexed);

      expect(expected).toMatchObject({
        equal: ["m0", "m7"],
        missing: ["missing"],
        ordered: ["missing", "m5", "m3", "m4"],
        supertype: [
          "IndexedMeasured 10",
          "IndexedMeasured 1e+21",
          "IndexedMeasured 9",
          "IndexedSampled 10",
          "IndexedSampled 1e+21",
          "IndexedSampled 9",
        ],
        supertypeOrdered: [3, 3, 3, 3, 0.1],
        paged: ["m2", "m1", "m6", "m0", "m7", "m4", "m3", "m5"],
      });
      expect(new Set(results.map((entry) => entry.status))).toEqual(
        new Set(["created"]),
      );
      expect(declaredOnly).toEqual(expected);
      expect(built).toEqual(expected);
    });

    it("bulkFindByIndex finds rows of its own kind by number and by absence", async () => {
      const name = uniqueName();
      const store = await context.createStore(
        buildGraph("number_boolean_indexes", [
          defineNodeIndex(Measured, { name, fields: ["x"] }),
        ]),
      );
      await seed(store);
      await store.materializeIndexes();

      const found = await store.nodes.IndexedMeasured.bulkFindByIndex(name, [
        { props: { x: 10 } },
        { props: {} },
        { props: { x: 11 } },
      ]);

      expect(
        found.map((matches) => matches.map((match) => match.label)),
      ).toEqual([["m3"], ["missing"], []]);
    });

    it("a unique number index across the graph compares every kind", async () => {
      const store = await context.createStore(
        buildGraph("number_boolean_indexes_unique", [
          defineNodeIndex(Measured, {
            name: uniqueName(),
            fields: ["x"],
            scope: "graph",
            unique: true,
          }),
        ]),
      );
      await store.materializeIndexes();
      await store.nodes.IndexedMeasured.create({ label: "first", x: 7 });
      const sameKind = await outcome(() =>
        store.nodes.IndexedMeasured.create({ label: "second", x: 7 }),
      );
      const otherKind = await outcome(() =>
        store.nodes.IndexedSampled.create({ label: "other", x: 7 }),
      );

      const otherText = await outcome(() =>
        store.nodes.IndexedNote.create({ label: "text", x: "7", on: "no" }),
      );

      // SQLite compares stored text with a number as different values.
      expect({ sameKind, otherKind, otherText }).toEqual({
        sameKind: "refused",
        otherKind: "refused",
        otherText: "stored",
      });
    });
  });
}
