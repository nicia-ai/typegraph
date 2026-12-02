/**
 * PGlite-backed tests for store.clear() and tx.clear():
 * - row-mechanism clear fence profile portability (commit-time and wait modes)
 * - fresh tx.identity mutations and tx.assertUnchangedSince() on derived
 *   wait-mode row profiles (and subsequent tx.clear() upgrade refusal)
 * - PostgreSQL fence upgrade savepoint admission and doomed recovery
 * - tx.assertUnchangedSince() clear-state reconciliation admission
 */
import {
  PGlite,
  type Transaction as PgliteTransactionHandle,
} from "@electric-sql/pglite";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  StaleVersionError,
  type Store,
} from "../src";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { generateVectorlessPostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import {
  createSqlBackend,
  deriveEngineProfile,
} from "../src/backend/drizzle/engine";
import {
  buildPostgresEngineProfile,
  createPostgresBackend,
} from "../src/backend/drizzle/postgres";
import { postgresFenceSql } from "../src/backend/drizzle/postgres-fence-sql";
import { isClearTableDrainConflictError } from "../src/backend/schema-clear-fence";
import { SavepointRecoveryFailure } from "../src/backend/session-savepoint";
import { postgresServerSqlState } from "../src/backend/statement-failure-evidence";
import {
  TransactionCallRefusedError,
  TransactionClosedError,
  TransactionConflictError,
  TransactionDoomedError,
  TransactionRolledBackError,
} from "../src/errors";
import {
  ConfigurationError,
  UnsupportedBackendCapabilityError,
} from "../src/errors-entry";
import { createSqlSchema } from "../src/query/compiler/schema";
import { enterTransactionOperation } from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";
import { isRetryableConflictError } from "../src/utils/sql-errors";
import { createGate } from "./concurrency-utils";

const Person = defineNode("Person", {
  schema: z.object({
    email: z.string(),
    name: z.string(),
  }),
});

const UNSUPPORTED_ROW_UPGRADE_PRIMITIVE = /\bNOWAIT\b|\block_timeout\b/i;

function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      return;
    },
    (error: unknown) => error,
  );
}

function ignoreAbort(): string {
  return "aborted";
}

function capturePgliteSql(client: PGlite, capturedSql: string[]): void {
  function recordSql(sqlText: unknown): void {
    if (typeof sqlText === "string") capturedSql.push(sqlText);
  }

  function wrapTx(tx: PgliteTransactionHandle): PgliteTransactionHandle {
    return new Proxy(tx, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (property !== "query") return bound;
        return (...args: unknown[]) => {
          recordSql(args[0]);
          return bound(...args);
        };
      },
    });
  }

  const originalQuery = client.query.bind(client);
  vi.spyOn(client, "query").mockImplementation(
    (...args: unknown[]): ReturnType<PGlite["query"]> => {
      recordSql(args[0]);
      return (
        originalQuery as (
          ...queryArguments: unknown[]
        ) => ReturnType<PGlite["query"]>
      )(...args);
    },
  );

  const originalTransaction = client.transaction.bind(client);
  vi.spyOn(client, "transaction").mockImplementation(
    (
      callback: (tx: PgliteTransactionHandle) => Promise<unknown>,
    ): ReturnType<PGlite["transaction"]> =>
      (
        originalTransaction as (
          fn: (tx: PgliteTransactionHandle) => Promise<unknown>,
        ) => ReturnType<PGlite["transaction"]>
      )((tx: PgliteTransactionHandle) => callback(wrapTx(tx))),
  );
}

function instrumentPgliteRejectingPostgresLockPrimitives(
  client: PGlite,
  capturedSql: string[],
): void {
  function guardSql(sqlText: unknown): void {
    if (typeof sqlText !== "string") return;
    capturedSql.push(sqlText);
    if (UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(sqlText)) {
      throw new Error(
        `Portable row-fence engine rejected unsupported PostgreSQL lock primitive: ${sqlText}`,
      );
    }
  }

  function wrapTx(tx: PgliteTransactionHandle): PgliteTransactionHandle {
    return new Proxy(tx, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (property !== "query") return bound;
        return (...args: unknown[]) => {
          guardSql(args[0]);
          return bound(...args);
        };
      },
    });
  }

  const originalQuery = client.query.bind(client);
  vi.spyOn(client, "query").mockImplementation(
    (...args: unknown[]): ReturnType<PGlite["query"]> => {
      guardSql(args[0]);
      return (
        originalQuery as (
          ...queryArguments: unknown[]
        ) => ReturnType<PGlite["query"]>
      )(...args);
    },
  );

  const originalTransaction = client.transaction.bind(client);
  vi.spyOn(client, "transaction").mockImplementation(
    (
      callback: (tx: PgliteTransactionHandle) => Promise<unknown>,
    ): ReturnType<PGlite["transaction"]> =>
      (
        originalTransaction as (
          fn: (tx: PgliteTransactionHandle) => Promise<unknown>,
        ) => ReturnType<PGlite["transaction"]>
      )((tx: PgliteTransactionHandle) => callback(wrapTx(tx))),
  );
}

function instrumentPgliteTxQueries(
  client: PGlite,
  onQuery: (
    sqlText: string,
    run: () => Promise<unknown>,
    runInstead: (replacementSql: string) => Promise<unknown>,
  ) => Promise<unknown>,
): void {
  function wrapTx(tx: PgliteTransactionHandle): PgliteTransactionHandle {
    return new Proxy(tx, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (property !== "query") return bound;
        return (...args: unknown[]) => {
          const sqlText = typeof args[0] === "string" ? args[0] : "";
          return onQuery(
            sqlText,
            () => bound(...args) as Promise<unknown>,
            (replacementSql) => bound(replacementSql) as Promise<unknown>,
          );
        };
      },
    });
  }

  const originalTransaction = client.transaction.bind(client);
  vi.spyOn(client, "transaction").mockImplementation(
    (
      callback: (tx: PgliteTransactionHandle) => Promise<unknown>,
    ): ReturnType<PGlite["transaction"]> =>
      (
        originalTransaction as (
          fn: (tx: PgliteTransactionHandle) => Promise<unknown>,
        ) => ReturnType<PGlite["transaction"]>
      )((tx: PgliteTransactionHandle) => callback(wrapTx(tx))),
  );
}

describe("row-mechanism clear fence profile portability", () => {
  it("uses the portable fence upsert for write-then-tx.clear() on a commit-time row profile without emitting NOWAIT or lock_timeout", async () => {
    const client = await PGlite.create();
    const capturedSql: string[] = [];
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      instrumentPgliteRejectingPostgresLockPrimitives(client, capturedSql);

      const db = drizzlePglite(client);
      const baseProfile = buildPostgresEngineProfile(db, { vector: false });
      const commitTimeProfile = deriveEngineProfile(baseProfile, {
        declaredCapabilities: {
          ...baseProfile.declaredCapabilities,
          writeFence: {
            mechanism: "row",
            drain: "quiescent",
            conflict: "commit-time",
          },
        },
        fenceSql: {
          isolationFactExpression: requireDefined(
            postgresFenceSql.isolationFactExpression,
          ),
        },
      });
      const backend = createSqlBackend(commitTimeProfile);
      const rowGraph = defineGraph({
        id: "row_commit_time_write_then_clear",
        nodes: { Person: { type: Person } },
        edges: {},
      });

      const [managedStore] = await createAdapterStoreWithSchema(
        rowGraph,
        backend,
      );
      await managedStore.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      // Managed write followed by tx.clear() and another write in the same
      // transaction must use the portable fence upsert (no NOWAIT/lock_timeout).
      capturedSql.length = 0;
      await managedStore.transaction(async (tx) => {
        await tx.nodes.Person.create({
          email: "pre@example.com",
          name: "Before Clear",
        });
        await tx.clear();
        await tx.nodes.Person.create({
          email: "post@example.com",
          name: "After Clear",
        });
      });

      expect(
        capturedSql.some((statement) =>
          /INSERT\s+INTO\s+"typegraph_fences"[\s\S]*ON\s+CONFLICT/i.test(
            statement,
          ),
        ),
      ).toBe(true);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      const afterManaged = await managedStore.nodes.Person.find();
      expect(afterManaged.map((person) => person.name)).toEqual([
        "After Clear",
      ]);

      // Adopted caller-owned unversioned write + clear (mode: "upgrade") stay
      // portable without emitting NOWAIT or lock_timeout.
      capturedSql.length = 0;
      const unversionedStore = createAdapterStore(rowGraph, backend);
      await db.transaction(async (nativeTx) => {
        const adopted = unversionedStore.withTransaction(nativeTx);
        await adopted.nodes.Person.create({
          email: "adopted-pre@example.com",
          name: "Adopted Pre",
        });
        await adopted.clear();
        await adopted.nodes.Person.create({
          email: "adopted-post@example.com",
          name: "Adopted Post",
        });
      });

      expect(
        capturedSql.some((statement) =>
          /INSERT\s+INTO\s+"typegraph_fences"[\s\S]*ON\s+CONFLICT/i.test(
            statement,
          ),
        ),
      ).toBe(true);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      const afterAdopted = await unversionedStore.nodes.Person.find();
      expect(afterAdopted.map((person) => person.name)).toEqual([
        "Adopted Post",
      ]);

      // Standalone adopted unversioned write (no clear) succeeds cleanly
      // without emitting NOWAIT, lock_timeout, or a graph-wide fence row.
      capturedSql.length = 0;
      await db.transaction(async (nativeTx) => {
        const adopted = unversionedStore.withTransaction(nativeTx);
        await adopted.nodes.Person.create({
          email: "adopted-write-only@example.com",
          name: "Adopted Write Only",
        });
      });

      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      const afterWriteOnly = await unversionedStore.nodes.Person.find();
      expect(afterWriteOnly.map((person) => person.name).toSorted()).toEqual([
        "Adopted Post",
        "Adopted Write Only",
      ]);
    } finally {
      await client.close();
    }
  });

  it("refuses write-then-tx.clear() and adopted tx.clear() upgrades on a derived wait-mode row profile before issuing NOWAIT or lock_timeout while allowing fresh acquire clears and ordinary unversioned writes", async () => {
    const client = await PGlite.create();
    const capturedSql: string[] = [];
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      instrumentPgliteRejectingPostgresLockPrimitives(client, capturedSql);

      const db = drizzlePglite(client);
      const baseProfile = buildPostgresEngineProfile(db, { vector: false });
      const waitProfile = deriveEngineProfile(baseProfile, {
        declaredCapabilities: {
          ...baseProfile.declaredCapabilities,
          writeFence: {
            mechanism: "row",
            drain: "quiescent",
            conflict: "wait",
          },
        },
        fenceSql: {
          isolationFactExpression: requireDefined(
            postgresFenceSql.isolationFactExpression,
          ),
        },
      });
      const backend = createSqlBackend(waitProfile);
      const rowGraph = defineGraph({
        id: "row_wait_derived_upgrade_refusal",
        nodes: { Person: { type: Person } },
        edges: {},
      });

      const store = createAdapterStore(rowGraph, backend);
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      // Fresh tx.clear() (mode: "acquire") followed by multiple typed writes in
      // one TypeGraph-owned transaction succeeds cleanly with portable SQL.
      capturedSql.length = 0;
      await store.transaction(async (tx) => {
        await tx.clear();
        await tx.nodes.Person.create({
          email: "fresh@example.com",
          name: "Fresh Winner",
        });
        await tx.nodes.Person.create({
          email: "fresh-second@example.com",
          name: "Fresh Second",
        });
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      const freshPeople = await store.nodes.Person.find();
      expect(freshPeople.map((person) => person.name).toSorted()).toEqual([
        "Fresh Second",
        "Fresh Winner",
      ]);

      // Write followed by tx.clear() (mode: "upgrade") on a derived wait-mode
      // row profile must refuse cleanly BEFORE issuing NOWAIT or lock_timeout.
      capturedSql.length = 0;
      let caughtUpgrade: unknown;
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({
          email: "keep@example.com",
          name: "Keep Me",
        });
        try {
          await tx.clear();
        } catch (error) {
          caughtUpgrade = error;
        }
      });

      expect(caughtUpgrade).toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(
        (caughtUpgrade as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({
        code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
        graphId: rowGraph.id,
        mechanism: "row",
        conflict: "wait",
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      const surviving = await store.nodes.Person.find();
      expect(surviving.map((person) => person.name).toSorted()).toEqual([
        "Fresh Second",
        "Fresh Winner",
        "Keep Me",
      ]);

      // Adopted transaction clear (mode: "upgrade") refuses the same way
      // before issuing unsupported SQL.
      capturedSql.length = 0;
      let caughtAdopted: unknown;
      await db.transaction(async (nativeTx) => {
        const adopted = store.withTransaction(nativeTx);
        try {
          await adopted.clear();
        } catch (error) {
          caughtAdopted = error;
        }
      });
      expect(caughtAdopted).toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(
        (caughtAdopted as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({
        code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
        graphId: rowGraph.id,
        mechanism: "row",
        conflict: "wait",
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);

      // Ordinary adopted and tx.sql unversioned writes take no graph-wide clear
      // fence and succeed cleanly without NOWAIT or lock_timeout.
      capturedSql.length = 0;
      await db.transaction(async (nativeTx) => {
        const adopted = store.withTransaction(nativeTx);
        await adopted.nodes.Person.create({
          email: "adopted-ok@example.com",
          name: "Adopted Ok",
        });
      });
      await store.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error("expected adapter tx.sql");
        }
        void tx.sql;
        await tx.nodes.Person.create({
          email: "raw-sql-ok@example.com",
          name: "Raw SQL Ok",
        });
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);

      // store.clear() (mode: "acquire") succeeds cleanly with portable SQL.
      capturedSql.length = 0;
      await store.clear();
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await store.nodes.Person.count()).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("allows a fresh transaction's first tx.identity mutation and tx.assertUnchangedSince() on a derived wait-mode row profile, while refusing a subsequent tx.clear() upgrade", async () => {
    const client = await PGlite.create();
    const capturedSql: string[] = [];
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      instrumentPgliteRejectingPostgresLockPrimitives(client, capturedSql);

      const db = drizzlePglite(client);
      const baseProfile = buildPostgresEngineProfile(db, { vector: false });
      const waitProfile = deriveEngineProfile(baseProfile, {
        declaredCapabilities: {
          ...baseProfile.declaredCapabilities,
          writeFence: {
            mechanism: "row",
            drain: "quiescent",
            conflict: "wait",
          },
        },
        fenceSql: {
          isolationFactExpression: requireDefined(
            postgresFenceSql.isolationFactExpression,
          ),
        },
      });
      const backend = createSqlBackend(waitProfile);
      const identityGraph = defineGraph({
        id: "row_wait_derived_identity_and_read_set",
        nodes: { Person: { type: Person } },
        edges: {},
        identity: {
          sameIdAcrossKinds: "fold",
        },
      });

      const store = createAdapterStore(identityGraph, backend, {
        history: true,
      });
      const alice = await store.nodes.Person.create({
        email: "alice@example.com",
        name: "Alice",
      });
      const bob = await store.nodes.Person.create({
        email: "bob@example.com",
        name: "Bob",
      });

      // 1. Fresh transaction whose first operation is a tx.identity mutation
      //    succeeds cleanly, and calling tx.clear() afterward in the same
      //    transaction sees the lower-order identity lock and refuses with
      //    ROW_FENCE_UPGRADE_UNSUPPORTED before issuing NOWAIT/lock_timeout.
      capturedSql.length = 0;
      let caughtClearAfterIdentity: unknown;
      await store.transaction(async (tx) => {
        await tx.identity.assertSame(alice, bob);
        caughtClearAfterIdentity = await captureRejection(tx.clear());
      });

      expect(caughtClearAfterIdentity).toBeInstanceOf(
        UnsupportedBackendCapabilityError,
      );
      expect(
        (caughtClearAfterIdentity as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({
        code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
        graphId: identityGraph.id,
        mechanism: "row",
        conflict: "wait",
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await store.identity.areSame(alice, bob)).toBe(true);

      // 2. Fresh transaction whose first operation is tx.assertUnchangedSince()
      //    succeeds cleanly, and calling tx.clear() afterward in the same
      //    transaction sees the lower-order graph write lock and refuses with
      //    ROW_FENCE_UPGRADE_UNSUPPORTED before issuing NOWAIT/lock_timeout.
      const anchor = requireDefined(await store.lineageRevisionNow());
      capturedSql.length = 0;
      let caughtClearAfterReadSet: unknown;
      await store.transaction(async (tx) => {
        await tx.assertUnchangedSince(anchor, [{ graph: true }]);
        caughtClearAfterReadSet = await captureRejection(tx.clear());
      });

      expect(caughtClearAfterReadSet).toBeInstanceOf(
        UnsupportedBackendCapabilityError,
      );
      expect(
        (caughtClearAfterReadSet as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({
        code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
        graphId: identityGraph.id,
        mechanism: "row",
        conflict: "wait",
      });
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("refuses row-fence tx.clear() under REPEATABLE READ, SERIALIZABLE, and unknown isolation before locking or deleting, while allowing store.clear()", async () => {
    const client = await PGlite.create();
    const capturedSql: string[] = [];
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      capturePgliteSql(client, capturedSql);

      const db = drizzlePglite(client);
      const rowBackend = createPostgresBackend(db, {
        vector: false,
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "table-lock",
            conflict: "wait",
          },
        },
      });
      const rowGraph = defineGraph({
        id: "pglite_row_fence_isolation_gate",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const store = createAdapterStore(rowGraph, rowBackend);
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      for (const isolationLevel of [
        "repeatable_read",
        "serializable",
      ] as const) {
        capturedSql.length = 0;
        const caught = await captureRejection(
          store.transaction(
            async (tx) => {
              await tx.clear();
            },
            { isolationLevel },
          ),
        );
        expect(caught).toBeInstanceOf(ConfigurationError);
        expect((caught as ConfigurationError).details).toMatchObject({
          code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
          graphId: rowGraph.id,
          isolation: isolationLevel,
        });
        expect(
          capturedSql.some((statement) =>
            /typegraph_fences|LOCK TABLE|DELETE\s+FROM/i.test(statement),
          ),
        ).toBe(false);
      }
      expect(await store.nodes.Person.count()).toBe(1);

      // Custom row profile omitting isolationFactExpression fails closed with
      // unknown isolation before locking or deleting.
      const baseProfile = buildPostgresEngineProfile(db, { vector: false });
      const unknownIsolationBackend = createSqlBackend(
        deriveEngineProfile(baseProfile, {
          declaredCapabilities: {
            ...baseProfile.declaredCapabilities,
            writeFence: {
              mechanism: "row",
              drain: "quiescent",
              conflict: "wait",
            },
          },
          fenceSql: undefined,
        }),
      );
      const unknownStore = createAdapterStore(
        rowGraph,
        unknownIsolationBackend,
      );

      capturedSql.length = 0;
      const caughtStoreClear = await captureRejection(unknownStore.clear());
      expect(caughtStoreClear).toBeInstanceOf(ConfigurationError);
      expect((caughtStoreClear as ConfigurationError).details).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: rowGraph.id,
        isolation: "unknown",
      });
      expect(
        capturedSql.some((statement) =>
          /typegraph_fences|LOCK TABLE|DELETE\s+FROM/i.test(statement),
        ),
      ).toBe(false);

      capturedSql.length = 0;
      const caughtTxClear = await captureRejection(
        unknownStore.transaction(async (tx) => {
          await tx.clear();
        }),
      );
      expect(caughtTxClear).toBeInstanceOf(ConfigurationError);
      expect((caughtTxClear as ConfigurationError).details).toMatchObject({
        code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
        graphId: rowGraph.id,
        isolation: "unknown",
      });
      expect(
        capturedSql.some((statement) =>
          /typegraph_fences|LOCK TABLE|DELETE\s+FROM/i.test(statement),
        ),
      ).toBe(false);
      expect(await store.nodes.Person.count()).toBe(1);

      // store.clear() on a row-fence backend with isolation fact succeeds.
      await expect(store.clear()).resolves.toBeUndefined();
      expect(await store.nodes.Person.count()).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('refuses clear() upfront on drain: "none" profiles and on derived wait-mode table-lock profiles before issuing lock SQL, while allowing commit-time table-lock and wait-mode quiescent clears', async () => {
    const client = await PGlite.create();
    const capturedSql: string[] = [];
    const clearFenceOrDeleteSql =
      /current_setting|advisory|typegraph_fences|FOR UPDATE|LOCK TABLE|DELETE\s+FROM/i;
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      instrumentPgliteRejectingPostgresLockPrimitives(client, capturedSql);

      const db = drizzlePglite(client);
      const baseProfile = buildPostgresEngineProfile(db, { vector: false });
      const graph = defineGraph({
        id: "pglite_clear_drain_refusals",
        nodes: { Person: { type: Person } },
        edges: {},
      });

      const seedStore = createAdapterStore(
        graph,
        createPostgresBackend(db, { vector: false }),
      );
      await seedStore.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      // 1. drain: "none" refuses upfront on BOTH advisory and row profiles
      //    before issuing any fence, isolation, or delete SQL.
      for (const writeFence of [
        { mechanism: "advisory" as const, drain: "none" as const },
        {
          mechanism: "row" as const,
          drain: "none" as const,
          conflict: "wait" as const,
        },
      ]) {
        const drainNoneBackend = createSqlBackend(
          deriveEngineProfile(baseProfile, {
            declaredCapabilities: {
              ...baseProfile.declaredCapabilities,
              writeFence,
            },
            fenceSql:
              writeFence.mechanism === "advisory" ?
                postgresFenceSql
              : {
                  isolationFactExpression: requireDefined(
                    postgresFenceSql.isolationFactExpression,
                  ),
                },
          }),
        );
        const drainNoneStore = createAdapterStore(graph, drainNoneBackend);

        capturedSql.length = 0;
        const storeClearError = await captureRejection(drainNoneStore.clear());
        expect(storeClearError).toBeInstanceOf(ConfigurationError);
        expect((storeClearError as ConfigurationError).details).toMatchObject({
          code: "WRITE_FENCE_UNAVAILABLE",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);

        capturedSql.length = 0;
        const txClearError = await captureRejection(
          drainNoneStore.transaction(async (tx) => {
            await tx.clear();
          }),
        );
        expect(txClearError).toBeInstanceOf(ConfigurationError);
        expect((txClearError as ConfigurationError).details).toMatchObject({
          code: "WRITE_FENCE_UNAVAILABLE",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);
      }

      // 2. Derived advisory + drain: "table-lock" refuses upfront with
      //    CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED on store.clear() (fresh
      //    "acquire"), fresh tx.clear() ("acquire"), and write-then-tx.clear()
      //    ("upgrade") for BOTH unversioned and schema-managed stores before
      //    issuing any isolation, advisory, FOR UPDATE, LOCK TABLE, or DELETE SQL.
      const derivedAdvisoryBackend = createSqlBackend(
        deriveEngineProfile(baseProfile, {
          declaredCapabilities: {
            ...baseProfile.declaredCapabilities,
            writeFence: {
              mechanism: "advisory",
              drain: "table-lock",
            },
          },
          fenceSql: postgresFenceSql,
        }),
      );
      const unversionedDerivedAdvisoryStore = createAdapterStore(
        graph,
        derivedAdvisoryBackend,
      );
      const [managedDerivedAdvisoryStore] = await createAdapterStoreWithSchema(
        graph,
        derivedAdvisoryBackend,
      );

      for (const targetStore of [
        unversionedDerivedAdvisoryStore,
        managedDerivedAdvisoryStore,
      ]) {
        capturedSql.length = 0;
        const caughtStoreClear = await captureRejection(targetStore.clear());
        expect(caughtStoreClear).toBeInstanceOf(
          UnsupportedBackendCapabilityError,
        );
        expect(
          (caughtStoreClear as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({
          code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
          graphId: graph.id,
          mechanism: "advisory",
          drain: "table-lock",
          mode: "acquire",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);

        capturedSql.length = 0;
        const caughtFreshTxClear = await captureRejection(
          targetStore.transaction(async (tx) => {
            await tx.clear();
          }),
        );
        expect(caughtFreshTxClear).toBeInstanceOf(
          UnsupportedBackendCapabilityError,
        );
        expect(
          (caughtFreshTxClear as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({
          code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
          graphId: graph.id,
          mechanism: "advisory",
          drain: "table-lock",
          mode: "acquire",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);

        let caughtUpgrade: unknown;
        await targetStore.transaction(async (tx) => {
          await tx.nodes.Person.create({
            email: "pre-upgrade@example.com",
            name: "Pre Upgrade",
          });
          capturedSql.length = 0;
          caughtUpgrade = await captureRejection(tx.clear());
        });

        expect(caughtUpgrade).toBeInstanceOf(UnsupportedBackendCapabilityError);
        expect(
          (caughtUpgrade as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({
          code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
          graphId: graph.id,
          mechanism: "advisory",
          drain: "table-lock",
          mode: "upgrade",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);
      }

      // 3. Derived row + conflict: "wait" + drain: "table-lock" refuses upfront
      //    with CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED on store.clear() and fresh
      //    tx.clear() ("acquire") for BOTH unversioned and schema-managed stores
      //    before issuing any isolation, row-fence, FOR UPDATE, LOCK TABLE, or
      //    DELETE SQL.
      const derivedWaitRowTableLockBackend = createSqlBackend(
        deriveEngineProfile(baseProfile, {
          declaredCapabilities: {
            ...baseProfile.declaredCapabilities,
            writeFence: {
              mechanism: "row",
              conflict: "wait",
              drain: "table-lock",
            },
          },
          fenceSql: {
            isolationFactExpression: requireDefined(
              postgresFenceSql.isolationFactExpression,
            ),
            lockTables: requireDefined(postgresFenceSql.lockTables),
          },
        }),
      );
      const unversionedDerivedWaitRowStore = createAdapterStore(
        graph,
        derivedWaitRowTableLockBackend,
      );
      const [managedDerivedWaitRowStore] = await createAdapterStoreWithSchema(
        graph,
        derivedWaitRowTableLockBackend,
      );

      for (const targetStore of [
        unversionedDerivedWaitRowStore,
        managedDerivedWaitRowStore,
      ]) {
        capturedSql.length = 0;
        const caughtStoreClear = await captureRejection(targetStore.clear());
        expect(caughtStoreClear).toBeInstanceOf(
          UnsupportedBackendCapabilityError,
        );
        expect(
          (caughtStoreClear as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({
          code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
          graphId: graph.id,
          mechanism: "row",
          drain: "table-lock",
          mode: "acquire",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);

        capturedSql.length = 0;
        const caughtFreshTxClear = await captureRejection(
          targetStore.transaction(async (tx) => {
            await tx.clear();
          }),
        );
        expect(caughtFreshTxClear).toBeInstanceOf(
          UnsupportedBackendCapabilityError,
        );
        expect(
          (caughtFreshTxClear as UnsupportedBackendCapabilityError).details,
        ).toMatchObject({
          code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
          graphId: graph.id,
          mechanism: "row",
          drain: "table-lock",
          mode: "acquire",
        });
        expect(
          capturedSql.some((statement) =>
            clearFenceOrDeleteSql.test(statement),
          ),
        ).toBe(false);
      }

      // All refused clears leave seeded rows completely intact.
      expect(await seedStore.nodes.Person.count()).toBe(3);

      // 4. Derived row + conflict: "commit-time" + drain: "table-lock" still
      //    succeeds using portable FenceSql.lockTables (no NOWAIT/lock_timeout).
      const derivedCommitTimeTableLockBackend = createSqlBackend(
        deriveEngineProfile(baseProfile, {
          declaredCapabilities: {
            ...baseProfile.declaredCapabilities,
            writeFence: {
              mechanism: "row",
              conflict: "commit-time",
              drain: "table-lock",
            },
          },
          fenceSql: {
            isolationFactExpression: requireDefined(
              postgresFenceSql.isolationFactExpression,
            ),
            lockTables: requireDefined(postgresFenceSql.lockTables),
          },
        }),
      );
      const commitTimeStore = createAdapterStore(
        graph,
        derivedCommitTimeTableLockBackend,
      );

      capturedSql.length = 0;
      await commitTimeStore.clear();
      expect(
        capturedSql.some((statement) => /LOCK TABLE/i.test(statement)),
      ).toBe(true);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await seedStore.nodes.Person.count()).toBe(0);

      await seedStore.nodes.Person.create({
        email: "commit-time-tx@example.com",
        name: "Commit Time Tx",
      });
      capturedSql.length = 0;
      await commitTimeStore.transaction(async (tx) => {
        await tx.clear();
      });
      expect(
        capturedSql.some((statement) => /LOCK TABLE/i.test(statement)),
      ).toBe(true);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await seedStore.nodes.Person.count()).toBe(0);

      // 5. Derived row + conflict: "wait" + drain: "quiescent" still succeeds
      //    for fresh store.clear() and fresh tx.clear().
      const derivedWaitRowQuiescentBackend = createSqlBackend(
        deriveEngineProfile(baseProfile, {
          declaredCapabilities: {
            ...baseProfile.declaredCapabilities,
            writeFence: {
              mechanism: "row",
              conflict: "wait",
              drain: "quiescent",
            },
          },
          fenceSql: {
            isolationFactExpression: requireDefined(
              postgresFenceSql.isolationFactExpression,
            ),
          },
        }),
      );
      const waitQuiescentStore = createAdapterStore(
        graph,
        derivedWaitRowQuiescentBackend,
      );

      await seedStore.nodes.Person.create({
        email: "quiescent-store@example.com",
        name: "Quiescent Store",
      });
      capturedSql.length = 0;
      await waitQuiescentStore.clear();
      expect(
        capturedSql.some((statement) => /LOCK TABLE/i.test(statement)),
      ).toBe(false);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await seedStore.nodes.Person.count()).toBe(0);

      await seedStore.nodes.Person.create({
        email: "quiescent-tx@example.com",
        name: "Quiescent Tx",
      });
      capturedSql.length = 0;
      await waitQuiescentStore.transaction(async (tx) => {
        await tx.clear();
      });
      expect(
        capturedSql.some((statement) => /LOCK TABLE/i.test(statement)),
      ).toBe(false);
      expect(
        capturedSql.some((statement) =>
          UNSUPPORTED_ROW_UPGRADE_PRIMITIVE.test(statement),
        ),
      ).toBe(false);
      expect(await seedStore.nodes.Person.count()).toBe(0);
    } finally {
      await client.close();
    }
  });
});

describe("PostgreSQL fence upgrade savepoint admission and doomed recovery (#1034 integration)", () => {
  it("admits advisory FOR UPDATE NOWAIT clear upgrade savepoint so sibling calls cannot interleave inside it", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      const enteredUpgradeNowait = createGate();
      const releaseUpgradeNowait = createGate();
      const sqlInsideUpgradeSavepoint: string[] = [];
      let inUpgradeSavepoint = false;

      instrumentPgliteTxQueries(client, async (sqlText, run) => {
        if (
          /SELECT[\s\S]*typegraph_schema_versions[\s\S]*FOR UPDATE NOWAIT/i.test(
            sqlText,
          )
        ) {
          inUpgradeSavepoint = true;
          enteredUpgradeNowait.open();
          await releaseUpgradeNowait.opened;
          try {
            return await run();
          } finally {
            inUpgradeSavepoint = false;
          }
        }
        if (inUpgradeSavepoint) {
          sqlInsideUpgradeSavepoint.push(sqlText);
        }
        return run();
      });

      const db = drizzlePglite(client);
      const backend = createPostgresBackend(db, { vector: false });
      const advisoryGraph = defineGraph({
        id: "pg_advisory_upgrade_savepoint_admission",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const [store] = await createStoreWithSchema(advisoryGraph, backend);
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      let siblingReadError: unknown;
      let siblingWriteError: unknown;
      await store.transaction(async (tx) => {
        // Prior write makes tx.clear() use mode: "upgrade" (FOR UPDATE NOWAIT savepoint).
        await tx.nodes.Person.create({
          email: "first@example.com",
          name: "First",
        });

        const clearPromise = tx.clear();
        await enteredUpgradeNowait.opened;

        siblingReadError = await captureRejection(tx.nodes.Person.find());
        siblingWriteError = await captureRejection(
          tx.nodes.Person.create({
            email: "sibling@example.com",
            name: "Sibling",
          }),
        );

        releaseUpgradeNowait.open();
        await clearPromise;
      });

      expect(siblingReadError).toBeInstanceOf(TransactionCallRefusedError);
      expect(
        (siblingReadError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(siblingWriteError).toBeInstanceOf(TransactionCallRefusedError);
      expect(
        (siblingWriteError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(sqlInsideUpgradeSavepoint).toEqual([]);
      expect(await store.nodes.Person.count()).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("dooms the native transaction when savepoint recovery fails during advisory FOR UPDATE NOWAIT clear upgrade", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());

      instrumentPgliteTxQueries(client, async (sqlText, run) => {
        if (
          /SELECT[\s\S]*typegraph_schema_versions[\s\S]*FOR UPDATE NOWAIT/i.test(
            sqlText,
          )
        ) {
          throw Object.assign(
            new Error("could not obtain lock on row in relation"),
            { code: "55P03" },
          );
        }
        if (
          /ROLLBACK TO SAVEPOINT\s+typegraph_clear_schema_fence/i.test(sqlText)
        ) {
          throw new Error("injected advisory upgrade rollback failure");
        }
        return run();
      });

      const db = drizzlePglite(client);
      const backend = createPostgresBackend(db, { vector: false });
      const advisoryDoomGraph = defineGraph({
        id: "pg_advisory_upgrade_recovery_dooms",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const [store] = await createStoreWithSchema(advisoryDoomGraph, backend);
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      let caughtClear: unknown;
      let caughtSubsequent: unknown;
      const txError = await captureRejection(
        store.transaction(async (tx) => {
          await tx.nodes.Person.create({
            email: "pre-doom@example.com",
            name: "Pre Doom",
          });
          try {
            await tx.clear();
          } catch (error) {
            caughtClear = error;
          }
          try {
            await tx.nodes.Person.find();
          } catch (error) {
            caughtSubsequent = error;
          }
          // Return normally: a doomed transaction must still refuse commit.
        }),
      );

      expect(caughtClear).toBeInstanceOf(SavepointRecoveryFailure);
      expect(caughtSubsequent).toBeInstanceOf(TransactionDoomedError);
      expect(txError).toBeInstanceOf(TransactionDoomedError);
      // Pre-doom write did not commit because the transaction was doomed.
      const remaining = await store.nodes.Person.find();
      expect(remaining.map((person) => person.name)).toEqual(["Seed"]);
    } finally {
      await client.close();
    }
  });

  it("admits wait-mode row fence and unversioned table-drain upgrade savepoints on tx.clear() so sibling calls cannot interleave", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      let pausePattern: RegExp | undefined;
      let enteredUpgradeNowait = createGate();
      let releaseUpgradeNowait = createGate();
      const sqlInsideUpgradeSavepoint: string[] = [];
      let inUpgradeSavepoint = false;

      instrumentPgliteTxQueries(client, async (sqlText, run) => {
        if (pausePattern?.test(sqlText) === true) {
          pausePattern = undefined;
          inUpgradeSavepoint = true;
          enteredUpgradeNowait.open();
          await releaseUpgradeNowait.opened;
          try {
            return await run();
          } finally {
            inUpgradeSavepoint = false;
          }
        }
        if (inUpgradeSavepoint) {
          sqlInsideUpgradeSavepoint.push(sqlText);
        }
        return run();
      });

      const db = drizzlePglite(client);
      const backend = createPostgresBackend(db, {
        vector: false,
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "table-lock",
            conflict: "wait",
          },
        },
      });
      const rowGraph = defineGraph({
        id: "pg_row_wait_upgrade_savepoint_admission",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const store = createAdapterStore(rowGraph, backend);
      // Seed the graph's schema-commit fence row via store.clear() so the
      // upgrade hits SELECT generation ... FOR UPDATE NOWAIT.
      await store.clear();
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      // Path A: tx.clear() wait-mode row fence upgrade savepoint.
      let clearSiblingReadError: unknown;
      let clearSiblingWriteError: unknown;
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({
          email: "before-clear@example.com",
          name: "Before Clear",
        });

        pausePattern =
          /SELECT\s+generation[\s\S]*typegraph_fences[\s\S]*FOR UPDATE NOWAIT/i;
        const clearPromise = tx.clear();
        await enteredUpgradeNowait.opened;

        clearSiblingReadError = await captureRejection(tx.nodes.Person.find());
        clearSiblingWriteError = await captureRejection(
          tx.nodes.Person.create({
            email: "sibling-clear@example.com",
            name: "Sibling",
          }),
        );

        releaseUpgradeNowait.open();
        await clearPromise;
      });

      expect(clearSiblingReadError).toBeInstanceOf(TransactionCallRefusedError);
      expect(
        (clearSiblingReadError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(clearSiblingWriteError).toBeInstanceOf(
        TransactionCallRefusedError,
      );
      expect(
        (clearSiblingWriteError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(sqlInsideUpgradeSavepoint).toEqual([]);

      // Path B: tx.clear() unversioned table-drain NOWAIT upgrade savepoint.
      enteredUpgradeNowait = createGate();
      releaseUpgradeNowait = createGate();
      let drainSiblingReadError: unknown;
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({
          email: "before-drain@example.com",
          name: "Before Drain",
        });

        pausePattern = /LOCK TABLE[\s\S]*EXCLUSIVE MODE NOWAIT/i;
        const clearPromise = tx.clear();
        await enteredUpgradeNowait.opened;

        drainSiblingReadError = await captureRejection(tx.nodes.Person.find());

        releaseUpgradeNowait.open();
        await clearPromise;
        await tx.nodes.Person.create({
          email: "after-drain@example.com",
          name: "After Drain",
        });
      });

      expect(drainSiblingReadError).toBeInstanceOf(TransactionCallRefusedError);
      expect(
        (drainSiblingReadError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(sqlInsideUpgradeSavepoint).toEqual([]);
      const remaining = await store.nodes.Person.find();
      expect(remaining.map((person) => person.name)).toEqual(["After Drain"]);
    } finally {
      await client.close();
    }
  });

  it("dooms the native transaction when savepoint recovery fails during wait-mode row fence or table-drain clear upgrades", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      let failPattern: RegExp | undefined;
      let failRollbackPattern: RegExp | undefined;

      instrumentPgliteTxQueries(client, async (sqlText, run) => {
        if (failPattern?.test(sqlText) === true) {
          throw Object.assign(new Error("could not obtain lock"), {
            code: "55P03",
          });
        }
        if (failRollbackPattern?.test(sqlText) === true) {
          throw new Error("injected upgrade rollback failure");
        }
        return run();
      });

      const db = drizzlePglite(client);
      const backend = createPostgresBackend(db, {
        vector: false,
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "table-lock",
            conflict: "wait",
          },
        },
      });
      const rowDoomGraph = defineGraph({
        id: "pg_row_wait_upgrade_recovery_dooms",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const store = createAdapterStore(rowDoomGraph, backend);
      await store.clear();
      await store.nodes.Person.create({
        email: "seed@example.com",
        name: "Seed",
      });

      // Path A: tx.clear() wait-mode row fence upgrade recovery failure dooms the tx.
      let caughtRowClear: unknown;
      let caughtRowSubsequent: unknown;
      const rowTxError = await captureRejection(
        store.transaction(async (tx) => {
          await tx.nodes.Person.create({
            email: "pre-clear-doom@example.com",
            name: "Pre Clear Doom",
          });
          failPattern =
            /SELECT\s+generation[\s\S]*typegraph_fences[\s\S]*FOR UPDATE NOWAIT/i;
          failRollbackPattern =
            /ROLLBACK TO SAVEPOINT\s+typegraph_clear_schema_fence/i;
          try {
            await tx.clear();
          } catch (error) {
            caughtRowClear = error;
          } finally {
            failPattern = undefined;
            failRollbackPattern = undefined;
          }
          try {
            await tx.nodes.Person.find();
          } catch (error) {
            caughtRowSubsequent = error;
          }
        }),
      );

      expect(caughtRowClear).toBeInstanceOf(SavepointRecoveryFailure);
      expect(caughtRowSubsequent).toBeInstanceOf(TransactionDoomedError);
      expect(rowTxError).toBeInstanceOf(TransactionDoomedError);

      // Path B: tx.clear() table-drain upgrade recovery failure dooms the tx.
      let caughtDrainClear: unknown;
      let caughtDrainSubsequent: unknown;
      const drainTxError = await captureRejection(
        store.transaction(async (tx) => {
          await tx.nodes.Person.create({
            email: "pre-drain-doom@example.com",
            name: "Pre Drain Doom",
          });
          failPattern = /LOCK TABLE[\s\S]*EXCLUSIVE MODE NOWAIT/i;
          failRollbackPattern =
            /ROLLBACK TO SAVEPOINT\s+typegraph_clear_table_drain/i;
          try {
            await tx.clear();
          } catch (error) {
            caughtDrainClear = error;
          } finally {
            failPattern = undefined;
            failRollbackPattern = undefined;
          }
          try {
            await tx.nodes.Person.find();
          } catch (error) {
            caughtDrainSubsequent = error;
          }
        }),
      );

      expect(caughtDrainClear).toBeInstanceOf(SavepointRecoveryFailure);
      expect(caughtDrainSubsequent).toBeInstanceOf(TransactionDoomedError);
      expect(drainTxError).toBeInstanceOf(TransactionDoomedError);

      const surviving = await store.nodes.Person.find();
      expect(surviving.map((person) => person.name)).toEqual(["Seed"]);
    } finally {
      await client.close();
    }
  });

  it("admits fresh tx.clear() NOWAIT table-drain savepoint (mode: acquire) so sibling calls cannot interleave and failed recovery dooms the native transaction", async () => {
    for (const mechanism of ["advisory", "row"] as const) {
      const client = await PGlite.create();
      try {
        await client.exec(generateVectorlessPostgresMigrationSQL());
        let pausePattern: RegExp | undefined;
        let failPattern: RegExp | undefined;
        let failRollbackPattern: RegExp | undefined;
        let enteredDrainNowait = createGate();
        let releaseDrainNowait = createGate();
        const sqlInsideDrainSavepoint: string[] = [];
        let inDrainSavepoint = false;

        instrumentPgliteTxQueries(client, async (sqlText, run) => {
          if (failPattern?.test(sqlText) === true) {
            throw Object.assign(
              new Error("could not obtain lock on relation"),
              {
                code: "55P03",
              },
            );
          }
          if (failRollbackPattern?.test(sqlText) === true) {
            throw new Error("injected fresh drain rollback failure");
          }
          if (pausePattern?.test(sqlText) === true) {
            pausePattern = undefined;
            inDrainSavepoint = true;
            enteredDrainNowait.open();
            await releaseDrainNowait.opened;
            try {
              return await run();
            } finally {
              inDrainSavepoint = false;
            }
          }
          if (inDrainSavepoint) {
            sqlInsideDrainSavepoint.push(sqlText);
          }
          return run();
        });

        const db = drizzlePglite(client);
        const backend = createPostgresBackend(db, {
          vector: false,
          ...(mechanism === "row" ?
            {
              capabilities: {
                writeFence: {
                  mechanism: "row",
                  drain: "table-lock",
                  conflict: "wait",
                },
              },
            }
          : {}),
        });
        const freshGraph = defineGraph({
          id: `pg_fresh_drain_savepoint_admission_${mechanism}`,
          nodes: { Person: { type: Person } },
          edges: {},
        });
        const store = createAdapterStore(freshGraph, backend);
        await store.nodes.Person.create({
          email: "seed@example.com",
          name: "Seed",
        });

        // 1. Fresh tx.clear() (first operation in tx -> mode: "acquire") runs
        //    LOCK TABLE ... IN EXCLUSIVE MODE NOWAIT behind the admitted
        //    savepoint, refusing sibling calls with savepoint-open.
        let siblingReadError: unknown;
        let siblingWriteError: unknown;
        await store.transaction(async (tx) => {
          pausePattern = /LOCK TABLE[\s\S]*EXCLUSIVE MODE NOWAIT/i;
          const clearPromise = tx.clear();
          await enteredDrainNowait.opened;

          siblingReadError = await captureRejection(tx.nodes.Person.find());
          siblingWriteError = await captureRejection(
            tx.nodes.Person.create({
              email: "sibling@example.com",
              name: "Sibling",
            }),
          );

          releaseDrainNowait.open();
          await clearPromise;
          await tx.nodes.Person.create({
            email: "after-fresh-clear@example.com",
            name: "After Fresh Clear",
          });
        });

        expect(siblingReadError).toBeInstanceOf(TransactionCallRefusedError);
        expect(
          (siblingReadError as TransactionCallRefusedError).details,
        ).toMatchObject({ reason: "savepoint-open" });
        expect(siblingWriteError).toBeInstanceOf(TransactionCallRefusedError);
        expect(
          (siblingWriteError as TransactionCallRefusedError).details,
        ).toMatchObject({ reason: "savepoint-open" });
        expect(sqlInsideDrainSavepoint).toEqual([]);
        const afterClear = await store.nodes.Person.find();
        expect(afterClear.map((person) => person.name)).toEqual([
          "After Fresh Clear",
        ]);

        // 2. Failed savepoint recovery during fresh tx.clear()'s NOWAIT table
        //    drain propagates SavepointRecoveryFailure and dooms the native
        //    transaction so subsequent calls and commit fail with
        //    TransactionDoomedError.
        enteredDrainNowait = createGate();
        releaseDrainNowait = createGate();
        let caughtFreshDrain: unknown;
        let caughtSubsequent: unknown;
        const txError = await captureRejection(
          store.transaction(async (tx) => {
            failPattern = /LOCK TABLE[\s\S]*EXCLUSIVE MODE NOWAIT/i;
            failRollbackPattern =
              /ROLLBACK TO SAVEPOINT\s+typegraph_clear_table_drain/i;
            try {
              await tx.clear();
            } catch (error) {
              caughtFreshDrain = error;
            } finally {
              failPattern = undefined;
              failRollbackPattern = undefined;
            }
            try {
              await tx.nodes.Person.find();
            } catch (error) {
              caughtSubsequent = error;
            }
          }),
        );

        expect(caughtFreshDrain).toBeInstanceOf(SavepointRecoveryFailure);
        expect(caughtSubsequent).toBeInstanceOf(TransactionDoomedError);
        expect(txError).toBeInstanceOf(TransactionDoomedError);
        const surviving = await store.nodes.Person.find();
        expect(surviving.map((person) => person.name)).toEqual([
          "After Fresh Clear",
        ]);
      } finally {
        await client.close();
      }
    }
  });
});

describe("tx.assertUnchangedSince() clear-state reconciliation admission (#1034 integration)", () => {
  it("refuses closed callbacks and active sibling savepoints before issuing getActiveSchema, tracks callback draining, and still reconciles on live calls after a rolled-back clear", async () => {
    const client = await PGlite.create();
    try {
      await client.exec(generateVectorlessPostgresMigrationSQL());
      const db = drizzlePglite(client);
      const rawBackend = createPostgresBackend(db, { vector: false });
      let txGetActiveSchemaCalls = 0;
      let pauseNextGetActiveSchema:
        | Readonly<{
            entered: ReturnType<typeof createGate>;
            release: ReturnType<typeof createGate>;
          }>
        | undefined;

      const baseAdopt = requireDefined(rawBackend.adoptTransaction);
      const instrumentedBackend = deriveBackend(rawBackend, {
        adoptTransaction: (handle) => {
          const tx = baseAdopt(handle);
          const baseGetActiveSchema = tx.getActiveSchema;
          return deriveBackend(tx, {
            async getActiveSchema(graphId: string) {
              txGetActiveSchemaCalls += 1;
              const pause = pauseNextGetActiveSchema;
              if (pause !== undefined) {
                pauseNextGetActiveSchema = undefined;
                pause.entered.open();
                await pause.release.opened;
              }
              return baseGetActiveSchema(graphId);
            },
          });
        },
      });
      const statementExecution = statementExecutionVerdict(instrumentedBackend);
      if (!statementExecution.supported) {
        throw new Error(
          "expected PostgreSQL backend to support executeStatement",
        );
      }

      const readSetGraph = defineGraph({
        id: "tx_clear_read_set_reconciliation_admission",
        nodes: { Person: { type: Person } },
        edges: {},
      });
      const [store] = await createAdapterStoreWithSchema(
        readSetGraph,
        instrumentedBackend,
        { revisionTracking: true },
      );
      await store.nodes.Person.create({
        email: "alice@example.com",
        name: "Alice",
      });
      const anchor = requireDefined(await store.lineageRevisionNow());
      const versionBefore = requireDefined(store.introspect().schemaVersion);

      // 1. Adopted schema-managed transaction cleared, then callback closes:
      //    escaped tx.assertUnchangedSince() MUST reject with
      //    TransactionClosedError without issuing getActiveSchema.
      let escapedTx:
        Parameters<Parameters<typeof store.transaction>[0]>[0] | undefined;
      await db
        .transaction(async (nativeTx) => {
          await store.withRecordedTransaction(nativeTx, async (tx) => {
            await tx.clear();
            escapedTx = tx;
          });
          throw new Error("abort outer test tx");
        })
        .catch(() => ignoreAbort());

      txGetActiveSchemaCalls = 0;
      const closedError = await captureRejection(
        requireDefined(escapedTx).assertUnchangedSince(anchor, [
          { graph: true },
        ]),
      );
      expect(closedError).toBeInstanceOf(TransactionClosedError);
      expect(txGetActiveSchemaCalls).toBe(0);

      // 2. While a sibling call holds an admitted savepoint open on the
      //    adopted transaction after tx.clear(), tx.assertUnchangedSince()
      //    MUST reject with savepoint-open BEFORE issuing getActiveSchema.
      const savepointEntered = createGate();
      const releaseSavepoint = createGate();
      let savepointOpenError: unknown;
      let getActiveSchemaCallsDuringSavepoint = -1;
      await db
        .transaction(async (nativeTx) => {
          await store.withRecordedTransaction(nativeTx, async (tx) => {
            await tx.clear();
            const siblingOp = enterTransactionOperation(tx);

            const siblingUnit = runRecordedTransactionSavepoint(
              siblingOp,
              siblingOp.backend,
              statementExecution,
              "sibling_reconcile_guard",
              async () => {
                savepointEntered.open();
                await releaseSavepoint.opened;
                return { action: "release", value: undefined };
              },
            );
            await savepointEntered.opened;

            txGetActiveSchemaCalls = 0;
            savepointOpenError = await captureRejection(
              tx.assertUnchangedSince(anchor, [{ graph: true }]),
            );
            getActiveSchemaCallsDuringSavepoint = txGetActiveSchemaCalls;

            releaseSavepoint.open();
            await siblingUnit;
          });
          throw new Error("abort outer test tx");
        })
        .catch(() => ignoreAbort());

      expect(savepointOpenError).toBeInstanceOf(TransactionCallRefusedError);
      expect(
        (savepointOpenError as TransactionCallRefusedError).details,
      ).toMatchObject({ reason: "savepoint-open" });
      expect(getActiveSchemaCallsDuringSavepoint).toBe(0);

      // 3. Callback draining tracks the reconciliation query as part of the
      //    counted call: returning from the callback while getActiveSchema is
      //    still in flight must wait for it to settle before completing.
      const reconcileEntered = createGate();
      const releaseReconcile = createGate();
      let callbackSettled = false;
      let danglingFencePromise: Promise<unknown> | undefined;
      await db
        .transaction(async (nativeTx) => {
          const adoptedDone = store
            .withRecordedTransaction(nativeTx, async (tx) => {
              await tx.clear();
              pauseNextGetActiveSchema = {
                entered: reconcileEntered,
                release: releaseReconcile,
              };
              danglingFencePromise = tx
                .assertUnchangedSince(anchor, [{ graph: true }])
                .catch((error: unknown) => error);
              await reconcileEntered.opened;
              // Return without awaiting assertUnchangedSince: callback draining
              // must hold the transaction open until reconciliation settles.
            })
            .then(() => {
              callbackSettled = true;
            });

          await reconcileEntered.opened;
          await Promise.resolve();
          await Promise.resolve();
          expect(callbackSettled).toBe(false);

          releaseReconcile.open();
          await adoptedDone;
          await danglingFencePromise;
          expect(callbackSettled).toBe(true);
          throw new Error("abort outer test tx");
        })
        .catch(() => ignoreAbort());

      // 4. Live admitted call after a rolled-back native savepoint containing
      //    tx.clear() STILL reconciles clear state and enforces the schema fence.
      let reconciledStaleError: unknown;
      let getActiveSchemaCallsOnLiveReconcile = 0;
      const schema = createSqlSchema(requireDefined(rawBackend.tableNames));
      await db
        .transaction(async (nativeTx) => {
          await store.withRecordedTransaction(nativeTx, async (tx) => {
            await nativeTx.execute(
              drizzleSql.raw("SAVEPOINT before_clear_read_set"),
            );
            await tx.clear();
            await nativeTx.execute(
              drizzleSql.raw("ROLLBACK TO SAVEPOINT before_clear_read_set"),
            );
            await nativeTx.execute(
              drizzleSql.raw("RELEASE SAVEPOINT before_clear_read_set"),
            );

            // Advance the active schema version in-place to prove the schema
            // fence runs after reconciliation restores schemaVersion.
            await nativeTx.execute(
              drizzleSql.raw(
                `UPDATE "${schema.tables.schemaVersions}" SET version = ${String(versionBefore + 1)} WHERE graph_id = '${readSetGraph.id}' AND is_active = TRUE`,
              ),
            );

            txGetActiveSchemaCalls = 0;
            reconciledStaleError = await captureRejection(
              tx.assertUnchangedSince(anchor, [{ graph: true }]),
            );
            getActiveSchemaCallsOnLiveReconcile = txGetActiveSchemaCalls;
          });
          throw new Error("abort outer test tx");
        })
        .catch(() => ignoreAbort());

      expect(getActiveSchemaCallsOnLiveReconcile).toBeGreaterThan(0);
      expect(reconciledStaleError).toBeInstanceOf(StaleVersionError);
      expect(store.introspect().schemaVersion).toBe(versionBefore);
    } finally {
      await client.close();
    }
  });
});

/**
 * A statement the server rejects with `sqlState`, sent in place of the one
 * the driver was asked to run: a real server error, so it aborts the
 * transaction, or the savepoint it runs in, as a lock timeout or a deadlock
 * on that statement would.
 */
function serverErrorStatement(sqlState: string): string {
  return `DO $$ BEGIN RAISE EXCEPTION 'injected server error' USING ERRCODE = '${sqlState}'; END $$`;
}

const CLEAR_TABLE_DRAIN_NOWAIT = /LOCK TABLE[\s\S]*EXCLUSIVE MODE NOWAIT/i;
const CLEAR_TABLE_DRAIN_SAVEPOINT =
  /^SAVEPOINT\s+"?typegraph_clear_table_drain/i;
const SAVEPOINT_OPEN = /^\s*SAVEPOINT\b/i;
const SAVEPOINT_CLOSE = /^\s*(RELEASE|ROLLBACK\s+TO)\b/i;

/** One statement a call sent, by its text and which occurrence of it it was. */
type SentStatement = Readonly<{ text: string; occurrence: number }>;

type ClearFenceFixture = Readonly<{
  store: Store<ClearFenceGraph>;
  /** Every statement the store's transactions sent, in order. */
  sent: string[];
  /**
   * Makes the server reject the first statement after this call that
   * `matches`, with `sqlState`, in place of running it; returns whether that
   * happened, readable once the call under test settled.
   */
  rejectNext: (
    matches: (sqlText: string) => boolean,
    sqlState: string,
  ) => () => boolean;
  disarm: () => void;
  close: () => Promise<void>;
}>;

type ClearFenceMechanism = "advisory" | "row";

function clearFenceGraph(mechanism: ClearFenceMechanism) {
  return defineGraph({
    id: `pg_clear_fence_gateway_${mechanism}`,
    nodes: { Person: { type: Person } },
    edges: {},
  });
}

type ClearFenceGraph = ReturnType<typeof clearFenceGraph>;

async function openClearFenceFixture(
  mechanism: ClearFenceMechanism,
): Promise<ClearFenceFixture> {
  const client = await PGlite.create();
  await client.exec(generateVectorlessPostgresMigrationSQL());
  const sent: string[] = [];
  let rejection:
    | Readonly<{
        matches: (sqlText: string) => boolean;
        sqlState: string;
        fired: { value: boolean };
      }>
    | undefined;
  instrumentPgliteTxQueries(client, (sqlText, run, runInstead) => {
    sent.push(sqlText);
    if (rejection?.matches(sqlText) !== true) return run();
    const { sqlState, fired } = rejection;
    rejection = undefined;
    fired.value = true;
    return runInstead(serverErrorStatement(sqlState));
  });
  const backend = createPostgresBackend(drizzlePglite(client), {
    vector: false,
    ...(mechanism === "row" ?
      {
        capabilities: {
          writeFence: {
            mechanism: "row",
            drain: "table-lock",
            conflict: "wait",
          },
        },
      }
    : {}),
  });
  const store = createAdapterStore(clearFenceGraph(mechanism), backend);
  await store.nodes.Person.create({ email: "seed@example.com", name: "Seed" });
  return {
    store,
    sent,
    rejectNext: (matches, sqlState) => {
      const fired = { value: false };
      rejection = { matches, sqlState, fired };
      return () => fired.value;
    },
    disarm: () => {
      rejection = undefined;
    },
    close: () => client.close(),
  };
}

/** The name of `error`'s class, or what settled when nothing was thrown. */
function outcomeName(error: unknown): string {
  if (error === undefined) return "settled";
  return error instanceof Error ? error.constructor.name : typeof error;
}

/**
 * Every statement `statements`, those a fresh `tx.clear()` sent, sent outside
 * any savepoint before it opened its table drain's savepoint: the statements
 * whose server error aborts the whole transaction.
 */
function statementsOutsideSavepointsBeforeDrain(
  statements: readonly string[],
): readonly SentStatement[] {
  const seen = new Map<string, number>();
  const outside: SentStatement[] = [];
  let depth = 0;
  for (const text of statements) {
    if (CLEAR_TABLE_DRAIN_SAVEPOINT.test(text.trim())) break;
    const occurrence = (seen.get(text) ?? 0) + 1;
    seen.set(text, occurrence);
    if (SAVEPOINT_OPEN.test(text)) {
      depth += 1;
      continue;
    }
    if (SAVEPOINT_CLOSE.test(text)) {
      if (/^\s*RELEASE\b/i.test(text)) depth -= 1;
      continue;
    }
    if (depth === 0) outside.push({ text, occurrence });
  }
  return outside;
}

class RollBackClear extends Error {}

describe("tx.clear() fence statements through the write gateway (PostgreSQL)", () => {
  it("leaves the transaction usable and the clear retryable after a NOWAIT table-drain conflict (G1)", async () => {
    for (const mechanism of ["advisory", "row"] as const) {
      const fixture = await openClearFenceFixture(mechanism);
      try {
        const outcome = await fixture.store.transaction(async (tx) => {
          const injected = fixture.rejectNext(
            (sqlText) => CLEAR_TABLE_DRAIN_NOWAIT.test(sqlText),
            "55P03",
          );
          const conflict = await captureRejection(tx.clear());
          fixture.disarm();
          const visible = await tx.nodes.Person.find();
          await tx.clear();
          await tx.nodes.Person.create({
            email: "after-retry@example.com",
            name: "After Retry",
          });
          return {
            mechanism,
            injected: injected(),
            conflict: outcomeName(conflict),
            retryable: isRetryableConflictError(conflict),
            drainConflict: isClearTableDrainConflictError(conflict),
            conflictCause: postgresServerSqlState(conflict),
            visible: visible.map((person) => person.name),
          };
        });

        expect(outcome).toEqual({
          mechanism,
          injected: true,
          conflict: TransactionConflictError.name,
          retryable: true,
          drainConflict: true,
          conflictCause: "55P03",
          visible: ["Seed"],
        });
        const committed = await fixture.store.nodes.Person.find();
        expect({
          mechanism,
          committed: committed.map((person) => person.name),
        }).toEqual({ mechanism, committed: ["After Retry"] });
      } finally {
        await fixture.close();
      }
    }
  });

  it("refuses the next call without sending a statement once a statement a fresh tx.clear() sends outside a savepoint aborts the transaction (G3)", async () => {
    for (const mechanism of ["advisory", "row"] as const) {
      const fixture = await openClearFenceFixture(mechanism);
      try {
        const cleanRun: string[] = [];
        await captureRejection(
          fixture.store.transaction(async (tx) => {
            const from = fixture.sent.length;
            await tx.clear();
            cleanRun.push(...fixture.sent.slice(from));
            throw new RollBackClear();
          }),
        );
        const candidates = statementsOutsideSavepointsBeforeDrain(cleanRun);
        // The fence's own statements are among them: the isolation probe and
        // the blocking Position 0, 1 and 2 locks of a fresh ("acquire") clear.
        const fenceStatements = candidates.filter(({ text }) =>
          /transaction_isolation|pg_advisory_xact_lock|typegraph_fences|FOR UPDATE/i.test(
            text,
          ),
        );
        expect({
          mechanism,
          fenceStatementsCovered: fenceStatements.length >= 4,
          cleanRun,
        }).toMatchObject({ mechanism, fenceStatementsCovered: true });

        const observed: Readonly<Record<string, unknown>>[] = [];
        const expected: Readonly<Record<string, unknown>>[] = [];
        for (const candidate of candidates) {
          for (const sqlState of ["55P03", "40P01"]) {
            const at = `${mechanism} ${sqlState} at #${String(candidate.occurrence)} ${candidate.text.replaceAll(/\s+/g, " ").trim()}`;
            let occurrences = 0;
            const injected = fixture.rejectNext((sqlText) => {
              if (sqlText !== candidate.text) return false;
              occurrences += 1;
              return occurrences === candidate.occurrence;
            }, sqlState);
            let clearFailure: unknown;
            let nextCall: unknown;
            let sentAfterAbort: readonly string[] = [];
            const transaction = await captureRejection(
              fixture.store.transaction(async (tx) => {
                clearFailure = await captureRejection(tx.clear());
                fixture.disarm();
                const from = fixture.sent.length;
                nextCall = await captureRejection(tx.nodes.Person.find());
                sentAfterAbort = fixture.sent.slice(from);
              }),
            );

            observed.push({
              at,
              injected: injected(),
              clear: postgresServerSqlState(clearFailure),
              nextCall: outcomeName(nextCall),
              nextCallCause: postgresServerSqlState(nextCall),
              sentAfterAbort,
              transaction: outcomeName(transaction),
              transactionCause: postgresServerSqlState(transaction),
            });
            expected.push({
              at,
              injected: true,
              clear: sqlState,
              nextCall: TransactionDoomedError.name,
              nextCallCause: sqlState,
              sentAfterAbort: [],
              // The closing COMMIT is answered with ROLLBACK: the outcome
              // comes from that reply (G4), with the abort as its cause, and
              // a deadlock is reported as the retryable conflict it is.
              transaction:
                sqlState === "40P01" ?
                  TransactionConflictError.name
                : TransactionRolledBackError.name,
              transactionCause: sqlState,
            });
          }
        }
        expect(observed).toEqual(expected);
        const surviving = await fixture.store.nodes.Person.find();
        expect(surviving.map((person) => person.name)).toEqual(["Seed"]);
      } finally {
        await fixture.close();
      }
    }
  });
});
