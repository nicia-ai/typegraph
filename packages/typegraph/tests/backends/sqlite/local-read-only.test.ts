import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
  type Store,
} from "../../../src";
import { backendKeys } from "../../../src/backend/derive-backend";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../../../src/backend/member-classes";
import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import {
  createLocalSqliteStore,
  type LocalSqliteStoreOptions,
} from "../../../src/backend/sqlite/local-store";
import {
  ConfigurationError,
  MigrationError,
  UnsupportedBackendCapabilityError,
} from "../../../src/errors";
import { exportGraph, importGraph } from "../../../src/interchange";
import { STORE_WRITE_METHOD_NAMES } from "../../../src/store/read-only-store";
import { requireDefined } from "../../../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: searchable({ language: "english" }) }),
});
const Team = defineNode("Team", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number() }),
});

const graph = defineGraph({
  id: "local_read_only",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

type Graph = typeof graph;

const REFUSAL = {
  name: "UnsupportedBackendCapabilityError",
  details: {
    capability: "write transaction access",
    accessMode: "read_only",
    reason: "read_only_backend",
  },
};

let directory: string;
let databasePath: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "typegraph-read-only-"));
  databasePath = path.join(directory, "graph.db");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await chmod(directory, 0o755);
  await rm(directory, { recursive: true, force: true });
});

async function seed(
  options: LocalSqliteStoreOptions = {},
): Promise<Readonly<{ edgeId: string }>> {
  const store = (await createLocalSqliteStore(graph, {
    ...options,
    path: databasePath,
  })) as Store<Graph>;
  try {
    const [alice, bob, carol] = await store.nodes.Person.bulkCreate(
      ["alice", "bob", "carol"].map((id) => ({
        props: { name: `Person ${id}` },
        id,
      })),
    );
    const edge = await store.edges.knows.create(
      requireDefined(alice),
      requireDefined(bob),
      { weight: 1 },
    );
    await store.edges.knows.create(requireDefined(bob), requireDefined(carol), {
      weight: 2,
    });
    return { edgeId: edge.id };
  } finally {
    await store.close();
  }
}

function openReadOnly(): Promise<Store<Graph>> {
  return createLocalSqliteStore(graph, {
    path: databasePath,
    openMode: "read-only",
  });
}

/** Records every statement any better-sqlite3 connection executes. */
function spyOnStatements(): () => number {
  const probe = new Database(":memory:");
  const statement = Object.getPrototypeOf(
    probe.prepare("SELECT 1"),
  ) as Database.Statement;
  const connection = Object.getPrototypeOf(probe) as Database.Database;
  probe.close();
  const spies = [
    vi.spyOn(statement, "run"),
    vi.spyOn(statement, "get"),
    vi.spyOn(statement, "all"),
    vi.spyOn(statement, "iterate"),
    vi.spyOn(connection, "exec"),
  ];
  return () => spies.reduce((total, spy) => total + spy.mock.calls.length, 0);
}

/**
 * Store methods that are reads or hand the caller a read surface. A new Store
 * method fails the classification test until it is added here or to
 * `STORE_WRITE_METHOD_NAMES`.
 */
const STORE_READ_METHODS = [
  "algorithmsAtCoordinate",
  "allocationOwner",
  "asOf",
  "asOfRecorded",
  "assertIdentityClassesConsistentAtTarget",
  "batch",
  "batchOnce",
  "bulkFindEdgesFrom",
  "bulkFindEdgesTo",
  "bulkFindRuntimeEdgesFrom",
  "changesSince",
  "close",
  "countNeighbors",
  "describe",
  "getEdgeCollection",
  "getEdgeCollectionOrThrow",
  "getEdgePropsSchema",
  "getEdgePropsSchemaOrThrow",
  "getNodeByRef",
  "getNodeCollection",
  "getNodeCollectionOrThrow",
  "getNodePropsSchema",
  "getNodePropsSchemaOrThrow",
  "identityAssertionsAtTarget",
  "identityAssertionsTouchingAtTarget",
  "identityAtCoordinate",
  "identityTransitionRetentionAtTarget",
  "introspect",
  "lineageRevisionNow",
  "neighbors",
  "planEvolution",
  "probeContributions",
  "query",
  "readCurrentIdentityAssertions",
  "readIdentityAssertionPageAtTarget",
  "readIdentityTransitionPageAtTarget",
  "reconstructionState",
  "recordedEdgeGetById",
  "recordedEdgeGetByIds",
  "recordedEdgeScan",
  "recordedNodeGetById",
  "recordedNodeGetByIds",
  "recordedNodeScan",
  "recordedErasureFloor",
  "recordedNow",
  "recordedReadOwner",
  "refreshSchema",
  "requiresMigration",
  "resolveRecordedInstant",
  "revisionNow",
  "runtimeEdgeKind",
  "runtimeNodeKind",
  "schemaChanges",
  "sealedQuery",
  "snapshot",
  "subgraph",
  "subgraphAtCoordinate",
  "validateIdentity",
  "validateStore",
  "verifyConstraintFences",
  "verifyContributions",
  "view",
  "withBackend",
  "withCheckedReads",
] as const;
/** Methods the backend's transaction and adoption members decide. */
const STORE_TRANSACTION_METHODS = [
  "transaction",
  "transactionWithReceipt",
  "withTransaction",
] as const;
/** Internal steps that run on a transaction the backend already admitted. */
const STORE_TRANSACTION_STEPS = [
  "applyIdentityMergeAtTarget",
  "detachDeletedImportedIdentityNode",
  "foldImportedIdentityNodes",
  "identitySchemaPreflight",
  "importIdentityAssertionsAtTarget",
  "importIdentityTransitionsAtTarget",
  "lockIdentityImportTarget",
  "removeIdentityKindsInSchemaPreflight",
] as const;

async function settle(call: () => unknown): Promise<unknown> {
  try {
    await call();
    return "resolved";
  } catch (error) {
    return error;
  }
}

/** Members outside the read class that a read-only backend still serves. */
const SERVED_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "assertBaseSchemaCurrent",
  "assertRuntimeContributionsInitialized",
  "assertVectorSlotInitialized",
  "assertVectorSlotsInitialized",
  "close",
  "compileSql",
  "execute",
  "executeRaw",
  "executeTemporaryStatement",
  "identityTableDdl",
  "recordedTableDdl",
  "tableExists",
]);
/** Reads that take a write lock, and so write on SQLite. */
const LOCKING_READS: ReadonlySet<PropertyKey> = new Set([
  "lockEdges",
  "lockNodes",
]);

it("refuses every backend member that can write before it sends a statement", async () => {
  await seed();
  const { backend } = createLocalSqliteBackend({
    path: databasePath,
    openMode: "read-only",
  });
  const statementCount = spyOnStatements();
  const readMembers: ReadonlySet<PropertyKey> = new Set(
    GRAPH_BACKEND_MEMBER_CLASSES.read,
  );
  const members = backendKeys(backend).filter(
    (key) =>
      typeof backend[key] === "function" &&
      !SERVED_MEMBERS.has(key) &&
      (!readMembers.has(key) || LOCKING_READS.has(key)),
  );
  expect(members).toContain("insertNode");
  expect(members).toContain("trustedImport");
  expect(members).toContain("adoptTransaction");

  for (const member of members) {
    const call = backend[member] as unknown as (
      ...args: readonly unknown[]
    ) => unknown;
    expect(await settle(() => call(() => Promise.resolve(), {}))).toMatchObject(
      {
        ...REFUSAL,
        details: { ...REFUSAL.details, operation: `backend.${member}()` },
      },
    );
  }
  expect(
    await settle(() =>
      backend.commands.execute(
        {} as Parameters<typeof backend.commands.execute>[0],
        {} as Parameters<typeof backend.commands.execute>[1],
      ),
    ),
  ).toMatchObject(REFUSAL);
  expect(statementCount()).toBe(0);
  await backend.close();
});

describe("a read-only Store", () => {
  it("serves reads, queries, search, batches, traversals and exports", async () => {
    const { edgeId } = await seed();
    const before = await readFile(databasePath);
    const store = await openReadOnly();

    expect(await store.nodes.Person.find()).toHaveLength(3);
    expect(await store.nodes.Person.count()).toBe(3);
    expect(await store.edges.knows.getById(edgeId as never)).toMatchObject({
      weight: 1,
    });
    const names = () =>
      store
        .query()
        .from("Person", "person")
        .traverse("knows", "edge")
        .to("Person", "friend")
        .select((context) => context.friend.name);
    expect(await names().execute()).toHaveLength(2);
    const [, batched] = await store.batch(names(), names());
    expect(batched).toHaveLength(2);
    expect(
      await store.search.fulltext("Person", { query: "alice", limit: 5 }),
    ).toHaveLength(1);
    expect(
      await store.validateStore({ entity: "node", kind: "Person" }),
    ).toBeDefined();
    expect(await store.verifyConstraintFences()).toEqual([]);
    expect(await store.verifyContributions()).toBeDefined();
    expect(await store.describe()).toBeDefined();
    expect(await store.requiresMigration()).toBe(false);
    expect(await store.snapshot().nodes.Person.find()).toHaveLength(3);
    const exported = await exportGraph(store);
    expect(exported.nodes).toHaveLength(3);
    expect(
      await store.transaction((tx) => tx.nodes.Person.count(), {
        accessMode: "read_only",
      }),
    ).toBe(3);
    await store.close();
    expect(await readFile(databasePath)).toEqual(before);
  });

  it("runs graph algorithms that need temporary working tables", async () => {
    await seed();
    const store = await openReadOnly();
    const ranks = await store.algorithms.pageRank({
      edges: ["knows"],
      nodeKinds: ["Person"],
    });
    expect(ranks).toHaveLength(3);
    const components = await store.algorithms.weaklyConnectedComponents({
      edges: ["knows"],
      nodeKinds: ["Person"],
    });
    expect(components).toHaveLength(3);
    await expect(
      store.algorithms.weightedShortestPath("alice", "carol", {
        edges: ["knows"],
        weightProperty: "weight",
      }),
    ).resolves.toMatchObject({ totalWeight: 3 });
    await store.close();
  });

  it("refuses every Store write before it sends a statement", async () => {
    const { edgeId } = await seed();
    const store = await openReadOnly();
    const node = { id: "dave", props: { name: "Dave" } };
    const alice = { kind: "Person", id: "alice" } as never;
    const bob = { kind: "Person", id: "bob" } as never;
    const edge = { from: alice, to: bob, props: { weight: 3 } };
    const { Person: people } = store.nodes;
    const { knows: links } = store.edges;
    const data = await exportGraph(store);
    const writes: Readonly<Record<string, () => unknown>> = {
      create: () => people.create(node.props, { id: node.id }),
      update: () => people.update("alice" as never, { name: "A" }),
      upsertById: () => people.upsertById("alice", { name: "A" }),
      delete: () => people.delete("alice" as never),
      hardDelete: () => people.hardDelete("alice" as never),
      bulkCreate: () => people.bulkCreate([node]),
      bulkInsert: () => people.bulkInsert([node]),
      bulkUpsertById: () => people.bulkUpsertById([node]),
      bulkDelete: () => people.bulkDelete(["alice" as never]),
      edgeCreate: () => links.create(alice, bob, { weight: 3 }),
      edgeUpdate: () => links.update(edgeId as never, { weight: 3 }),
      edgeDelete: () => links.delete(edgeId as never),
      edgeHardDelete: () => links.hardDelete(edgeId as never),
      edgeBulkCreate: () => links.bulkCreate([edge]),
      edgeBulkInsert: () => links.bulkInsert([edge]),
      edgeBulkDelete: () => links.bulkDelete([edgeId as never]),
      edgeGetOrCreate: () =>
        links.getOrCreateByEndpoints(alice, bob, { weight: 3 }),
      transaction: () => store.transaction(() => Promise.resolve()),
      transactionWithReceipt: () =>
        store.transactionWithReceipt(() => Promise.resolve()),
      deleteMissing: () => people.delete("absent" as never),
      dynamicCollection: () =>
        store.getNodeCollectionOrThrow("Person").delete("absent"),
      rebuildFulltext: () => store.search.rebuildFulltext(),
      ...Object.fromEntries(
        STORE_WRITE_METHOD_NAMES.map((name) => [
          `store.${name}`,
          store[name as keyof typeof store] as unknown as () => unknown,
        ]),
      ),
      import: () =>
        importGraph(store, data, {
          onConflict: "update",
          onUnknownProperty: "error",
          validateReferences: true,
          batchSize: 10,
        }),
    };
    const statementCount = spyOnStatements();
    const statementsByWrite: Record<string, number> = {};
    const refusals: Record<string, unknown> = {};
    for (const [name, write] of Object.entries(writes)) {
      const before = statementCount();
      refusals[name] = await settle(write);
      statementsByWrite[name] = statementCount() - before;
    }
    const names = Object.keys(writes);
    expect(refusals).toMatchObject(
      Object.fromEntries(names.map((name) => [name, REFUSAL])),
    );
    expect(statementsByWrite).toEqual(
      Object.fromEntries(names.map((name) => [name, 0])),
    );
    vi.restoreAllMocks();
    await store.close();
  });

  it("reads identity and refuses identity writes before a statement", async () => {
    const identityGraph = defineGraph({
      id: "local_read_only_identity",
      nodes: { Person: { type: Person } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const writer = await createLocalSqliteStore(identityGraph, {
      path: databasePath,
    });
    const alice = await writer.nodes.Person.create({ name: "Alice" });
    const bob = await writer.nodes.Person.create({ name: "Bob" });
    await writer.identity.assertSame(alice, bob);
    await writer.close();

    const store = await createLocalSqliteStore(identityGraph, {
      path: databasePath,
      openMode: "read-only",
    });
    expect(await store.identity.areSame(alice, bob)).toBe(true);
    const statementCount = spyOnStatements();
    await expect(
      store.identity.retractSameAssertion(alice, bob),
    ).rejects.toMatchObject(REFUSAL);
    expect(statementCount()).toBe(0);
    vi.restoreAllMocks();
    await store.close();
  });

  it("classifies every Store method as a refused write or a read", async () => {
    await seed();
    const { backend } = createLocalSqliteBackend({
      path: databasePath,
      openMode: "read-only",
    });
    const methods = new Set<string>();
    let prototype = Object.getPrototypeOf(
      createAdapterStore(graph, backend),
    ) as object;
    while (prototype !== Object.prototype) {
      for (const [name, descriptor] of Object.entries(
        Object.getOwnPropertyDescriptors(prototype),
      )) {
        if (typeof descriptor.value === "function") methods.add(name);
      }
      prototype = Object.getPrototypeOf(prototype) as object;
    }
    expect([...methods].toSorted()).toEqual(
      [
        "constructor",
        ...STORE_READ_METHODS,
        ...STORE_TRANSACTION_METHODS,
        ...STORE_TRANSACTION_STEPS,
        ...STORE_WRITE_METHOD_NAMES,
      ].toSorted(),
    );
    await backend.close();
  });

  it("refuses writes inside a read-only transaction and keeps it usable", async () => {
    await seed();
    const store = await openReadOnly();
    await expect(
      store.transaction(
        async (tx) => {
          await expect(
            tx.nodes.Person.create({ name: "Dave" }),
          ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
          return tx.nodes.Person.count();
        },
        { accessMode: "read_only" },
      ),
    ).resolves.toBe(3);
    await store.close();
  });

  it("reads recorded history", async () => {
    await seed({ store: { history: true } });
    const store = await createLocalSqliteStore(graph, {
      path: databasePath,
      openMode: "read-only",
      store: { history: true },
    });
    const now = await store.recordedNow();
    expect(
      await store
        .asOfRecorded(requireDefined(now))
        .nodes.Person.getById("alice" as never),
    ).toMatchObject({ name: "Person alice" });
    await expect(
      store.nodes.Person.create({ name: "Dave" }),
    ).rejects.toMatchObject(REFUSAL);
    await store.close();
  });
});

describe("a read-only backend", () => {
  it("refuses member writes and reports engine refusals of raw SQL as the typed error", async () => {
    await seed();
    const { backend } = createLocalSqliteBackend({
      path: databasePath,
      openMode: "read-only",
    });
    await backend.transaction(
      async (tx) => {
        await expect(
          tx.hardDeleteNode({
            graphId: graph.id,
            kind: "Person",
            id: "alice",
          }),
        ).rejects.toBeInstanceOf(UnsupportedBackendCapabilityError);
        expect(await tx.getNode(graph.id, "Person", "alice")).toBeDefined();
      },
      { accessMode: "read_only" },
    );
    await expect(
      backend.transactionWithNative(
        (_tx, native) =>
          Promise.resolve(native.run(sql.raw("DELETE FROM typegraph_nodes"))),
        { accessMode: "read_only" },
      ),
    ).rejects.toMatchObject(REFUSAL);
    await expect(
      requireDefined(backend.executeRaw)(
        "DELETE FROM typegraph_nodes RETURNING id",
        [],
      ),
    ).rejects.toMatchObject({
      ...REFUSAL,
      cause: { code: "SQLITE_READONLY" },
    });
    await backend.close();
  });

  it("works with createStore and refuses createStoreWithSchema", async () => {
    await seed();
    const { backend } = createLocalSqliteBackend({
      path: databasePath,
      openMode: "read-only",
    });
    expect(await createStore(graph, backend).nodes.Person.count()).toBe(3);
    await expect(createStoreWithSchema(graph, backend)).rejects.toMatchObject(
      REFUSAL,
    );
    await backend.close();
  });
});

describe("read-only schema verification", () => {
  it("refuses an empty database without provisioning it", async () => {
    new Database(databasePath).close();
    new Database(databasePath).exec("CREATE TABLE other (id)").close();
    const before = await readFile(databasePath);
    expect(() =>
      createLocalSqliteBackend({ path: databasePath, openMode: "read-only" }),
    ).toThrow(
      expect.objectContaining({
        name: "BaseSchemaMigrationError",
        details: expect.objectContaining({ reason: "missing" }) as unknown,
      }),
    );
    await expect(openReadOnly()).rejects.toMatchObject({
      name: "BaseSchemaMigrationError",
    });
    expect(await readFile(databasePath)).toEqual(before);
  });

  it.each([
    { version: 8, reason: "stale" },
    { version: 999, reason: "newer" },
  ])("refuses a $reason base schema", async ({ version, reason }) => {
    await seed();
    const database = new Database(databasePath);
    database
      .prepare("UPDATE typegraph_base_schema_versions SET version = ?")
      .run(version);
    database.close();
    await expect(openReadOnly()).rejects.toMatchObject({
      name: "BaseSchemaMigrationError",
      details: { reason, installedVersion: version },
    });
  });

  it("refuses an uninitialized graph and a pending graph migration", async () => {
    await seed();
    const options = { path: databasePath, openMode: "read-only" } as const;
    await expect(
      createLocalSqliteStore(
        defineGraph({ id: "other", nodes: graph.nodes, edges: graph.edges }),
        options,
      ),
    ).rejects.toBeInstanceOf(ConfigurationError);
    const changed = defineGraph({
      id: graph.id,
      nodes: { Person: { type: Person }, Team: { type: Team } },
      edges: graph.edges,
    });
    await expect(
      createLocalSqliteStore(changed, options),
    ).rejects.toBeInstanceOf(MigrationError);
  });
});

describe("read-only options", () => {
  it.each([
    [{ pragmas: { journalMode: "wal" } }, "pragmas.journalMode"],
    [{ pragmas: { synchronous: "off" } }, "pragmas.synchronous"],
    [
      { pragmas: { walAutocheckpointPages: 0 } },
      "pragmas.walAutocheckpointPages",
    ],
    [
      { schemaManagement: { autoMigrate: true } },
      "schemaManagement.autoMigrate",
    ],
  ] as const)("refuses %j", async (options, name) => {
    await expect(
      createLocalSqliteStore(graph, {
        ...options,
        path: databasePath,
        openMode: "read-only",
      }),
    ).rejects.toMatchObject({
      details: { code: "LOCAL_SQLITE_READ_ONLY_OPTION", options: [name] },
    });
    expect(existsSync(databasePath)).toBe(false);
  });

  it.each([
    [{ schemaProvisioning: "transactional" }, "schemaProvisioning"],
    [{ adoptionStatementCache: "per-adoption" }, "adoptionStatementCache"],
  ] as const)("refuses the backend option %j", (options, name) => {
    expect(() =>
      createLocalSqliteBackend({
        ...options,
        path: databasePath,
        openMode: "read-only",
      }),
    ).toThrow(
      expect.objectContaining({
        details: { code: "LOCAL_SQLITE_READ_ONLY_OPTION", options: [name] },
      }),
    );
  });

  it("applies read pragmas and leaves the journal mode alone", async () => {
    await seed({ pragmas: { journalMode: "delete" } });
    const { backend, db } = createLocalSqliteBackend({
      path: databasePath,
      openMode: "read-only",
      pragmas: { busyTimeoutMs: 1234, cacheSizeKib: -4096 },
    });
    expect(db.get(sql`PRAGMA busy_timeout`)).toEqual({ timeout: 1234 });
    expect(db.get(sql`PRAGMA cache_size`)).toEqual({ cache_size: -4096 });
    expect(db.get(sql`PRAGMA journal_mode`)).toEqual({
      journal_mode: "delete",
    });
    await backend.close();
  });
});

describe("read-only WAL databases", () => {
  it("reads what a live writer commits", async () => {
    await seed();
    const writer = await createLocalSqliteStore(graph, { path: databasePath });
    const reader = await openReadOnly();
    await writer.nodes.Person.create({ name: "Dave" });
    expect(await reader.nodes.Person.count()).toBe(4);
    await writer.close();
    expect(await reader.nodes.Person.count()).toBe(4);
    await reader.close();
  });

  // Directory permissions do not bind root.
  const isPrivileged = process.getuid?.() === 0;

  it.skipIf(isPrivileged)(
    "refuses a WAL database without its sidecar files on a read-only directory",
    async () => {
      await seed();
      await chmod(directory, 0o555);
      await expect(openReadOnly()).rejects.toMatchObject({
        name: "ConfigurationError",
        details: {
          code: "LOCAL_SQLITE_READ_ONLY_UNAVAILABLE",
          path: databasePath,
        },
      });
    },
  );

  it.skipIf(isPrivileged)(
    "reads a rollback-journal database on a read-only directory",
    async () => {
      await seed({ pragmas: { journalMode: "delete" } });
      await chmod(directory, 0o555);
      const store = await openReadOnly();
      expect(await store.nodes.Person.count()).toBe(3);
      await store.close();
    },
  );
});
