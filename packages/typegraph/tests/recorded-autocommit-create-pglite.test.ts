/**
 * A history store's create commits its row and its history in one statement.
 * The oracle is the same store over a decorated backend, whose creates open a
 * transaction, as every custom backend's do. Both run on one database, each on
 * a graph of its own, and everything they store is compared.
 */
import type { PGlite } from "@electric-sql/pglite";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  StaleVersionError,
  type Store,
  TypeGraphError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import { propertyRuns } from "./property/run-budget";

const Note = defineNode("Note", {
  schema: z.object({
    title: z.string(),
    score: z.number().optional(),
    tags: z.array(z.string()).optional(),
    nested: z.record(z.string(), z.unknown()).optional(),
  }),
});

function noteGraph<const Id extends string>(id: Id) {
  return defineGraph({ id, nodes: { Note: { type: Note } }, edges: {} });
}
const fusedGraph = noteGraph("recorded_create_fused");
const portableGraph = noteGraph("recorded_create_portable");

/** Ids a caller names. Two creates of one run can name the same one. */
const SUPPLIED_IDS = ["n0", "n1"] as const;
type SuppliedId = (typeof SUPPLIED_IDS)[number];

type Creation = Readonly<{
  id?: SuppliedId | undefined;
  props: z.input<typeof Note.schema>;
  validFrom: string | undefined;
  validTo: string | undefined;
}>;

const creation: fc.Arbitrary<Creation> = fc.record({
  id: fc.constantFrom(undefined, ...SUPPLIED_IDS),
  props: fc.record(
    {
      title: fc.string({ unit: "grapheme" }).map((text) =>
        // PostgreSQL's jsonb stores no NUL and no lone surrogate.
        text.replaceAll("\0", ""),
      ),
      score: fc.integer(),
      tags: fc.array(fc.constantFrom("a", "'", '"', "$1", "\\", "é")),
      nested: fc.dictionary(fc.constantFrom("k", "k2"), fc.boolean()),
    },
    { requiredKeys: ["title"] },
  ),
  validFrom: fc.constantFrom(undefined, "2020-01-01T00:00:00.000Z"),
  validTo: fc.constantFrom(undefined, "2100-01-01T00:00:00.000Z"),
});

/** What a graph's writers can do to a supplied id between two creates. */
type Step = Readonly<{
  id: SuppliedId;
  /** `forget` deletes the row as a writer that records no history does. */
  action: "create" | "delete" | "hardDelete" | "forget";
}>;
const step: fc.Arbitrary<Step> = fc.record({
  id: fc.constantFrom(...SUPPLIED_IDS),
  action: fc.constantFrom("create", "create", "delete", "hardDelete", "forget"),
});

/** The columns that hold an instant some run chose. */
const TIMES = new Set(["created_at", "updated_at", "deleted_at", "valid_from"]);

/** Reads everything one graph stores, with the values no two runs share. */
const STORED = `
  SELECT to_jsonb(node) AS live, to_jsonb(history) AS history,
    to_jsonb(anchor) AS anchor, to_jsonb(clock) AS clock, owner.origin,
    CAST(anchor.recorded_at AS timestamptz) = CAST(clock.recorded_at AS timestamptz)
      AS is_last
  FROM typegraph_nodes AS node
  FULL JOIN typegraph_recorded_nodes AS history
    ON history.graph_id = node.graph_id AND history.id = node.id
  FULL JOIN typegraph_recorded_anchors AS anchor
    ON anchor.graph_id = history.graph_id AND anchor.revision = history.recorded_from
  JOIN typegraph_recorded_clock AS clock
    ON clock.graph_id = COALESCE(node.graph_id, history.graph_id, anchor.graph_id)
  JOIN typegraph_revision_origins AS owner ON owner.graph_id = clock.graph_id
  WHERE clock.graph_id = $1
  ORDER BY history.recorded_from`;

function isFused(text: string): boolean {
  return text.includes('"inserted_node"');
}

/** A stored row, or `null` where the join found none. */
type StoredRow = Readonly<Record<string, unknown>> | null;
type Stored = Readonly<{
  live: StoredRow;
  history: StoredRow;
  anchor: StoredRow;
  clock: StoredRow;
  origin: string;
  /** Whether the anchor carries the wall time the clock was left at. */
  is_last: boolean | null;
}>;

function noteId(id: SuppliedId) {
  return asNodeId<typeof Note>(id);
}

type Outcome<T> = Readonly<{ value: T }> | Readonly<{ refusal: unknown }>;

/** A result, or everything a caller can branch on in a refusal. */
async function outcomeOf<T>(run: Promise<T>): Promise<Outcome<T>> {
  try {
    return { value: await run };
  } catch (error) {
    if (!(error instanceof TypeGraphError)) throw error;
    const { name, code, message, details } = error;
    return { refusal: { name, code, message, details } };
  }
}

describe("recorded autocommit create", () => {
  let backend: GraphBackend;
  let client: PGlite;
  let statements: string[];
  let transactions: number;
  let rewrite: (text: string) => string;

  beforeEach(async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    ({ backend, client } = local);
    statements = [];
    transactions = 0;
    rewrite = (text) => text;
    const transaction = client.transaction.bind(client);
    client.transaction = (run) => {
      transactions += 1;
      return transaction((tx) => {
        const query = tx.query.bind(tx);
        tx.query = ((text: string, ...rest: readonly unknown[]) => {
          statements.push(text);
          return Reflect.apply(query, tx, [text, ...rest]) as unknown;
        }) as typeof tx.query;
        return run(tx);
      });
    };
    const query = client.query.bind(client);
    client.query = ((text: string, ...rest: readonly unknown[]) => {
      statements.push(text);
      return Reflect.apply(query, client, [rewrite(text), ...rest]) as unknown;
    }) as typeof client.query;
  });

  afterEach(() => backend.close());

  async function openStores() {
    const history = { history: true } as const;
    const [fused] = await createStoreWithSchema(fusedGraph, backend, history);
    const [portable] = await createStoreWithSchema(
      portableGraph,
      deriveBackend(backend, {}),
      history,
    );
    return { fused, portable };
  }

  async function clearRows(): Promise<void> {
    await client.exec(`
      DELETE FROM typegraph_nodes; DELETE FROM typegraph_recorded_nodes;
      DELETE FROM typegraph_recorded_anchors; DELETE FROM typegraph_recorded_clock;
      DELETE FROM typegraph_revision_origins;`);
  }

  /**
   * What a graph stores, with each generated value replaced by what it must
   * equal: an id by the position of its create, a stamp by "stamped" when the
   * row's stamps agree, the origin by whether its own row names it.
   */
  async function normalized(
    graphId: string,
    ids: readonly string[],
    isStamp: (key: string, value: unknown, live: StoredRow) => boolean = (
      _key,
      value,
      live,
    ) => value === live?.["created_at"],
  ): Promise<unknown> {
    const { rows } = await client.query<Stored>(STORED, [graphId]);
    return rows.map(({ live, history, anchor, clock, origin, is_last }) => {
      const own = (key: string, value: unknown): unknown => {
        if (key === "graph_id") return value === graphId;
        if (key === "id") return ids.indexOf(String(value));
        if (key === "history_id") return typeof value;
        if (key === "origin") return value === origin;
        if (key === "recorded_at") {
          // The paths ran at different times. Both store the canonical form.
          const text = String(value);
          return value === anchor?.["recorded_at"] ?
              text === new Date(text).toISOString()
            : typeof value;
        }
        return isStamp(key, value, live) ? "stamped" : value;
      };
      const row = (record: StoredRow) =>
        record &&
        Object.fromEntries(
          Object.entries(record).map(([key, value]) => [key, own(key, value)]),
        );
      return {
        live: row(live),
        history: row(history),
        anchor: row(anchor),
        clock: row(clock),
        is_last,
      };
    });
  }

  async function createAll(
    store: Store<typeof fusedGraph> | Store<typeof portableGraph>,
    creations: readonly Creation[],
  ) {
    const returned: unknown[] = [];
    const ids: string[] = [];
    for (const { id: supplied, props, validFrom, validTo } of creations) {
      const outcome = await outcomeOf(
        store.nodes.Note.create(props, {
          ...(supplied === undefined ? {} : { id: noteId(supplied) }),
          ...(validFrom === undefined ? {} : { validFrom }),
          ...(validTo === undefined ? {} : { validTo }),
        }),
      );
      if ("refusal" in outcome) {
        returned.push(outcome);
        continue;
      }
      const node = outcome.value;
      ids.push(node.id);
      const { id: _id, meta, ...rest } = node;
      returned.push({
        ...rest,
        meta: {
          ...meta,
          createdAt: "stamped",
          updatedAt: meta.updatedAt === meta.createdAt,
          validFrom:
            meta.validFrom === meta.createdAt ? "stamped" : meta.validFrom,
        },
      });
    }
    return { returned, ids };
  }

  async function bothPaths(creations: readonly Creation[]) {
    const { fused, portable } = await openStores();
    await clearRows();
    const results = [];
    for (const store of [fused, portable]) {
      const { returned, ids } = await createAll(store, creations);
      results.push({ returned, stored: await normalized(store.graphId, ids) });
    }
    return results;
  }

  it("stores and returns what a create in a transaction does", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(creation, { minLength: 1, maxLength: 5 }),
        async (creations) => {
          const [fused, portable] = await bothPaths(creations);
          expect(fused).toEqual(portable);
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 25 }) },
    );
  });

  async function runSteps(
    store: Store<typeof fusedGraph> | Store<typeof portableGraph>,
    steps: readonly Step[],
  ): Promise<unknown> {
    const outcomes: unknown[] = [];
    for (const [index, { id, action }] of steps.entries()) {
      const notes = store.nodes.Note;
      switch (action) {
        case "create": {
          const outcome = await outcomeOf(
            notes.create({ title: `step ${index}` }, { id: noteId(id) }),
          );
          outcomes.push(
            "refusal" in outcome ? outcome : (
              {
                version: outcome.value.meta.version,
                title: outcome.value.title,
              }
            ),
          );
          break;
        }
        case "delete": {
          await notes.delete(noteId(id));
          break;
        }
        case "hardDelete": {
          await notes.hardDelete(noteId(id));
          break;
        }
        case "forget": {
          await client.query(
            "DELETE FROM typegraph_nodes WHERE graph_id = $1 AND id = $2",
            [store.graphId, id],
          );
          break;
        }
      }
    }
    // The runs wrote at different times, and which stamps of one row agree
    // depends on how fast they did. Whether a stamp is there does not.
    return {
      outcomes,
      stored: await normalized(
        store.graphId,
        SUPPLIED_IDS,
        (key, value) => TIMES.has(key) && value !== null,
      ),
    };
  }

  /** What `steps` do on each path, and how many creates took one statement. */
  async function bothPathsOfSteps(steps: readonly Step[]) {
    const { fused, portable } = await openStores();
    await clearRows();
    // The first commit starts the clock, which is a transaction's to do.
    for (const store of [fused, portable])
      await store.nodes.Note.create(PLAIN.props, { id: noteId("n0") });
    return [await runSteps(fused, steps), await runSteps(portable, steps)];
  }

  const PLAIN: Creation = {
    props: { title: "plain" },
    validFrom: undefined,
    validTo: undefined,
  };

  it("treats an id its caller names as a create in a transaction does", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 2, maxLength: 6 }),
        async (steps) => {
          const [fused, portable] = await bothPathsOfSteps(steps);
          expect(fused).toEqual(portable);
        },
      ),
      { numRuns: propertyRuns({ ci: 60, local: 25 }) },
    );
  });

  it("the comparison reports an interval left open by an earlier row", async () => {
    const steps: readonly Step[] = [
      { id: "n0", action: "forget" },
      { id: "n0", action: "create" },
    ];
    const [fused, portable] = await bothPathsOfSteps(steps);
    expect(fused).toEqual(portable);

    const check = /IS DISTINCT FROM 9007199254740991/;
    rewrite = (text) =>
      isFused(text) ? text.replace(check, "IS DISTINCT FROM -1") : text;
    const [unchecked, oracle] = await bothPathsOfSteps(steps);
    expect(unchecked).not.toEqual(oracle);
  });

  it("keeps no row when the clock it saw is gone by the time it advances", async () => {
    const { fused } = await openStores();
    await fused.nodes.Note.create(PLAIN.props);
    const failures: unknown[] = [];
    const query = client.query.bind(client);
    client.query = (async (text: string, ...rest: readonly unknown[]) => {
      try {
        return await (Reflect.apply(query, client, [text, ...rest]) as unknown);
      } catch (error) {
        failures.push([
          Reflect.get(error as object, "code"),
          Reflect.get(error as object, "column"),
        ]);
        throw error;
      }
    }) as typeof client.query;
    // The one place the statement reads the clock as it is after its waits.
    rewrite = (text) =>
      isFused(text) ?
        text.replace(/(FROM "recorded_clock_lock"\s+WHERE)/, "$1 FALSE AND")
      : text;
    transactions = 0;
    const node = await fused.nodes.Note.create({ title: "after" });
    expect(failures).toEqual([["23502", "recorded_from"]]);
    expect(transactions).toBe(1);
    const { rows } = await client.query<{ id: string; revision: number }>(
      `SELECT node.id, history.recorded_from::int AS revision
       FROM typegraph_nodes AS node
       JOIN typegraph_recorded_nodes AS history ON history.id = node.id
       ORDER BY history.recorded_from DESC`,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ id: node.id, revision: 2 });
  });

  /** One change to each thing the statement writes. */
  it.each([
    ["the live row", "\n      1, $", "\n      2, $"],
    [
      "the form of the anchor's time",
      'origin, revision, recorded_at FROM "recorded_commit"',
      `origin, revision, replace(recorded_at, 'T', ' ') FROM "recorded_commit"`,
    ],
    ["the interval's operation", "'create'", "'update'"],
    ["the interval's revision", '"recorded_commit".revision, 9', "1, 9"],
    ["the clock", ".revision + 1", ".revision + 2"],
    [
      "the anchor",
      'origin, revision, recorded_at FROM "recorded_commit"',
      `origin, revision, '2001-01-01T00:00:00.000Z' FROM "recorded_commit"`,
    ],
  ] as const)(
    "the comparison reports a change to %s",
    async (_written, from, to) => {
      const rewritten = new Set<boolean>();
      rewrite = (text) => {
        if (!isFused(text)) return text;
        const changed = text.replace(from, to);
        rewritten.add(changed !== text);
        return changed;
      };
      const [fused, portable] = await bothPaths([PLAIN, PLAIN, PLAIN]);
      expect([...rewritten]).toEqual([true]);
      expect(fused).not.toEqual(portable);
    },
  );

  it("sends one statement once the graph has a clock", async () => {
    const { fused, portable } = await openStores();
    async function sentBy(
      store: typeof fused | typeof portable,
      id?: SuppliedId,
    ) {
      statements = [];
      transactions = 0;
      await outcomeOf(
        store.nodes.Note.create(
          PLAIN.props,
          id === undefined ? {} : { id: noteId(id) },
        ),
      );
      const fusedCount = statements.filter((text) => isFused(text)).length;
      return {
        fused: fusedCount,
        others: statements.length - fusedCount,
        transactions,
      };
    }
    expect(await sentBy(fused)).toMatchObject({ fused: 1, transactions: 1 });
    expect(await sentBy(fused)).toEqual({
      fused: 1,
      others: 0,
      transactions: 0,
    });
    expect(await sentBy(fused, "n1")).toEqual({
      fused: 1,
      others: 0,
      transactions: 0,
    });
    // The transaction refuses the taken id.
    // Declining costs the statement alone. The transaction fences the schema
    // once, tries its own insert, and reads the row that has the id.
    expect(await sentBy(fused, "n1")).toEqual({
      fused: 1,
      others: 3,
      transactions: 1,
    });
    await sentBy(portable);
    expect(await sentBy(portable)).toMatchObject({ fused: 0, transactions: 1 });
  });

  /** The indexes of the history a plan for any values reads. */
  async function historyIndexes(query: string): Promise<readonly string[]> {
    // The extended protocol would ask for a value for every parameter.
    const [explained] = await client.exec(`EXPLAIN (GENERIC_PLAN) ${query}`);
    const plan = JSON.stringify(explained?.rows);
    return [...plan.matchAll(/typegraph_recorded_nodes_\w+_idx/g)].map(
      ([index]) => index,
    );
  }

  it("finds an id's last interval by its key when planned on an empty relation", async () => {
    const { fused } = await openStores();
    await fused.nodes.Note.create(PLAIN.props);
    const text = requireDefined(statements.find((sent) => isFused(sent)));
    await clearRows();
    expect(await historyIndexes(text)).toEqual([
      "typegraph_recorded_nodes_entity_idx",
    ]);
    // Without the order the planner has no reason to prefer that index.
    const unordered = text.replace(/ORDER BY recorded_from.*\n\s*LIMIT 1/, "");
    expect(unordered).not.toBe(text);
    expect(await historyIndexes(unordered)).not.toEqual([
      "typegraph_recorded_nodes_entity_idx",
    ]);
  });

  it("leaves a graph whose changes are journaled to the transaction", async () => {
    const { fused } = await openStores();
    await fused.nodes.Note.create(PLAIN.props);
    // Installed by any store that tracks revisions, for the whole database.
    await requireDefined(backend.ensureRevisionChangesJournal)();

    const node = await fused.nodes.Note.create(PLAIN.props);
    const journaled = await client.query<{ revision: number }>(
      `SELECT change.revision::int AS revision
       FROM typegraph_revision_changes AS change
       JOIN typegraph_recorded_nodes AS history
         ON history.id = change.id AND history.recorded_from = change.revision
       WHERE change.id = $1`,
      [node.id],
    );
    expect(journaled.rows).toEqual([{ revision: 2 }]);

    // The backend has learned it and no longer attempts the statement.
    statements = [];
    await fused.nodes.Note.create(PLAIN.props);
    expect(statements.some((text) => isFused(text))).toBe(false);
  });

  it("refuses a session with a transaction-wide snapshot as a transaction does", async () => {
    const { fused, portable } = await openStores();
    for (const store of [fused, portable])
      await store.nodes.Note.create(PLAIN.props);
    await client.exec("SET default_transaction_isolation TO 'repeatable read'");
    const before = await client.query("SELECT id FROM typegraph_nodes");
    for (const store of [fused, portable]) {
      await expect(store.nodes.Note.create(PLAIN.props)).rejects.toThrow(
        "requires read_committed isolation",
      );
    }
    expect(await client.query("SELECT id FROM typegraph_nodes")).toEqual(
      before,
    );
  });

  it("refuses a create inside the store's own open transaction as a transaction does", async () => {
    const { fused, portable } = await openStores();
    for (const store of [fused, portable])
      await store.nodes.Note.create(PLAIN.props);
    const failures: string[] = [];
    for (const store of [fused, portable]) {
      const outcome = store.transaction(async () => {
        await store.nodes.Note.create(PLAIN.props);
      });
      failures.push(
        await outcome.then(
          () => "none",
          (error: unknown) =>
            `${(error as Error).name}: ${(error as Error).message}`,
        ),
      );
    }
    expect(failures[0]).toBe(failures[1]);
    expect(failures[0]).not.toBe("none");
  });

  it("refuses a stale schema version and writes nothing", async () => {
    const { fused, portable } = await openStores();
    const first = await fused.nodes.Note.create(PLAIN.props);
    await portable.nodes.Note.create(PLAIN.props);
    await client.exec("UPDATE typegraph_schema_versions SET version = 7");
    const refusals: unknown[] = [];
    for (const store of [fused, portable]) {
      const outcome = await outcomeOf(store.nodes.Note.create(PLAIN.props));
      expect(outcome).toMatchObject({
        refusal: { name: StaleVersionError.name },
      });
      refusals.push(
        JSON.stringify(outcome).replaceAll(store.graphId, "<graph>"),
      );
    }
    expect(refusals[0]).toEqual(refusals[1]);
    expect(await normalized(fused.graphId, [first.id])).toHaveLength(1);
  });

  it("names the setup that is missing as a create in a transaction does", async () => {
    const { fused, portable } = await openStores();
    for (const store of [fused, portable])
      await store.nodes.Note.create(PLAIN.props);
    await client.exec("DROP TABLE typegraph_recorded_nodes");
    const failureOf = (store: typeof fused | typeof portable) =>
      store.nodes.Note.create(PLAIN.props).then(
        (node) => new Error(`Created ${node.id} without its history.`),
        (error: unknown) => error as Error,
      );
    const fusedError = await failureOf(fused);
    const portableError = await failureOf(portable);
    expect(fusedError.message).not.toContain("without its history");
    expect(fusedError.name).toBe(portableError.name);
    expect(fusedError.message).toBe(portableError.message);
  });
});
