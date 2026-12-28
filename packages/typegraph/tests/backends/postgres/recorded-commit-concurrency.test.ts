/**
 * Fused recorded commits under real contention, on a PostgreSQL server.
 *
 * PGlite has one connection, so it cannot show what a statement that waits for
 * a lock does with the snapshot it took before waiting. These cases can:
 *
 * - writers that fuse the commit, and writers that run the lock, read and
 *   write sequence of earlier releases (`recordedCommit: "per-step"`), share
 *   one graph and must allocate one contiguous run of revisions;
 * - a commit that waits on the clock lock closes the interval the lock's
 *   previous holder opened. Its control embeds the lock under a false claim to
 *   hold the graph's write lock, and must leave two open intervals;
 * - a savepoint rolled back over a flushed commit takes its revision, anchor
 *   and history with it.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import { type RecordedCommitExecution } from "../../../src/backend/capabilities/recorded-commit";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import {
  enterOperation,
  openTransactionSession,
} from "../../../src/store/operation-scope";
import {
  commitRecordedGraph,
  recordedClockAdvisoryLockSql,
} from "../../../src/store/recorded-capture/clock";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows");

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: { knows: { type: knows, from: [Person], to: [Person] } },
  });
}

let openPool: Pool | undefined;

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  openPool = new Pool({ connectionString: TEST_DATABASE_URL, max: 24 });
  await openPool.query(generatePostgresMigrationSQL());
});

afterAll(async () => {
  await openPool?.end();
});

async function openStore(
  graphId: string,
  recordedCommit: RecordedCommitExecution,
) {
  const backend = createPostgresBackend(drizzle(requireDefined(openPool)), {
    vector: false,
    capabilities: { recordedCommit },
  });
  const [store] = await createAdapterStoreWithSchema(
    buildGraph(graphId),
    backend,
    { history: true },
  );
  return { backend, store };
}

async function rows<T>(text: string, graphId: string): Promise<readonly T[]> {
  const result = await requireDefined(openPool).query(text, [graphId]);
  return result.rows as readonly T[];
}

async function countAdvisoryWaiters(): Promise<number | null> {
  const blocked = await requireDefined(openPool).query(
    `SELECT 1 FROM pg_stat_activity
     WHERE datname = current_database() AND wait_event = 'advisory'`,
  );
  return blocked.rowCount;
}

/** Every revision once, no gap, and each entity's intervals an unbroken chain. */
async function expectCoherentHistory(graphId: string, commits: number) {
  const anchors = await rows<{ revision: string }>(
    "SELECT revision FROM typegraph_recorded_anchors WHERE graph_id = $1 ORDER BY revision",
    graphId,
  );
  expect(anchors.map((anchor) => Number(anchor.revision))).toEqual(
    Array.from({ length: commits }, (_, index) => index + 1),
  );
  const [clock] = await rows<{ revision: string }>(
    "SELECT revision FROM typegraph_recorded_clock WHERE graph_id = $1",
    graphId,
  );
  expect(Number(clock?.revision)).toBe(commits);
  const broken = await rows(
    `SELECT id, recorded_to, following FROM (
       SELECT id, recorded_to, lead(recorded_from) OVER (
         PARTITION BY kind, id ORDER BY recorded_from, recorded_to
       ) AS following
       FROM typegraph_recorded_nodes WHERE graph_id = $1
     ) chain
     WHERE coalesce(following, 9007199254740991) <> recorded_to`,
    graphId,
  );
  expect(broken).toEqual([]);
  const mismatched = await rows(
    `SELECT live.id FROM typegraph_nodes live
     LEFT JOIN typegraph_recorded_nodes history
       ON history.graph_id = live.graph_id AND history.kind = live.kind
      AND history.id = live.id AND history.recorded_to = 9007199254740991
     WHERE live.graph_id = $1 AND history.props IS DISTINCT FROM live.props`,
    graphId,
  );
  expect(mismatched).toEqual([]);
}

describe.runIf(process.env["POSTGRES_URL"])("fused recorded commits", () => {
  it.each([
    ["fused writers", ["single-statement"]],
    [
      "fused writers beside writers of an earlier release",
      ["single-statement", "per-step", "atomic-clock"],
    ],
  ] as const)(
    "%s allocate one contiguous run of revisions",
    async (name, levels) => {
      const graphId = `contention_${levels.length}`;
      const WRITERS = 12;
      const ROUNDS = 15;
      const stores: Awaited<ReturnType<typeof openStore>>[] = [];
      for (const level of levels) stores.push(await openStore(graphId, level));
      const seed = requireDefined(stores[0]).store;
      const shared = await seed.nodes.Person.bulkCreate(
        ["s0", "s1", "s2"].map((id) => ({ id, props: { name: "seed" } })),
      );

      await Promise.all(
        Array.from({ length: WRITERS }, async (_, writer) => {
          const { store } = requireDefined(stores[writer % stores.length]);
          for (let round = 0; round < ROUNDS; round += 1) {
            const { id } = requireDefined(
              shared[(writer + round) % shared.length],
            );
            await store.transaction(async (tx) => {
              await tx.nodes.Person.update(id, {
                name: `${writer}:${round}`,
              });
              if (round % 3 === 0) {
                await tx.nodes.Person.create(
                  { name: "own" },
                  { id: `w${writer}-${round}` },
                );
              }
            });
          }
        }),
      );
      expect(name).toBeTruthy();
      await expectCoherentHistory(graphId, 1 + WRITERS * ROUNDS);
    },
    60_000,
  );

  it.each([
    ["taking the lock first closes the interval", false, 1],
    ["embedding it under a false claim leaves two open", true, 2],
  ] as const)(
    "a commit that waits for the clock: %s",
    async (_name, claimsGraphWriteLock, openIntervals) => {
      const graphId = `waiting_${String(claimsGraphWriteLock)}`;
      const { backend, store } = await openStore(graphId, "single-statement");
      await store.nodes.Person.create({ name: "first" }, { id: "p" });
      const schema = createSqlSchema(backend.tableNames);
      const row = requireDefined(await backend.getNode(graphId, "Person", "p"));
      const pool = requireDefined(openPool);
      const holder = await pool.connect();
      try {
        // The holder has the clock lock alone: it replaces p's open interval.
        await holder.query("BEGIN");
        await holder.query(
          "SELECT pg_advisory_xact_lock(hashtext('typegraph:recorded-clock'), hashtext($1))",
          [graphId],
        );
        await holder.query(
          "UPDATE typegraph_recorded_clock SET revision = 2 WHERE graph_id = $1",
          [graphId],
        );
        await holder.query(
          "UPDATE typegraph_recorded_nodes SET recorded_to = 2 WHERE graph_id = $1",
          [graphId],
        );
        await holder.query(
          `INSERT INTO typegraph_recorded_nodes
             SELECT 'held-' || history_id, graph_id, kind, id, props, version,
               valid_from, valid_to, created_at, updated_at, deleted_at,
               2, 9007199254740991, 'update', schema_version, tx_id, meta
             FROM typegraph_recorded_nodes WHERE graph_id = $1`,
          [graphId],
        );
        const waiting = backend.transaction((target) =>
          commitRecordedGraph(
            enterOperation(openTransactionSession(target)).backend,
            schema,
            graphId,
            {
              entries: {
                nodes: [{ image: { historyId: `new-${graphId}`, row } }],
                edges: [],
                edgeKindsCertain: true,
                identity: [],
              },
              holdsGraphWriteLock: claimsGraphWriteLock,
              ownsWriteLock: false,
            },
          ),
        );
        await expect.poll(() => countAdvisoryWaiters()).toBe(1);
        await holder.query("COMMIT");
        await expect(waiting).resolves.toMatchObject({
          wroteEntries: true,
          commit: { revision: 3 },
        });
      } finally {
        holder.release();
      }
      const open = await rows(
        "SELECT recorded_from FROM typegraph_recorded_nodes WHERE graph_id = $1 AND recorded_to = 9007199254740991",
        graphId,
      );
      expect(open).toHaveLength(openIntervals);
    },
  );

  it("leaves an interval alone that a clock-only holder closed first", async () => {
    // A kind removal closes intervals under the clock lock without the graph's
    // write lock, so a commit embedding the lock may wait behind one.
    const graphId = "closed_first";
    const { store } = await openStore(graphId, "single-statement");
    await store.nodes.Person.create({ name: "first" }, { id: "p" });
    const pool = requireDefined(openPool);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtext('typegraph:recorded-clock'), hashtext($1))",
        [graphId],
      );
      await holder.query(
        "UPDATE typegraph_recorded_clock SET revision = 2 WHERE graph_id = $1",
        [graphId],
      );
      await holder.query(
        "UPDATE typegraph_recorded_nodes SET recorded_to = 2 WHERE graph_id = $1",
        [graphId],
      );
      const waiting = store.nodes.Person.update("p" as never, { name: "next" });
      await expect.poll(() => countAdvisoryWaiters()).toBe(1);
      await holder.query("COMMIT");
      await waiting;
    } finally {
      holder.release();
    }
    const history = await rows<{ from: string; to: string; op: string }>(
      `SELECT recorded_from AS "from", recorded_to AS "to", op
       FROM typegraph_recorded_nodes WHERE graph_id = $1 ORDER BY recorded_from`,
      graphId,
    );
    expect(history).toEqual([
      { from: "1", to: "2", op: "create" },
      { from: "3", to: "9007199254740991", op: "create" },
    ]);
  });

  it("rolls a flushed commit back with its savepoint", async () => {
    const graphId = "savepoint";
    const { backend, store } = await openStore(graphId, "single-statement");
    await store.nodes.Person.create({ name: "first" }, { id: "p" });
    await backend.transactionWithNative(async (_target, native) => {
      await native.execute(drizzleSql`SAVEPOINT flushed`);
      await store.withRecordedTransaction(native, async (tx) => {
        await tx.nodes.Person.update("p" as never, { name: "undone" });
        await tx.nodes.Person.create({ name: "undone" }, { id: "q" });
      });
      await native.execute(drizzleSql`ROLLBACK TO SAVEPOINT flushed`);
      await store.withRecordedTransaction(native, async (tx) => {
        await tx.nodes.Person.update("p" as never, { name: "kept" });
      });
    });
    await expectCoherentHistory(graphId, 2);
    const history = await rows<{ id: string; name: string }>(
      "SELECT id, props->>'name' AS name FROM typegraph_recorded_nodes WHERE graph_id = $1 ORDER BY recorded_from",
      graphId,
    );
    expect(history).toEqual([
      { id: "p", name: "first" },
      { id: "p", name: "kept" },
    ]);
  });

  it("excludes a competing holder of the clock lock", async () => {
    const graphId = "clock_lock";
    const { backend, store } = await openStore(graphId, "single-statement");
    await store.nodes.Person.create({ name: "first" }, { id: "p" });
    let finished = false;
    let write: Promise<unknown> | undefined;
    await backend.transaction(async (target) => {
      await target.execute(
        asCompiledRowsSql(recordedClockAdvisoryLockSql(graphId)),
      );
      write = store.nodes.Person.create({ name: "second" }).then(() => {
        finished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(finished).toBe(false);
    });
    await write;
    await expectCoherentHistory(graphId, 2);
  });
});
