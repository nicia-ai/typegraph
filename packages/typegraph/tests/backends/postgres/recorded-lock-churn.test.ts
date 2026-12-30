/**
 * Recorded-capture advisory-lock churn: `pg_advisory_xact_lock` is
 * reentrant and held to transaction end, so within one transaction the
 * graph-write lock must be acquired ONCE per graph — not once per captured
 * write. Previously a store.transaction with N writes paid N+1 lock round
 * trips (one from the write-transaction boundary, one per delegate write).
 *
 * Counted through the drizzle statement logger, filtered to the
 * graph-write namespace bind param so the late-flush recorded-clock lock
 * (a different namespace, deliberately separate — see clock.ts) is not
 * conflated. Also pinned: the lock is still acquired (exactly once) per
 * NEW transaction — the memo must not leak across transactions.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const GRAPH_WRITE_NAMESPACE = "typegraph:recorded-graph-write";
const RECORDED_CLOCK_NAMESPACE = "typegraph:recorded-clock";

let pool: Pool | undefined;
let isPostgresAvailable = false;

function requirePostgres(ctx: { skip: () => void }): Pool {
  if (!isPostgresAvailable || pool === undefined) {
    ctx.skip();
    throw new Error("unreachable");
  }
  return pool;
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const candidate = new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  try {
    await candidate.query("SELECT 1");
    await candidate.query(`
      DROP TABLE IF EXISTS typegraph_revision_origins CASCADE;
      DROP TABLE IF EXISTS typegraph_recorded_clock CASCADE;
      DROP TABLE IF EXISTS typegraph_recorded_edges CASCADE;
      DROP TABLE IF EXISTS typegraph_recorded_nodes CASCADE;
      DROP TABLE IF EXISTS typegraph_node_uniques CASCADE;
      DROP TABLE IF EXISTS typegraph_edges CASCADE;
      DROP TABLE IF EXISTS typegraph_nodes CASCADE;
      DROP TABLE IF EXISTS typegraph_schema_versions CASCADE;
    `);
    await candidate.query(generatePostgresMigrationSQL());
    pool = candidate;
    isPostgresAvailable = true;
  } catch {
    await candidate.end().catch(() => {
      // Unreachable Postgres degrades to "skip".
    });
  }
});

afterAll(async () => {
  if (pool !== undefined) await pool.end();
});

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

function buildGraph(graphId: string) {
  return defineGraph({
    id: graphId,
    nodes: { Person: { type: Person } },
    edges: {},
  });
}

type LoggedStatement = Readonly<{ query: string; params: unknown[] }>;

function graphWriteLockCount(statements: readonly LoggedStatement[]): number {
  return statements.filter(
    (statement) =>
      statement.query.includes("pg_advisory_xact_lock") &&
      statement.params.includes(GRAPH_WRITE_NAMESPACE),
  ).length;
}

function recordedClockLockCount(
  statements: readonly LoggedStatement[],
): number {
  return statements.filter(
    (statement) =>
      statement.query.includes("pg_advisory_xact_lock") &&
      statement.params.includes(RECORDED_CLOCK_NAMESPACE),
  ).length;
}

function schemaFenceLockCount(statements: readonly LoggedStatement[]): number {
  return statements.filter((statement) => /for share/i.test(statement.query))
    .length;
}

describe("recorded graph-write advisory lock churn", () => {
  it("leases the pre-callback history fence on the derived target", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const db = drizzle(activePool, {
      logger: {
        logQuery(query: string, params: unknown[]) {
          statements.push({ query, params });
        },
      },
    });
    const backend = createPostgresBackend(db);
    const [store] = await createAdapterStoreWithSchema(
      buildGraph("adopted_schema_fence_lease"),
      backend,
      { history: true },
    );

    statements.length = 0;
    await backend.transactionWithNative(async (_target, externalTx) => {
      await store.withRecordedTransaction(externalTx, async (tx) => {
        // The fence is acquired before this callback. Rolling back a savepoint
        // created here therefore cannot release it, and both writes can reuse
        // the lease on the capture-derived target.
        await externalTx.execute(sql`SAVEPOINT adopted_fence_probe`);
        await externalTx.execute(
          sql`ROLLBACK TO SAVEPOINT adopted_fence_probe`,
        );
        await tx.nodes.Person.create({ name: "first" }, { id: "adopted-1" });
        await tx.nodes.Person.create({ name: "second" }, { id: "adopted-2" });
      });
    });

    expect(schemaFenceLockCount(statements)).toBe(1);

    // The lease belongs to the derived transaction target and is cleared when
    // the adopted callback finishes: a later caller transaction must acquire
    // its own schema fence.
    statements.length = 0;
    await backend.transactionWithNative(async (_target, externalTx) => {
      await store.withRecordedTransaction(externalTx, async (tx) => {
        await tx.nodes.Person.create({ name: "later" }, { id: "adopted-3" });
      });
    });
    expect(schemaFenceLockCount(statements)).toBe(1);
  });

  it("keeps per-write fencing for a non-history adopted transaction", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const db = drizzle(activePool, {
      logger: {
        logQuery(query: string, params: unknown[]) {
          statements.push({ query, params });
        },
      },
    });
    const backend = createPostgresBackend(db);
    const [store] = await createAdapterStoreWithSchema(
      buildGraph("adopted_schema_fence_non_history"),
      backend,
    );

    statements.length = 0;
    await backend.transactionWithNative(async (_target, externalTx) => {
      await store.withRecordedTransaction(externalTx, async (tx) => {
        await tx.nodes.Person.create({ name: "first" }, { id: "plain-1" });
        await tx.nodes.Person.create({ name: "second" }, { id: "plain-2" });
      });
    });

    // Non-history adoption has no pre-callback fence to make savepoint-safe,
    // so each managed write retains the conservative per-write probe.
    expect(schemaFenceLockCount(statements)).toBe(2);
  });

  it("leases one schema fence to every write in a TypeGraph-owned transaction", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const backend = createPostgresBackend(
      drizzle(activePool, {
        logger: {
          logQuery(query: string, params: unknown[]) {
            statements.push({ query, params });
          },
        },
      }),
    );
    // `createStoreWithSchema`, rather than `createAdapterStoreWithSchema`,
    // deliberately exposes the portable Store transaction surface. It has no
    // `tx.sql`, so the fence acquired before its callback cannot have been
    // acquired after a caller-controlled savepoint.
    const [store] = await createStoreWithSchema(
      buildGraph("schema_fence_lease_churn"),
      backend,
    );

    statements.length = 0;
    await store.transaction(async (tx) => {
      await tx.nodes.Person.create({ name: "first" }, { id: "first" });
      await tx.nodes.Person.create({ name: "second" }, { id: "second" });
    });

    // Removing the transaction-local lease makes this 2: each create calls
    // the same `lockSchemaVersionForWrite` fence independently.
    expect(schemaFenceLockCount(statements)).toBe(1);

    statements.length = 0;
    await store.transaction(async (tx) => {
      await tx.nodes.Person.create({ name: "third" }, { id: "third" });
    });

    // The lease belongs to the transaction target, never the pool/root
    // backend, so a new transaction always validates again.
    expect(schemaFenceLockCount(statements)).toBe(1);
  });

  it("acquires the lock once per transaction, not once per write", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const backend = createPostgresBackend(
      drizzle(activePool, {
        logger: {
          logQuery(query: string, params: unknown[]) {
            statements.push({ query, params });
          },
        },
      }),
    );
    const [store] = await createStoreWithSchema(
      buildGraph("lock_churn_txn"),
      backend,
      { history: true },
    );

    // --- Multi-write transaction: exactly ONE graph-write acquisition. ---
    statements.length = 0;
    await store.transaction(async (tx) => {
      for (let index = 0; index < 10; index++) {
        await tx.nodes.Person.create(
          { name: `p${index}` },
          { id: `txn-${index}` },
        );
      }
    });
    expect(graphWriteLockCount(statements)).toBe(1);

    // An update that states a bound: one of props alone needs no transaction.
    const validTo = "2999-01-01T00:00:00.000Z";
    const updateInTransaction = (id: string, name: string) =>
      store.nodes.Person.update(
        asNodeId<typeof Person>(id),
        { name },
        { validTo },
      );

    // --- Single managed write: the combined schema/graph fence seeds the
    //     capture delegate's memo, so the row wrapper does not issue a second
    //     advisory-lock statement. This is asserted at the driver trace, not
    //     inferred from backend-member calls. ---
    statements.length = 0;
    await updateInTransaction("txn-0", "solo");
    expect(graphWriteLockCount(statements)).toBe(1);

    // --- The memo must not leak across transactions: a second operation
    //     opens a new transaction and MUST re-acquire. ---
    statements.length = 0;
    await updateInTransaction("txn-1", "solo-2");
    await updateInTransaction("txn-2", "solo-3");
    expect(graphWriteLockCount(statements)).toBe(2);

    // --- Concurrent same-transaction writers coalesce: the memo is
    //     single-flight (in-flight promise, not resolved-set), so a
    //     Promise.all over captured writes still pays ONE acquisition. ---
    statements.length = 0;
    await store.transaction(async (tx) => {
      await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          tx.nodes.Person.create(
            { name: `par${index}` },
            { id: `parallel-${index}` },
          ),
        ),
      );
    });
    expect(graphWriteLockCount(statements)).toBe(1);
  });

  it("keeps requested revision and graph-write lock ownership distinct", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const backend = createPostgresBackend(
      drizzle(activePool, {
        logger: {
          logQuery(query: string, params: unknown[]) {
            statements.push({ query, params });
          },
        },
      }),
    );
    const [store] = await createStoreWithSchema(
      buildGraph("requested_revision_lock_churn"),
      backend,
      { history: true },
    );

    statements.length = 0;
    await store.transaction((tx) => {
      tx.requestRecordedRevision();
      return Promise.resolve();
    });

    expect(graphWriteLockCount(statements)).toBe(0);
    expect(recordedClockLockCount(statements)).toBe(1);

    statements.length = 0;
    await store.transaction(async (tx) => {
      tx.requestRecordedRevision();
      await tx.nodes.Person.create({ name: "first" }, { id: "first" });
    });

    const graphLockIndex = statements.findIndex(
      (statement) =>
        statement.query.includes("pg_advisory_xact_lock") &&
        statement.params.includes(GRAPH_WRITE_NAMESPACE),
    );
    const clockLockIndex = statements.findIndex(
      (statement) =>
        statement.query.includes("pg_advisory_xact_lock") &&
        statement.params.includes(RECORDED_CLOCK_NAMESPACE),
    );
    expect(graphWriteLockCount(statements)).toBe(1);
    expect(recordedClockLockCount(statements)).toBe(1);
    expect(graphLockIndex).toBeGreaterThanOrEqual(0);
    expect(clockLockIndex).toBeGreaterThan(graphLockIndex);
  });

  it("still serializes: the lock statement is present before row writes", async (ctx) => {
    const activePool = requirePostgres(ctx);
    const statements: LoggedStatement[] = [];
    const backend = createPostgresBackend(
      drizzle(activePool, {
        logger: {
          logQuery(query: string, params: unknown[]) {
            statements.push({ query, params });
          },
        },
      }),
    );
    const [store] = await createStoreWithSchema(
      buildGraph("lock_churn_order"),
      backend,
      { history: true },
    );

    statements.length = 0;
    await store.nodes.Person.create({ name: "ordered" }, { id: "ordered" });

    const lockIndex = statements.findIndex(
      (statement) =>
        statement.query.includes("pg_advisory_xact_lock") &&
        statement.params.includes(GRAPH_WRITE_NAMESPACE),
    );
    const insertIndex = statements.findIndex((statement) =>
      statement.query.includes("typegraph_nodes"),
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(insertIndex).toBeGreaterThan(lockIndex);
  });
});
