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
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
  StaleVersionError,
  TransactionConflictError,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { ConfigurationError } from "../../../src/errors-entry";
import { defineGraphExtension } from "../../../src/graph-extension";
import { requireDefined } from "../../../src/utils/presence";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";

const DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

function graphNamed(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: {},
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

      // Adopted REPEATABLE READ transaction that catches the refusal holds no
      // leftover advisory locks afterwards.
      const dbA = drizzle(firstPool);
      const adoptedOutcome = await dbA.transaction(
        async (nativeTx) => {
          let caught: unknown;
          const adopted = storeA.withTransaction(nativeTx);
          try {
            await adopted.clear();
          } catch (error) {
            caught = error;
          }
          const { rows } = await nativeTx.execute(drizzleSql`
            SELECT count(*) AS advisory_locks
            FROM pg_locks
            WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          `);
          return {
            caught,
            advisoryLocks: Number(rows[0]?.["advisory_locks"]),
          };
        },
        { isolationLevel: "repeatable read" },
      );
      expect(adoptedOutcome.caught).toBeInstanceOf(ConfigurationError);
      expect(
        (adoptedOutcome.caught as ConfigurationError).details,
      ).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: graph.id,
        isolation: "repeatable_read",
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
      const graph1 = graphNamed("pg_tx_clear_adopted_raw_share_lock");
      const [storeA1] = await createAdapterStoreWithSchema(graph1, backendA);
      const [storeB1] = await createAdapterStoreWithSchema(graph1, backendB);
      await storeA1.nodes.Person.create({ name: "Initial Adopted" });

      const adoptedLockedShare = createGate();
      const releaseAdopted = createGate();

      const adoptedErrorPromise = dbA
        .transaction(async (nativeTx) => {
          await nativeTx.execute(drizzleSql`
            SELECT version
            FROM "typegraph_schema_versions"
            WHERE graph_id = ${graph1.id} AND is_active = TRUE
            FOR SHARE
          `);
          adoptedLockedShare.release();
          await releaseAdopted.promise;
          const adopted = storeA1.withTransaction(nativeTx);
          await adopted.clear();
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
      expect(adoptedError).toBeInstanceOf(TransactionConflictError);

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
  },
);
