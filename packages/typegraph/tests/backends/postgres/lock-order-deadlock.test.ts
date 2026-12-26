/**
 * Live PostgreSQL reproductions of two modeled lock-ordering deadlocks from
 * the lock-order model PR (#1060).
 *
 * (a) Edge batch endpoints in input order against a sorted node delete:
 *     `buildInsertEdgesBatchWithSchemaFenceStatement`
 *     (`src/backend/drizzle/operations/edges.ts`) locks each input edge's
 *     source endpoint `FOR KEY SHARE`, then its target endpoint `FOR KEY SHARE`,
 *     in input order. For an edge `n2 -> n1` where `n2 > n1` in code-point
 *     order, it locks `n2` then `n1`. A concurrent node hard delete of
 *     `["n2", "n1"]` locks `n1` then `n2` `FOR UPDATE` in sorted order
 *     (`ORDER BY "id" COLLATE "C" FOR UPDATE`).
 *
 * (b) Provenance claim against a writer that deletes edges before nodes (FIXED):
 *     `drainUnfencedRowWriters` (`src/graph-merge/provenance-store.ts`) now runs
 *     `LOCK TABLE "typegraph_nodes", "typegraph_edges" IN SHARE ROW EXCLUSIVE MODE NOWAIT`
 *     behind an admitted savepoint, rolling back and waiting zero-lock on the
 *     contended table before retrying. A concurrent hard node delete with a
 *     connected edge takes `ROW EXCLUSIVE` on `typegraph_edges` before
 *     `ROW EXCLUSIVE` on `typegraph_nodes`; because the claim never waits on
 *     `typegraph_edges` while holding `typegraph_nodes`, both complete without
 *     `40P01`.
 *
 * (c) A claimed edge batch against a delete that purges its prior claim:
 *     the batch locks the endpoints before mutating any claim row.
 *
 * Each reproduction forces the modeled interleaving using a held row lock
 * and waiting only on observed
 * `pg_locks` and `pg_stat_activity` / `pg_blocking_pids` states (no sleeps as
 * synchronization). Each writer pool sets an explicit per-connection
 * `deadlock_timeout` via connection `options` (5 s for the intended victim,
 * 25 s for the other writer) so which side PostgreSQL aborts is structural
 * rather than dependent on barrier-poll latency.
 *
 * Pool identification: TypeGraph's resource audit downgrades a `max: 1` pg Pool
 * to serialized mode and disables `capabilities.execution.atomicBatch` (which
 * would bypass `buildInsertEdgesBatchWithSchemaFence`). Each writer therefore
 * uses a dedicated `max: 2` pool tagged with a unique PostgreSQL
 * `application_name` so `atomicBatch === "root"` stays active and every
 * session's live backend PID is resolved unambiguously from `pg_stat_activity`.
 * The barrier session uses a dedicated `PoolClient` whose PID is read directly
 * via `SELECT pg_backend_pid()`.
 *
 * These tests PASS while the deadlocks exist by pinning the `40P01` outcome via
 * `expectObservation`; a fix that removes a cycle flips that test and requires
 * removing its known-defect marker.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  TransactionConflictError,
  TypeGraphError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { openProvenanceStore } from "../../../src/graph-merge/provenance-store";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { expectObservation } from "../../helpers/known-defect";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { runServerSuiteSetup } from "./server-suite-setup";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const CASE_TIMEOUT_MS = 45_000;
const OBSERVATION_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 15;

const VICTIM_DEADLOCK_TIMEOUT_MS = 5000;
const SURVIVOR_DEADLOCK_TIMEOUT_MS = 25_000;
const EXPECTED_VICTIM_DEADLOCK_TIMEOUT = "5s";
const EXPECTED_SURVIVOR_DEADLOCK_TIMEOUT = "25s";

const VICTIM_APP = "typegraph-lock-order-victim";
const SURVIVOR_APP = "typegraph-lock-order-survivor";
const BARRIER_APP = "typegraph-lock-order-barrier";
const OBSERVER_APP = "typegraph-lock-order-observer";

const DEADLOCK_DETECTED_SQLSTATE = "40P01";
const LOCK_NOT_AVAILABLE_SQLSTATE = "55P03";

const Item = defineNode("Item", {
  schema: z.object({ label: z.string() }),
});

const links = defineEdge("links", {
  schema: z.object({}),
});

const claimedLinks = defineEdge("claimedLinks", {
  schema: z.object({}),
});

const durableLinks = defineEdge("durableLinks", {
  schema: z.object({ tag: z.string() }),
});

const graph = defineGraph({
  id: "lock-order-deadlock-repro",
  nodes: {
    Item: { type: Item, onDelete: "cascade" },
  },
  edges: {
    links: {
      type: links,
      from: [Item],
      to: [Item],
    },
    claimedLinks: {
      type: claimedLinks,
      from: [Item],
      to: [Item],
      cardinality: "one",
    },
    durableLinks: {
      type: durableLinks,
      from: [Item],
      to: [Item],
      matchIdentity: { name: "tag", fields: ["tag"] },
    },
  },
});

type SuitePools = Readonly<{
  victim: Pool;
  survivor: Pool;
  barrier: Pool;
  observer: Pool;
}>;

let pools: SuitePools | undefined;

function requirePools(): SuitePools {
  if (pools === undefined) {
    throw new Error(
      "lock-order-deadlock: PostgreSQL pools are unavailable after setup reported success.",
    );
  }
  return pools;
}

function createLabeledPool(
  applicationName: string,
  max: number,
  options?: string,
): Pool {
  return new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 60_000,
    max,
    application_name: applicationName,
    ...(options === undefined ? {} : { options }),
  });
}

async function showDeadlockTimeout(pool: Pool): Promise<string> {
  const result = await pool.query<{ deadlock_timeout: string }>(
    "SHOW deadlock_timeout",
  );
  return requireDefined(result.rows[0]?.deadlock_timeout);
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const victim = createLabeledPool(
    VICTIM_APP,
    2,
    `-c deadlock_timeout=${VICTIM_DEADLOCK_TIMEOUT_MS}`,
  );
  const survivor = createLabeledPool(
    SURVIVOR_APP,
    2,
    `-c deadlock_timeout=${SURVIVOR_DEADLOCK_TIMEOUT_MS}`,
  );
  const barrier = createLabeledPool(BARRIER_APP, 1);
  const observer = createLabeledPool(OBSERVER_APP, 2);
  await runServerSuiteSetup(
    "lock-order-deadlock",
    [victim, survivor, barrier, observer],
    async () => {
      await observer.query(generatePostgresMigrationSQL());
      await victim.query("SELECT 1");
      await survivor.query("SELECT 1");
      await barrier.query("SELECT 1");
      pools = { victim, survivor, barrier, observer };
    },
  );
});

afterAll(async () => {
  if (pools === undefined) return;
  await Promise.all([
    pools.victim.end(),
    pools.survivor.end(),
    pools.barrier.end(),
    pools.observer.end(),
  ]);
});

beforeEach(async () => {
  if (pools === undefined) return;
  await pools.observer.query(
    "TRUNCATE typegraph_edge_claims, typegraph_edges, typegraph_nodes, " +
      "typegraph_node_uniques, typegraph_schema_versions",
  );
});

type LockRow = Readonly<{
  pid: number;
  locktype: string;
  relation: string | undefined;
  mode: string;
  granted: boolean;
}>;

type ActivityRow = Readonly<{
  pid: number;
  state: string | undefined;
  waitEventType: string | undefined;
  waitEvent: string | undefined;
  blockingPids: readonly number[];
}>;

async function pidsForApplication(
  observer: Pool,
  applicationName: string,
): Promise<readonly number[]> {
  const result = await observer.query<{ pid: number }>(
    `SELECT pid
       FROM pg_stat_activity
      WHERE datname = current_database()
        AND application_name = $1
      ORDER BY pid`,
    [applicationName],
  );
  return result.rows.map((row) => row.pid);
}

async function snapshotLocks(
  observer: Pool,
  pids: readonly number[],
): Promise<readonly LockRow[]> {
  if (pids.length === 0) return [];
  const result = await observer.query<{
    pid: number;
    locktype: string;
    relation: string | null;
    mode: string;
    granted: boolean;
  }>(
    `SELECT
       lock_entry.pid,
       lock_entry.locktype,
       rel.relname AS relation,
       lock_entry.mode,
       lock_entry.granted
     FROM pg_locks AS lock_entry
     LEFT JOIN pg_class AS rel ON rel.oid = lock_entry.relation
     WHERE lock_entry.pid = ANY($1::int[])
     ORDER BY lock_entry.pid, lock_entry.locktype, rel.relname NULLS LAST, lock_entry.mode, lock_entry.granted`,
    [pids],
  );
  return result.rows.map((row) => ({
    pid: row.pid,
    locktype: row.locktype,
    relation: row.relation ?? undefined,
    mode: row.mode,
    granted: row.granted,
  }));
}

async function snapshotActivity(
  observer: Pool,
  pids: readonly number[],
): Promise<readonly ActivityRow[]> {
  if (pids.length === 0) return [];
  const result = await observer.query<{
    pid: number;
    state: string | null;
    wait_event_type: string | null;
    wait_event: string | null;
    blocking_pids: number[];
  }>(
    `SELECT
       pid,
       state,
       wait_event_type,
       wait_event,
       pg_blocking_pids(pid) AS blocking_pids
     FROM pg_stat_activity
     WHERE pid = ANY($1::int[])
     ORDER BY pid`,
    [pids],
  );
  return result.rows.map((row) => ({
    pid: row.pid,
    state: row.state ?? undefined,
    waitEventType: row.wait_event_type ?? undefined,
    waitEvent: row.wait_event ?? undefined,
    blockingPids: row.blocking_pids,
  }));
}

function hasUngrantedRowTransactionWait(locks: readonly LockRow[]): boolean {
  return locks.some(
    (lock) => lock.locktype === "transactionid" && !lock.granted,
  );
}

type WaitResult<T> =
  | Readonly<{ kind: "matched"; value: T }>
  | Readonly<{ kind: "settled"; label: string }>;

/**
 * Polls an observed database state until `probe` returns a value, or until one
 * of `watchedOperations` settles. A bounded timeout is a test failure, never a
 * synchronization mechanism.
 */
async function waitUntilObservedOrSettled<T>(
  description: string,
  observer: Pool,
  watchedApplications: readonly string[],
  watchedOperations: readonly Readonly<{
    label: string;
    promise: Promise<unknown>;
  }>[],
  probe: () => Promise<T | undefined>,
): Promise<WaitResult<T>> {
  const settled: string[] = [];
  for (const operation of watchedOperations) {
    void operation.promise.then(
      () => {
        settled.push(operation.label);
      },
      () => {
        settled.push(operation.label);
      },
    );
  }
  const deadline = Date.now() + OBSERVATION_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const matched = await probe();
    if (matched !== undefined) return { kind: "matched", value: matched };
    const firstSettled = settled[0];
    if (firstSettled !== undefined) {
      return { kind: "settled", label: firstSettled };
    }
    // Polling interval inside an observed-condition wait, not a synchronization step.
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  const pidLists = await Promise.all(
    watchedApplications.map((app) => pidsForApplication(observer, app)),
  );
  const pids = pidLists.flat();
  const [locks, activity] = await Promise.all([
    snapshotLocks(observer, pids),
    snapshotActivity(observer, pids),
  ]);
  throw new Error(
    `Timed out after ${OBSERVATION_TIMEOUT_MS}ms waiting for "${description}". ` +
      `activity=${JSON.stringify(activity)} locks=${JSON.stringify(locks)}`,
  );
}

type ErrorChainEntry = Readonly<{
  constructorName: string;
  name: string;
  code: string | undefined;
  attempts: number | undefined;
}>;

function describeErrorChain(error: unknown): readonly ErrorChainEntry[] {
  const chain: ErrorChainEntry[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null) {
    const record = current as {
      constructor?: { name?: unknown };
      name?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    const attempts =
      current instanceof TransactionConflictError ?
        current.details.attempts
      : undefined;
    chain.push({
      constructorName:
        typeof record.constructor?.name === "string" ?
          record.constructor.name
        : typeof current,
      name: typeof record.name === "string" ? record.name : "unknown",
      code:
        current instanceof TypeGraphError ? current.code
        : typeof record.code === "string" ? record.code
        : undefined,
      attempts,
    });
    current = record.cause;
  }
  return chain;
}

function sqlStateOf(chain: readonly ErrorChainEntry[]): string | undefined {
  for (const entry of chain) {
    if (entry.code !== undefined && /^[0-9A-Z]{5}$/.test(entry.code)) {
      return entry.code;
    }
  }
  return undefined;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // The barrier transaction may already be rolled back or closed.
  }
}

type SettledOutcome =
  | Readonly<{ status: "ok" }>
  | Readonly<{
      status: "error";
      sqlState: string | undefined;
      chain: readonly ErrorChainEntry[];
    }>;

function captureOutcome(promise: Promise<unknown>): Promise<SettledOutcome> {
  return promise.then(
    () => ({ status: "ok" as const }),
    (error: unknown) => {
      const chain = describeErrorChain(error);
      return {
        status: "error" as const,
        sqlState: sqlStateOf(chain),
        chain,
      };
    },
  );
}

describe.runIf(process.env["POSTGRES_URL"])(
  "modeled lock-order deadlock reproductions (PostgreSQL)",
  () => {
    it(
      "prevents cycle (a): descending edge batch endpoints against sorted node hard delete completes without 40P01",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        expect(await showDeadlockTimeout(live.victim)).toBe(
          EXPECTED_VICTIM_DEADLOCK_TIMEOUT,
        );
        expect(await showDeadlockTimeout(live.survivor)).toBe(
          EXPECTED_SURVIVOR_DEADLOCK_TIMEOUT,
        );
        const [setupStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.observer)),
        );
        const n1 = await setupStore.nodes.Item.create(
          { label: "first" },
          { id: "n1" },
        );
        const n2 = await setupStore.nodes.Item.create(
          { label: "second" },
          { id: "n2" },
        );

        const creatorBackend = createPostgresBackend(drizzle(live.victim));
        // Confirm the root atomic edge batch path (`buildInsertEdgesBatchWithSchemaFenceStatement`) is active.
        expect(creatorBackend.capabilities.execution.atomicBatch).toBe("root");
        const [creatorStore] = await createStoreWithSchema(
          graph,
          creatorBackend,
        );
        const [deleterStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.survivor)),
        );

        const barrierClient = await live.barrier.connect();
        try {
          const barrierPidResult = await barrierClient.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          const barrierPid = requireDefined(barrierPidResult.rows[0]?.pid);

          // Step 1: Barrier holds FOR KEY SHARE on n2.
          // Compatible with edge batch's FOR KEY SHARE on n2, conflicts with node delete's FOR UPDATE on n2.
          await barrierClient.query("BEGIN");
          const locked = await barrierClient.query(
            `SELECT id FROM typegraph_nodes
              WHERE graph_id = $1 AND kind = 'Item' AND id = 'n2'
              FOR KEY SHARE`,
            [graph.id],
          );
          expect(locked.rowCount).toBe(1);

          // Step 2: Start sorted node delete of ["n2", "n1"] in default store.transaction (1 attempt).
          // Locks n1 FOR UPDATE, then blocks on barrier for n2 FOR UPDATE.
          const deletePromise = deleterStore.transaction(async (tx) => {
            await tx.nodes.Item.bulkHardDelete([n2.id, n1.id]);
          });
          const deleteOutcomePromise = captureOutcome(deletePromise);

          const deleterWait = await waitUntilObservedOrSettled(
            "deleter blocked on barrier for n2",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [{ label: "nodeDelete", promise: deletePromise }],
            async () => {
              const deleterPids = await pidsForApplication(
                live.observer,
                SURVIVOR_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                deleterPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(barrierPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              return hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(deleterWait.kind).toBe("matched");
          const deleterPid =
            deleterWait.kind === "matched" ? deleterWait.value : -1;

          // Step 3: Start root atomic edge batch bulkCreate([{ from: n2, to: n1 }]).
          // Today it locks n2 FOR KEY SHARE (succeeds alongside barrier), then blocks on deleter's FOR UPDATE on n1.
          // With sorted endpoints it blocks on deleter for n1 BEFORE touching n2.
          const edgeBatchPromise = creatorStore.edges.links.bulkCreate([
            {
              from: n2,
              to: n1,
              props: {},
            },
          ]);
          const edgeBatchOutcomePromise = captureOutcome(edgeBatchPromise);

          const creatorWait = await waitUntilObservedOrSettled(
            "edge batch blocked on deleter for n1",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [
              { label: "nodeDelete", promise: deletePromise },
              { label: "edgeBatch", promise: edgeBatchPromise },
            ],
            async () => {
              const creatorPids = await pidsForApplication(
                live.observer,
                VICTIM_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                creatorPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(deleterPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              const holdsEdgesRe = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_edges" &&
                  lock.mode === "RowExclusiveLock" &&
                  lock.granted,
              );
              return holdsEdgesRe && hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(creatorWait.kind).toBe("matched");

          // Step 4: Release barrier.
          // With sorted endpoints, edge batch blocked on n1 without locking n2,
          // so deleter acquires n2 cleanly and commits; edge batch then fails with EndpointNotFoundError.
          await barrierClient.query("ROLLBACK");

          const [deleteOutcome, edgeBatchOutcome] = await Promise.all([
            deleteOutcomePromise,
            edgeBatchOutcomePromise,
          ]);

          const abortedSide =
            (
              deleteOutcome.status === "error" &&
              deleteOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "nodeDelete"
            : (
              edgeBatchOutcome.status === "error" &&
              edgeBatchOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "edgeBatch"
            : "none";

          expectObservation({
            lane: { server: "postgresql" },
            observed: {
              abortedSide,
              sqlState:
                edgeBatchOutcome.status === "error" ? edgeBatchOutcome.sqlState
                : deleteOutcome.status === "error" ? deleteOutcome.sqlState
                : undefined,
              deleteStatus: deleteOutcome.status,
              edgeBatchStatus: edgeBatchOutcome.status,
              edgeBatchError:
                edgeBatchOutcome.status === "error" ?
                  edgeBatchOutcome.chain[0]?.constructorName
                : undefined,
            },
            correct: {
              abortedSide: "none",
              sqlState: undefined,
              deleteStatus: "ok",
              edgeBatchStatus: "error",
              edgeBatchError: "EndpointNotFoundError",
            },
          });
        } finally {
          await rollbackQuietly(barrierClient);
          barrierClient.release();
        }
      },
    );

    it.each([29, 30])(
      "prevents cycle (a) with a two-edge batch at bind cap %i",
      { timeout: CASE_TIMEOUT_MS },
      async (maxBindParameters) => {
        const live = requirePools();
        expect(await showDeadlockTimeout(live.survivor)).toBe(
          EXPECTED_SURVIVOR_DEADLOCK_TIMEOUT,
        );
        expect(await showDeadlockTimeout(live.victim)).toBe(
          EXPECTED_VICTIM_DEADLOCK_TIMEOUT,
        );
        const [setupStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.observer)),
        );
        const n1 = await setupStore.nodes.Item.create(
          { label: "first" },
          { id: "n1" },
        );
        const n2 = await setupStore.nodes.Item.create(
          { label: "second" },
          { id: "n2" },
        );
        const n3 = await setupStore.nodes.Item.create(
          { label: "third" },
          { id: "n3" },
        );

        // The two edges split at 29 binds and fit at 30.
        const creatorBackend = createPostgresBackend(drizzle(live.survivor), {
          capabilities: { maxBindParameters },
        });
        expect(creatorBackend.capabilities.execution.atomicBatch).toBe("root");
        const [creatorStore] = await createStoreWithSchema(
          graph,
          creatorBackend,
        );
        const [deleterStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.victim)),
        );

        const barrierClient = await live.barrier.connect();
        try {
          const barrierPidResult = await barrierClient.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          const barrierPid = requireDefined(barrierPidResult.rows[0]?.pid);

          // Step 1: Barrier holds FOR UPDATE on n3 (untouched by deleter).
          await barrierClient.query("BEGIN");
          const locked = await barrierClient.query(
            `SELECT id FROM typegraph_nodes
              WHERE graph_id = $1 AND kind = 'Item' AND id = 'n3'
              FOR UPDATE`,
            [graph.id],
          );
          expect(locked.rowCount).toBe(1);

          // Step 2: Start root atomic edge batch bulkInsert([n2 -> n3, n3 -> n1]).
          // The batch locks n1 and n2 before it blocks on n3, even when the
          // INSERT naming n1 will run in the second statement.
          const edgeBatchPromise = creatorStore.edges.links.bulkInsert([
            {
              from: n2,
              to: n3,
              props: {},
            },
            {
              from: n3,
              to: n1,
              props: {},
            },
          ]);
          const edgeBatchOutcomePromise = captureOutcome(edgeBatchPromise);

          const creatorWait = await waitUntilObservedOrSettled(
            "edge batch holding n2 and blocked on barrier for n3",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [{ label: "edgeBatch", promise: edgeBatchPromise }],
            async () => {
              const creatorPids = await pidsForApplication(
                live.observer,
                SURVIVOR_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                creatorPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(barrierPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              return hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(creatorWait.kind).toBe("matched");
          const creatorPid =
            creatorWait.kind === "matched" ? creatorWait.value : -1;

          // Step 3: Start default store.transaction (1 attempt) running bulkHardDelete(["n2", "n1"]).
          // The deleter waits at n1. With only per-chunk ordering, it would
          // hold n1 and wait for n2 while the creator is still in chunk one.
          const deletePromise = deleterStore.transaction(async (tx) => {
            await tx.nodes.Item.bulkHardDelete([n2.id, n1.id]);
          });
          const deleteOutcomePromise = captureOutcome(deletePromise);

          const deleterWait = await waitUntilObservedOrSettled(
            "deleter blocked on edge batch",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [
              { label: "edgeBatch", promise: edgeBatchPromise },
              { label: "nodeDelete", promise: deletePromise },
            ],
            async () => {
              const deleterPids = await pidsForApplication(
                live.observer,
                VICTIM_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                deleterPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(creatorPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              return hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(deleterWait.kind).toBe("matched");

          // Step 4: Release barrier.
          await barrierClient.query("ROLLBACK");

          const [deleteOutcome, edgeBatchOutcome] = await Promise.all([
            deleteOutcomePromise,
            edgeBatchOutcomePromise,
          ]);

          expectObservation({
            lane: { server: "postgresql" },
            observed: {
              deleteStatus: deleteOutcome.status,
              deleteSqlState:
                deleteOutcome.status === "error" ?
                  deleteOutcome.sqlState
                : undefined,
              deleteErrorChain:
                deleteOutcome.status === "error" ?
                  deleteOutcome.chain.map((entry) => entry.constructorName)
                : undefined,
              deleteErrorCode:
                deleteOutcome.status === "error" ?
                  deleteOutcome.chain[0]?.code
                : undefined,
              deleteAttempts:
                deleteOutcome.status === "error" ?
                  deleteOutcome.chain[0]?.attempts
                : undefined,
              edgeBatchStatus: edgeBatchOutcome.status,
            },
            correct: {
              deleteStatus: "ok",
              deleteSqlState: undefined,
              deleteErrorChain: undefined,
              deleteErrorCode: undefined,
              deleteAttempts: undefined,
              edgeBatchStatus: "ok",
            },
          });
        } finally {
          await rollbackQuietly(barrierClient);
          barrierClient.release();
        }
      },
    );

    it(
      "locks claimed batch endpoints before replacing a stale claim",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        const [setup] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.observer)),
        );
        const endpoint = await setup.nodes.Item.create(
          { label: "endpoint" },
          { id: "endpoint" },
        );
        const owner = await setup.nodes.Item.create(
          { label: "owner" },
          { id: "owner" },
        );
        const oldEdge = await setup.edges.claimedLinks.create(
          owner,
          endpoint,
          {},
          { id: "old-claim" },
        );
        await live.observer.query(
          'UPDATE "typegraph_edges" SET "deleted_at" = now() WHERE "graph_id" = $1 AND "id" = $2',
          [graph.id, oldEdge.id],
        );
        const creatorBackend = createPostgresBackend(drizzle(live.survivor));
        expect(creatorBackend.capabilities.execution.atomicBatch).toBe("root");
        const [creator] = await createStoreWithSchema(graph, creatorBackend);
        const deleteBackend = createPostgresBackend(drizzle(live.victim));
        const [deleter] = await createAdapterStoreWithSchema(
          graph,
          deleteBackend,
        );

        const endpointLocked = createGate();
        const deleteReady = createGate();
        const deletion = deleteBackend.transactionWithNative(
          async (target, native) => {
            const tx = deleter.withTransaction(native);
            await target.lockNodes(graph.id, "Item", [endpoint.id], "delete");
            endpointLocked.open();
            await deleteReady.opened;
            await tx.nodes.Item.bulkHardDelete([endpoint.id]);
          },
        );
        const deleteOutcome = captureOutcome(deletion);
        let creationOutcome: Promise<SettledOutcome> | undefined;
        try {
          const locked = await Promise.race([
            endpointLocked.opened.then(() => true),
            deletion.then(() => false),
          ]);
          expect(locked).toBe(true);
          const creation = creator.edges.claimedLinks.bulkCreate([
            { from: owner, to: endpoint, props: {} },
          ]);
          creationOutcome = captureOutcome(creation);
          const wait = await waitUntilObservedOrSettled(
            "claimed edge batch blocked on the endpoint delete",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP],
            [
              { label: "edgeBatch", promise: creation },
              { label: "nodeDelete", promise: deletion },
            ],
            async () => {
              const deleterPids = await pidsForApplication(
                live.observer,
                VICTIM_APP,
              );
              const creatorPids = await pidsForApplication(
                live.observer,
                SURVIVOR_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                creatorPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.some((pid) => deleterPids.includes(pid)),
              );
              return blockedRow?.pid;
            },
          );
          expect(wait.kind).toBe("matched");
        } finally {
          deleteReady.open();
          await Promise.all([deleteOutcome, creationOutcome]);
        }

        expect(await deleteOutcome).toEqual({ status: "ok" });
        expect(await requireDefined(creationOutcome)).toMatchObject({
          status: "error",
          chain: [{ constructorName: "EndpointNotFoundError" }],
          sqlState: undefined,
        });
        const claims = await live.observer.query(
          'SELECT "edge_id" FROM "typegraph_edge_claims" WHERE "graph_id" = $1',
          [graph.id],
        );
        expect(claims.rows).toEqual([]);
        expect(await creator.edges.claimedLinks.count()).toBe(0);
      },
    );

    it(
      "prevents cycle (a) on atomic durable converge path: descending endpoints against sorted node hard delete completes without 40P01",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        expect(await showDeadlockTimeout(live.victim)).toBe(
          EXPECTED_VICTIM_DEADLOCK_TIMEOUT,
        );
        expect(await showDeadlockTimeout(live.survivor)).toBe(
          EXPECTED_SURVIVOR_DEADLOCK_TIMEOUT,
        );
        const [setupStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.observer)),
        );
        const n1 = await setupStore.nodes.Item.create(
          { label: "first" },
          { id: "n1" },
        );
        const n2 = await setupStore.nodes.Item.create(
          { label: "second" },
          { id: "n2" },
        );

        const creatorBackend = createPostgresBackend(drizzle(live.victim));
        expect(creatorBackend.capabilities.execution.atomicBatch).toBe("root");
        const [creatorStore] = await createStoreWithSchema(
          graph,
          creatorBackend,
        );
        const [deleterStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.survivor)),
        );

        const barrierClient = await live.barrier.connect();
        try {
          const barrierPidResult = await barrierClient.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          const barrierPid = requireDefined(barrierPidResult.rows[0]?.pid);

          await barrierClient.query("BEGIN");
          const locked = await barrierClient.query(
            `SELECT id FROM typegraph_nodes
              WHERE graph_id = $1 AND kind = 'Item' AND id = 'n2'
              FOR KEY SHARE`,
            [graph.id],
          );
          expect(locked.rowCount).toBe(1);

          const deletePromise = deleterStore.transaction(async (tx) => {
            await tx.nodes.Item.bulkHardDelete([n2.id, n1.id]);
          });
          const deleteOutcomePromise = captureOutcome(deletePromise);

          const deleterWait = await waitUntilObservedOrSettled(
            "deleter blocked on barrier for n2",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [{ label: "nodeDelete", promise: deletePromise }],
            async () => {
              const deleterPids = await pidsForApplication(
                live.observer,
                SURVIVOR_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                deleterPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(barrierPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              return hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(deleterWait.kind).toBe("matched");
          const deleterPid =
            deleterWait.kind === "matched" ? deleterWait.value : -1;

          // Root bulkGetOrCreateByEndpoints on a durable-identity edge executes
          // `buildAtomicConvergeEdges`. With sorted endpoints it blocks on n1
          // before touching n2.
          const convergePromise =
            creatorStore.edges.durableLinks.bulkGetOrCreateByEndpoints(
              [
                {
                  from: n2,
                  to: n1,
                  props: { tag: "t1" },
                },
              ],
              { matchOn: ["tag"] },
            );
          const convergeOutcomePromise = captureOutcome(convergePromise);

          const creatorWait = await waitUntilObservedOrSettled(
            "atomic converge blocked on deleter for n1",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [
              { label: "nodeDelete", promise: deletePromise },
              { label: "atomicConverge", promise: convergePromise },
            ],
            async () => {
              const creatorPids = await pidsForApplication(
                live.observer,
                VICTIM_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                creatorPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(deleterPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              const holdsEdgesRe = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_edges" &&
                  lock.mode === "RowExclusiveLock" &&
                  lock.granted,
              );
              return holdsEdgesRe && hasUngrantedRowTransactionWait(locks) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(creatorWait.kind).toBe("matched");

          await barrierClient.query("ROLLBACK");

          const [deleteOutcome, convergeOutcome] = await Promise.all([
            deleteOutcomePromise,
            convergeOutcomePromise,
          ]);

          const abortedSide =
            (
              deleteOutcome.status === "error" &&
              deleteOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "nodeDelete"
            : (
              convergeOutcome.status === "error" &&
              convergeOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "atomicConverge"
            : "none";

          expectObservation({
            lane: { server: "postgresql" },
            observed: {
              abortedSide,
              sqlState:
                convergeOutcome.status === "error" ? convergeOutcome.sqlState
                : deleteOutcome.status === "error" ? deleteOutcome.sqlState
                : undefined,
              deleteStatus: deleteOutcome.status,
              convergeStatus: convergeOutcome.status,
              convergeError:
                convergeOutcome.status === "error" ?
                  convergeOutcome.chain[0]?.constructorName
                : undefined,
            },
            correct: {
              abortedSide: "none",
              sqlState: undefined,
              deleteStatus: "ok",
              convergeStatus: "error",
              convergeError: "EndpointNotFoundError",
            },
          });
        } finally {
          await rollbackQuietly(barrierClient);
          barrierClient.release();
        }
      },
    );

    it(
      "prevents cycle (b): provenance claim NOWAIT drain + zero-lock waiter completes alongside hard node delete without 40P01",
      { timeout: CASE_TIMEOUT_MS },
      async () => {
        const live = requirePools();
        expect(await showDeadlockTimeout(live.victim)).toBe(
          EXPECTED_VICTIM_DEADLOCK_TIMEOUT,
        );
        expect(await showDeadlockTimeout(live.survivor)).toBe(
          EXPECTED_SURVIVOR_DEADLOCK_TIMEOUT,
        );
        const [setupStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.observer)),
        );
        const n1 = await setupStore.nodes.Item.create(
          { label: "first" },
          { id: "n1" },
        );
        const n2 = await setupStore.nodes.Item.create(
          { label: "second" },
          { id: "n2" },
        );
        await setupStore.edges.links.create(n1, n2, {}, { id: "e1" });

        const baseClaimBackend = createPostgresBackend(drizzle(live.victim));
        const baseSchemaWriteTransaction = requireDefined(
          baseClaimBackend.schemaWriteTransaction,
        );
        const claimAttemptSqlStates: (string | undefined)[] = [];
        const claimBackend = deriveBackend(baseClaimBackend, {
          schemaWriteTransaction: async (targetGraphId, fn) => {
            try {
              return await baseSchemaWriteTransaction(targetGraphId, fn);
            } catch (error) {
              claimAttemptSqlStates.push(sqlStateOf(describeErrorChain(error)));
              throw error;
            }
          },
        });
        const [deleterStore] = await createStoreWithSchema(
          graph,
          createPostgresBackend(drizzle(live.survivor)),
        );

        const barrierClient = await live.barrier.connect();
        try {
          const barrierPidResult = await barrierClient.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          );
          const barrierPid = requireDefined(barrierPidResult.rows[0]?.pid);

          // Step 1: Barrier holds FOR KEY SHARE on edge row e1 (acquires RowShareLock on typegraph_edges,
          // which is compatible with both RowExclusiveLock and ShareRowExclusiveLock).
          await barrierClient.query("BEGIN");
          const locked = await barrierClient.query(
            `SELECT id FROM typegraph_edges
              WHERE graph_id = $1 AND id = 'e1'
              FOR KEY SHARE`,
            [graph.id],
          );
          expect(locked.rowCount).toBe(1);

          // Step 2: Start hard node delete of n1 in default store.transaction (1 attempt).
          // It takes RowShareLock on typegraph_nodes (FOR UPDATE on n1), then runs DELETE FROM typegraph_edges
          // (acquiring RowExclusiveLock on typegraph_edges) and blocks on barrier's FOR KEY SHARE on e1.
          const deletePromise = deleterStore.transaction(async (tx) => {
            await tx.nodes.Item.hardDelete(n1.id);
          });
          const deleteOutcomePromise = captureOutcome(deletePromise);

          const deleterWait = await waitUntilObservedOrSettled(
            "hard delete holding RowExclusiveLock on typegraph_edges and blocked on barrier for e1",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [{ label: "nodeHardDelete", promise: deletePromise }],
            async () => {
              const deleterPids = await pidsForApplication(
                live.observer,
                SURVIVOR_APP,
              );
              const activity = await snapshotActivity(
                live.observer,
                deleterPids,
              );
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(barrierPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              const holdsEdgesRe = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_edges" &&
                  lock.mode === "RowExclusiveLock" &&
                  lock.granted,
              );
              const holdsNodesRe = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_nodes" &&
                  lock.mode === "RowExclusiveLock" &&
                  lock.granted,
              );
              return (
                  holdsEdgesRe &&
                    !holdsNodesRe &&
                    hasUngrantedRowTransactionWait(locks)
                ) ?
                  blockedRow.pid
                : undefined;
            },
          );
          expect(deleterWait.kind).toBe("matched");
          const deleterPid =
            deleterWait.kind === "matched" ? deleterWait.value : -1;

          // Step 3: Start provenance claim (openProvenanceStore).
          // With NOWAIT + zero-lock waiter: the initial multi-table NOWAIT lock
          // hits 55P03 on typegraph_edges, rolls back its savepoint and claim
          // transaction (releasing typegraph_nodes), and the zero-lock waiter
          // blocks on deleter for typegraph_edges while holding NO lock on
          // typegraph_nodes.
          const claimPromise = openProvenanceStore(claimBackend, graph.id);
          const claimOutcomePromise = captureOutcome(claimPromise);

          const claimWait = await waitUntilObservedOrSettled(
            "provenance claim waiting on deleter for typegraph_edges",
            live.observer,
            [VICTIM_APP, SURVIVOR_APP, BARRIER_APP],
            [
              { label: "nodeHardDelete", promise: deletePromise },
              { label: "provenanceClaim", promise: claimPromise },
            ],
            async () => {
              const claimPids = await pidsForApplication(
                live.observer,
                VICTIM_APP,
              );
              const activity = await snapshotActivity(live.observer, claimPids);
              const blockedRow = activity.find(
                (row) =>
                  row.waitEventType === "Lock" &&
                  row.blockingPids.includes(deleterPid),
              );
              if (blockedRow === undefined) return;
              const locks = await snapshotLocks(live.observer, [
                blockedRow.pid,
              ]);
              const holdsNodesSre = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_nodes" &&
                  lock.mode === "ShareRowExclusiveLock" &&
                  lock.granted,
              );
              const waitsEdgesSre = locks.some(
                (lock) =>
                  lock.locktype === "relation" &&
                  lock.relation === "typegraph_edges" &&
                  lock.mode === "ShareRowExclusiveLock" &&
                  !lock.granted,
              );
              return waitsEdgesSre ?
                  { pid: blockedRow.pid, holdsNodesSre }
                : undefined;
            },
          );
          expect(claimWait.kind).toBe("matched");
          const sawLockNotAvailableBeforeWait = claimAttemptSqlStates.includes(
            LOCK_NOT_AVAILABLE_SQLSTATE,
          );

          // Step 4: Release barrier -> deleter finishes DELETE FROM typegraph_edges and
          // DELETE FROM typegraph_nodes and commits cleanly; then the zero-lock waiter
          // unblocks and the provenance claim retries and commits cleanly.
          await barrierClient.query("ROLLBACK");

          const [deleteOutcome, claimOutcome] = await Promise.all([
            deleteOutcomePromise,
            claimOutcomePromise,
          ]);

          const abortedSide =
            (
              deleteOutcome.status === "error" &&
              deleteOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "nodeHardDelete"
            : (
              claimOutcome.status === "error" &&
              claimOutcome.sqlState === DEADLOCK_DETECTED_SQLSTATE
            ) ?
              "provenanceClaim"
            : "none";

          expectObservation({
            lane: { server: "postgresql" },
            observed: {
              sawLockNotAvailableBeforeWait,
              claimBlockedOnEdges: claimWait.kind === "matched",
              claimHoldsNodesWhileWaitingOnEdges:
                claimWait.kind === "matched" ?
                  claimWait.value.holdsNodesSre
                : false,
              abortedSide,
              sqlState:
                claimOutcome.status === "error" ? claimOutcome.sqlState
                : deleteOutcome.status === "error" ? deleteOutcome.sqlState
                : undefined,
              deleteStatus: deleteOutcome.status,
              claimStatus: claimOutcome.status,
              claimErrorChain:
                claimOutcome.status === "error" ?
                  claimOutcome.chain.map((entry) => entry.constructorName)
                : undefined,
            },
            correct: {
              sawLockNotAvailableBeforeWait: true,
              claimBlockedOnEdges: true,
              claimHoldsNodesWhileWaitingOnEdges: false,
              abortedSide: "none",
              sqlState: undefined,
              deleteStatus: "ok",
              claimStatus: "ok",
              claimErrorChain: undefined,
            },
          });
        } finally {
          await rollbackQuietly(barrierClient);
          barrierClient.release();
        }
      },
    );
  },
);
