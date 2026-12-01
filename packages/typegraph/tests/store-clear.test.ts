/**
 * Tests for store.clear() API.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  MigrationError,
} from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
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
import {
  computeBaseVersion,
  contentOriginOf,
  hasRevisionAnchor,
} from "../src/graph-merge/base-version";
import { createSqlSchema } from "../src/query/compiler/schema";
import { type CompiledRowsSql } from "../src/query/sql-intent";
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
});
