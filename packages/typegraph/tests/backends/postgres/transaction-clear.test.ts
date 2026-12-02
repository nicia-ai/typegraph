/**
 * PostgreSQL-specific verification for `tx.clear()` and `store.clear()`:
 *
 * 1. Native savepoint rollback via `tx.sql` reconciles clear state on the
 *    pinned session so subsequent writes still enforce the schema fence (and
 *    observe concurrent schema migrations as `StaleVersionError`), and commit
 *    does not reset Store schema metadata.
 * 2. Concurrent clears on real PostgreSQL never deadlock (`40P01`):
 *    - Concurrent fresh `tx.clear()` (both with `history: true` and plain
 *      schema-managed stores) serialize via the exclusive schema-clear fence
 *      before acquiring the graph-write lock.
 *    - Concurrent `store.clear()` calls serialize cleanly.
 *    - Concurrent write + fresh `tx.clear()` serialize cleanly.
 *    - `tx.clear()` after an earlier write in the same transaction (which
 *      already holds `FOR SHARE` on `schema_versions`) upgrades non-blockingly
 *      and surfaces contention as `TransactionConflictError` instead of
 *      deadlocking against another write-then-clear or a fresh `tx.clear()`.
 * 3. `withEvolvedTransaction()` refuses `tx.clear()` on both migrating and
 *    no-op evolution plans without deleting the active schema or graph rows.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  StaleVersionError,
  TransactionConflictError,
} from "../../../src";
import { RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE } from "../../../src/backend/advisory-lock-namespaces";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { ConfigurationError } from "../../../src/errors-entry";
import { defineGraphExtension } from "../../../src/graph-extension";
import { requireDefined } from "../../../src/utils/presence";
import { isRetryableConflictError } from "../../../src/utils/sql-errors";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const knows = defineEdge("knows");

const ROW_WAIT_CAPABILITIES = {
  writeFence: { mechanism: "row", drain: "table-lock", conflict: "wait" },
} as const;

function graphNamed(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: {},
  });
}

function socialGraphNamed(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: {
      knows: { type: knows, from: [Person], to: [Person] },
    },
  });
}

function extractQueryText(firstArgument: unknown): string {
  if (typeof firstArgument === "string") return firstArgument;
  if (
    typeof firstArgument === "object" &&
    firstArgument !== null &&
    "text" in firstArgument &&
    typeof firstArgument.text === "string"
  ) {
    return firstArgument.text;
  }
  return "";
}

/**
 * Wraps a `pg.Pool` so the first `DELETE FROM "typegraph_nodes"` query pauses
 * immediately after completing (and before `DELETE FROM "typegraph_edges"` runs),
 * giving a concurrent writer a deterministic window between clear's deletes.
 */
function createPoolPausingAfterNodeDelete(
  pool: Pool,
  onAfterNodeDelete: () => Promise<void>,
): Pool {
  let paused = false;
  function wrapClient(client: PoolClient): PoolClient {
    const rawQuery = client.query.bind(client) as (
      ...args: readonly unknown[]
    ) => Promise<unknown>;
    return new Proxy(client, {
      get(target, property, receiver): unknown {
        if (property === "query") {
          return async (...args: readonly unknown[]): Promise<unknown> => {
            const text = extractQueryText(args[0]);
            const result = await rawQuery(...args);
            if (!paused && /delete\s+from\s+"typegraph_nodes"/i.test(text)) {
              paused = true;
              await onAfterNodeDelete();
            }
            return result;
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === "function" ?
            (value as (...args: readonly unknown[]) => unknown).bind(target)
          : value;
      },
    });
  }
  const rawConnect = pool.connect.bind(pool) as (
    ...args: readonly unknown[]
  ) => Promise<PoolClient>;
  return new Proxy(pool, {
    get(target, property, receiver): unknown {
      if (property === "connect") {
        return async (...args: readonly unknown[]): Promise<PoolClient> => {
          const client = await rawConnect(...args);
          return wrapClient(client);
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ?
          (value as (...args: readonly unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

function createGate(): Readonly<{
  promise: Promise<void>;
  release: () => void;
}> {
  let releaseGate: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  return {
    promise,
    release: () => {
      releaseGate?.();
    },
  };
}

function hasPostgresDeadlockCode(error: unknown): boolean {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (
    typeof current === "object" &&
    current !== null &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (Reflect.get(current, "code") === "40P01") return true;
    current = Reflect.get(current, "cause");
  }
  return false;
}

let poolA: Pool | undefined;
let poolB: Pool | undefined;

function requirePools(): Readonly<{ poolA: Pool; poolB: Pool }> {
  if (poolA === undefined || poolB === undefined) {
    throw new Error("PostgreSQL test pools were not initialized");
  }
  return { poolA, poolB };
}

beforeAll(async () => {
  if (process.env["POSTGRES_URL"] === undefined) return;
  poolA = new Pool({ connectionString: DATABASE_URL, max: 4 });
  poolB = new Pool({ connectionString: DATABASE_URL, max: 4 });
  await poolA.query(generatePostgresMigrationSQL());
});

afterAll(async () => {
  await poolA?.end();
  await poolB?.end();
});

describe.runIf(process.env["POSTGRES_URL"] !== undefined)(
  "PostgreSQL transactional clear",
  () => {
    it("reconciles clear state after tx.sql native savepoint rollback and keeps schema fencing and metadata intact", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));
      const graph = graphNamed("pg_tx_clear_native_savepoint_rollback");
      const [storeA] = await createAdapterStoreWithSchema(graph, backendA);
      const versionBefore = requireDefined(storeA.introspect().schemaVersion);
      const alice = await storeA.nodes.Person.create({ name: "Alice" });

      // Roll back a native savepoint containing tx.clear(), then write and commit.
      const bob = await storeA.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error(
            "expected PostgreSQL adapter transaction to expose sql",
          );
        }
        await tx.sql.execute(drizzleSql.raw("SAVEPOINT before_clear"));
        await tx.clear();
        await tx.sql.execute(
          drizzleSql.raw("ROLLBACK TO SAVEPOINT before_clear"),
        );
        await tx.sql.execute(drizzleSql.raw("RELEASE SAVEPOINT before_clear"));
        return tx.nodes.Person.create({ name: "Bob" });
      });

      expect(storeA.introspect().schemaVersion).toBe(versionBefore);
      expect(await backendA.getActiveSchema(graph.id)).toMatchObject({
        version: versionBefore,
      });
      await expect(
        storeA.nodes.Person.getById(alice.id),
      ).resolves.toMatchObject({ id: alice.id, name: "Alice" });
      await expect(storeA.nodes.Person.getById(bob.id)).resolves.toMatchObject({
        id: bob.id,
        name: "Bob",
      });

      // Roll back a native savepoint containing tx.clear() with NO subsequent
      // write before commit — metadata must still remain initialized.
      await storeA.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error(
            "expected PostgreSQL adapter transaction to expose sql",
          );
        }
        await tx.sql.execute(drizzleSql.raw("SAVEPOINT before_empty_clear"));
        await tx.clear();
        await tx.sql.execute(
          drizzleSql.raw("ROLLBACK TO SAVEPOINT before_empty_clear"),
        );
        await tx.sql.execute(
          drizzleSql.raw("RELEASE SAVEPOINT before_empty_clear"),
        );
      });
      expect(storeA.introspect().schemaVersion).toBe(versionBefore);

      // Concurrent schema evolution after native savepoint rollback MUST be
      // caught by the schema fence on subsequent writes (not bypassed).
      const petExtension = defineGraphExtension({
        nodes: { Pet: { properties: { name: { type: "string" } } } },
      });
      const [storeB] = await createAdapterStoreWithSchema(graph, backendB);
      const plan = await storeB.planEvolution(petExtension);
      expect(plan.status).toBe("change");

      const staleError = await storeA
        .transaction(async (tx) => {
          if (tx.sqlAvailability !== "available") {
            throw new Error(
              "expected PostgreSQL adapter transaction to expose sql",
            );
          }
          await tx.sql.execute(drizzleSql.raw("SAVEPOINT before_evolve_race"));
          await tx.clear();
          // Rolling back the savepoint restores the schema row and releases the
          // row lock taken inside it, allowing a concurrent schema evolution on
          // connection B once connection A doesn't block it — here evolve runs
          // on connection B after the savepoint rollback (note: PostgreSQL
          // advisory locks are tx-scoped, so use a second transaction or update
          // the schema version directly on the session to prove the fence runs).
          await tx.sql.execute(
            drizzleSql.raw("ROLLBACK TO SAVEPOINT before_evolve_race"),
          );
          await tx.sql.execute(
            drizzleSql.raw("RELEASE SAVEPOINT before_evolve_race"),
          );
          await tx.sql.execute(
            drizzleSql.raw(
              `UPDATE "typegraph_schema_versions" SET version = ${versionBefore + 1} WHERE graph_id = '${graph.id}' AND is_active = TRUE`,
            ),
          );
          await tx.nodes.Person.create({ name: "Must Fail Stale Fence" });
        })
        .catch((error: unknown) => error);

      expect(staleError).toBeInstanceOf(StaleVersionError);
      expect(storeA.introspect().schemaVersion).toBe(versionBefore);
      expect(await storeA.nodes.Person.count()).toBe(2);
    });

    it("serializes concurrent history tx.clear() calls without PostgreSQL deadlocks", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const baseBackendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));
      const graph = graphNamed("pg_tx_clear_concurrent_history");

      const [seedStore] = await createAdapterStoreWithSchema(
        graph,
        baseBackendA,
        { history: true },
      );
      await seedStore.nodes.Person.create({ name: "Initial" });

      const arrivedAtClearDelete = createGate();
      const releaseClearDelete = createGate();
      let pausedOnce = false;

      const gatedBackendA = deriveBackend(baseBackendA, {
        transaction: (fn, options) =>
          baseBackendA.transaction((tx) => {
            const basePreservingClear = requireDefined(
              tx.clearGraphPreservingContributionMaterializations,
            );
            return fn(
              deriveBackend(tx, {
                async clearGraphPreservingContributionMaterializations(
                  graphId: string,
                ): Promise<void> {
                  if (!pausedOnce) {
                    pausedOnce = true;
                    arrivedAtClearDelete.release();
                    await releaseClearDelete.promise;
                  }
                  return basePreservingClear(graphId);
                },
              }),
            );
          }, options),
      });

      const [storeA] = await createAdapterStoreWithSchema(
        graph,
        gatedBackendA,
        { history: true },
      );
      const [storeB] = await createAdapterStoreWithSchema(graph, backendB, {
        history: true,
      });

      const firstClear = storeA.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({ name: "Winner A" });
      });

      await arrivedAtClearDelete.promise;

      const secondErrorPromise = storeB
        .transaction(async (tx) => {
          await tx.clear();
          await tx.nodes.Person.create({ name: "Contender B" });
        })
        .catch((error: unknown) => error);

      // Give connection B time to reach the schema-clear fence while A is held.
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseClearDelete.release();

      await expect(firstClear).resolves.toBeUndefined();
      const secondError = await secondErrorPromise;

      expect(hasPostgresDeadlockCode(secondError)).toBe(false);
      expect(secondError).toBeInstanceOf(StaleVersionError);

      const people = await storeA.nodes.Person.find();
      expect(people.map((person) => person.name)).toEqual(["Winner A"]);
    });

    it("serializes concurrent plain schema-managed tx.clear() and store.clear() without deadlocks", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));
      const graph = graphNamed("pg_tx_clear_concurrent_plain");

      // Repeated concurrent fresh tx.clear() waves on plain schema-managed store.
      for (let round = 0; round < 4; round += 1) {
        const [storeA] = await createAdapterStoreWithSchema(graph, backendA);
        const [storeB] = await createAdapterStoreWithSchema(graph, backendB);
        await storeA.nodes.Person.create({ name: `Seed ${round}` });

        const outcomes = await Promise.all([
          storeA
            .transaction(async (tx) => {
              await tx.clear();
              await tx.nodes.Person.create({ name: `A-${round}` });
            })
            .then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
          storeB
            .transaction(async (tx) => {
              await tx.clear();
              await tx.nodes.Person.create({ name: `B-${round}` });
            })
            .then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            ),
        ]);

        const successes = outcomes.filter((outcome) => outcome.ok);
        const failures = outcomes.filter((outcome) => !outcome.ok);
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(1);
        for (const failure of failures) {
          expect(hasPostgresDeadlockCode(failure.error)).toBe(false);
          expect(failure.error).toBeInstanceOf(StaleVersionError);
        }

        // Clean up with concurrent store.clear() calls — both must succeed cleanly.
        await expect(
          Promise.all([storeA.clear(), storeB.clear()]),
        ).resolves.toBeDefined();
      }
    });

    it("handles write-then-clear lock upgrades cleanly without deadlocking against another write-then-clear or fresh clear", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));

      // Subcase 1: Tx A holds FOR SHARE from an earlier write, Tx B also holds
      // FOR SHARE from an earlier write. Tx A attempts tx.clear() while Tx B is
      // held -> Tx A fails fast with TransactionConflictError (no 40P01 deadlock),
      // rolls back, and Tx B then upgrades cleanly and commits.
      const graph1 = graphNamed("pg_tx_clear_upgrade_vs_upgrade");
      const [storeA1] = await createAdapterStoreWithSchema(graph1, backendA);
      const [storeB1] = await createAdapterStoreWithSchema(graph1, backendB);
      await storeA1.nodes.Person.create({ name: "Initial 1" });

      const txBWrote = createGate();
      const releaseTxB = createGate();

      const txBPromise = storeB1.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "B pre-clear" });
        txBWrote.release();
        await releaseTxB.promise;
        await tx.clear();
        await tx.nodes.Person.create({ name: "B winner" });
      });

      await txBWrote.promise;

      const txAError = await storeA1
        .transaction(async (tx) => {
          await tx.nodes.Person.create({ name: "A pre-clear" });
          await tx.clear();
        })
        .catch((error: unknown) => error);

      expect(hasPostgresDeadlockCode(txAError)).toBe(false);
      expect(txAError).toBeInstanceOf(TransactionConflictError);

      releaseTxB.release();
      await expect(txBPromise).resolves.toBeUndefined();

      const people1 = await storeB1.nodes.Person.find();
      expect(people1.map((person) => person.name)).toEqual(["B winner"]);

      // Subcase 2: Tx A holds FOR SHARE from an earlier write; Tx B starts a
      // fresh tx.clear() (taking Position 0 advisory lock and waiting on FOR
      // UPDATE behind Tx A's FOR SHARE). Tx A then calls tx.clear() -> upgrade
      // sees Position 0 held via pg_try_advisory_xact_lock and fails fast with
      // TransactionConflictError (no 40P01 deadlock), rolling back so Tx B
      // unblocks and commits cleanly.
      const graph2 = graphNamed("pg_tx_clear_upgrade_vs_fresh");
      const [storeA2] = await createAdapterStoreWithSchema(graph2, backendA);
      const [storeB2] = await createAdapterStoreWithSchema(graph2, backendB);
      await storeA2.nodes.Person.create({ name: "Initial 2" });

      const txAWrote = createGate();
      const releaseTxA = createGate();

      const txA2Promise = storeA2
        .transaction(async (tx) => {
          await tx.nodes.Person.create({ name: "A pre-clear 2" });
          txAWrote.release();
          await releaseTxA.promise;
          await tx.clear();
        })
        .catch((error: unknown) => error);

      await txAWrote.promise;

      const txB2Promise = storeB2.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({ name: "B fresh winner" });
      });

      // Let Tx B acquire Position 0 and park on FOR UPDATE behind Tx A's FOR SHARE.
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseTxA.release();

      const txA2Error = await txA2Promise;
      expect(hasPostgresDeadlockCode(txA2Error)).toBe(false);
      expect(txA2Error).toBeInstanceOf(TransactionConflictError);

      await expect(txB2Promise).resolves.toBeUndefined();
      const people2 = await storeB2.nodes.Person.find();
      expect(people2.map((person) => person.name)).toEqual(["B fresh winner"]);
    });

    it("refuses tx.clear() inside withEvolvedTransaction() on PostgreSQL for migrating and no-op plans", async () => {
      const { poolA: pool } = requirePools();
      const backend = createPostgresBackend(drizzle(pool));
      const graph = graphNamed("pg_tx_clear_evolved_refusal");
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });

      const petExtension = defineGraphExtension({
        nodes: { Pet: { properties: { name: { type: "string" } } } },
      });
      const migratingPlan = await store.planEvolution(petExtension);
      expect(migratingPlan.status).toBe("change");

      let caughtMigrating: unknown;
      const migratingOutcome = await backend.transactionWithNative(
        async (_txBackend, nativeTx) =>
          store.withEvolvedTransaction(nativeTx, migratingPlan, async (tx) => {
            try {
              await tx.clear();
            } catch (error) {
              caughtMigrating = error;
            }
          }),
      );

      expect(caughtMigrating).toBeInstanceOf(ConfigurationError);
      expect((caughtMigrating as ConfigurationError).details).toMatchObject({
        code: "EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED",
        graphId: graph.id,
      });
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: migratingOutcome.receipt.schema.version,
      });
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id, name: "Alice" },
      );

      const evolvedStore = await store.refreshSchema({
        minVersion: migratingOutcome.receipt.schema.version,
      });
      const noopPlan = await evolvedStore.planEvolution(petExtension);
      expect(noopPlan.status).toBe("noop");

      let caughtNoop: unknown;
      const noopOutcome = await backend.transactionWithNative(
        async (_txBackend, nativeTx) =>
          evolvedStore.withEvolvedTransaction(
            nativeTx,
            noopPlan,
            async (tx) => {
              try {
                await tx.clear();
              } catch (error) {
                caughtNoop = error;
              }
            },
          ),
      );

      expect(caughtNoop).toBeInstanceOf(ConfigurationError);
      expect((caughtNoop as ConfigurationError).details).toMatchObject({
        code: "EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED",
        graphId: graph.id,
      });
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: noopOutcome.receipt.schema.version,
      });
      await expect(
        evolvedStore.nodes.Person.getById(alice.id),
      ).resolves.toMatchObject({ id: alice.id, name: "Alice" });
    });

    it("refuses tx.clear() under REPEATABLE READ and SERIALIZABLE so concurrent writers cannot survive a clear", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));
      const graph = graphNamed("pg_tx_clear_repeatable_read_race");
      const [storeA] = await createAdapterStoreWithSchema(graph, backendA);
      const [storeB] = await createAdapterStoreWithSchema(graph, backendB);
      const versionBefore = requireDefined(storeA.introspect().schemaVersion);
      const initial = await storeA.nodes.Person.create({ name: "Initial" });

      const snapshotTaken = createGate();
      const writerCommitted = createGate();

      let caughtRepeatableRead: unknown;
      const clearTx = storeA.transaction(
        async (tx) => {
          // Establish the REPEATABLE READ snapshot before connection B commits.
          const seen = await tx.nodes.Person.find();
          expect(seen.map((person) => person.name)).toEqual(["Initial"]);
          snapshotTaken.release();
          await writerCommitted.promise;
          try {
            await tx.clear();
          } catch (error) {
            caughtRepeatableRead = error;
            throw error;
          }
        },
        { isolationLevel: "repeatable_read" },
      );

      await snapshotTaken.promise;
      const concurrentNode = await storeB.nodes.Person.create({
        name: "Concurrent Writer",
      });
      writerCommitted.release();

      const txError = await clearTx.catch((error: unknown) => error);
      expect(caughtRepeatableRead).toBeInstanceOf(ConfigurationError);
      expect(txError).toBe(caughtRepeatableRead);
      expect(
        (caughtRepeatableRead as ConfigurationError).details,
      ).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: graph.id,
        isolation: "repeatable_read",
      });

      // Neither the concurrently inserted node nor the schema metadata was lost.
      expect(await backendA.getActiveSchema(graph.id)).toMatchObject({
        version: versionBefore,
      });
      const remaining = await storeB.nodes.Person.find();
      expect(remaining.map((person) => person.id).toSorted()).toEqual(
        [initial.id, concurrentNode.id].toSorted(),
      );

      // SERIALIZABLE is refused with the same effective-isolation check.
      const serializableError = await storeA
        .transaction(
          async (tx) => {
            await tx.clear();
          },
          { isolationLevel: "serializable" },
        )
        .catch((error: unknown) => error);
      expect(serializableError).toBeInstanceOf(ConfigurationError);
      expect((serializableError as ConfigurationError).details).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: graph.id,
        isolation: "serializable",
      });

      // An adopted transaction of this schema-managed Store refuses tx.clear()
      // before any statement — before the isolation probe and before any
      // clear lock — so the caught refusal leaves no advisory lock behind.
      const adoptedOutcome = await backendA.transactionWithNative(
        async (_txBackend, nativeTx) => {
          let caught: unknown;
          const adopted = storeA.withTransaction(nativeTx);
          try {
            await adopted.clear();
          } catch (error) {
            caught = error;
          }
          const lockResult = (await nativeTx.execute(drizzleSql`
            SELECT count(*) AS advisory_locks
            FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          `)) as Readonly<{
            rows: readonly Readonly<{ advisory_locks?: string | number }>[];
          }>;
          return {
            caught,
            advisoryLocks: Number(lockResult.rows[0]?.advisory_locks),
          };
        },
        { isolationLevel: "repeatable_read" },
      );
      expect(adoptedOutcome.caught).toBeInstanceOf(ConfigurationError);
      expect(
        (adoptedOutcome.caught as ConfigurationError).details,
      ).toMatchObject({
        code: "ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED",
        graphId: graph.id,
      });
      expect(adoptedOutcome.advisoryLocks).toBe(0);

      // store.clear() explicitly opens a read_committed transaction so it
      // succeeds even on a server/pool whose default isolation is repeatable read.
      const repeatableReadDefaultPool = new Pool({
        connectionString: DATABASE_URL,
        max: 2,
        options: String.raw`-c default_transaction_isolation=repeatable\ read`,
      });
      try {
        const defaultRrBackend = createPostgresBackend(
          drizzle(repeatableReadDefaultPool),
        );
        const [defaultRrStore] = await createAdapterStoreWithSchema(
          graph,
          defaultRrBackend,
        );
        await expect(defaultRrStore.clear()).resolves.toBeUndefined();
        expect(await backendA.getActiveSchema(graph.id)).toBeUndefined();
        expect(await storeB.nodes.Person.count()).toBe(0);
      } finally {
        await repeatableReadDefaultPool.end();
      }
    });

    it("uses nonblocking clear-fence acquisition after raw SQL or transaction adoption to avoid deadlocks", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const dbA = drizzle(firstPool);
      const backendA = createPostgresBackend(dbA);
      const backendB = createPostgresBackend(drizzle(secondPool));

      // Subcase 1: Adopted transaction holding a schema FOR SHARE lock through
      // native SQL before tx.clear(), racing against a competing fresh clear.
      // The adopting Store is unversioned: an adopted transaction of a
      // schema-managed Store refuses tx.clear() before any lock.
      const graph1 = graphNamed("pg_tx_clear_adopted_raw_share_lock");
      const storeA1 = createAdapterStore(graph1, backendA);
      const [storeB1] = await createAdapterStoreWithSchema(graph1, backendB);
      await storeA1.nodes.Person.create({ name: "Initial Adopted" });

      const adoptedLockedShare = createGate();
      const releaseAdopted = createGate();
      let caughtAdoptedClear: unknown;

      const adoptedErrorPromise = backendA
        .transactionWithNative(async (_txBackend, nativeTx) => {
          await nativeTx.execute(drizzleSql`
            SELECT version
            FROM "typegraph_schema_versions"
            WHERE graph_id = ${graph1.id} AND is_active = TRUE
            FOR SHARE
          `);
          adoptedLockedShare.release();
          await releaseAdopted.promise;
          const adopted = storeA1.withTransaction(nativeTx);
          try {
            await adopted.clear();
          } catch (error) {
            caughtAdoptedClear = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);

      await adoptedLockedShare.promise;

      const freshClear1 = storeB1.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({ name: "Fresh Winner 1" });
      });

      // Let connection B acquire Position 0 advisory lock and park on FOR UPDATE
      // behind connection A's native FOR SHARE lock.
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseAdopted.release();

      const adoptedError = await adoptedErrorPromise;
      expect(hasPostgresDeadlockCode(adoptedError)).toBe(false);
      expect(hasPostgresDeadlockCode(caughtAdoptedClear)).toBe(false);
      expect(caughtAdoptedClear).toBeInstanceOf(TransactionConflictError);

      await expect(freshClear1).resolves.toBeUndefined();
      const peopleAfterAdopted = await storeB1.nodes.Person.find();
      expect(peopleAfterAdopted.map((person) => person.name)).toEqual([
        "Fresh Winner 1",
      ]);

      // Subcase 2: store.transaction() holding a schema FOR SHARE lock through
      // tx.sql before tx.clear(), racing against a competing fresh clear.
      const graph2 = graphNamed("pg_tx_clear_tx_sql_raw_share_lock");
      const [storeA2] = await createAdapterStoreWithSchema(graph2, backendA);
      const [storeB2] = await createAdapterStoreWithSchema(graph2, backendB);
      await storeA2.nodes.Person.create({ name: "Initial Raw SQL" });

      const rawSqlLockedShare = createGate();
      const releaseRawSql = createGate();
      let caughtClearInTxSql: unknown;

      const rawSqlTxPromise = storeA2
        .transaction(async (tx) => {
          if (tx.sqlAvailability !== "available") {
            throw new Error("expected PostgreSQL adapter tx.sql");
          }
          await tx.sql.execute(drizzleSql`
            SELECT version
            FROM "typegraph_schema_versions"
            WHERE graph_id = ${graph2.id} AND is_active = TRUE
            FOR SHARE
          `);
          rawSqlLockedShare.release();
          await releaseRawSql.promise;
          try {
            await tx.clear();
          } catch (error) {
            caughtClearInTxSql = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);

      await rawSqlLockedShare.promise;

      const freshClear2 = storeB2.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({ name: "Fresh Winner 2" });
      });

      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseRawSql.release();

      const rawSqlError = await rawSqlTxPromise;
      expect(hasPostgresDeadlockCode(rawSqlError)).toBe(false);
      expect(hasPostgresDeadlockCode(caughtClearInTxSql)).toBe(false);
      expect(caughtClearInTxSql).toBeInstanceOf(TransactionConflictError);

      await expect(freshClear2).resolves.toBeUndefined();
      const peopleAfterRawSql = await storeB2.nodes.Person.find();
      expect(peopleAfterRawSql.map((person) => person.name)).toEqual([
        "Fresh Winner 2",
      ]);
    });

    it("retries tx.clear() contention through the transaction retry budget for NOWAIT and advisory-lock conflicts", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));

      // Subcase 1: FOR UPDATE NOWAIT (55P03) contention retries and succeeds
      // once the competing FOR SHARE holder commits.
      const graph1 = graphNamed("pg_tx_clear_retry_nowait");
      const [storeA1] = await createAdapterStoreWithSchema(graph1, backendA);
      const [storeB1] = await createAdapterStoreWithSchema(graph1, backendB);
      await storeA1.nodes.Person.create({ name: "Seed 1" });

      const holderLocked = createGate();
      const releaseHolder = createGate();
      const holderPromise = storeB1.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Holder B" });
        holderLocked.release();
        await releaseHolder.promise;
      });
      await holderLocked.promise;

      const nowaitAttempts: number[] = [];
      try {
        await storeA1.transaction(
          async (tx) => {
            const attempt = nowaitAttempts.length + 1;
            nowaitAttempts.push(attempt);
            await tx.nodes.Person.create({ name: `A pre-clear ${attempt}` });
            try {
              await tx.clear();
            } catch (error) {
              if (attempt === 1) {
                releaseHolder.release();
                await holderPromise;
              }
              throw error;
            }
            await tx.nodes.Person.create({ name: "A NOWAIT Retried Winner" });
          },
          { retry: { attempts: 3 } },
        );
      } finally {
        releaseHolder.release();
        await holderPromise;
      }

      expect(nowaitAttempts).toEqual([1, 2]);
      const peopleAfterNowaitRetry = await storeA1.nodes.Person.find();
      expect(peopleAfterNowaitRetry.map((person) => person.name)).toEqual([
        "A NOWAIT Retried Winner",
      ]);

      // Subcase 2: Advisory-lock (pg_try_advisory_xact_lock) contention retries
      // and succeeds once the competing clear aborts and releases Position 0.
      const graph2 = graphNamed("pg_tx_clear_retry_advisory");
      const [storeA2] = await createAdapterStoreWithSchema(graph2, backendA);
      const [storeB2] = await createAdapterStoreWithSchema(graph2, backendB);
      await storeA2.nodes.Person.create({ name: "Seed 2" });

      const contenderWroteFirst = createGate();
      const holderParked = createGate();
      const advisoryAttempts: number[] = [];

      const contenderPromise = storeA2.transaction(
        async (tx) => {
          const attempt = advisoryAttempts.length + 1;
          advisoryAttempts.push(attempt);
          await tx.nodes.Person.create({ name: `A adv ${attempt}` });
          if (attempt === 1) {
            contenderWroteFirst.release();
            await holderParked.promise;
          }
          await tx.clear();
          await tx.nodes.Person.create({ name: "A Advisory Retried Winner" });
        },
        { retry: { attempts: 4 } },
      );

      await contenderWroteFirst.promise;
      const competingHolder = storeB2
        .transaction(async (tx) => {
          await tx.clear();
          throw new Error("abort competing clear after releasing contender");
        })
        .catch(() => {
          // Expected abort so schema v1 stays intact for the retrying contender.
        });

      // Give Holder B time to take Position 0 advisory lock and park on FOR
      // UPDATE behind Contender A's FOR SHARE lock.
      await new Promise((resolve) => setTimeout(resolve, 150));
      holderParked.release();

      await expect(contenderPromise).resolves.toBeUndefined();
      await competingHolder;
      expect(advisoryAttempts.length).toBeGreaterThanOrEqual(2);
      const peopleAfterAdvisoryRetry = await storeA2.nodes.Person.find();
      expect(peopleAfterAdvisoryRetry.map((person) => person.name)).toEqual([
        "A Advisory Retried Winner",
      ]);

      // Subcase 3: Exhausting the retry budget runs every configured attempt
      // and surfaces TransactionConflictError with the configured attempt count.
      const graph3 = graphNamed("pg_tx_clear_retry_exhaustion");
      const [storeA3] = await createAdapterStoreWithSchema(graph3, backendA);
      const [storeB3] = await createAdapterStoreWithSchema(graph3, backendB);
      await storeA3.nodes.Person.create({ name: "Seed 3" });

      const persistentHolderLocked = createGate();
      const releasePersistentHolder = createGate();
      const persistentHolder = storeB3.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Persistent Holder" });
        persistentHolderLocked.release();
        await releasePersistentHolder.promise;
      });
      await persistentHolderLocked.promise;

      const exhaustedAttempts: number[] = [];
      let exhaustionError: unknown;
      try {
        exhaustionError = await storeA3
          .transaction(
            async (tx) => {
              const attempt = exhaustedAttempts.length + 1;
              exhaustedAttempts.push(attempt);
              await tx.nodes.Person.create({ name: `A ex ${attempt}` });
              await tx.clear();
            },
            { retry: { attempts: 2 } },
          )
          .catch((error: unknown) => error);
      } finally {
        releasePersistentHolder.release();
        await persistentHolder;
      }

      expect(exhaustedAttempts).toEqual([1, 2]);
      expect(exhaustionError).toBeInstanceOf(TransactionConflictError);
      expect((exhaustionError as TransactionConflictError).details).toEqual({
        operation: "store.transaction()",
        attempts: 2,
      });
    });

    it("serializes clear() with concurrent unversioned, untracked writes so edges are never torn from their nodes", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();

      const cases = [
        { mechanism: "advisory" as const, mode: "tx.clear" as const },
        { mechanism: "advisory" as const, mode: "store.clear" as const },
        { mechanism: "row" as const, mode: "tx.clear" as const },
        { mechanism: "row" as const, mode: "store.clear" as const },
      ] as const;

      for (const testCase of cases) {
        const graph = socialGraphNamed(
          `pg_unversioned_clear_write_race_${testCase.mechanism}_${testCase.mode.replace(".", "_")}`,
        );
        const backendOptions =
          testCase.mechanism === "row" ?
            { capabilities: ROW_WAIT_CAPABILITIES }
          : {};

        // Seed initial data so clear has work to delete.
        const seedBackend = createPostgresBackend(
          drizzle(firstPool),
          backendOptions,
        );
        const seedStore = createStore(graph, seedBackend);
        const seedA = await seedStore.nodes.Person.create({ name: "Seed A" });
        const seedB = await seedStore.nodes.Person.create({ name: "Seed B" });
        await seedStore.edges.knows.create(seedA, seedB);

        // Pause clear right after DELETE FROM "typegraph_nodes" finishes and
        // before DELETE FROM "typegraph_edges" executes.
        const pausedAfterNodesDelete = createGate();
        const resumeBeforeEdgesDelete = createGate();
        const pausedPool = createPoolPausingAfterNodeDelete(
          firstPool,
          async () => {
            pausedAfterNodesDelete.release();
            await resumeBeforeEdgesDelete.promise;
          },
        );
        const clearBackend = createPostgresBackend(
          drizzle(pausedPool),
          backendOptions,
        );
        const writerBackend = createPostgresBackend(
          drizzle(secondPool),
          backendOptions,
        );
        const clearStore = createStore(graph, clearBackend);
        const writerStore = createStore(graph, writerBackend);

        const clearPromise =
          testCase.mode === "tx.clear" ?
            clearStore.transaction(async (tx) => {
              await tx.clear();
            })
          : clearStore.clear();

        await pausedAfterNodesDelete.promise;

        // While clear is paused between node and edge deletes, commit 2 nodes
        // and their connecting edge in a concurrent transaction.
        let writerFinished = false;
        const writerPromise = writerStore
          .transaction(async (tx) => {
            const alice = await tx.nodes.Person.create({ name: "Alice" });
            const bob = await tx.nodes.Person.create({ name: "Bob" });
            await tx.edges.knows.create(alice, bob);
          })
          .then(() => {
            writerFinished = true;
          });

        // Give the concurrent writer time to either commit (broken!) or block
        // on the shared write/clear fence (fixed!). Always release the clear
        // gate in `finally` so a failed assertion cannot hang pool teardown.
        let finishedWhileClearPaused: boolean;
        try {
          await new Promise((resolve) => setTimeout(resolve, 150));
          finishedWhileClearPaused = writerFinished;
        } finally {
          resumeBeforeEdgesDelete.release();
        }

        await expect(clearPromise).resolves.toBeUndefined();
        await expect(writerPromise).resolves.toBeUndefined();

        const remainingNodes = await writerStore.nodes.Person.find();
        const remainingEdges = await writerStore.edges.knows.find();
        // Serializable outcome: either all 3 survive (clear-then-write) or all
        // 3 are deleted (write-then-clear), never 2 nodes with 0 edges.
        const counts = {
          nodes: remainingNodes.length,
          edges: remainingEdges.length,
        };
        expect([
          { nodes: 2, edges: 1 },
          { nodes: 0, edges: 0 },
        ]).toContainEqual(counts);
        expect(finishedWhileClearPaused).toBe(false);
      }

      // Reverse ordering: writer starts first and pauses between node and edge
      // creation; concurrent store.clear() must block until writer commits and
      // then delete all three rows.
      const reverseGraph = socialGraphNamed(
        "pg_unversioned_writer_first_then_clear",
      );
      const writerFirstStore = createStore(
        reverseGraph,
        createPostgresBackend(drizzle(firstPool)),
      );
      const clearSecondStore = createStore(
        reverseGraph,
        createPostgresBackend(drizzle(secondPool)),
      );
      const nodesCreated = createGate();
      const releaseEdgeWrite = createGate();

      const writerTx = writerFirstStore.transaction(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        nodesCreated.release();
        await releaseEdgeWrite.promise;
        await tx.edges.knows.create(alice, bob);
      });

      await nodesCreated.promise;
      let clearCompleted = false;
      const clearTx = clearSecondStore.clear().then(() => {
        clearCompleted = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(clearCompleted).toBe(false);
      releaseEdgeWrite.release();

      await expect(writerTx).resolves.toBeUndefined();
      await expect(clearTx).resolves.toBeUndefined();

      expect(await writerFirstStore.nodes.Person.count()).toBe(0);
      expect(await writerFirstStore.edges.knows.count()).toBe(0);

      // Write-then-clear upgrade on an unversioned, untracked graph must fail
      // fast with TransactionConflictError rather than deadlocking when
      // another unversioned writer holds the shared fence.
      const upgradeGraph = socialGraphNamed("pg_unversioned_write_then_clear");
      const upgradeStoreA = createStore(
        upgradeGraph,
        createPostgresBackend(drizzle(firstPool)),
      );
      const upgradeStoreB = createStore(
        upgradeGraph,
        createPostgresBackend(drizzle(secondPool)),
      );
      const holderWrote = createGate();
      const releaseHolder = createGate();

      const holderTx = upgradeStoreB.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Holder" });
        holderWrote.release();
        await releaseHolder.promise;
      });
      await holderWrote.promise;

      const upgradeError = await upgradeStoreA
        .transaction(async (tx) => {
          await tx.nodes.Person.create({ name: "Contender" });
          await tx.clear();
        })
        .catch((error: unknown) => error);

      expect(hasPostgresDeadlockCode(upgradeError)).toBe(false);
      expect(upgradeError).toBeInstanceOf(TransactionConflictError);

      releaseHolder.release();
      await expect(holderTx).resolves.toBeUndefined();
    });

    it("uses nonblocking row-fence upgrade during tx.clear() under mechanism: row and conflict: wait", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const dbA = drizzle(firstPool);
      const rowBackendA = createPostgresBackend(dbA, {
        capabilities: ROW_WAIT_CAPABILITIES,
      });
      const rowBackendB = createPostgresBackend(drizzle(secondPool), {
        capabilities: ROW_WAIT_CAPABILITIES,
      });

      // Subcase 1: Exact unversioned revision-tracked write + concurrent fresh
      // tx.clear() + first tx calling tx.clear() — Tx 2 holds the Position 0
      // schema-commit fence row and waits for Tx 1 on the clear table drain,
      // so Tx 1's tx.clear() upgrade MUST fail fast with retryable
      // TransactionConflictError instead of deadlocking (40P01), while Tx 2
      // commits cleanly.
      const graph1 = graphNamed("pg_row_fence_upgrade_unversioned_rev");
      const storeA1 = createStore(graph1, rowBackendA, {
        revisionTracking: true,
      });
      const storeB1 = createStore(graph1, rowBackendB, {
        revisionTracking: true,
      });
      const tx1Wrote = createGate();
      const releaseTx1 = createGate();

      const tx1Promise = storeA1
        .transaction(async (tx) => {
          await tx.nodes.Person.create({ name: "Tx1 pre-clear" });
          tx1Wrote.release();
          await releaseTx1.promise;
          await tx.clear();
          await tx.nodes.Person.create({ name: "Tx1 after clear" });
        })
        .catch((error: unknown) => error);

      await tx1Wrote.promise;

      const tx2Promise = storeB1
        .transaction(async (tx) => {
          await tx.clear();
          await tx.nodes.Person.create({ name: "Tx2 fresh clear" });
        })
        .catch((error: unknown) => error);

      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseTx1.release();

      const [result1, result2] = await Promise.all([tx1Promise, tx2Promise]);
      expect(hasPostgresDeadlockCode(result1)).toBe(false);
      expect(hasPostgresDeadlockCode(result2)).toBe(false);
      expect(result1).toBeInstanceOf(TransactionConflictError);
      expect(result2).toBeUndefined();
      const afterSubcase1 = await storeB1.nodes.Person.find();
      expect(afterSubcase1.map((person) => person.name)).toEqual([
        "Tx2 fresh clear",
      ]);

      // Subcase 2: Load-bearing test for nonblocking row upgrade (both with a
      // brand-new uncommitted schema-commit fence row AND with an already
      // committed fence row). Tx 1 holds the graph-write fence row without
      // holding the schema-commit fence row; Tx 2 starts a fresh tx.clear(),
      // acquires the schema-commit fence row, and blocks on the graph-write
      // fence row. When Tx 1 calls tx.clear() (mode: "upgrade"), it MUST fail
      // immediately with retryable TransactionConflictError — never deadlock
      // with PostgreSQL 40P01.
      for (const preseedSchemaFenceRow of [false, true] as const) {
        const graph2 = graphNamed(
          `pg_row_fence_upgrade_deadlock_guard_${preseedSchemaFenceRow ? "existing_row" : "fresh_row"}`,
        );
        const storeA2 = createAdapterStore(graph2, rowBackendA, {
          revisionTracking: true,
        });
        const storeB2 = createStore(graph2, rowBackendB, {
          revisionTracking: true,
        });
        if (preseedSchemaFenceRow) {
          // Commit the schema-commit fence row first so the upgrade hits the
          // SELECT ... FOR UPDATE NOWAIT branch.
          await storeB2.clear();
        }

        const graphFenceKey = `${RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE}:${graph2.id}`;
        const graphFenceHeld = createGate();
        const releaseGraphHolder = createGate();
        let caughtRowUpgradeClear: unknown;

        const holderOutcome = rowBackendA
          .transactionWithNative(async (_txBackend, nativeTx) => {
            await nativeTx.execute(drizzleSql`
              INSERT INTO "typegraph_fences" (key, generation)
              VALUES (${graphFenceKey}, 1)
              ON CONFLICT (key) DO UPDATE SET generation = "typegraph_fences".generation + 1
            `);
            graphFenceHeld.release();
            await releaseGraphHolder.promise;
            const adopted = storeA2.withTransaction(nativeTx);
            try {
              await adopted.clear();
            } catch (error) {
              caughtRowUpgradeClear = error;
              throw error;
            }
          })
          .catch((error: unknown) => error);

        await graphFenceHeld.promise;

        const freshClearPromise = storeB2.transaction(async (tx) => {
          await tx.clear();
          await tx.nodes.Person.create({ name: "Fresh Row Clear Winner" });
        });

        // Give Tx 2 time to acquire the schema-commit fence row and block on
        // the graph-write fence row held by Tx 1.
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseGraphHolder.release();

        const upgradeError = await holderOutcome;
        expect(hasPostgresDeadlockCode(upgradeError)).toBe(false);
        expect(hasPostgresDeadlockCode(caughtRowUpgradeClear)).toBe(false);
        expect(caughtRowUpgradeClear).toBeInstanceOf(TransactionConflictError);

        await expect(freshClearPromise).resolves.toBeUndefined();
        const remaining = await storeB2.nodes.Person.find();
        expect(remaining.map((person) => person.name)).toEqual([
          "Fresh Row Clear Winner",
        ]);
      }

      // Subcase 3: Multi-attempt retry recovers cleanly under mechanism: "row"
      // + conflict: "wait" once the competing fence holder commits.
      const graph3 = graphNamed("pg_row_fence_upgrade_retry_recovery");
      const storeA3 = createStore(graph3, rowBackendA);
      const storeB3 = createStore(graph3, rowBackendB);
      await storeB3.nodes.Person.create({ name: "Seed Row Retry" });

      const holderLocked = createGate();
      const releaseHolder = createGate();
      const holderPromise = storeB3.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "Row Fence Holder" });
        holderLocked.release();
        await releaseHolder.promise;
      });
      await holderLocked.promise;

      const attempts: number[] = [];
      try {
        await storeA3.transaction(
          async (tx) => {
            const attempt = attempts.length + 1;
            attempts.push(attempt);
            // Marks lower-order lock ownership without taking the row fence
            // itself so tx.clear() enters nonblocking upgrade mode without
            // releasing tx.sql (which disables automatic retry).
            await tx.nodes.Person.bulkCreate([]);
            try {
              await tx.clear();
            } catch (error) {
              if (attempt === 1) {
                releaseHolder.release();
                await holderPromise;
              }
              throw error;
            }
            await tx.nodes.Person.create({
              name: "Row Upgrade Retried Winner",
            });
          },
          { retry: { attempts: 3 } },
        );
      } finally {
        releaseHolder.release();
        await holderPromise;
      }

      expect(attempts).toEqual([1, 2]);
      const finalPeople = await storeB3.nodes.Person.find();
      expect(finalPeople.map((person) => person.name)).toEqual([
        "Row Upgrade Retried Winner",
      ]);

      // Subcase 4a: Adopted unversioned write under mechanism: "row" +
      // conflict: "wait" + drain: "table-lock" holding a node row FOR UPDATE
      // lock while a concurrent `store.clear()` runs MUST NOT deadlock (40P01).
      // `store.clear()` hits 55P03 at Position 3, drops its fence rows, waits
      // zero-lock on `typegraph_nodes`, and clears cleanly once Connection A
      // commits.
      {
        const graph4Store = graphNamed(
          "pg_row_adopted_unversioned_write_store_clear",
        );
        const storeA4 = createAdapterStore(graph4Store, rowBackendA);
        const storeB4 = createStore(graph4Store, rowBackendB);
        const seeded = await storeB4.nodes.Person.create({
          name: "Locked Target",
        });
        await dbA.execute(drizzleSql`
          DELETE FROM "typegraph_fences"
          WHERE key = ${`typegraph:schema-commit:${graph4Store.id}`}
        `);

        const nodeLocked = createGate();
        const releaseAdoptedWrite = createGate();
        let caughtAdoptedRowWrite: unknown;

        const adoptedOutcome = rowBackendA
          .transactionWithNative(async (_txBackend, nativeTx) => {
            await nativeTx.execute(drizzleSql`
              SELECT id
              FROM "typegraph_nodes"
              WHERE graph_id = ${graph4Store.id} AND id = ${seeded.id}
              FOR UPDATE
            `);
            nodeLocked.release();
            await releaseAdoptedWrite.promise;
            const adopted = storeA4.withTransaction(nativeTx);
            try {
              await adopted.nodes.Person.create({
                name: "Adopted Row Write Contender",
              });
            } catch (error) {
              caughtAdoptedRowWrite = error;
              throw error;
            }
          })
          .catch((error: unknown) => error);

        await nodeLocked.promise;

        const clearPromise = storeB4.clear();

        // Give Connection B time to hit 55P03, release its fence rows, and
        // park in its zero-lock waiter behind Connection A's FOR UPDATE lock.
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseAdoptedWrite.release();

        const adoptedError = await adoptedOutcome;
        expect(hasPostgresDeadlockCode(adoptedError)).toBe(false);
        expect(hasPostgresDeadlockCode(caughtAdoptedRowWrite)).toBe(false);
        expect(adoptedError).toBeUndefined();
        expect(caughtAdoptedRowWrite).toBeUndefined();

        await expect(clearPromise).resolves.toBeUndefined();
        const afterClear = await storeB4.nodes.Person.find();
        expect(afterClear.map((person) => person.name)).toEqual([]);
      }

      // Subcase 4b: Same scenario against fresh `tx.clear()` — without retry it
      // fails fast with retryable TransactionConflictError (releasing any
      // acquired table locks), and with `{ retry }` it retries cleanly once
      // Connection A commits.
      {
        const graph4Tx = graphNamed(
          "pg_row_adopted_unversioned_write_tx_clear",
        );
        const storeA4 = createAdapterStore(graph4Tx, rowBackendA);
        const storeB4 = createStore(graph4Tx, rowBackendB);
        await storeB4.clear();
        const seeded = await storeB4.nodes.Person.create({
          name: "Locked Target",
        });

        const nodeLocked = createGate();
        const releaseAdoptedWrite = createGate();
        let caughtAdoptedRowWrite: unknown;

        const adoptedOutcome = rowBackendA
          .transactionWithNative(async (_txBackend, nativeTx) => {
            await nativeTx.execute(drizzleSql`
              SELECT id
              FROM "typegraph_nodes"
              WHERE graph_id = ${graph4Tx.id} AND id = ${seeded.id}
              FOR UPDATE
            `);
            nodeLocked.release();
            await releaseAdoptedWrite.promise;
            const adopted = storeA4.withTransaction(nativeTx);
            try {
              await adopted.nodes.Person.create({
                name: "Adopted Row Write Contender",
              });
            } catch (error) {
              caughtAdoptedRowWrite = error;
              throw error;
            }
          })
          .catch((error: unknown) => error);

        await nodeLocked.promise;

        // Without retry, fresh tx.clear() fails fast with retryable conflict.
        const noRetryClearError = await storeB4
          .transaction(async (tx) => {
            await tx.clear();
          })
          .catch((error: unknown) => error);
        expect(noRetryClearError).toBeInstanceOf(TransactionConflictError);
        expect(isRetryableConflictError(noRetryClearError)).toBe(true);
        expect(hasPostgresDeadlockCode(noRetryClearError)).toBe(false);

        // With retry, fresh tx.clear() retries once Connection A commits.
        const clearAttempts: number[] = [];
        const clearPromise = storeB4.transaction(
          async (tx) => {
            const attempt = clearAttempts.length + 1;
            clearAttempts.push(attempt);
            try {
              await tx.clear();
            } catch (error) {
              if (attempt === 1) {
                releaseAdoptedWrite.release();
                await adoptedOutcome;
              }
              throw error;
            }
            await tx.nodes.Person.create({ name: "Row Clear Winner" });
          },
          { retry: { attempts: 3 } },
        );

        const adoptedError = await adoptedOutcome;
        expect(hasPostgresDeadlockCode(adoptedError)).toBe(false);
        expect(hasPostgresDeadlockCode(caughtAdoptedRowWrite)).toBe(false);
        expect(adoptedError).toBeUndefined();
        expect(caughtAdoptedRowWrite).toBeUndefined();

        await expect(clearPromise).resolves.toBeUndefined();
        expect(clearAttempts).toEqual([1, 2]);
        const afterClear = await storeB4.nodes.Person.find();
        expect(afterClear.map((person) => person.name)).toEqual([
          "Row Clear Winner",
        ]);
      }

      // Subcase 5: store.transaction() exposing tx.sql locks a node row FOR
      // UPDATE before issuing a typed unversioned write under wait-mode row
      // fence while concurrent clear drains the table — commits cleanly without
      // deadlocking (40P01), then clear deletes everything.
      const graph5 = graphNamed("pg_row_tx_sql_unversioned_write_no_deadlock");
      const storeA5 = createAdapterStore(graph5, rowBackendA);
      const storeB5 = createStore(graph5, rowBackendB);
      const seeded5 = await storeB5.nodes.Person.create({
        name: "Locked TxSql Target",
      });

      const txSqlLocked = createGate();
      const releaseTxSqlWrite = createGate();
      let caughtTxSqlRowWrite: unknown;

      const txSqlOutcome = storeA5
        .transaction(async (tx) => {
          if (tx.sqlAvailability !== "available") {
            throw new Error("expected PostgreSQL adapter tx.sql");
          }
          await tx.sql.execute(drizzleSql`
            SELECT id
            FROM "typegraph_nodes"
            WHERE graph_id = ${graph5.id} AND id = ${seeded5.id}
            FOR UPDATE
          `);
          txSqlLocked.release();
          await releaseTxSqlWrite.promise;
          try {
            await tx.nodes.Person.create({ name: "TxSql Row Write Contender" });
          } catch (error) {
            caughtTxSqlRowWrite = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);

      await txSqlLocked.promise;
      const clearPromise5 = storeB5.clear();
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseTxSqlWrite.release();

      const txSqlError = await txSqlOutcome;
      expect(hasPostgresDeadlockCode(txSqlError)).toBe(false);
      expect(hasPostgresDeadlockCode(caughtTxSqlRowWrite)).toBe(false);
      expect(txSqlError).toBeUndefined();
      expect(caughtTxSqlRowWrite).toBeUndefined();
      await expect(clearPromise5).resolves.toBeUndefined();
      expect(await storeB5.nodes.Person.count()).toBe(0);
    });

    it("serializes mixed-store transactions (schema-managed + unversioned or raw SQL FOR SHARE) with clear() without deadlocks", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const dbA = drizzle(firstPool);
      const backendA = createPostgresBackend(dbA);
      const backendB = createPostgresBackend(drizzle(secondPool));

      // Subcase 1 & 2: Caller-owned transaction writes through a schema-managed
      // Store (retaining FOR SHARE on schema_versions), concurrent clear takes
      // the Position 0 exclusive advisory lock and blocks on schema_versions,
      // then the first transaction writes through an unversioned Store for the
      // same graph. Because ordinary unversioned writes take no Position 0
      // lock, the mixed transaction completes without deadlocking (40P01) and
      // the waiting clear removes both writes cleanly.
      for (const clearMode of ["store.clear", "tx.clear"] as const) {
        const graph = graphNamed(
          `pg_mixed_managed_then_unversioned_${clearMode.replace(".", "_")}`,
        );
        const [managedStoreA] = await createAdapterStoreWithSchema(
          graph,
          backendA,
        );
        const [managedStoreB] = await createAdapterStoreWithSchema(
          graph,
          backendB,
        );
        const unversionedStoreA = createAdapterStore(graph, backendA);
        await managedStoreA.nodes.Person.create({ name: "Seed Mixed" });

        const managedWrote = createGate();
        const releaseUnversionedWrite = createGate();
        let caughtMixedWrite: unknown;

        const mixedTxErrorPromise = backendA
          .transactionWithNative(async (_txBackend, nativeTx) => {
            const managedTx = managedStoreA.withTransaction(nativeTx);
            await managedTx.nodes.Person.create({ name: "Managed First" });
            managedWrote.release();
            await releaseUnversionedWrite.promise;
            const unversionedTx = unversionedStoreA.withTransaction(nativeTx);
            try {
              await unversionedTx.nodes.Person.create({
                name: "Unversioned Second",
              });
            } catch (error) {
              caughtMixedWrite = error;
              throw error;
            }
          })
          .catch((error: unknown) => error);

        await managedWrote.promise;

        const clearPromise =
          clearMode === "store.clear" ?
            managedStoreB.clear()
          : managedStoreB.transaction(async (tx) => {
              await tx.clear();
              await tx.nodes.Person.create({ name: "Tx Clear Winner" });
            });

        // Let Connection B take Position 0 exclusive advisory lock and block on
        // FOR UPDATE on schema_versions behind Connection A's FOR SHARE lock.
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseUnversionedWrite.release();

        const mixedError = await mixedTxErrorPromise;
        expect(hasPostgresDeadlockCode(mixedError)).toBe(false);
        expect(hasPostgresDeadlockCode(caughtMixedWrite)).toBe(false);
        expect(mixedError).toBeUndefined();
        expect(caughtMixedWrite).toBeUndefined();

        await expect(clearPromise).resolves.toBeUndefined();
        const remaining = await managedStoreB.nodes.Person.find();
        expect(remaining.map((person) => person.name)).toEqual(
          clearMode === "store.clear" ? [] : ["Tx Clear Winner"],
        );
      }

      // Subcase 3: store.transaction() exposing tx.sql takes raw FOR SHARE on
      // schema_versions before an unversioned write while clear() waits on
      // schema_versions — completes cleanly without 40P01 deadlock, then clear
      // deletes everything.
      const rawSqlGraph = graphNamed("pg_tx_sql_share_then_unversioned_write");
      const [schemaSeedStore] = await createAdapterStoreWithSchema(
        rawSqlGraph,
        backendA,
      );
      const [clearStoreB] = await createAdapterStoreWithSchema(
        rawSqlGraph,
        backendB,
      );
      const unversionedSqlStoreA = createAdapterStore(rawSqlGraph, backendA);
      await schemaSeedStore.nodes.Person.create({ name: "Seed Raw SQL Mixed" });

      const rawLocked = createGate();
      const releaseRawWrite = createGate();
      let caughtInTxSql: unknown;

      const rawSqlErrorPromise = unversionedSqlStoreA
        .transaction(async (tx) => {
          if (tx.sqlAvailability !== "available") {
            throw new Error("expected PostgreSQL adapter tx.sql");
          }
          await tx.sql.execute(drizzleSql`
            SELECT version
            FROM "typegraph_schema_versions"
            WHERE graph_id = ${rawSqlGraph.id} AND is_active = TRUE
            FOR SHARE
          `);
          rawLocked.release();
          await releaseRawWrite.promise;
          try {
            await tx.nodes.Person.create({ name: "Unversioned After Raw SQL" });
          } catch (error) {
            caughtInTxSql = error;
            throw error;
          }
        })
        .catch((error: unknown) => error);

      await rawLocked.promise;
      const clearAfterRawSql = clearStoreB.clear();
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseRawWrite.release();

      const rawSqlError = await rawSqlErrorPromise;
      expect(hasPostgresDeadlockCode(rawSqlError)).toBe(false);
      expect(hasPostgresDeadlockCode(caughtInTxSql)).toBe(false);
      expect(rawSqlError).toBeUndefined();
      expect(caughtInTxSql).toBeUndefined();
      await expect(clearAfterRawSql).resolves.toBeUndefined();
      expect(await clearStoreB.nodes.Person.count()).toBe(0);

      // Subcase 4: A transaction that ALREADY holds Position 0 exclusively via
      // tx.clear() can still perform an unversioned write afterward even while
      // another store.clear() is queued waiting for Position 0.
      const postClearGraph = graphNamed("pg_post_tx_clear_write_with_waiter");
      const postClearStoreA = createStore(postClearGraph, backendA, {
        revisionTracking: true,
      });
      const postClearStoreB = createStore(postClearGraph, backendB, {
        revisionTracking: true,
      });
      await postClearStoreA.nodes.Person.create({ name: "Before Clear" });

      const clearedFirst = createGate();
      const releasePostClearWrite = createGate();
      const txWithPostClearWrite = postClearStoreA.transaction(
        async (tx) => {
          await tx.clear();
          clearedFirst.release();
          await releasePostClearWrite.promise;
          await tx.nodes.Person.create({ name: "After Clear Before Commit" });
        },
        { retry: { attempts: 5 } },
      );

      await Promise.race([clearedFirst.promise, txWithPostClearWrite]);
      let queuedClearFinished = false;
      const queuedClear = postClearStoreB.clear().then(() => {
        queuedClearFinished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(queuedClearFinished).toBe(false);
      releasePostClearWrite.release();

      await expect(txWithPostClearWrite).resolves.toBeUndefined();
      await expect(queuedClear).resolves.toBeUndefined();
      expect(await postClearStoreB.nodes.Person.count()).toBe(0);
    });

    it("acquires Position 1 graph-write and Position 2 identity locks BEFORE Position 3 table drain so revision-tracked and identity writers never deadlock with clear()", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const backendA = createPostgresBackend(drizzle(firstPool));
      const backendB = createPostgresBackend(drizzle(secondPool));

      // Subcase 1: Unversioned revision-tracked writer takes Position 1
      // (`typegraph:recorded-graph-write`) via `tx.assertUnchangedSince(...)`
      // BEFORE touching `typegraph_nodes` (Position 3), then pauses while a
      // concurrent clear starts. Because clear acquires Positions 0 -> 1 -> 2
      // -> 3 in strict global order, clear blocks at Position 1 without
      // holding `LOCK TABLE typegraph_nodes`, so the writer inserts its node
      // and commits cleanly with zero `40P01` deadlock.
      for (const clearVariant of [
        "tracked-store-clear",
        "untracked-store-clear",
        "untracked-tx-clear",
      ] as const) {
        const revGraph = graphNamed(
          `pg_clear_drain_order_rev_${clearVariant.replaceAll("-", "_")}`,
        );
        const writerStore = createStore(revGraph, backendA, {
          history: true,
        });
        const clearStore =
          clearVariant === "tracked-store-clear" ?
            createStore(revGraph, backendB, { history: true })
          : createStore(revGraph, backendB);
        await writerStore.nodes.Person.create({ name: "Seed Revision" });
        const anchor = requireDefined(await writerStore.lineageRevisionNow());

        const graphLockHeld = createGate();
        const releaseWriterInsert = createGate();
        let writerError: unknown;
        let clearError: unknown;

        const writerPromise = writerStore
          .transaction(async (tx) => {
            await tx.assertUnchangedSince(anchor, [{ graph: true }]);
            graphLockHeld.release();
            await releaseWriterInsert.promise;
            await tx.nodes.Person.create({ name: "After Graph Lock" });
          })
          .catch((error: unknown) => {
            writerError = error;
          });

        await graphLockHeld.promise;

        const clearPromise = (
          clearVariant === "untracked-tx-clear" ?
            clearStore.transaction(async (tx) => {
              await tx.clear();
            })
          : clearStore.clear()).catch((error: unknown) => {
          clearError = error;
        });

        // Give the concurrent clear time to take Position 0 and reach Position 1.
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseWriterInsert.release();

        await Promise.all([writerPromise, clearPromise]);
        expect(hasPostgresDeadlockCode(writerError)).toBe(false);
        expect(hasPostgresDeadlockCode(clearError)).toBe(false);
        expect(writerError).toBeUndefined();
        expect(clearError).toBeUndefined();
        expect(await writerStore.nodes.Person.count()).toBe(0);
      }

      // Subcase 2: Unversioned identity writer takes Position 2
      // (`typegraph:identity`) via `tx.identity.assertSame(...)` (which reads
      // `typegraph_nodes` with `ACCESS SHARE` and writes only identity tables,
      // taking no `ROW EXCLUSIVE` lock on `typegraph_nodes`) BEFORE inserting a
      // node, while a concurrent clear runs from a non-identity store. Clear
      // blocks at Position 2 before acquiring Position 3's table drain, so the
      // identity writer inserts its node and commits with zero `40P01` deadlock.
      const identityGraph = defineGraph({
        id: "pg_clear_drain_order_identity",
        nodes: { Person: { type: Person } },
        edges: {},
        identity: {
          sameIdAcrossKinds: "fold",
        },
      });
      const plainGraph = graphNamed(identityGraph.id);
      const identityWriterStore = createStore(identityGraph, backendA);
      const nonIdentityClearStore = createStore(plainGraph, backendB);
      const alice = await identityWriterStore.nodes.Person.create({
        name: "Alice",
      });
      const bob = await identityWriterStore.nodes.Person.create({
        name: "Bob",
      });

      const identityLockHeld = createGate();
      const releaseIdentityInsert = createGate();
      let identityWriterError: unknown;
      let identityClearError: unknown;

      const identityWriterPromise = identityWriterStore
        .transaction(async (tx) => {
          await tx.identity.assertSame(alice, bob);
          identityLockHeld.release();
          await releaseIdentityInsert.promise;
          await tx.nodes.Person.create({ name: "After Identity Lock" });
        })
        .catch((error: unknown) => {
          identityWriterError = error;
        });

      await identityLockHeld.promise;

      const identityClearPromise = nonIdentityClearStore
        .clear()
        .catch((error: unknown) => {
          identityClearError = error;
        });

      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseIdentityInsert.release();

      await Promise.all([identityWriterPromise, identityClearPromise]);
      expect(hasPostgresDeadlockCode(identityWriterError)).toBe(false);
      expect(hasPostgresDeadlockCode(identityClearError)).toBe(false);
      expect(identityWriterError).toBeUndefined();
      expect(identityClearError).toBeUndefined();
      expect(await identityWriterStore.nodes.Person.count()).toBe(0);
    });

    it("drains concurrent unversioned writers during schema-managed tx.clear() so unversioned commits cannot tear across node and edge deletes", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();

      for (const mechanism of ["advisory", "row"] as const) {
        const graph = socialGraphNamed(
          `pg_managed_tx_clear_drains_unversioned_${mechanism}`,
        );
        const backendOptions =
          mechanism === "row" ? { capabilities: ROW_WAIT_CAPABILITIES } : {};

        const seedBackend = createPostgresBackend(
          drizzle(firstPool),
          backendOptions,
        );
        const [seedManagedStore] = await createAdapterStoreWithSchema(
          graph,
          seedBackend,
        );
        const seedA = await seedManagedStore.nodes.Person.create({
          name: "Seed A",
        });
        const seedB = await seedManagedStore.nodes.Person.create({
          name: "Seed B",
        });
        await seedManagedStore.edges.knows.create(seedA, seedB);

        const pausedAfterNodesDelete = createGate();
        const resumeBeforeEdgesDelete = createGate();
        const pausedPool = createPoolPausingAfterNodeDelete(
          firstPool,
          async () => {
            pausedAfterNodesDelete.release();
            await resumeBeforeEdgesDelete.promise;
          },
        );
        const managedClearBackend = createPostgresBackend(
          drizzle(pausedPool),
          backendOptions,
        );
        const unversionedWriterBackend = createPostgresBackend(
          drizzle(secondPool),
          backendOptions,
        );
        const [managedClearStore] = await createAdapterStoreWithSchema(
          graph,
          managedClearBackend,
        );
        const unversionedWriterStore = createStore(
          graph,
          unversionedWriterBackend,
        );

        const managedClearPromise = managedClearStore.transaction(
          async (tx) => {
            await tx.clear();
          },
        );

        await pausedAfterNodesDelete.promise;

        let unversionedFinished = false;
        const unversionedWriterPromise = unversionedWriterStore
          .transaction(async (tx) => {
            const alice = await tx.nodes.Person.create({ name: "Alice" });
            const bob = await tx.nodes.Person.create({ name: "Bob" });
            await tx.edges.knows.create(alice, bob);
          })
          .then(() => {
            unversionedFinished = true;
          });

        let finishedWhileManagedClearPaused: boolean;
        try {
          await new Promise((resolve) => setTimeout(resolve, 150));
          finishedWhileManagedClearPaused = unversionedFinished;
        } finally {
          resumeBeforeEdgesDelete.release();
        }

        await expect(managedClearPromise).resolves.toBeUndefined();
        await expect(unversionedWriterPromise).resolves.toBeUndefined();

        const remainingNodes = await unversionedWriterStore.nodes.Person.find();
        const remainingEdges = await unversionedWriterStore.edges.knows.find();
        expect(finishedWhileManagedClearPaused).toBe(false);
        expect([
          { nodes: 2, edges: 1 },
          { nodes: 0, edges: 0 },
        ]).toContainEqual({
          nodes: remainingNodes.length,
          edges: remainingEdges.length,
        });
      }

      // Reverse order: unversioned writer starts first and pauses between node
      // and edge creation (holding ROW EXCLUSIVE on typegraph_nodes). Because
      // fresh tx.clear() uses NOWAIT at Position 3's table drain to prevent
      // multi-table lock-order deadlocks:
      // 1. Fresh tx.clear() without retry fails fast with retryable
      //    TransactionConflictError rather than blocking on multi-table LOCK
      //    TABLE.
      // 2. Fresh tx.clear() with `{ retry }` retries until the writer commits
      //    and then deletes all three rows cleanly.
      // 3. store.clear() rolls back all locks, waits zero-lock on the
      //    contended table until the writer commits, and deletes all three
      //    rows cleanly.
      const reverseGraph = socialGraphNamed(
        "pg_unversioned_first_then_managed_tx_clear",
      );
      const [managedStore] = await createAdapterStoreWithSchema(
        reverseGraph,
        createPostgresBackend(drizzle(secondPool)),
      );
      const unversionedStore = createStore(
        reverseGraph,
        createPostgresBackend(drizzle(firstPool)),
      );
      const nodesInserted = createGate();
      const releaseEdgeInsert = createGate();

      const writerTx = unversionedStore.transaction(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Alice" });
        const bob = await tx.nodes.Person.create({ name: "Bob" });
        nodesInserted.release();
        await releaseEdgeInsert.promise;
        await tx.edges.knows.create(alice, bob);
      });

      await nodesInserted.promise;

      // 1. Without retry, fresh tx.clear() fails fast with retryable conflict.
      const noRetryError = await managedStore
        .transaction(async (tx) => {
          await tx.clear();
        })
        .catch((error: unknown) => error);
      expect(noRetryError).toBeInstanceOf(TransactionConflictError);
      expect(isRetryableConflictError(noRetryError)).toBe(true);
      expect(hasPostgresDeadlockCode(noRetryError)).toBe(false);

      // 2. With retry, fresh tx.clear() retries cleanly once the writer commits
      //    and then removes all three rows.
      const retryAttempts: number[] = [];
      const managedClearTx = managedStore.transaction(
        async (tx) => {
          const attempt = retryAttempts.length + 1;
          retryAttempts.push(attempt);
          try {
            await tx.clear();
          } catch (error) {
            if (attempt === 1) {
              releaseEdgeInsert.release();
              await writerTx;
            }
            throw error;
          }
        },
        { retry: { attempts: 3 } },
      );

      await expect(writerTx).resolves.toBeUndefined();
      await expect(managedClearTx).resolves.toBeUndefined();
      expect(retryAttempts).toEqual([1, 2]);
      expect(await unversionedStore.nodes.Person.count()).toBe(0);
      expect(await unversionedStore.edges.knows.count()).toBe(0);

      // 3. Root store.clear() waits zero-lock until the writer commits, then
      //    retries and removes all three rows.
      const rootNodesInserted = createGate();
      const rootReleaseEdgeInsert = createGate();
      const rootWriterTx = unversionedStore.transaction(async (tx) => {
        const alice = await tx.nodes.Person.create({ name: "Root Alice" });
        const bob = await tx.nodes.Person.create({ name: "Root Bob" });
        rootNodesInserted.release();
        await rootReleaseEdgeInsert.promise;
        await tx.edges.knows.create(alice, bob);
      });

      await rootNodesInserted.promise;
      let rootClearCompleted = false;
      const rootClearPromise = managedStore.clear().then(() => {
        rootClearCompleted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(rootClearCompleted).toBe(false);
      rootReleaseEdgeInsert.release();

      await expect(rootWriterTx).resolves.toBeUndefined();
      await expect(rootClearPromise).resolves.toBeUndefined();
      expect(await unversionedStore.nodes.Person.count()).toBe(0);
      expect(await unversionedStore.edges.knows.count()).toBe(0);
    });

    it("never deadlocks when an unversioned writer soft-deletes an edge before creating a node during a concurrent fresh tx.clear() or store.clear() across different or same graphs", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();

      for (const mechanism of ["advisory", "row"] as const) {
        const backendOptions =
          mechanism === "row" ? { capabilities: ROW_WAIT_CAPABILITIES } : {};
        const backendA = createPostgresBackend(
          drizzle(firstPool),
          backendOptions,
        );
        const backendB = createPostgresBackend(
          drizzle(secondPool),
          backendOptions,
        );

        const graphA = socialGraphNamed(
          `pg_edge_then_node_clear_target_${mechanism}`,
        );
        const graphB = socialGraphNamed(
          `pg_edge_then_node_other_writer_${mechanism}`,
        );
        const storeA = createStore(graphA, backendA);
        const storeB = createStore(graphB, backendB);

        const bNode1 = await storeB.nodes.Person.create({ name: "B1" });
        const bNode2 = await storeB.nodes.Person.create({ name: "B2" });
        const bEdge1 = await storeB.edges.knows.create(bNode1, bNode2);
        const bEdge2 = await storeB.edges.knows.create(bNode1, bNode2);
        const bEdge3 = await storeB.edges.knows.create(bNode1, bNode2);

        // 1. Cross-graph fresh tx.clear() WITHOUT retry:
        //    Writer on graphB soft-deletes an edge (ROW EXCLUSIVE on edges
        //    only, NOT nodes). Fresh tx.clear() on graphA runs NOWAIT inside
        //    its savepoint, immediately releasing nodes on 55P03 and throwing
        //    retryable TransactionConflictError — so writer's subsequent node
        //    create succeeds with zero 40P01 deadlock.
        await storeA.nodes.Person.create({ name: "A Seed 1" });
        const edge1Deleted = createGate();
        const releaseNode1Create = createGate();
        const writer1Promise = storeB
          .transaction(async (tx) => {
            await tx.edges.knows.delete(bEdge1.id);
            edge1Deleted.release();
            await releaseNode1Create.promise;
            await tx.nodes.Person.create({ name: "B Created After Edge 1" });
          })
          .catch((error: unknown) => error);

        await edge1Deleted.promise;

        const clear1Promise = storeA
          .transaction(async (tx) => {
            await tx.clear();
          })
          .catch((error: unknown) => error);

        await Promise.race([
          clear1Promise,
          new Promise((resolve) => setTimeout(resolve, 150)),
        ]);
        releaseNode1Create.release();

        const [writer1Outcome, clear1Outcome] = await Promise.all([
          writer1Promise,
          clear1Promise,
        ]);
        expect(hasPostgresDeadlockCode(writer1Outcome)).toBe(false);
        expect(hasPostgresDeadlockCode(clear1Outcome)).toBe(false);
        expect(writer1Outcome).toBeUndefined();
        expect(clear1Outcome).toBeInstanceOf(TransactionConflictError);
        expect(isRetryableConflictError(clear1Outcome)).toBe(true);

        // 2. Cross-graph fresh tx.clear() WITH `{ retry }`:
        //    Writer on graphB soft-deletes an edge, pauses while tx.clear() on
        //    graphA hits NOWAIT contention on attempt 1 (releasing `nodes`),
        //    then creates a node and commits with zero deadlock; tx.clear()
        //    retries on attempt 2 and finishes cleanly.
        const edge2Deleted = createGate();
        const releaseNode2Create = createGate();
        const writer2Promise = storeB
          .transaction(async (tx) => {
            await tx.edges.knows.delete(bEdge2.id);
            edge2Deleted.release();
            await releaseNode2Create.promise;
            await tx.nodes.Person.create({ name: "B Created After Edge 2" });
          })
          .catch((error: unknown) => error);

        await edge2Deleted.promise;

        const clear2Attempts: number[] = [];
        const clear2Promise = storeA
          .transaction(
            async (tx) => {
              const attempt = clear2Attempts.length + 1;
              clear2Attempts.push(attempt);
              try {
                await tx.clear();
              } catch (error) {
                if (attempt === 1) {
                  releaseNode2Create.release();
                  await writer2Promise;
                }
                throw error;
              }
            },
            { retry: { attempts: 3 } },
          )
          .catch((error: unknown) => error);

        await Promise.race([
          clear2Promise,
          new Promise((resolve) => setTimeout(resolve, 150)),
        ]);
        releaseNode2Create.release();

        const [writer2Outcome, clear2Outcome] = await Promise.all([
          writer2Promise,
          clear2Promise,
        ]);
        expect(hasPostgresDeadlockCode(writer2Outcome)).toBe(false);
        expect(hasPostgresDeadlockCode(clear2Outcome)).toBe(false);
        expect(writer2Outcome).toBeUndefined();
        expect(clear2Outcome).toBeUndefined();
        expect(clear2Attempts).toEqual([1, 2]);
        expect(await storeA.nodes.Person.count()).toBe(0);

        // 3. Cross-graph root store.clear():
        //    store.clear() hits 55P03 on edges, drops all locks, waits
        //    zero-lock on edges while writer on graphB creates a node and
        //    commits with zero deadlock, then retries and clears graphA while
        //    leaving graphB's newly committed node intact.
        await storeA.nodes.Person.create({ name: "A Seed 3" });
        const edge3Deleted = createGate();
        const releaseNode3Create = createGate();
        const writer3Promise = storeB
          .transaction(async (tx) => {
            await tx.edges.knows.delete(bEdge3.id);
            edge3Deleted.release();
            await releaseNode3Create.promise;
            await tx.nodes.Person.create({ name: "B Created After Edge 3" });
          })
          .catch((error: unknown) => error);

        await edge3Deleted.promise;

        const clear3Promise = storeA.clear().catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseNode3Create.release();

        const [writer3Outcome, clear3Outcome] = await Promise.all([
          writer3Promise,
          clear3Promise,
        ]);
        expect(hasPostgresDeadlockCode(writer3Outcome)).toBe(false);
        expect(hasPostgresDeadlockCode(clear3Outcome)).toBe(false);
        expect(writer3Outcome).toBeUndefined();
        expect(clear3Outcome).toBeUndefined();
        expect(await storeA.nodes.Person.count()).toBe(0);
        const remainingB = await storeB.nodes.Person.find();
        expect(remainingB.map((person) => person.name)).toEqual(
          expect.arrayContaining([
            "B Created After Edge 1",
            "B Created After Edge 2",
            "B Created After Edge 3",
          ]),
        );

        // 4. Same-graph root store.clear():
        //    Writer on graphA soft-deletes an edge, pauses while storeA.clear()
        //    starts, then creates a node on graphA and commits with zero
        //    deadlock; storeA.clear() retries after the zero-lock wait and
        //    removes the newly committed node too.
        const aNode1 = await storeA.nodes.Person.create({ name: "A Same 1" });
        const aNode2 = await storeA.nodes.Person.create({ name: "A Same 2" });
        const aEdge = await storeA.edges.knows.create(aNode1, aNode2);
        const sameGraphWriterStore = createStore(graphA, backendB);

        const sameEdgeDeleted = createGate();
        const releaseSameNodeCreate = createGate();
        const sameWriterPromise = sameGraphWriterStore
          .transaction(async (tx) => {
            await tx.edges.knows.delete(aEdge.id);
            sameEdgeDeleted.release();
            await releaseSameNodeCreate.promise;
            await tx.nodes.Person.create({ name: "A Created After Edge" });
          })
          .catch((error: unknown) => error);

        await sameEdgeDeleted.promise;

        const sameClearPromise = storeA
          .clear()
          .catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 150));
        releaseSameNodeCreate.release();

        const [sameWriterOutcome, sameClearOutcome] = await Promise.all([
          sameWriterPromise,
          sameClearPromise,
        ]);
        expect(hasPostgresDeadlockCode(sameWriterOutcome)).toBe(false);
        expect(hasPostgresDeadlockCode(sameClearOutcome)).toBe(false);
        expect(sameWriterOutcome).toBeUndefined();
        expect(sameClearOutcome).toBeUndefined();
        expect(await storeA.nodes.Person.count()).toBe(0);
        expect(await storeA.edges.knows.count()).toBe(0);
      }
    });

    it("holds the content-table drain until commit, so a writer on another graph waits through the repopulation while plain reads proceed", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const clearingStore = createStore(
        graphNamed("pg_clear_drain_holder"),
        createPostgresBackend(drizzle(firstPool)),
      );
      const otherStore = createStore(
        graphNamed("pg_clear_drain_other_graph"),
        createPostgresBackend(drizzle(secondPool)),
      );
      await clearingStore.nodes.Person.create({ name: "Before Clear" });
      await otherStore.nodes.Person.create({ name: "Other Seed" });

      const repopulated = createGate();
      const releaseCommit = createGate();
      const clearPromise = clearingStore.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({ name: "Repopulated" });
        repopulated.release();
        await releaseCommit.promise;
      });
      await Promise.race([repopulated.promise, clearPromise]);

      let otherWriteFinished = false;
      const otherWrite = otherStore.nodes.Person.create({
        name: "Other Graph Writer",
      });
      void otherWrite.then(() => {
        otherWriteFinished = true;
      });
      let otherReadWhileHeld: number;
      let writeFinishedWhileHeld: boolean;
      try {
        otherReadWhileHeld = await otherStore.nodes.Person.count();
        await new Promise((resolve) => setTimeout(resolve, 200));
        writeFinishedWhileHeld = otherWriteFinished;
      } finally {
        releaseCommit.release();
      }

      await expect(clearPromise).resolves.toBeUndefined();
      await expect(otherWrite).resolves.toMatchObject({
        name: "Other Graph Writer",
      });
      expect(otherReadWhileHeld).toBe(1);
      expect(writeFinishedWhileHeld).toBe(false);
      const repopulatedPeople = await clearingStore.nodes.Person.find();
      expect(repopulatedPeople.map((person) => person.name)).toEqual([
        "Repopulated",
      ]);

      await otherStore.clear();
      await clearingStore.clear();
    });

    it("refuses row-fence tx.clear() under REPEATABLE READ and SERIALIZABLE so unversioned writers cannot survive a stale-snapshot clear", async () => {
      const { poolA: firstPool, poolB: secondPool } = requirePools();
      const rowBackendA = createPostgresBackend(drizzle(firstPool), {
        capabilities: ROW_WAIT_CAPABILITIES,
      });
      const rowBackendB = createPostgresBackend(drizzle(secondPool), {
        capabilities: ROW_WAIT_CAPABILITIES,
      });
      const graph = graphNamed("pg_row_fence_clear_repeatable_read_race");
      const storeA = createStore(graph, rowBackendA);
      const storeB = createStore(graph, rowBackendB);
      const initial = await storeA.nodes.Person.create({ name: "Initial" });

      const snapshotTaken = createGate();
      const writerCommitted = createGate();

      let caughtRepeatableRead: unknown;
      const clearTx = storeA.transaction(
        async (tx) => {
          // Establish the REPEATABLE READ snapshot before connection B commits.
          const seen = await tx.nodes.Person.find();
          expect(seen.map((person) => person.name)).toEqual(["Initial"]);
          snapshotTaken.release();
          await writerCommitted.promise;
          try {
            await tx.clear();
          } catch (error) {
            caughtRepeatableRead = error;
            throw error;
          }
        },
        { isolationLevel: "repeatable_read" },
      );

      await snapshotTaken.promise;
      // Unversioned write does NOT advance `typegraph:schema-commit`.
      const concurrentNode = await storeB.nodes.Person.create({
        name: "Concurrent Unversioned Writer",
      });
      writerCommitted.release();

      const txError = await clearTx.catch((error: unknown) => error);
      expect(caughtRepeatableRead).toBeInstanceOf(ConfigurationError);
      expect(txError).toBe(caughtRepeatableRead);
      expect(
        (caughtRepeatableRead as ConfigurationError).details,
      ).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: graph.id,
        isolation: "repeatable_read",
      });

      const remaining = await storeB.nodes.Person.find();
      expect(remaining.map((person) => person.id).toSorted()).toEqual(
        [initial.id, concurrentNode.id].toSorted(),
      );

      // SERIALIZABLE is also refused with SCHEMA_WRITE_REQUIRES_READ_COMMITTED.
      const serializableError = await storeA
        .transaction(
          async (tx) => {
            await tx.clear();
          },
          { isolationLevel: "serializable" },
        )
        .catch((error: unknown) => error);
      expect(serializableError).toBeInstanceOf(ConfigurationError);
      expect((serializableError as ConfigurationError).details).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: graph.id,
        isolation: "serializable",
      });

      // store.clear() explicitly requests read_committed so it succeeds on a
      // row-fence backend even when the pool default isolation is repeatable read.
      const repeatableReadDefaultPool = new Pool({
        connectionString: DATABASE_URL,
        max: 2,
        options: String.raw`-c default_transaction_isolation=repeatable\ read`,
      });
      try {
        const defaultRrRowBackend = createPostgresBackend(
          drizzle(repeatableReadDefaultPool),
          { capabilities: ROW_WAIT_CAPABILITIES },
        );
        const defaultRrRowStore = createStore(graph, defaultRrRowBackend);
        await expect(defaultRrRowStore.clear()).resolves.toBeUndefined();
        expect(await storeB.nodes.Person.count()).toBe(0);
      } finally {
        await repeatableReadDefaultPool.end();
      }
    });
  },
);
