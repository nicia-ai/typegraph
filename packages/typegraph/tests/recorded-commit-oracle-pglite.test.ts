/**
 * The portable sequence is the oracle for a fused recorded commit.
 *
 * `capabilities.recordedCommit` says how many of a commit's steps an engine
 * fuses. Whatever it says, the same writes must leave the same revisions, the
 * same anchors and the same history rows, and the same corrupt clock must be
 * refused the same way. Each generated sequence runs once per level on a
 * database of its own, under one pinned clock.
 *
 * Mutation check: each mutant below edits one step of the fused statement on
 * its way to the engine, and the oracle must report a divergence on it.
 */
import { PGlite } from "@electric-sql/pglite";
import BetterSqlite3 from "better-sqlite3";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { type RecordedCommitExecution } from "../src/backend/capabilities/recorded-commit";
import {
  generatePostgresDDL,
  generateSqliteDDL,
} from "../src/backend/drizzle/ddl";
import { createPostgresTables } from "../src/backend/drizzle/schema/postgres";
import { createPostgresBackend } from "../src/backend/postgres";
import { createSqliteBackend } from "../src/backend/sqlite";
import type { GraphBackend } from "../src/backend/types";
import type * as CommitStatements from "../src/store/recorded-capture/commit-statements";
import { requireDefined } from "../src/utils/presence";

const rowText = vi.hoisted(() => ({ isTooMuch: false, declined: 0 }));

vi.mock(
  "../src/store/recorded-capture/commit-statements",
  async (importOriginal) => {
    const actual = await importOriginal<typeof CommitStatements>();
    return {
      ...actual,
      recordedCommitStatement: ((...args) => {
        if (!rowText.isTooMuch) return actual.recordedCommitStatement(...args);
        rowText.declined += 1;
        return;
      }) satisfies typeof actual.recordedCommitStatement,
    };
  },
);

const GRAPH_ID = "recorded_commit_oracle";
const CLOCK_START = new Date("2026-06-01T12:00:00.000Z");

const Item = defineNode("Item", {
  schema: z.object({ label: z.string(), nested: z.any().optional() }),
});
const Other = defineNode("Other", { schema: z.object({ label: z.string() }) });
const links = defineEdge("links", {
  schema: z.object({ weight: z.number() }),
});
const cites = defineEdge("cites", {
  schema: z.object({ weight: z.number() }),
});
const graph = defineGraph({
  id: GRAPH_ID,
  nodes: {
    Item: { type: Item, onDelete: "cascade" },
    Other: { type: Other },
  },
  edges: {
    links: { type: links, from: [Item], to: [Item] },
    cites: { type: cites, from: [Item], to: [Item] },
  },
  identity: { sameIdAcrossKinds: "ignore" },
});

type Engine = "sqlite" | "pglite";
type RunSql = (text: string) => Promise<readonly unknown[]>;
type Database = Readonly<{
  backend: GraphBackend;
  run: RunSql;
  /** Statements that touch recorded relations, since the last read. */
  recordedStatements: () => readonly string[];
  close: () => Promise<void>;
}>;

type Rewrite = (statement: string) => string;

const RECORDED_STATEMENT =
  /typegraph_(?:recorded_(?:nodes|edges|clock|anchors|identity)|revision_origins)/;

async function openDatabase(
  engine: Engine,
  recordedCommit: RecordedCommitExecution,
  rewrite: Rewrite = (statement) => statement,
  limits: Readonly<{ maxBindParameters?: number }> = {},
): Promise<Database> {
  const seen: string[] = [];
  const observe = (statement: string): string => {
    if (RECORDED_STATEMENT.test(statement)) seen.push(statement);
    return rewrite(statement);
  };
  const recordedStatements = () => seen.splice(0);
  const capabilities = { recordedCommit, ...limits };
  if (engine === "sqlite") {
    const client = new BetterSqlite3(":memory:");
    for (const ddl of generateSqliteDDL()) client.exec(ddl);
    const prepare = client.prepare.bind(client);
    client.prepare = (text: string) => prepare(observe(text));
    return {
      backend: createSqliteBackend(drizzleSqlite(client), {
        capabilities,
        executionProfile: { isSync: true },
      }),
      run: (text) => {
        const statement = prepare(text);
        if (statement.reader) return Promise.resolve(statement.all());
        statement.run();
        return Promise.resolve([]);
      },
      recordedStatements,
      close: () => {
        client.close();
        return Promise.resolve();
      },
    };
  }
  const client = await PGlite.create();
  await client.exec(generatePostgresDDL().join("\n\n"));
  const observed = <T extends { query: PGlite["query"] }>(target: T): T =>
    new Proxy(target, {
      get(source, property) {
        const value: unknown = Reflect.get(source, property, source);
        if (typeof value !== "function") return value;
        if (property === "query")
          return (text: string, ...rest: unknown[]) =>
            Reflect.apply(value, source, [observe(text), ...rest]) as unknown;
        if (property === "transaction")
          return (body: (tx: T) => unknown) =>
            Reflect.apply(value, source, [
              (tx: T) => body(observed(tx)),
            ]) as unknown;
        return value.bind(source) as unknown;
      },
    });
  return {
    backend: createPostgresBackend(drizzlePglite(observed(client)), {
      vector: false,
      capabilities,
    }),
    run: async (text) => {
      const result = await client.query(text);
      return result.rows;
    },
    recordedStatements,
    close: () => client.close(),
  };
}

const databases: Database[] = [];

async function database(
  ...args: Parameters<typeof openDatabase>
): Promise<Database> {
  const opened = await openDatabase(...args);
  databases.push(opened);
  return opened;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(async () => {
  vi.useRealTimers();
  rowText.isTooMuch = false;
  for (const opened of databases.splice(0)) await opened.close();
});

/** Every recorded fact, without the ids and origin a database draws at random. */
async function recordedState(run: RunSql): Promise<unknown> {
  const read = async (
    table: string,
    order: string,
    drawn: readonly string[] = [],
  ) => {
    const stored = await run(
      `SELECT * FROM typegraph_${table} ORDER BY ${order}`,
    );
    return stored.map((row) => {
      const hidden = new Set(["history_id", "origin", ...drawn]);
      return Object.fromEntries(
        Object.entries(row as Record<string, unknown>).filter(
          ([column]) => !hidden.has(column),
        ),
      );
    });
  };
  return {
    nodes: await read("recorded_nodes", "kind, id, recorded_from, recorded_to"),
    edges: await read("recorded_edges", "id, recorded_from, recorded_to"),
    identity: await read(
      "recorded_identity_assertions",
      "a_id, b_id, recorded_from, recorded_to",
      ["id"],
    ),
    clock: await read("recorded_clock", "graph_id"),
    anchors: await read("recorded_anchors", "revision"),
  };
}

/**
 * Exactly the live rows, tombstones included, are recorded as open, each once
 * and under its own kind. Both paths take what a transaction touched from the
 * same place, so comparing them does not show a mistake made there.
 */
async function expectLiveRowsOpen(run: RunSql): Promise<void> {
  for (const relation of ["nodes", "edges"]) {
    const open = await run(
      `SELECT kind, id, deleted_at IS NULL AS live FROM typegraph_recorded_${relation} WHERE recorded_to = 9007199254740991 ORDER BY kind, id`,
    );
    const live = await run(
      `SELECT kind, id, deleted_at IS NULL AS live FROM typegraph_${relation} ORDER BY kind, id`,
    );
    expect(open).toEqual(live);
  }
}

const NODE_IDS = ["a", "b", "c"] as const;
const EDGE_IDS = ["e", "f"] as const;
const text = fc.constantFrom("x", 'it\'s "quoted"', "$1 ? 🦊", String.raw`\n`);
const edgeKind = fc.constantFrom("links" as const, "cites" as const);
const nodeId = fc.constantFrom(...NODE_IDS);
const edgeId = fc.constantFrom(...EDGE_IDS);

const operation = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant("put"), id: nodeId, text }),
  },
  fc.record({ op: fc.constant("putOther"), id: nodeId, text }),
  fc.record({ op: fc.constant("delete"), id: nodeId }),
  fc.record({ op: fc.constant("purge"), id: nodeId }),
  fc.record({
    op: fc.constant("link"),
    kind: edgeKind,
    id: edgeId,
    from: nodeId,
    to: nodeId,
    weight: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({ op: fc.constant("unlink"), id: edgeId }),
  fc.record({ op: fc.constant("cut"), kind: edgeKind, id: edgeId }),
  fc.record({ op: fc.constant("same"), from: nodeId, to: nodeId }),
  fc.record({
    op: fc.constant("many"),
    count: fc.constantFrom(5, 40),
    text,
  }),
);
type Operation = typeof operation extends fc.Arbitrary<infer T> ? T : never;

const transactions = fc.array(
  fc.record({
    operations: fc.array(operation, { minLength: 1, maxLength: 5 }),
    /** How far the wall clock moves before it: not at all, forward, or back. */
    clockStep: fc.constantFrom(0, 1, 1000, -5000),
  }),
  { minLength: 1, maxLength: 7 },
);
type Transactions =
  typeof transactions extends fc.Arbitrary<infer T> ? T : never;

/**
 * Runs `sequence`, one transaction per element, and returns what each
 * operation did. An operation may be refused (an edge to a missing node); the
 * refusal is part of the outcome and must not depend on the level.
 */
async function runSequence(
  opened: Database,
  sequence: Transactions,
): Promise<readonly string[]> {
  vi.setSystemTime(CLOCK_START);
  const [store] = await createStoreWithSchema(graph, opened.backend, {
    history: true,
  });
  const outcomes: string[] = [];
  for (const { operations, clockStep } of sequence) {
    vi.setSystemTime(Date.now() + clockStep);
    const outcome = await store
      .transaction(async (tx) => {
        const apply = async (step: Operation): Promise<unknown> => {
          switch (step.op) {
            case "put": {
              return tx.nodes.Item.upsertById(step.id, {
                label: step.text,
                // eslint-disable-next-line unicorn/no-null -- a JSON null in props
                nested: { deep: [step.text, 1.5, null] },
              });
            }
            case "putOther": {
              return tx.nodes.Other.upsertById(step.id, {
                label: step.text,
              });
            }
            case "delete": {
              return tx.nodes.Item.delete(step.id as never);
            }
            case "purge": {
              return tx.nodes.Item.hardDelete(step.id as never);
            }
            case "link": {
              return tx.edges[step.kind].bulkUpsertById([
                {
                  id: step.id as string,
                  from: { kind: "Item", id: step.from as string },
                  to: { kind: "Item", id: step.to as string },
                  props: { weight: step.weight },
                },
              ] as never);
            }
            case "unlink": {
              return tx.edges.links.delete(step.id as never);
            }
            case "cut": {
              return tx.edges[step.kind].hardDelete(step.id as never);
            }
            case "same": {
              return tx.identity.assertSame(
                { kind: "Item", id: step.from as string } as never,
                { kind: "Other", id: step.to as string } as never,
              );
            }
            case "many": {
              return tx.nodes.Item.bulkUpsertById(
                Array.from({ length: step.count }, (_, index) => ({
                  id: `m${index}`,
                  props: { label: step.text },
                })),
              );
            }
          }
          throw new Error("unreachable");
        };
        for (const step of operations) await apply(step);
      })
      .then(
        () => "committed",
        (error: unknown) => (error instanceof Error ? error.name : "unknown"),
      );
    outcomes.push(outcome);
  }
  return outcomes;
}

const LEVELS = {
  sqlite: ["atomic-clock"],
  pglite: ["atomic-clock", "single-statement"],
} as const satisfies Record<Engine, readonly RecordedCommitExecution[]>;

async function compareLevels(
  engine: Engine,
  level: RecordedCommitExecution,
  sequence: Transactions,
  rewrite?: Rewrite,
): Promise<
  Readonly<{
    portable: Readonly<{ outcomes: unknown; state: unknown }>;
    fused: Readonly<{ outcomes: unknown; state: unknown }>;
    statements: readonly string[];
  }>
> {
  const portable = await openDatabase(engine, "per-step");
  const fused = await openDatabase(engine, level, rewrite);
  try {
    const portableOutcomes = await runSequence(portable, sequence);
    const fusedOutcomes = await runSequence(fused, sequence);
    await expectLiveRowsOpen(portable.run);
    return {
      portable: {
        outcomes: portableOutcomes,
        state: await recordedState(portable.run),
      },
      fused: {
        outcomes: fusedOutcomes,
        state: await recordedState(fused.run),
      },
      statements: fused.recordedStatements(),
    };
  } finally {
    await portable.close();
    await fused.close();
  }
}

const isFusedCommit = (statement: string) =>
  statement.includes("recorded_commit AS");
const bindCount = (statement: string) =>
  Math.max(
    0,
    ...[...statement.matchAll(/\$(\d+)/g)].map(([, position]) =>
      Number(position),
    ),
  );
const isClockAdvance = (statement: string) =>
  /UPDATE "typegraph_recorded_clock"[\s\S]*RETURNING revision/.test(statement);

/** Creates, updates, deletes and revives, over every relation, in 4 commits. */
const COVERING_SEQUENCE = [
  {
    clockStep: 1,
    operations: [
      { op: "put", id: "a", text: "x" },
      { op: "put", id: "b", text: "x" },
      { op: "putOther", id: "a", text: "x" },
      { op: "link", kind: "links", id: "e", from: "a", to: "b", weight: 1 },
      { op: "same", from: "a", to: "a" },
    ],
  },
  {
    clockStep: 1,
    operations: [
      { op: "put", id: "a", text: String.raw`\n` },
      { op: "link", kind: "links", id: "e", from: "a", to: "b", weight: 2 },
    ],
  },
  { clockStep: 1, operations: [{ op: "unlink", id: "e" }] },
  { clockStep: 1, operations: [{ op: "delete", id: "b" }] },
  { clockStep: 1, operations: [{ op: "put", id: "b", text: "x" }] },
  { clockStep: 1, operations: [{ op: "purge", id: "b" }] },
] as unknown as Transactions;

function putStep(id: string) {
  return { op: "put", id, text: "x" };
}

function linkStep(kind: "links" | "cites") {
  return { op: "link", kind, id: "e", from: "a", to: "b", weight: 1 };
}

it("commits any number of rows in one statement of few parameters", async () => {
  const sequence = [
    { clockStep: 1, operations: [{ op: "many", count: 5, text: "x" }] },
    { clockStep: 1, operations: [{ op: "many", count: 40, text: "y" }] },
  ] as unknown as Transactions;
  const portable = await database("pglite", "per-step");
  const outcomes = await runSequence(portable, sequence);
  // Too few for the 40 rows of the second commit, at one value or more each.
  const maxBindParameters = 32;
  const limited = await database("pglite", "single-statement", undefined, {
    maxBindParameters,
  });
  expect(await runSequence(limited, sequence)).toEqual(outcomes);
  expect(await recordedState(limited.run)).toEqual(
    await recordedState(portable.run),
  );
  const commits = limited
    .recordedStatements()
    .filter((statement) => isFusedCommit(statement));
  expect(commits.length).toBeGreaterThanOrEqual(sequence.length);
  for (const statement of commits)
    expect(bindCount(statement)).toBeLessThanOrEqual(maxBindParameters);
}, 60_000);

it("commits in separate statements when the rows are too much for one", async () => {
  rowText.isTooMuch = true;
  const sequence = COVERING_SEQUENCE;
  const { portable, fused, statements } = await compareLevels(
    "pglite",
    "single-statement",
    sequence,
  );
  expect(rowText.declined).toBeGreaterThan(0);
  expect(fused).toEqual(portable);
  expect(statements.filter((statement) => isFusedCommit(statement))).toEqual(
    [],
  );
}, 60_000);

it("closes many edges of unknown kinds in a statement that reads the graph once", async () => {
  // By id alone each edge's lookup can read all the graph has open, so one
  // statement does it for a few edges and not for many.
  const states: unknown[] = [];
  for (const level of ["per-step", "single-statement"] as const) {
    for (const edgeCount of [3, 12]) {
      const opened = await database("pglite", level);
      vi.setSystemTime(CLOCK_START);
      const [store] = await createStoreWithSchema(graph, opened.backend, {
        history: true,
      });
      const from = await store.nodes.Item.create({ label: "a" }, { id: "a" });
      const to = await store.nodes.Item.create({ label: "b" }, { id: "b" });
      await store.edges.links.bulkInsert(
        Array.from({ length: edgeCount }, (_, weight) => ({
          id: `e${weight}`,
          from,
          to,
          props: { weight },
        })),
      );
      opened.recordedStatements();
      await store.nodes.Item.hardDelete(from.id);
      const closes = opened
        .recordedStatements()
        .filter((statement) =>
          statement.includes('UPDATE "typegraph_recorded_edges"'),
        );
      expect(closes).toHaveLength(1);
      expect(isFusedCommit(requireDefined(closes[0]))).toBe(
        level === "single-statement" && edgeCount === 3,
      );
      await expectLiveRowsOpen(opened.run);
      states.push(await recordedState(opened.run));
    }
  }
  expect(states.slice(2)).toEqual(states.slice(0, 2));
}, 60_000);

it("records a key a database cannot store as the portable sequence does", async () => {
  // A driver binds a lone surrogate as the replacement character. JSON escapes
  // it, which PostgreSQL refuses.
  const id = "\uD800";
  const outcomes: unknown[] = [];
  for (const level of ["per-step", "single-statement"] as const) {
    const opened = await database("pglite", level);
    vi.setSystemTime(CLOCK_START);
    const [store] = await createStoreWithSchema(graph, opened.backend, {
      history: true,
    });
    await store.nodes.Item.create({ label: "kept" }, { id: "\uFFFD" });
    await store.transaction(async (tx) => {
      await tx.nodes.Item.hardDelete(id as never);
    });
    outcomes.push(await recordedState(opened.run));
  }
  expect(outcomes[1]).toEqual(outcomes[0]);
  expect(outcomes[0]).toMatchObject({ nodes: [{ recorded_to: 2 }] });
}, 60_000);

it("keeps its relation names apart from configured tables", async () => {
  const names = {
    nodes: "nodes_image",
    edges: "edges_image",
    recordedNodes: "recorded_commit",
    recordedEdges: "nodes_closed",
    recordedClock: "recorded_lock",
    recordedAnchors: "recorded_anchor",
    recordedIdentityAssertions: "identity_image",
    revisionOrigins: "nodes_opened",
    uniques: "tg_locked_nodes",
    edgeClaims: "tg_written_rows",
    identityAssertions: "tg_deleted_rows",
    identityClosure: "tg_restriction",
    schemaVersions: "tg_fence_probe",
  } as const;
  const tables = createPostgresTables(names);
  const client = await PGlite.create();
  try {
    await client.exec(generatePostgresDDL(tables).join("\n\n"));
    const backend = createPostgresBackend(drizzlePglite(client), {
      vector: false,
      tables,
    });
    vi.setSystemTime(CLOCK_START);
    for (const history of [true, false]) {
      const [store] = await createStoreWithSchema(
        defineGraph({
          id: `renamed_${history}`,
          nodes: { Item: { type: Item } },
          edges: { links: { type: links, from: [Item], to: [Item] } },
        }),
        backend,
        { history },
      );
      const a = await store.nodes.Item.create({ label: "a" }, { id: "a" });
      const b = await store.nodes.Item.create({ label: "b" }, { id: "b" });
      const edge = await store.edges.links.create(a, b, { weight: 1 });
      await store.nodes.Item.update(a.id, { label: "changed" });
      await store.edges.links.update(edge.id, { weight: 2 });
      await expect(store.nodes.Item.delete(b.id)).rejects.toThrow();
      await store.edges.links.delete(edge.id);
      await store.nodes.Item.delete(b.id);
      expect(await store.nodes.Item.find()).toMatchObject([
        { label: "changed" },
      ]);
      expect(await store.edges.links.find()).toEqual([]);
    }
    const { rows } = await client.query(
      `SELECT id, op FROM recorded_commit ORDER BY recorded_from`,
    );
    expect(rows).toEqual([
      { id: "a", op: "create" },
      { id: "b", op: "create" },
      { id: "a", op: "update" },
      { id: "b", op: "delete" },
    ]);
  } finally {
    await client.close();
  }
}, 60_000);

describe.each(["sqlite", "pglite"] as const)("%s", (engine) => {
  it.each(LEVELS[engine])(
    "%s leaves what the portable sequence leaves",
    async (level) => {
      let fusedCommits = 0;
      let refused = 0;
      await fc.assert(
        fc.asyncProperty(transactions, async (sequence) => {
          const { portable, fused, statements } = await compareLevels(
            engine,
            level,
            sequence,
          );
          expect(fused).toEqual(portable);
          fusedCommits += statements.filter((statement) =>
            level === "single-statement" ?
              isFusedCommit(statement)
            : isClockAdvance(statement),
          ).length;
          refused += (portable.outcomes as string[]).filter(
            (outcome) => outcome !== "committed",
          ).length;
        }),
        { numRuns: engine === "sqlite" ? 40 : 6, endOnFailure: true },
      );
      // The comparison is vacuous if the level under test never ran.
      expect(fusedCommits).toBeGreaterThan(0);
      expect(refused).toBeGreaterThanOrEqual(0);
    },
    110_000,
  );

  it("commits the covering sequence identically, with no transaction refused", async () => {
    for (const level of LEVELS[engine]) {
      const { portable, fused } = await compareLevels(
        engine,
        level,
        COVERING_SEQUENCE,
      );
      expect(portable.outcomes).toEqual(
        COVERING_SEQUENCE.map(() => "committed"),
      );
      expect(fused).toEqual(portable);
    }
  }, 60_000);

  it("closes the interval of an edge whose id comes back under another kind", async () => {
    const cut = { op: "cut", kind: "links", id: "e" };
    // A node's own hard delete removes its edges without naming their kind.
    for (const removal of [[cut], [{ op: "purge", id: "a" }, putStep("a")]]) {
      const sequence = [
        {
          clockStep: 1,
          operations: [putStep("a"), putStep("b"), linkStep("links")],
        },
        { clockStep: 1, operations: [...removal, linkStep("cites")] },
      ] as unknown as Transactions;
      for (const level of LEVELS[engine]) {
        const { portable, fused } = await compareLevels(
          engine,
          level,
          sequence,
        );
        expect(portable.outcomes).toEqual(["committed", "committed"]);
        expect(fused).toEqual(portable);
        expect(portable.state).toMatchObject({
          edges: [
            { kind: "links", recorded_from: 1, recorded_to: 2 },
            { kind: "cites", recorded_from: 2 },
          ],
        });
      }
    }
  }, 60_000);

  it.each([
    ["an exhausted revision", "revision = 9007199254740990"],
    ["a revision past the sentinel", "revision = 9007199254740991"],
    ["a negative revision", "revision = -4"],
    ["a clock seeded but never allocated", "revision = 0"],
    [
      "a wall time ahead of the writer",
      "recorded_at = '2027-01-01T00:00:00.000Z'",
    ],
    [
      "a wall time before the floor",
      "recorded_at = '1950-01-01T00:00:00.000Z'",
    ],
    ...(engine === "sqlite" ?
      [
        ["an unreadable wall time", "recorded_at = '2026-02-31T99:00:00.000Z'"],
        [
          "a wall time in another format",
          "recorded_at = '2026-01-01 00:00:00'",
        ],
      ]
    : [
        ["an infinite wall time", "recorded_at = 'infinity'"],
        ["an infinitely old wall time", "recorded_at = '-infinity'"],
      ]),
  ])(
    "decides %s as the portable sequence does",
    async (_name, corruption) => {
      const observed: unknown[] = [];
      for (const level of ["per-step", ...LEVELS[engine]] as const) {
        const opened = await database(engine, level);
        vi.setSystemTime(CLOCK_START);
        const [store] = await createStoreWithSchema(graph, opened.backend, {
          history: true,
        });
        await store.nodes.Item.create({ label: "before" }, { id: "a" });
        await opened.run(`UPDATE typegraph_recorded_clock SET ${corruption}`);
        // A clock moved back must not collide with the anchor it already kept.
        await opened.run("DELETE FROM typegraph_recorded_anchors");
        const outcome = await store.nodes.Item.create(
          { label: "after" },
          { id: "b" },
        ).then(
          () => "committed",
          (error: unknown) => (error instanceof Error ? error.message : "?"),
        );
        observed.push({
          outcome,
          live: await opened.run("SELECT id FROM typegraph_nodes ORDER BY id"),
          state: await recordedState(opened.run),
        });
      }
      const [portable, ...fused] = observed;
      for (const level of fused) expect(level).toEqual(portable);
    },
    60_000,
  );

  it("reads a history row it finds open twice without opening two", async () => {
    // The open interval and its live row can disagree: a store without history
    // over the same tables can remove the row and leave the interval open. The
    // close is what repairs that, so no commit skips it for a new row.
    const open: unknown[] = [];
    for (const level of ["per-step", ...LEVELS[engine]] as const) {
      const opened = await database(engine, level);
      vi.setSystemTime(CLOCK_START);
      const [store] = await createStoreWithSchema(graph, opened.backend, {
        history: true,
      });
      await store.nodes.Item.create({ label: "before" }, { id: "a" });
      await opened.run("DELETE FROM typegraph_nodes WHERE id = 'a'");
      await store.nodes.Item.create({ label: "after" }, { id: "a" });
      open.push(
        await opened.run(
          "SELECT id, op FROM typegraph_recorded_nodes WHERE recorded_to = 9007199254740991",
        ),
      );
    }
    for (const rows of open) expect(rows).toEqual([{ id: "a", op: "update" }]);
  }, 60_000);
});

describe("one statement on PostgreSQL", () => {
  it("runs a small commit as one statement over every relation", async () => {
    const opened = await database("pglite", "single-statement");
    await runSequence(opened, COVERING_SEQUENCE.slice(0, 1));
    opened.recordedStatements();
    vi.setSystemTime(CLOCK_START.getTime() + 60_000);
    const [store] = await createStoreWithSchema(graph, opened.backend, {
      history: true,
    });
    opened.recordedStatements();
    await store.nodes.Item.create({ label: "one" }, { id: "one" });
    const statements = opened.recordedStatements();
    expect(statements).toHaveLength(1);
    expect(statements.filter((statement) => isFusedCommit(statement))).toEqual(
      statements,
    );
  });

  it.each([
    [
      "skips the close",
      (statement: string) =>
        statement.replaceAll(/(AND \w+_last\.recorded_to) =/g, "$1 <>"),
    ],
    [
      "records every change as a create",
      (statement: string) =>
        statement.replaceAll("THEN 'update'", "THEN 'create'"),
    ],
    [
      "ignores a prior tombstone",
      (statement: string) =>
        statement.replaceAll(/AND (\w+_closed)\.deleted_at IS NULL/g, ""),
    ],
    [
      "drops the anchor",
      (statement: string) =>
        statement.replace(
          /(origin, revision, recorded_at\s+FROM recorded_commit)/,
          "$1 WHERE FALSE",
        ),
    ],
    [
      "opens a row for a hard delete's key",
      (statement: string) =>
        statement.replaceAll(/WHERE (\w+_image)\.history_id IS NOT NULL/g, ""),
    ],
  ] as const)(
    "the oracle reports a statement that %s",
    async (_name, mutate) => {
      let mutated = 0;
      const { portable, fused } = await compareLevels(
        "pglite",
        "single-statement",
        COVERING_SEQUENCE,
        (statement) => {
          if (!isFusedCommit(statement)) return statement;
          const result = mutate(statement);
          if (result !== statement) mutated += 1;
          return result;
        },
      );
      expect(mutated).toBeGreaterThan(0);
      expect(fused).not.toEqual(portable);
    },
    60_000,
  );
});
