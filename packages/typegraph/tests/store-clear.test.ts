/**
 * Tests for store.clear() API.
 */
import {
  PGlite,
  type Transaction as PgliteTransactionHandle,
} from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  MigrationError,
  StaleVersionError,
} from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { generateVectorlessPostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import {
  createSqlBackend,
  deriveEngineProfile,
} from "../src/backend/drizzle/engine";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import { createSqliteBackend, generateSqliteDDL } from "../src/backend/sqlite";
import type {
  EngineRevision,
  GraphBackend,
  LineageMembers,
} from "../src/backend/types";
import type { RecordedInstant } from "../src/core/temporal";
import {
  ConfigurationError,
  UnsupportedBackendCapabilityError,
} from "../src/errors-entry";
import { defineGraphExtension } from "../src/graph-extension";
import {
  computeBaseVersion,
  contentOriginOf,
  hasRevisionAnchor,
} from "../src/graph-merge/base-version";
import { createSqlSchema } from "../src/query/compiler/schema";
import { renderSql } from "../src/query/sql-fragment";
import {
  type CompiledRowsSql,
  type CompiledStatementSql,
} from "../src/query/sql-intent";
import { createStore, createStoreWithSchema } from "../src/store";
import { mintsOriginNamespacedAnchor } from "../src/store/recorded-capture/lineage";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

function dropTableSql(tableName: string): string {
  return `DROP TABLE "${tableName.replaceAll('"', '""')}"`;
}

function withSerializablePostgresProbe(base: GraphBackend): GraphBackend {
  return deriveBackend(base, {
    dialect: "postgres",
    async transaction(fn, options) {
      return base.transaction(
        (tx) =>
          fn({
            ...tx,
            dialect: "postgres",
            execute<T>(_query: CompiledRowsSql): Promise<readonly T[]> {
              return Promise.resolve([
                { transaction_isolation: "serializable" } as T,
              ]);
            },
          }),
        options,
      );
    },
  });
}

// ============================================================
// Test Schema
// ============================================================

const Person = defineNode("Person", {
  schema: z.object({
    email: z.string(),
    name: z.string(),
  }),
});

const knows = defineEdge("knows", {
  schema: z.object({ since: z.string() }),
});

const graph = defineGraph({
  id: "store_clear_test",
  nodes: {
    Person: {
      type: Person,
      unique: [
        {
          name: "email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    knows: {
      type: knows,
      from: [Person],
      to: [Person],
    },
  },
  ontology: [],
});

// ============================================================
// store.clear() Tests
// ============================================================

describe("store.clear()", () => {
  let backend: GraphBackend;

  beforeEach(() => {
    backend = createTestBackend();
  });

  it("clears a graph whose breaking schema prevents store initialization", async () => {
    const adapterBackend = createTestBackend();
    const [oldStore] = await createAdapterStoreWithSchema(
      graph,
      adapterBackend,
    );
    await oldStore.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const renamedPerson = defineNode("Person", {
      schema: z.object({ email: z.string(), fullName: z.string() }),
    });
    const breakingGraph = defineGraph({
      id: graph.id,
      nodes: { Person: { type: renamedPerson } },
      edges: {},
    });
    await expect(
      createAdapterStoreWithSchema(breakingGraph, adapterBackend),
    ).rejects.toThrow(MigrationError);

    const recoveryStore = createAdapterStore(breakingGraph, adapterBackend);
    await recoveryStore.clear();
    expect(await adapterBackend.getActiveSchema(graph.id)).toBeUndefined();

    const [reopened] = await createAdapterStoreWithSchema(
      breakingGraph,
      adapterBackend,
    );
    const person = await reopened.nodes.Person.create({
      email: "alice@example.com",
      fullName: "Alice",
    });
    expect(person.fullName).toBe("Alice");
  });

  it("removes all nodes and edges for the graph", async () => {
    const store = createStore(graph, backend);
    const alice = await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const bob = await store.nodes.Person.create({
      email: "bob@example.com",
      name: "Bob",
    });
    await store.edges.knows.create(alice, bob, { since: "2020" });

    expect(await store.nodes.Person.count()).toBe(2);
    expect(await store.edges.knows.count()).toBe(1);

    await store.clear();

    expect(await store.nodes.Person.count()).toBe(0);
    expect(await store.edges.knows.count()).toBe(0);
  });

  it("removes uniqueness entries", async () => {
    const store = createStore(graph, backend);
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await store.clear();

    // After clear, the same unique key should be available
    const newAlice = await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice 2",
    });
    expect(newAlice.name).toBe("Alice 2");
  });

  it("removes schema versions", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    const schemaBeforeClear = await backend.getActiveSchema(graph.id);
    expect(schemaBeforeClear).toBeDefined();

    await store.clear();

    const schemaAfterClear = await backend.getActiveSchema(graph.id);
    expect(schemaAfterClear).toBeUndefined();
  });

  it("store is usable after clear", async () => {
    const store = createStore(graph, backend);
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await store.clear();

    const newPerson = await store.nodes.Person.create({
      email: "bob@example.com",
      name: "Bob",
    });
    expect(newPerson.name).toBe("Bob");
    expect(await store.nodes.Person.count()).toBe(1);
  });

  it("resets schema metadata so an initialized store is usable after clear", async () => {
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await store.clear();

    expect(store.introspect().schemaVersion).toBeUndefined();
    await expect(
      store.nodes.Person.create({
        email: "bob@example.com",
        name: "Bob",
      }),
    ).resolves.toMatchObject({ name: "Bob" });
  });

  it("does not affect other graphs", async () => {
    const graph2 = defineGraph({
      id: "store_clear_test_other",
      nodes: {
        Person: { type: Person },
      },
      edges: {},
      ontology: [],
    });

    const store1 = createStore(graph, backend);
    const store2 = createStore(graph2, backend);

    await store1.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    await store2.nodes.Person.create({
      email: "bob@example.com",
      name: "Bob",
    });

    await store1.clear();

    expect(await store1.nodes.Person.count()).toBe(0);
    expect(await store2.nodes.Person.count()).toBe(1);
  });

  it("clears an empty store without error", async () => {
    const store = createStore(graph, backend);
    await store.clear();
    expect(await store.nodes.Person.count()).toBe(0);
  });

  it("clears databases created before recorded history tables existed", async () => {
    const [initialized] = await createStoreWithSchema(graph, backend);
    await initialized.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    const tableNames = backend.tableNames;
    if (tableNames === undefined || backend.executeDdl === undefined) {
      throw new Error("SQLite test backend should expose table names and DDL");
    }
    const schema = createSqlSchema(tableNames);
    await backend.executeDdl(dropTableSql(schema.tables.recordedEdges));
    await backend.executeDdl(dropTableSql(schema.tables.recordedNodes));
    await backend.executeDdl(dropTableSql(schema.tables.recordedClock));

    const runtimeStore = createStore(graph, backend);
    await expect(runtimeStore.clear()).resolves.toBeUndefined();
    expect(await runtimeStore.nodes.Person.count()).toBe(0);
    expect(await backend.getActiveSchema(graph.id)).toBeUndefined();
  });

  it("bypasses recorded-capture transaction guards under history", async () => {
    const historyStore = createStore(
      graph,
      withSerializablePostgresProbe(backend),
      { history: true },
    );

    await expect(historyStore.clear()).resolves.toBeUndefined();
  });
});

describe("store.clear() rotates the durable revision origin", () => {
  let backend: GraphBackend;

  beforeEach(() => {
    backend = createTestBackend();
  });

  it("mints a different allocationOwner() after clear(), under history", async () => {
    const store = createStore(graph, backend, { history: true });
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const originBeforeClear = await store
      .allocationOwner()
      .then((owner) => owner.origin);

    await store.clear();

    const originAfterClear = await store
      .allocationOwner()
      .then((owner) => owner.origin);
    // Mutation-proof: the origin row is deleted both by the `revisionOrigins`
    // step of the graph-relation clear sequence and by `clear()`'s own
    // `resetRevisionOrigin` call (`store.ts`, the guarantee for a backend whose
    // `clearGraph` skips the inventory). Removing BOTH makes this equality hold
    // instead — a pre-clear branch's revision anchor would silently match
    // again once the graph is repopulated to the same revision count.
    expect(originAfterClear).not.toBe(originBeforeClear);
  });

  it("mints a different allocationOwner() after clear(), under plain revisionTracking (no history)", async () => {
    const store = createStore(graph, backend, { revisionTracking: true });
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const originBeforeClear = await store
      .allocationOwner()
      .then((owner) => owner.origin);

    await store.clear();

    const originAfterClear = await store
      .allocationOwner()
      .then((owner) => owner.origin);
    expect(originAfterClear).not.toBe(originBeforeClear);
  });

  it("rotates the origin even when allocationOwner() was never called before the first clear()", async () => {
    // Proves rotation does not depend on a prior `allocationOwner()` call
    // having minted the row. It does NOT exercise `ensureRevisionOriginsRelation`'s
    // own lazy-bootstrap path on this fixture: `createTestBackend()`'s local
    // SQLite backend installs the FULL base schema — `typegraph_revision_origins`
    // included — at construction time (`installLocalSqliteBaseSchema`,
    // `src/backend/sqlite/local.ts`), so the table already exists before
    // `clear()` ever runs here, the same as it does on the bundled PGlite and
    // server-Postgres factories. `clear()`'s upfront `ensureRevisionOriginsRelation`
    // call is a proven no-op on every bundled backend for this reason; it exists
    // only for a custom backend whose `ensureRevisionOriginsTable` provisions
    // the relation lazily instead.
    const store = createStore(graph, backend, { history: true });
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await expect(store.clear()).resolves.toBeUndefined();
    await expect(
      store.allocationOwner().then((owner) => owner.origin),
    ).resolves.toEqual(expect.any(String));
  });
});

function scriptedLineage(): LineageMembers {
  return {
    revision: () => Promise.resolve("r1" as EngineRevision),
    changesSince: () => Promise.resolve({ kind: "unbounded" as const }),
  };
}

describe("store.clear() and the anchor-origin predicate", () => {
  it("mintsOriginNamespacedAnchor agrees with the form of the token computeBaseVersion mints", async () => {
    const tracked = createStore(graph, createTestBackend(), {
      revisionTracking: true,
    });
    const lineageStore = createStore(
      graph,
      deriveBackend(createTestBackend(), { lineage: scriptedLineage() }),
    );
    const fingerprinted = createStore(graph, createTestBackend());
    for (const store of [tracked, lineageStore, fingerprinted]) {
      const token = await computeBaseVersion(store);
      const originNamespaced =
        hasRevisionAnchor(token) || contentOriginOf(token) !== undefined;
      expect(mintsOriginNamespacedAnchor(store, true)).toBe(originNamespaced);
    }
    expect(mintsOriginNamespacedAnchor(fingerprinted, true)).toBe(false);
  });

  it("clears a store whose backend declares lineage but cannot bootstrap revision origins", async () => {
    // An untracked store with lineage still uses a content fingerprint,
    // so no origin needs rotation during clear().
    const backend = projectBackendWithout(
      deriveBackend(createTestBackend(), { lineage: scriptedLineage() }),
      ["ensureRevisionOriginsTable"],
    ) as unknown as GraphBackend;
    const store = createStore(graph, backend);
    await store.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await expect(store.clear()).resolves.toBeUndefined();
    const remaining = await store.nodes.Person.find();
    expect(remaining).toHaveLength(0);
  });
});

describe("tx.clear() edge cases", () => {
  it("refuses without DDL or partial deletion when revision_origins is missing on a lazy custom backend", async () => {
    const baseBackend = createTestBackend();
    const tableNames = requireDefined(baseBackend.tableNames);
    const executeDdl = requireDefined(baseBackend.executeDdl);
    const schema = createSqlSchema(tableNames);

    // Seed a node first before simulating a lazy backend whose origins table
    // has not been provisioned yet.
    const seedStore = createStore(graph, baseBackend);
    const seeded = await seedStore.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });

    await executeDdl(dropTableSql(schema.tables.revisionOrigins));

    let ddlCalls = 0;
    const lazyBackend = deriveBackend(baseBackend, {
      async ensureRevisionOriginsTable(): Promise<void> {
        ddlCalls += 1;
        await requireDefined(baseBackend.ensureRevisionOriginsTable)();
      },
    });

    const historyStore = createStore(graph, lazyBackend, { history: true });
    const historyError = await historyStore
      .transaction(async (tx) => {
        await tx.clear();
      })
      .catch((error: unknown) => error);

    expect(historyError).toBeInstanceOf(ConfigurationError);
    expect((historyError as ConfigurationError).details).toMatchObject({
      code: "RECORDED_RELATIONS_MISSING",
      surface: "tx.clear",
    });
    // Zero DDL emitted on the open transaction, and zero rows deleted.
    expect(ddlCalls).toBe(0);
    await expect(
      seedStore.nodes.Person.getById(seeded.id),
    ).resolves.toMatchObject({ id: seeded.id });

    // Same contract for live revisionTracking (without history).
    const trackedStore = createStore(graph, lazyBackend, {
      revisionTracking: true,
    });
    const trackedError = await trackedStore
      .transaction(async (tx) => {
        await tx.clear();
      })
      .catch((error: unknown) => error);
    expect(trackedError).toBeInstanceOf(ConfigurationError);
    expect((trackedError as ConfigurationError).details).toMatchObject({
      code: "RECORDED_RELATIONS_MISSING",
      surface: "tx.clear",
    });
    expect(ddlCalls).toBe(0);
    await expect(
      seedStore.nodes.Person.getById(seeded.id),
    ).resolves.toMatchObject({ id: seeded.id });
  });

  it("supports repeated tx.clear() calls inside a single schema-managed transaction", async () => {
    const backend = createTestBackend();
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Person.create({
      email: "first@example.com",
      name: "First",
    });

    await store.transaction(async (tx) => {
      await tx.clear();
      await tx.nodes.Person.create({
        email: "middle@example.com",
        name: "Middle",
      });
      await tx.clear();
      await tx.nodes.Person.create({
        email: "final@example.com",
        name: "Final",
      });
    });

    const remaining = await store.nodes.Person.find();
    expect(remaining.map((person) => person.email)).toEqual([
      "final@example.com",
    ]);
    expect(store.introspect().schemaVersion).toBeUndefined();
  });

  it("supports tx.clear() inside adopted withTransaction and withRecordedTransaction boundaries", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    const db = drizzle(sqlite);
    const backend = createSqliteBackend(db);
    try {
      const [liveStore] = await createAdapterStoreWithSchema(graph, backend);
      await liveStore.nodes.Person.create({
        email: "old@example.com",
        name: "Old",
      });

      // Adopted live transaction: rollback preserves original row.
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const adopted = liveStore.withTransaction(db);
        await adopted.clear();
        await adopted.nodes.Person.create({
          email: "transient@example.com",
          name: "Transient",
        });
        sqlite.exec("ROLLBACK");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      const afterRollback = await liveStore.nodes.Person.find();
      expect(afterRollback.map((person) => person.email)).toEqual([
        "old@example.com",
      ]);

      // Adopted live transaction: commit applies clear + repopulate atomically.
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const adopted = liveStore.withTransaction(db);
        await adopted.clear();
        await adopted.nodes.Person.create({
          email: "fresh@example.com",
          name: "Fresh",
        });
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
      const afterCommit = await liveStore.nodes.Person.find();
      expect(afterCommit.map((person) => person.email)).toEqual([
        "fresh@example.com",
      ]);

      // Adopted recorded transaction with history: true.
      const historyGraph = defineGraph({
        id: "store_clear_adopted_history",
        nodes: graph.nodes,
        edges: graph.edges,
        ontology: [],
      });
      const [historyStore] = await createAdapterStoreWithSchema(
        historyGraph,
        backend,
        { history: true },
      );
      await historyStore.nodes.Person.create({
        email: "hist-old@example.com",
        name: "Hist Old",
      });
      const ownerBefore = await historyStore.allocationOwner();
      const originBefore = ownerBefore.origin;

      sqlite.exec("BEGIN IMMEDIATE");
      let adoptedRecorded: RecordedInstant | undefined;
      try {
        const { receipt } = await historyStore.withRecordedTransaction(
          db,
          async (tx) => {
            await tx.nodes.Person.create({
              email: "hist-wiped@example.com",
              name: "Hist Wiped",
            });
            await tx.clear();
            await tx.nodes.Person.create({
              email: "hist-new@example.com",
              name: "Hist New",
            });
          },
        );
        adoptedRecorded = receipt.recorded;
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }

      expect(adoptedRecorded).toBeDefined();
      const ownerAfter = await historyStore.allocationOwner();
      expect(ownerAfter.origin).not.toBe(originBefore);
      const atInstant = historyStore.asOfRecorded(
        requireDefined(adoptedRecorded),
      );
      const recordedPeople = await atInstant
        .query()
        .from("Person", "p")
        .select((ctx) => ctx.p)
        .execute();
      expect(recordedPeople.map((person) => person.email)).toEqual([
        "hist-new@example.com",
      ]);
    } finally {
      await backend.close();
      sqlite.close();
    }
  });

  it("refuses tx.clear() on a vector graph when the transaction backend lacks catalog probes, without deleting rows", async () => {
    const vectorDocument = defineNode("VectorDoc", {
      schema: z.object({
        title: z.string(),
        embedding: embedding(3),
      }),
    });
    const vectorGraph = defineGraph({
      id: "tx_clear_vector_capability_refusal",
      nodes: { VectorDoc: { type: vectorDocument } },
      edges: {},
    });

    const baseBackend = createTestBackend();
    const [seedStore] = await createStoreWithSchema(vectorGraph, baseBackend);
    const seeded = await seedStore.nodes.VectorDoc.create({
      title: "Keep Me",
      embedding: [1, 0, 0],
    });

    const noCatalogBackend = deriveBackend(
      projectBackendWithout(baseBackend, ["catalog"]),
      {
        transaction: (fn, options) =>
          baseBackend.transaction(
            (tx) => fn(projectBackendWithout(tx, ["catalog"])),
            options,
          ),
      },
    );
    const limitedStore = createStore(vectorGraph, noCatalogBackend);

    const refusal = await limitedStore
      .transaction(async (tx) => {
        await tx.clear();
      })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(UnsupportedBackendCapabilityError);
    expect(
      (refusal as UnsupportedBackendCapabilityError).details,
    ).toMatchObject({ capability: "catalog" });
    await expect(
      seedStore.nodes.VectorDoc.getById(seeded.id),
    ).resolves.toMatchObject({ id: seeded.id, title: "Keep Me" });
  });

  it("reconciles clear state after a tx.sql native savepoint rollback so schema fencing and metadata stay active", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    const db = drizzle(sqlite);
    const backend = createSqliteBackend(db);
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const schemaVersionBefore = requireDefined(
        store.introspect().schemaVersion,
      );
      const alice = await store.nodes.Person.create({
        email: "alice@example.com",
        name: "Alice",
      });

      // Case 1: Roll back a native savepoint containing tx.clear(), then write
      // and commit. Original rows, schema row, schema fence, and Store metadata
      // must all survive intact.
      const bob = await store.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error("expected SQLite adapter transaction to expose sql");
        }
        tx.sql.run(drizzleSql.raw("SAVEPOINT before_clear"));
        await tx.clear();
        tx.sql.run(drizzleSql.raw("ROLLBACK TO SAVEPOINT before_clear"));
        tx.sql.run(drizzleSql.raw("RELEASE SAVEPOINT before_clear"));
        return tx.nodes.Person.create({
          email: "bob@example.com",
          name: "Bob",
        });
      });

      expect(store.introspect().schemaVersion).toBe(schemaVersionBefore);
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: schemaVersionBefore,
      });
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id, name: "Alice" },
      );
      await expect(store.nodes.Person.getById(bob.id)).resolves.toMatchObject({
        id: bob.id,
        name: "Bob",
      });

      // Case 2: Roll back a native savepoint containing tx.clear() with NO
      // subsequent write before commit — Store metadata must still NOT reset.
      await store.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error("expected SQLite adapter transaction to expose sql");
        }
        tx.sql.run(drizzleSql.raw("SAVEPOINT before_noop_clear"));
        await tx.clear();
        tx.sql.run(drizzleSql.raw("ROLLBACK TO SAVEPOINT before_noop_clear"));
        tx.sql.run(drizzleSql.raw("RELEASE SAVEPOINT before_noop_clear"));
      });
      expect(store.introspect().schemaVersion).toBe(schemaVersionBefore);
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: schemaVersionBefore,
      });

      // Case 3: Prove the schema fence ACTUALLY runs on subsequent writes after
      // a native savepoint rollback — if activeClearState.cleared stayed true,
      // the write would bypass the fence and succeed against a bumped version.
      const schema = createSqlSchema(requireDefined(backend.tableNames));
      const staleWriteError = await store
        .transaction(async (tx) => {
          if (tx.sqlAvailability !== "available") {
            throw new Error(
              "expected SQLite adapter transaction to expose sql",
            );
          }
          tx.sql.run(drizzleSql.raw("SAVEPOINT before_stale_clear"));
          await tx.clear();
          tx.sql.run(
            drizzleSql.raw("ROLLBACK TO SAVEPOINT before_stale_clear"),
          );
          tx.sql.run(drizzleSql.raw("RELEASE SAVEPOINT before_stale_clear"));
          // Simulate a higher active schema version now visible on the session.
          tx.sql.run(
            drizzleSql.raw(
              `UPDATE "${schema.tables.schemaVersions}" SET version = ${schemaVersionBefore + 1} WHERE graph_id = '${graph.id}' AND is_active = 1`,
            ),
          );
          await tx.nodes.Person.create({
            email: "stale@example.com",
            name: "Stale",
          });
        })
        .catch((error: unknown) => error);

      expect(staleWriteError).toBeInstanceOf(StaleVersionError);
      expect(store.introspect().schemaVersion).toBe(schemaVersionBefore);
      expect(await store.nodes.Person.count()).toBe(2);
    } finally {
      await backend.close();
      sqlite.close();
    }
  });

  it("refuses caught tx.clear() without deleting rows when revision_origins is missing on a catalog-less custom SQLite history backend", async () => {
    const baseBackend = createTestBackend();
    const tableNames = requireDefined(baseBackend.tableNames);
    const executeDdl = requireDefined(baseBackend.executeDdl);
    const schema = createSqlSchema(tableNames);

    const seedStore = createStore(graph, baseBackend);
    const alice = await seedStore.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const bob = await seedStore.nodes.Person.create({
      email: "bob@example.com",
      name: "Bob",
    });
    const edge = await seedStore.edges.knows.create(alice, bob, {
      since: "2024",
    });

    await executeDdl(dropTableSql(schema.tables.revisionOrigins));

    const cataloglessBackend = deriveBackend(
      projectBackendWithout(baseBackend, ["catalog"]),
      {
        transaction: (fn, options) =>
          baseBackend.transaction(
            (tx) => fn(projectBackendWithout(tx, ["catalog"])),
            options,
          ),
      },
    );

    const historyStore = createStore(graph, cataloglessBackend, {
      history: true,
    });
    let caught: unknown;
    // Deliberately catch tx.clear() so the outer SQLite transaction commits.
    await historyStore.transaction(async (tx) => {
      try {
        await tx.clear();
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(ConfigurationError);
    expect((caught as ConfigurationError).details).toMatchObject({
      code: "RECORDED_RELATIONS_MISSING",
      surface: "tx.clear",
    });
    await expect(
      seedStore.nodes.Person.getById(alice.id),
    ).resolves.toMatchObject({ id: alice.id, name: "Alice" });
    await expect(seedStore.nodes.Person.getById(bob.id)).resolves.toMatchObject(
      { id: bob.id, name: "Bob" },
    );
    await expect(seedStore.edges.knows.getById(edge.id)).resolves.toMatchObject(
      { id: edge.id, since: "2024" },
    );
  });

  it("refuses caught tx.clear() on a vector graph without deleting rows when the transaction handle lacks executeStatement", async () => {
    const vectorDocument = defineNode("VectorDoc", {
      schema: z.object({
        title: z.string(),
        embedding: embedding(3),
      }),
    });
    const vectorGraph = defineGraph({
      id: "tx_clear_vector_tx_missing_exec_stmt",
      nodes: { VectorDoc: { type: vectorDocument } },
      edges: {},
    });

    const baseBackend = createTestBackend();
    const [seedStore] = await createStoreWithSchema(vectorGraph, baseBackend);
    const seeded = await seedStore.nodes.VectorDoc.create({
      title: "Keep Vector",
      embedding: [1, 0, 0],
    });

    // Root backend retains executeStatement + catalog, while the transaction
    // handle omits executeStatement.
    const txWithoutExecuteStatement = deriveBackend(baseBackend, {
      transaction: (fn, options) =>
        baseBackend.transaction(
          (tx) => fn(projectBackendWithout(tx, ["executeStatement"])),
          options,
        ),
    });
    const limitedStore = createStore(vectorGraph, txWithoutExecuteStatement);

    let caught: unknown;
    await limitedStore.transaction(async (tx) => {
      try {
        await tx.clear();
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(UnsupportedBackendCapabilityError);
    expect((caught as UnsupportedBackendCapabilityError).details).toMatchObject(
      { capability: "executeStatement" },
    );
    await expect(
      seedStore.nodes.VectorDoc.getById(seeded.id),
    ).resolves.toMatchObject({ id: seeded.id, title: "Keep Vector" });
  });

  it("refuses caught tx.clear() on a plain graph before calling clearGraph when the transaction handle lacks executeStatement", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    const db = drizzle(sqlite);
    const baseBackend = createSqliteBackend(db);
    try {
      const [seedStore] = await createStoreWithSchema(graph, baseBackend);
      const versionBefore = requireDefined(
        seedStore.introspect().schemaVersion,
      );
      const alice = await seedStore.nodes.Person.create({
        email: "alice@example.com",
        name: "Alice",
      });
      const bob = await seedStore.nodes.Person.create({
        email: "bob@example.com",
        name: "Bob",
      });
      const edge = await seedStore.edges.knows.create(alice, bob, {
        since: "2024",
      });
      const schema = createSqlSchema(requireDefined(baseBackend.tableNames));

      let clearCalls = 0;
      const failHalfwayClear = (graphId: string): Promise<void> => {
        clearCalls += 1;
        // Simulate a multi-step custom clear that deletes nodes then fails
        // before deleting edges or schema versions.
        sqlite
          .prepare(`DELETE FROM "${schema.tables.nodes}" WHERE graph_id = ?`)
          .run(graphId);
        return Promise.reject(
          new Error("injected mid-clear failure after deleting nodes"),
        );
      };

      const customBackend = deriveBackend(baseBackend, {
        transaction: (fn, options) =>
          baseBackend.transaction(
            (tx) =>
              fn(
                deriveBackend(projectBackendWithout(tx, ["executeStatement"]), {
                  clearGraph: failHalfwayClear,
                  clearGraphPreservingContributionMaterializations:
                    failHalfwayClear,
                }),
              ),
            options,
          ),
      });

      const [customStore] = await createStoreWithSchema(graph, customBackend);
      let caught: unknown;
      await customStore.transaction(async (tx) => {
        try {
          await tx.clear();
        } catch (error) {
          caught = error;
        }
      });

      expect(caught).toBeInstanceOf(UnsupportedBackendCapabilityError);
      expect(
        (caught as UnsupportedBackendCapabilityError).details,
      ).toMatchObject({ capability: "executeStatement" });
      expect(clearCalls).toBe(0);
      expect(await baseBackend.getActiveSchema(graph.id)).toMatchObject({
        version: versionBefore,
      });
      await expect(
        seedStore.nodes.Person.getById(alice.id),
      ).resolves.toMatchObject({ id: alice.id, name: "Alice" });
      await expect(
        seedStore.nodes.Person.getById(bob.id),
      ).resolves.toMatchObject({ id: bob.id, name: "Bob" });
      await expect(
        seedStore.edges.knows.getById(edge.id),
      ).resolves.toMatchObject({ id: edge.id, since: "2024" });
    } finally {
      await baseBackend.close();
      sqlite.close();
    }
  });

  it("rolls back clearGraph via savepoint when a later step in tx.clear() fails and the callback catches it", async () => {
    const baseBackend = createTestBackend();
    const [seedStore] = await createStoreWithSchema(graph, baseBackend);
    const alice = await seedStore.nodes.Person.create({
      email: "alice@example.com",
      name: "Alice",
    });
    const bob = await seedStore.nodes.Person.create({
      email: "bob@example.com",
      name: "Bob",
    });
    const edge = await seedStore.edges.knows.create(alice, bob, {
      since: "2024",
    });
    const schema = createSqlSchema(requireDefined(baseBackend.tableNames));

    const failingAfterClearBackend = deriveBackend(baseBackend, {
      transaction: (fn, options) =>
        baseBackend.transaction((tx) => {
          const baseExecuteStatement = requireDefined(tx.executeStatement);
          return fn(
            deriveBackend(tx, {
              executeStatement(query: CompiledStatementSql): Promise<void> {
                const sqlText = renderSql(query, "sqlite").sql;
                if (sqlText.includes(schema.tables.revisionOrigins)) {
                  return Promise.reject(
                    new Error("injected failure after clearGraphData"),
                  );
                }
                return baseExecuteStatement(query);
              },
            }),
          );
        }, options),
    });

    const [historyStore] = await createStoreWithSchema(
      graph,
      failingAfterClearBackend,
      { history: true },
    );
    const versionBefore = requireDefined(
      historyStore.introspect().schemaVersion,
    );

    let caught: unknown;
    // Catch the failure inside the transaction and allow the outer tx to commit.
    await historyStore.transaction(async (tx) => {
      try {
        await tx.clear();
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "injected failure after clearGraphData",
    );
    // Savepoint rolled back clearGraphData cleanly: rows and schema survive.
    expect(historyStore.introspect().schemaVersion).toBe(versionBefore);
    expect(await baseBackend.getActiveSchema(graph.id)).toMatchObject({
      version: versionBefore,
    });
    await expect(
      seedStore.nodes.Person.getById(alice.id),
    ).resolves.toMatchObject({ id: alice.id, name: "Alice" });
    await expect(seedStore.nodes.Person.getById(bob.id)).resolves.toMatchObject(
      { id: bob.id, name: "Bob" },
    );
    await expect(seedStore.edges.knows.getById(edge.id)).resolves.toMatchObject(
      { id: edge.id, since: "2024" },
    );
  });

  it("refuses tx.clear() inside withEvolvedTransaction() on both migrating and no-op evolution paths", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    const db = drizzle(sqlite);
    const backend = createSqliteBackend(db);
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create({
        email: "alice@example.com",
        name: "Alice",
      });

      // Migrating evolution path (v1 -> v2).
      const petExtension = defineGraphExtension({
        nodes: { Pet: { properties: { name: { type: "string" } } } },
      });
      const migratingPlan = await store.planEvolution(petExtension);
      expect(migratingPlan.status).toBe("change");

      let caughtMigratingDirect: unknown;
      let caughtMigratingScoped: unknown;
      sqlite.exec("BEGIN IMMEDIATE");
      let migratingOutcome;
      try {
        migratingOutcome = await store.withEvolvedTransaction(
          db,
          migratingPlan,
          async (tx) => {
            try {
              await tx.clear();
            } catch (error) {
              caughtMigratingDirect = error;
            }
            await tx.measure(async (scoped) => {
              try {
                await scoped.clear();
              } catch (error) {
                caughtMigratingScoped = error;
              }
            });
          },
        );
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }

      expect(caughtMigratingDirect).toBeInstanceOf(ConfigurationError);
      expect(
        (caughtMigratingDirect as ConfigurationError).details,
      ).toMatchObject({
        code: "EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED",
        graphId: graph.id,
      });
      expect(caughtMigratingScoped).toBeInstanceOf(ConfigurationError);
      expect(
        (caughtMigratingScoped as ConfigurationError).details,
      ).toMatchObject({
        code: "EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED",
        graphId: graph.id,
      });
      // Evolved schema version and pre-existing rows both survive and agree
      // with the receipt.
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: migratingOutcome.receipt.schema.version,
      });
      await expect(store.nodes.Person.getById(alice.id)).resolves.toMatchObject(
        { id: alice.id, name: "Alice" },
      );

      // No-op evolution path (v2 -> v2).
      const evolvedStore = await store.refreshSchema({
        minVersion: migratingOutcome.receipt.schema.version,
      });
      const noopPlan = await evolvedStore.planEvolution(petExtension);
      expect(noopPlan.status).toBe("noop");

      let caughtNoop: unknown;
      sqlite.exec("BEGIN IMMEDIATE");
      let noopOutcome;
      try {
        noopOutcome = await evolvedStore.withEvolvedTransaction(
          db,
          noopPlan,
          async (tx) => {
            try {
              await tx.clear();
            } catch (error) {
              caughtNoop = error;
            }
          },
        );
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }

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
    } finally {
      await backend.close();
      sqlite.close();
    }
  });
});

const UNSUPPORTED_ROW_UPGRADE_PRIMITIVE = /\bNOWAIT\b|\block_timeout\b/i;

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
        fenceSql: undefined,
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

      // Standalone adopted unversioned write (no clear) also uses the portable
      // fence upsert without emitting NOWAIT or lock_timeout.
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
      const afterWriteOnly = await unversionedStore.nodes.Person.find();
      expect(afterWriteOnly.map((person) => person.name).toSorted()).toEqual([
        "Adopted Post",
        "Adopted Write Only",
      ]);
    } finally {
      await client.close();
    }
  });

  it("refuses write-then-tx.clear() upgrades on a derived wait-mode row profile before issuing NOWAIT or lock_timeout while allowing fresh acquire clears", async () => {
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
        fenceSql: undefined,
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

      // Adopted unversioned write (mode: "upgrade") refuses upfront with
      // ROW_FENCE_UPGRADE_UNSUPPORTED without issuing NOWAIT or lock_timeout.
      capturedSql.length = 0;
      let caughtAdoptedWrite: unknown;
      await db.transaction(async (nativeTx) => {
        const adopted = store.withTransaction(nativeTx);
        try {
          await adopted.nodes.Person.create({
            email: "adopted-refused@example.com",
            name: "Adopted Refused",
          });
        } catch (error) {
          caughtAdoptedWrite = error;
        }
      });
      expect(caughtAdoptedWrite).toBeInstanceOf(
        UnsupportedBackendCapabilityError,
      );
      expect(
        (caughtAdoptedWrite as UnsupportedBackendCapabilityError).details,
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

      // Exposing tx.sql before an unversioned write inside store.transaction()
      // also selects upgrade mode and refuses upfront without NOWAIT/lock_timeout.
      capturedSql.length = 0;
      let caughtRawSqlWrite: unknown;
      await store.transaction(async (tx) => {
        if (tx.sqlAvailability !== "available") {
          throw new Error("expected adapter tx.sql");
        }
        void tx.sql;
        try {
          await tx.nodes.Person.create({
            email: "raw-sql-refused@example.com",
            name: "Raw SQL Refused",
          });
        } catch (error) {
          caughtRawSqlWrite = error;
        }
      });
      expect(caughtRawSqlWrite).toBeInstanceOf(
        UnsupportedBackendCapabilityError,
      );
      expect(
        (caughtRawSqlWrite as UnsupportedBackendCapabilityError).details,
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
});
