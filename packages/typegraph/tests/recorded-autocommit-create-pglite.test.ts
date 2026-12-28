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
  createStoreWithSchema,
  defineGraph,
  defineNode,
  StaleVersionError,
  type Store,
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

type Creation = Readonly<{
  props: z.input<typeof Note.schema>;
  validFrom: string | undefined;
  validTo: string | undefined;
}>;

const creation: fc.Arbitrary<Creation> = fc.record({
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
      return transaction(run);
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
  ): Promise<unknown> {
    const { rows } = await client.query<Stored>(STORED, [graphId]);
    return rows.map(({ live, history, anchor, clock, origin, is_last }) => {
      const stamp = live?.["created_at"];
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
        return value === stamp ? "stamped" : value;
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
    for (const { props, validFrom, validTo } of creations) {
      const node = await store.nodes.Note.create(props, {
        ...(validFrom === undefined ? {} : { validFrom }),
        ...(validTo === undefined ? {} : { validTo }),
      });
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

  const PLAIN: Creation = {
    props: { title: "plain" },
    validFrom: undefined,
    validTo: undefined,
  };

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
    async function sentBy(store: typeof fused | typeof portable) {
      statements = [];
      transactions = 0;
      await store.nodes.Note.create(PLAIN.props);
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
    await sentBy(portable);
    expect(await sentBy(portable)).toMatchObject({ fused: 0, transactions: 1 });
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
    const { fused } = await openStores();
    const first = await fused.nodes.Note.create(PLAIN.props);
    await client.exec("UPDATE typegraph_schema_versions SET version = 7");
    await expect(fused.nodes.Note.create(PLAIN.props)).rejects.toBeInstanceOf(
      StaleVersionError,
    );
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
