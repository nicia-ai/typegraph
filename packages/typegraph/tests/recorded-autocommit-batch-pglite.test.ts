/**
 * A history store's batch of node creates commits its rows and their history in
 * one statement. The oracle is the same store over a decorated backend, whose
 * batches open a transaction. Both run the same steps on one database, each on
 * a graph of its own, and their outcomes and everything they store are compared.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineGraph,
  defineNode,
  searchable,
  type Store,
} from "../src";
import type * as JsonRows from "../src/utils/json-rows";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";
import {
  openRecordedPaths,
  type RecordedPaths,
  settledOutcome,
  withoutGeneratedValues,
} from "./recorded-autocommit-paths";

const limit = vi.hoisted(() => ({ isExceeded: false }));

vi.mock("../src/utils/json-rows", async (importOriginal) => {
  const actual = await importOriginal<typeof JsonRows>();
  return {
    ...actual,
    fitsOneStatement: ((rows) =>
      !limit.isExceeded &&
      actual.fitsOneStatement(rows)) satisfies typeof actual.fitsOneStatement,
  };
});

const Note = defineNode("Note", {
  schema: z.object({
    title: z.string(),
    nested: z.record(z.string(), z.unknown()).optional(),
  }),
});
/** Owes a uniqueness claim, so its batches stay in a transaction. */
const Keyed = defineNode("Keyed", { schema: z.object({ title: z.string() }) });
/** Has a search row, so its batches stay in a transaction. */
const Searched = defineNode("Searched", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});

function noteGraph<const Id extends string>(id: Id) {
  return defineGraph({
    id,
    nodes: {
      Note: { type: Note },
      Keyed: {
        type: Keyed,
        unique: [
          {
            name: "keyed_title",
            fields: ["title"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      Searched: { type: Searched },
    },
    edges: {},
  });
}
const fusedGraph = noteGraph("recorded_batch_fused");
const portableGraph = noteGraph("recorded_batch_portable");
type NoteStore = Store<typeof fusedGraph> | Store<typeof portableGraph>;

const NOTE_IDS = ["n0", "n1", "n2"] as const;
type NoteId = (typeof NOTE_IDS)[number];

const INVALID = "invalid";

type Row = Readonly<{
  id: NoteId | undefined;
  title: string;
  validFrom: string | undefined;
  validTo: string | undefined;
}>;
type Step =
  | Readonly<{ action: "create" | "insert"; rows: readonly Row[] }>
  /** The `forget` steps delete a row alone, as a foreign writer can. */
  | Readonly<{
      action: "delete" | "hardDelete" | "forgetRow" | "forgetHistory";
      id: NoteId;
    }>;

const row: fc.Arbitrary<Row> = fc.record({
  id: fc.constantFrom(undefined, undefined, ...NOTE_IDS),
  title: fc.oneof(
    { weight: 8, arbitrary: fc.constantFrom("x", 'it\'s "quoted"', "$1 ? 🦊") },
    // The kind's schema refuses it.
    { weight: 1, arbitrary: fc.constant(INVALID) },
  ),
  validFrom: fc.constantFrom(undefined, "2020-01-01T00:00:00.000Z"),
  validTo: fc.constantFrom(undefined, "2100-01-01T00:00:00.000Z"),
});
const rows = fc.array(row, { minLength: 1, maxLength: 4 });
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      action: fc.constantFrom("create" as const, "insert" as const),
      rows,
    }),
  },
  fc.record({
    action: fc.constantFrom(
      "delete" as const,
      "hardDelete" as const,
      "forgetRow" as const,
      "forgetHistory" as const,
    ),
    id: fc.constantFrom(...NOTE_IDS),
  }),
);

function named(id: NoteId): Row {
  return { id, title: id, validFrom: undefined, validTo: undefined };
}
const GENERATED: Row = { ...named("n0"), id: undefined };

const STORED = `
  SELECT to_jsonb(node) - 'graph_id' AS live, to_jsonb(history) - 'graph_id' AS history,
    anchor.revision AS anchored, clock.revision AS revision,
    node.created_at = node.updated_at AS stamped_once,
    history.created_at = node.created_at AS same_history
  FROM typegraph_nodes AS node
  FULL JOIN typegraph_recorded_nodes AS history
    ON history.graph_id = node.graph_id AND history.id = node.id
  JOIN typegraph_recorded_clock AS clock
    ON clock.graph_id = COALESCE(node.graph_id, history.graph_id)
  LEFT JOIN typegraph_recorded_anchors AS anchor
    ON anchor.graph_id = clock.graph_id AND anchor.revision = history.recorded_from
  WHERE clock.graph_id = $1
  ORDER BY COALESCE(node.id, history.id) COLLATE "C", history.recorded_from`;

type Stored = Readonly<
  Record<"live" | "history", Readonly<Record<string, unknown>> | null>
>;

/** Whether a time is there, since the paths ran at different ones. */
const TIMES = new Set(["created_at", "updated_at", "deleted_at", "valid_from"]);

function isFused(text: string): boolean {
  return text.includes('"whole_batch"');
}

function inputs(batch: readonly Row[]) {
  return batch.map(({ id, title, validFrom, validTo }) => ({
    props: {
      title: title === INVALID ? (1 as unknown as string) : title,
      nested: { deep: [title, 1.5] },
    },
    ...(id === undefined ? {} : { id: asNodeId<typeof Note>(id) }),
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validTo === undefined ? {} : { validTo }),
  }));
}

describe("recorded autocommit batch of creates", () => {
  let paths: RecordedPaths<typeof fusedGraph, typeof portableGraph>;

  beforeEach(async () => {
    paths = await openRecordedPaths(fusedGraph, portableGraph);
  });

  afterEach(async () => {
    limit.isExceeded = false;
    await paths.backend.close();
  });

  async function apply(store: NoteStore, step: Step): Promise<unknown> {
    const notes = store.nodes.Note;
    switch (step.action) {
      case "create": {
        const created = await notes.bulkCreate(inputs(step.rows));
        return created.map(({ id, meta, ...node }, index) => ({
          ...node,
          id: step.rows[index]?.id === undefined ? typeof id : id,
          version: meta.version,
          stamped: meta.createdAt === meta.updatedAt,
          startsNow: meta.validFrom === meta.createdAt,
          validTo: meta.validTo,
        }));
      }
      case "insert": {
        return notes.bulkInsert(inputs(step.rows));
      }
      case "delete": {
        return notes.delete(asNodeId<typeof Note>(step.id));
      }
      case "hardDelete": {
        return notes.hardDelete(asNodeId<typeof Note>(step.id));
      }
      case "forgetRow":
      case "forgetHistory": {
        const table = step.action === "forgetRow" ? "nodes" : "recorded_nodes";
        await paths.client.query(
          `DELETE FROM typegraph_${table} WHERE graph_id = $1 AND id = $2`,
          [store.graphId, step.id],
        );
        return undefined;
      }
    }
  }

  async function stored(store: NoteStore): Promise<unknown> {
    const { rows } = await paths.client.query<Stored>(STORED, [store.graphId]);
    const own = (record: Stored["live"]) =>
      record &&
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => {
          if (key === "history_id") return [key, typeof value];
          if (key === "id" && !NOTE_IDS.includes(value as NoteId))
            return [key, "generated"];
          return [key, TIMES.has(key) ? value !== null : value];
        }),
      );
    return rows
      .map(({ live, history, ...facts }) => ({
        ...facts,
        live: own(live),
        history: own(history),
      }))
      .map((entry) => JSON.stringify(entry))
      .toSorted();
  }

  /** What `steps` do on each path, once each graph has a clock. */
  async function bothPaths(steps: readonly Step[]) {
    await paths.clear();
    const results: unknown[] = [];
    for (const store of [paths.fused, paths.portable]) {
      await store.nodes.Note.create({ title: "first" });
      const outcomes: unknown[] = [];
      for (const step of steps)
        outcomes.push(await settledOutcome(() => apply(store, step)));
      results.push({
        outcomes: withoutGeneratedValues(outcomes, store.graphId, []),
        stored: await stored(store),
      });
    }
    return results;
  }

  it("stores, returns and refuses what a batch in a transaction does", async () => {
    let fusedBatches = 0;
    paths.rewriteWith((text) => {
      if (isFused(text)) fusedBatches += 1;
      return text;
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 1, maxLength: 6 }),
        async (steps) => {
          const [fused, portable] = await bothPaths(steps);
          expect(fused).toEqual(portable);
        },
      ),
      { numRuns: propertyRuns({ ci: 80, local: 40 }) },
    );
    expect(fusedBatches).toBeGreaterThan(0);
  }, 60_000);

  it.each([
    [
      "commits part of a batch",
      /HAVING count\(\*\) = \(SELECT count\(\*\) FROM "nodes_image"\)/,
      "",
      // An id that a row no history store has written holds.
      [
        { action: "create", rows: [named("n0")] },
        { action: "forgetHistory", id: "n0" },
        { action: "create", rows: [named("n1"), named("n0"), GENERATED] },
      ],
    ],
    [
      "leaves an earlier row's interval open",
      "last.recorded_to = 9007199254740991",
      "last.recorded_to = -1",
      [
        { action: "create", rows: [named("n0")] },
        { action: "forgetRow", id: "n0" },
        { action: "create", rows: [named("n1"), named("n0")] },
      ],
    ],
    [
      "writes no anchor",
      /(SELECT \$\d+, origin, revision, recorded_at FROM "recorded_commit")/,
      "$1 WHERE FALSE",
      [{ action: "create", rows: [named("n0"), named("n1")] }],
    ],
    [
      "gives a row another's bounds",
      "node.valid_from, node.valid_to",
      "NULL, NULL",
      [{ action: "insert", rows: [named("n0"), named("n1")] }],
    ],
  ] as const satisfies readonly (readonly [
    string,
    string | RegExp,
    string,
    readonly Step[],
  ])[])(
    "the comparison reports a statement that %s",
    async (_name, from, to, steps) => {
      const [fused, portable] = await bothPaths(steps);
      expect(fused).toEqual(portable);
      const rewritten = new Set<boolean>();
      paths.rewriteWith((text) => {
        if (!isFused(text)) return text;
        const changed = text.replace(from, to);
        rewritten.add(changed !== text);
        return changed;
      });
      const [changed, oracle] = await bothPaths(steps);
      expect([...rewritten]).toEqual([true]);
      expect(changed).not.toEqual(oracle);
    },
  );

  it("sends one statement for a batch of any size", async () => {
    const { fused, portable, traffic } = paths;
    await fused.nodes.Note.create({ title: "first" });
    await portable.nodes.Note.create({ title: "first" });
    const texts = new Set<string>();
    for (const size of [1, 2, 300]) {
      const batch = Array.from({ length: size }, () => GENERATED);
      for (const action of ["create", "insert"] as const) {
        const sent = await traffic(() => apply(fused, { action, rows: batch }));
        expect(sent.transactions).toBe(0);
        expect(sent.statements).toHaveLength(1);
        texts.add(requireDefined(sent.statements[0]));
      }
    }
    expect(texts.size).toBe(1);
    const declined = await traffic(() =>
      apply(portable, { action: "create", rows: [GENERATED] }),
    );
    expect(declined.transactions).toBe(1);
    const { rows: counted } = await paths.client.query(
      "SELECT count(*)::int AS live, (SELECT count(DISTINCT recorded_from)::int FROM typegraph_recorded_nodes WHERE graph_id = $1) AS revisions FROM typegraph_nodes WHERE graph_id = $1",
      [fused.graphId],
    );
    // One create, and two batches of each size, each under one revision.
    expect(counted).toEqual([{ live: 1 + 2 * 303, revisions: 7 }]);
  });

  it("leaves to a transaction what the statement does not carry", async () => {
    const { fused, traffic } = paths;
    await fused.nodes.Note.create({ title: "first" });
    const batches: readonly (() => Promise<unknown>)[] = [
      () => fused.nodes.Keyed.bulkCreate([{ props: { title: "a" } }]),
      () => fused.nodes.Searched.bulkCreate([{ props: { title: "a" } }]),
      () =>
        fused.transaction((tx) =>
          tx.nodes.Note.bulkCreate([{ props: { title: "a" } }]),
        ),
    ];
    for (const batch of batches) {
      const sent = await traffic(batch);
      expect(sent.transactions).toBe(1);
      expect(sent.statements.filter((text) => isFused(text))).toEqual([]);
    }
    limit.isExceeded = true;
    const sent = await traffic(() =>
      fused.nodes.Note.bulkCreate([{ props: { title: "large" } }]),
    );
    expect(sent.transactions).toBe(1);
    expect(sent.statements.filter((text) => isFused(text))).toEqual([]);
    const notes = await fused.nodes.Note.find();
    expect(notes.map(({ title }) => title).toSorted()).toEqual([
      "a",
      "first",
      "large",
    ]);
  });

  it("finds each id's last interval by its key when planned on empty relations", async () => {
    const { fused, traffic, client } = paths;
    await fused.nodes.Note.create({ title: "first" });
    const sent = await traffic(() =>
      apply(fused, { action: "create", rows: [GENERATED] }),
    );
    const text = requireDefined(sent.statements.find((sql) => isFused(sql)));
    await paths.clear();
    async function historyIndexes(query: string): Promise<readonly string[]> {
      const [explained] = await client.exec(`EXPLAIN (GENERIC_PLAN) ${query}`);
      return [
        ...JSON.stringify(explained?.rows).matchAll(
          /typegraph_recorded_nodes_\w+_idx/g,
        ),
      ].map(([index]) => index);
    }
    expect(await historyIndexes(text)).toEqual([
      "typegraph_recorded_nodes_entity_idx",
    ]);
    // Without the kind that index does not hold the rest of the key.
    const kindless = text.replace(
      'candidate.kind = "nodes_image".kind AND',
      "",
    );
    expect(kindless).not.toBe(text);
    expect(await historyIndexes(kindless)).not.toEqual([
      "typegraph_recorded_nodes_entity_idx",
    ]);
  });
});
