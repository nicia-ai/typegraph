/**
 * Schema-fenced insert round trips (#533).
 *
 * A qualifying write owns exactly one relevant SQL operation: its INSERT also
 * locks and validates the active schema row. Member-level counters pin the
 * portable backend contract; driver-level SQLite and PostgreSQL observations
 * below prove the engine actually receives that one fused SQL statement.
 */
import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphDef,
} from "../src";
import { graphCommandExecutionContext } from "../src/backend/command-contract";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import {
  generatePostgresDDL,
  generateSqliteDDL,
} from "../src/backend/drizzle/ddl";
import type { AnySqliteDatabase } from "../src/backend/drizzle/execution";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type {
  AdapterBackend,
  GraphBackend,
  TransactionBackend,
} from "../src/backend/types";
import { embedding } from "../src/core/embedding";
import { searchable } from "../src/core/searchable";
import { defineGraphExtension } from "../src/graph-extension";
import {
  canFuseSchemaFenceInFirstWrite,
  type EdgeAutocommitSingleStatementCandidate,
  isAutocommitSingleStatementWrite,
  type NodeAutocommitSingleStatementCandidate,
} from "../src/store/operations/autocommit-single-statement";
import type { AdapterStore } from "../src/store/store";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const durableKnows = defineEdge("durableKnows", {
  schema: z.object({ label: z.string() }),
});

function graph(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: { knows: { type: knows, from: [Person], to: [Person] } },
  });
}

function durableGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Person: { type: Person } },
    edges: {
      durableKnows: {
        type: durableKnows,
        from: [Person],
        to: [Person],
        matchIdentity: { name: "durable-label", fields: ["label"] },
      },
    },
  });
}

interface FusedCounts {
  fence: number;
  node: number;
  edge: number;
}

type RecordedSqlBackend = Readonly<{
  backend: GraphBackend;
  close: () => Promise<void>;
  reset: () => void;
  statements: readonly string[];
}>;

type NoninteractiveSqliteBackend<G extends GraphDef> = Readonly<{
  backend: GraphBackend;
  sqlite: Database.Database;
  store: AdapterStore<G, AnySqliteDatabase>;
}>;

function schemaWriteStatements(
  statements: readonly string[],
  table: "typegraph_nodes" | "typegraph_edges",
): readonly string[] {
  return statements.filter((statement) =>
    statement.toLowerCase().includes(`insert into "${table}"`),
  );
}

function expectFusedWriteExecution(
  statements: readonly string[],
  table: "typegraph_nodes" | "typegraph_edges",
): void {
  const writes = schemaWriteStatements(statements, table);
  expect(writes).toHaveLength(1);
  expect(writes[0]?.toLowerCase()).toContain("typegraph_schema_versions");
  expect(
    statements.filter((statement) =>
      statement.toLowerCase().includes("typegraph_schema_versions"),
    ),
  ).toHaveLength(1);
}

/** A root-autocommit fast path must emit only its fused INSERT. */
function expectOneAutocommitWriteCommand(statements: readonly string[]): void {
  expect(statements).toHaveLength(1);
  expect(statements[0]?.toLowerCase()).toContain("insert into");
  expect(statements[0]?.toLowerCase()).not.toContain("begin");
  expect(statements[0]?.toLowerCase()).not.toContain("commit");
}

async function createRecordedPgliteBackend(): Promise<RecordedSqlBackend> {
  const client = await PGlite.create();
  await client.exec(generatePostgresDDL().join("\n\n"));
  const statements: string[] = [];
  const query = client.query.bind(client);
  const querySpy = vi.spyOn(client, "query").mockImplementation((...args) => {
    statements.push(args[0]);
    return query(...args);
  });
  const backend = createPostgresBackend(drizzlePglite(client), {
    vector: false,
  });

  return {
    backend,
    async close(): Promise<void> {
      querySpy.mockRestore();
      await client.close();
    },
    reset: () => {
      statements.splice(0);
    },
    statements,
  };
}

async function createNoninteractiveSqliteBackend<G extends GraphDef>(
  graphDefinition: G,
): Promise<NoninteractiveSqliteBackend<G>> {
  const sqlite = new Database(":memory:");
  sqlite.exec(generateSqliteDDL().join("\n\n"));
  const db = drizzleSqlite(sqlite);
  const transactionalBackend = createSqliteBackend(db, {
    executionProfile: { isSync: true },
  });
  const [transactionalStore] = await createAdapterStoreWithSchema(
    graphDefinition,
    transactionalBackend,
  );
  const backend = createSqliteBackend(db, {
    executionProfile: { transactionMode: "none", isSync: true },
  });
  const store = createAdapterStore(graphDefinition, backend, {
    reconciled: transactionalStore.reconciledSchema,
  });
  return { backend, sqlite, store };
}

function countFusedStatements(backend: GraphBackend): {
  backend: GraphBackend;
  counts: FusedCounts;
} {
  const counts: FusedCounts = { edge: 0, fence: 0, node: 0 };

  function wrap(target: TransactionBackend): TransactionBackend {
    return deriveBackend(target, {
      async lockSchemaVersionForWrite(params) {
        counts.fence += 1;
        await requireDefined(target.lockSchemaVersionForWrite)(params);
      },
      async insertNodeWithSchemaFence(params, fence) {
        counts.node += 1;
        return requireDefined(target.insertNodeWithSchemaFence)(params, fence);
      },
      async insertNodeIfAbsentWithSchemaFence(params, fence) {
        counts.node += 1;
        return requireDefined(target.insertNodeIfAbsentWithSchemaFence)(
          params,
          fence,
        );
      },
      async insertNode(params) {
        counts.node += 1;
        return target.insertNode(params);
      },
      async insertNodeIfAbsent(params) {
        counts.node += 1;
        return requireDefined(target.insertNodeIfAbsent)(params);
      },
      commands: {
        session: target.commands.session,
        async execute(plan) {
          counts.edge += 1;
          return target.commands.execute(
            plan,
            graphCommandExecutionContext("transaction"),
          );
        },
      },
    });
  }

  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(wrap(tx)), options),
    }),
    counts,
  };
}

function countAdoptedFallbackStatements<TNative>(
  backend: AdapterBackend<TNative>,
): { backend: AdapterBackend<TNative>; counts: FusedCounts } {
  const counts: FusedCounts = { edge: 0, fence: 0, node: 0 };

  function wrap(target: TransactionBackend): TransactionBackend {
    return deriveBackend(target, {
      async lockSchemaVersionForWrite(params) {
        counts.fence += 1;
        await requireDefined(target.lockSchemaVersionForWrite)(params);
      },
      async insertNode(params) {
        counts.node += 1;
        return target.insertNode(params);
      },
    });
  }

  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(wrap(tx)), options),
      adoptTransaction: (externalTransaction) =>
        wrap(backend.adoptTransaction(externalTransaction)),
    }),
    counts,
  };
}

function countUnmarkedTransactionFallback(backend: GraphBackend): {
  backend: GraphBackend;
  counts: FusedCounts;
} {
  const counts: FusedCounts = { edge: 0, fence: 0, node: 0 };

  function wrap(target: TransactionBackend): TransactionBackend {
    // A caller-owned proxy has distinct object identity, so it deliberately
    // lacks the factory's out-of-band origin evidence while preserving the
    // underlying transaction resource. The Store must retain its ordinary
    // verified write path for this custom wrapper.
    const unmarkedTarget: TransactionBackend = new Proxy(target, {});
    return deriveBackend(unmarkedTarget, {
      async lockSchemaVersionForWrite(params) {
        counts.fence += 1;
        await requireDefined(unmarkedTarget.lockSchemaVersionForWrite)(params);
      },
      async insertNode(params) {
        counts.node += 1;
        return unmarkedTarget.insertNode(params);
      },
      async insertEdge(params) {
        counts.edge += 1;
        return unmarkedTarget.insertEdge(params);
      },
    });
  }

  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((target) => fn(wrap(target)), options),
    }),
    counts,
  };
}

async function assertFusedInsertBudget(
  backend: GraphBackend,
  graphId: string,
): Promise<void> {
  const observed = countFusedStatements(backend);
  const [store] = await createStoreWithSchema(graph(graphId), observed.backend);

  await store.nodes.Person.create({ name: "Alice" });
  expect(observed.counts).toEqual({ edge: 0, fence: 0, node: 1 });

  observed.counts.edge = 0;
  observed.counts.fence = 0;
  observed.counts.node = 0;
  await store.nodes.Person.create({ name: "Supplied" }, { id: "supplied" });
  expect(observed.counts).toEqual({ edge: 0, fence: 0, node: 1 });

  const alice = await store.nodes.Person.create({ name: "Alice" });
  const bob = await store.nodes.Person.create({ name: "Bob" });
  observed.counts.edge = 0;
  observed.counts.fence = 0;
  observed.counts.node = 0;

  await store.edges.knows.create(alice, bob, {});
  expect(observed.counts).toEqual({ edge: 1, fence: 0, node: 0 });
}

async function statementCountForGeneratedNodeCreate(
  backend: GraphBackend,
  graphId: string,
  useFusedInsert: boolean,
): Promise<number> {
  // The command port is required. The schema-fenced insert members remain
  // optional, so omit only those members to force the ordinary fence-plus-row
  // fallback while retaining the current backend contract.
  const target =
    useFusedInsert ? backend : (
      projectBackendWithout(backend, [
        "insertNodeIfAbsentWithSchemaFence",
        "insertNodeWithSchemaFence",
      ])
    );
  const observed = countFusedStatements(target);
  const [store] = await createStoreWithSchema(graph(graphId), observed.backend);
  await store.nodes.Person.create({ name: "Alice" });
  return observed.counts.fence + observed.counts.node + observed.counts.edge;
}

async function assertUnmarkedTransactionFallback(
  backend: GraphBackend,
  graphId: string,
): Promise<void> {
  const observed = countUnmarkedTransactionFallback(backend);
  const [store] = await createStoreWithSchema(graph(graphId), observed.backend);

  const alice = await store.nodes.Person.create({ name: "Alice" });
  expect(observed.counts).toEqual({ edge: 0, fence: 1, node: 1 });

  const bob = await store.nodes.Person.create({ name: "Bob" });
  observed.counts.edge = 0;
  observed.counts.fence = 0;
  observed.counts.node = 0;
  await store.edges.knows.create(alice, bob, {});
  // An unmarked transaction cannot use the planned executor. The ordinary
  // endpoint probes and insert remain portable, but no fused-plan member is
  // reached.
  expect(observed.counts).toEqual({ edge: 0, fence: 1, node: 0 });
}

async function assertZeroRowContinuation(
  backend: GraphBackend,
  graphId: string,
): Promise<void> {
  const [store] = await createStoreWithSchema(graph(graphId), backend);
  const source = await store.nodes.Person.create(
    { name: "Source" },
    { id: "source" },
  );
  await store.nodes.Person.create({ name: "Original" }, { id: "duplicate" });

  await expect(
    store.nodes.Person.create({ name: "Duplicate" }, { id: "duplicate" }),
  ).rejects.toMatchObject({
    details: { entityType: "node", id: "duplicate", operation: "create" },
  });

  await expect(
    store.edges.knows.create(source, { kind: "Person", id: "missing" }, {}),
  ).rejects.toMatchObject({
    details: { endpoint: "to", nodeId: "missing" },
  });

  const ended = await store.nodes.Person.create(
    { name: "Ended" },
    { id: "ended" },
  );
  await store.nodes.Person.delete(ended.id);
  await expect(
    store.edges.knows.create(source, ended, {}),
  ).rejects.toMatchObject({ details: { endpoint: "to", nodeId: "ended" } });
}

function uniqueBy(field: "name" | "code") {
  return {
    name: `by_${field}`,
    fields: [field],
    scope: "kind",
    collation: "binary",
  } as const;
}

describe("schema-fenced insert budget", () => {
  it("executes eligible node and many-edge creates on a bundled noninteractive SQLite root", async () => {
    const graphDefinition = graph("schema_fused_sqlite_none");
    const { sqlite, store } =
      await createNoninteractiveSqliteBackend(graphDefinition);
    const statements: string[] = [];
    const prepare = sqlite.prepare.bind(sqlite);
    const prepareSpy = vi
      .spyOn(sqlite, "prepare")
      .mockImplementation((query) => {
        statements.push(query);
        return prepare(query);
      });
    try {
      const alice = await store.nodes.Person.create({ name: "Alice" });
      expectFusedWriteExecution(statements, "typegraph_nodes");
      expectOneAutocommitWriteCommand(statements);

      const bob = await store.nodes.Person.create({ name: "Bob" });
      statements.splice(0);
      await store.edges.knows.create(alice, bob, {});
      expectFusedWriteExecution(statements, "typegraph_edges");
      expectOneAutocommitWriteCommand(statements);
    } finally {
      prepareSpy.mockRestore();
      sqlite.close();
    }
  });

  it("reports a missing endpoint from a rejected noninteractive fused edge", async () => {
    const graphDefinition = graph("schema_fused_sqlite_none_missing_endpoint");
    const { sqlite, store } =
      await createNoninteractiveSqliteBackend(graphDefinition);
    try {
      const source = await store.nodes.Person.create({ name: "Source" });
      await expect(
        store.edges.knows.create(source, { kind: "Person", id: "missing" }, {}),
      ).rejects.toMatchObject({
        details: { endpoint: "to", nodeId: "missing" },
      });
    } finally {
      sqlite.close();
    }
  });

  it("reports a generated node insert anomaly from a rejected noninteractive fused insert", async () => {
    const graphDefinition = graph("schema_fused_sqlite_none_rejected_node");
    const { backend, sqlite, store } =
      await createNoninteractiveSqliteBackend(graphDefinition);
    try {
      const insert = vi
        .spyOn(backend, "insertNodeWithSchemaFence")
        .mockResolvedValue(undefined);

      const creation = store.nodes.Person.create({ name: "Rejected" });
      await expect(creation).rejects.toThrow(
        "Fresh node insert returned no row",
      );
      await expect(creation).rejects.toMatchObject({
        details: { entity: "node", operation: "insert" },
      });
      expect(await store.nodes.Person.find()).toEqual([]);
      expect(insert).toHaveBeenCalledTimes(1);
      insert.mockRestore();
    } finally {
      sqlite.close();
    }
  });

  it("fails closed after a forced rejected edge command and writes no row", async () => {
    const graphDefinition = graph("schema_fused_sqlite_none_rejected_command");
    const { backend, sqlite, store } =
      await createNoninteractiveSqliteBackend(graphDefinition);
    try {
      const source = await store.nodes.Person.create({ name: "Source" });
      const target = await store.nodes.Person.create({ name: "Target" });
      const execute = vi.spyOn(backend.commands, "execute").mockResolvedValue({
        outcome: "rejected",
        entity: "edge",
        reason: "unknown",
      });

      await expect(
        store.edges.knows.create(source, target, {}),
      ).rejects.toMatchObject({
        details: {
          code: "SCHEMA_WRITE_FENCE_UNSUPPORTED",
          graphId: "schema_fused_sqlite_none_rejected_command",
        },
      });
      expect(await store.edges.knows.find()).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
      execute.mockRestore();
    } finally {
      sqlite.close();
    }
  });

  it("executes one schema-fenced SQLite INSERT for successful nodes and many edges", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const statements: string[] = [];
    // The public local-factory result widens Drizzle's return type and omits
    // its documented `$client`; recover that driver-only test seam here.
    const sqlite = (db as typeof db & { $client: Database.Database }).$client;
    const prepare = sqlite.prepare.bind(sqlite);
    const prepareSpy = vi
      .spyOn(sqlite, "prepare")
      .mockImplementation((query) => {
        statements.push(query);
        return prepare(query);
      });
    try {
      const [store] = await createStoreWithSchema(
        graph("schema_fused_sqlite_driver"),
        backend,
      );

      statements.splice(0);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      expectFusedWriteExecution(statements, "typegraph_nodes");
      expectOneAutocommitWriteCommand(statements);

      const bob = await store.nodes.Person.create({ name: "Bob" });
      statements.splice(0);
      await store.edges.knows.create(alice, bob, {});
      expectFusedWriteExecution(statements, "typegraph_edges");
      expectOneAutocommitWriteCommand(statements);
    } finally {
      prepareSpy.mockRestore();
      await backend.close();
    }
  });

  it("executes one schema-fenced PostgreSQL INSERT for successful nodes and many edges", async () => {
    const recorded = await createRecordedPgliteBackend();
    try {
      const [store] = await createStoreWithSchema(
        graph("schema_fused_postgres_driver"),
        recorded.backend,
      );

      recorded.reset();
      const alice = await store.nodes.Person.create({ name: "Alice" });
      expectFusedWriteExecution(recorded.statements, "typegraph_nodes");
      expectOneAutocommitWriteCommand(recorded.statements);

      const bob = await store.nodes.Person.create({ name: "Bob" });
      recorded.reset();
      await store.edges.knows.create(alice, bob, {});
      expectFusedWriteExecution(recorded.statements, "typegraph_edges");
      expectOneAutocommitWriteCommand(recorded.statements);
    } finally {
      await recorded.close();
    }
  });

  it("SQLite folds the successful node and many-edge schema fence into one statement", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await assertFusedInsertBudget(backend, "schema_fused_sqlite");
    } finally {
      await backend.close();
    }
  });

  it("PostgreSQL folds the successful node and many-edge schema fence into one statement", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await assertFusedInsertBudget(backend, "schema_fused_postgres");
    } finally {
      await backend.close();
    }
  });

  it("saves exactly one statement against the portable schema-fence fallback", async () => {
    const fused = createLocalSqliteBackend();
    const fallback = createLocalSqliteBackend();
    try {
      const fusedStatements = await statementCountForGeneratedNodeCreate(
        fused.backend,
        "schema_fused_budget_enabled",
        true,
      );
      const fallbackStatements = await statementCountForGeneratedNodeCreate(
        fallback.backend,
        "schema_fused_budget_disabled",
        false,
      );
      expect(fallbackStatements).toBe(fusedStatements + 1);
    } finally {
      await fused.backend.close();
      await fallback.backend.close();
    }
  });

  it.each([
    ["root", "synchronous"],
    ["root", "queued"],
    ["transaction", "synchronous"],
    ["transaction", "queued"],
    ["transaction", "replacement"],
    ["restore", "synchronous"],
  ] as const)(
    "refuses a %s insert if %s validation introduces uniqueness after fence selection",
    async (route, timing) => {
      const { backend, db } = createLocalSqliteBackend();
      const byName = {
        name: "by_name",
        fields: ["name"],
        scope: "kind",
        collation: "binary",
      } as const;
      const unique: (typeof byName)[] = [];
      let changeConstraints: (() => void) | undefined;
      const Item = defineNode("Item", {
        schema: z.object({
          name: z.string().refine(() => {
            const change = changeConstraints;
            changeConstraints = undefined;
            if (change !== undefined) {
              if (timing === "synchronous") change();
              else queueMicrotask(change);
            }
            return true;
          }),
        }),
      });
      const nodes = { Item: { type: Item, unique } };
      try {
        const [store] = await createAdapterStoreWithSchema(
          defineGraph({ id: "late_claim", nodes, edges: {} }),
          backend,
        );
        const seed =
          route === "restore" ?
            await store.nodes.Item.create({ name: "seed" })
          : undefined;
        if (seed !== undefined) await store.nodes.Item.delete(seed.id);
        changeConstraints = () => {
          if (timing === "replacement")
            nodes.Item = { type: Item, unique: [byName] };
          else unique.push(byName);
        };
        const create =
          route === "root" ?
            store.nodes.Item.create({ name: "Alice" })
          : store.transaction((tx) =>
              tx.nodes.Item.create(
                { name: "Alice" },
                seed === undefined ? undefined : { id: seed.id },
              ),
            );
        await expect(create).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { kind: "Item", graphId: "late_claim" },
        });
        expect(
          db.all(sql`SELECT id FROM typegraph_nodes WHERE deleted_at IS NULL`),
        ).toEqual([]);
        expect(db.all(sql`SELECT node_id FROM typegraph_node_uniques`)).toEqual(
          [],
        );

        // A new call sees the constraint at admission and must own its claim.
        const item = await store.nodes.Item.create({ name: "Alice" });
        expect(db.all(sql`SELECT node_id FROM typegraph_node_uniques`)).toEqual(
          [{ node_id: item.id }],
        );
      } finally {
        await backend.close();
      }
    },
  );

  it.each([
    ["second", "synchronous"],
    ["second", "queued"],
    ["replaced", "queued"],
    ["removed", "queued"],
  ] as const)(
    "refuses a claimed insert when its constraints become %s during %s validation",
    async (change, timing) => {
      const { backend, db } = await createLocalPgliteBackend({ vector: false });
      const unique = [uniqueBy("name")];
      let changeConstraints: (() => void) | undefined;
      const Item = defineNode("Item", {
        schema: z.object({
          code: z.string(),
          name: z.string().refine(() => {
            const pending = changeConstraints;
            changeConstraints = undefined;
            if (pending !== undefined) {
              if (timing === "synchronous") pending();
              else queueMicrotask(pending);
            }
            return true;
          }),
        }),
      });
      try {
        const [store] = await createStoreWithSchema(
          defineGraph({
            id: "late_second_claim",
            nodes: { Item: { type: Item, unique } },
            edges: {},
          }),
          backend,
        );
        changeConstraints = () => {
          if (change !== "second") unique.pop();
          if (change !== "removed") unique.push(uniqueBy("code"));
        };
        await expect(
          store.nodes.Item.create({ name: "Alice", code: "a" }),
        ).rejects.toMatchObject({
          code: "CONFIGURATION_ERROR",
          details: { kind: "Item", graphId: "late_second_claim" },
        });
        const count = async (table: string): Promise<number> => {
          const { rows } = await db.execute(sql.raw(`SELECT 1 FROM ${table}`));
          return rows.length;
        };
        expect(await count("typegraph_nodes")).toBe(0);
        expect(await count("typegraph_node_uniques")).toBe(0);

        // A new call plans a claim for every constraint it now finds.
        await store.nodes.Item.create({ name: "Alice", code: "a" });
        expect(await count("typegraph_node_uniques")).toBe(unique.length);
      } finally {
        await backend.close();
      }
    },
  );

  it("checks the caller's active schema before running validation on an adopted insert", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const validate = vi.fn(() => false);
    const Item = defineNode("Item", {
      schema: z.object({ name: z.string().refine(validate) }),
    });
    try {
      const [store] = await createAdapterStoreWithSchema(
        defineGraph({
          id: "stale_adopted",
          nodes: { Item: { type: Item } },
          edges: {},
        }),
        backend,
      );
      db.run(sql`BEGIN`);
      try {
        db.run(sql`UPDATE typegraph_schema_versions SET version = 2`);
        const tx = store.withTransaction(db);
        await expect(
          tx.nodes.Item.create({ name: "Alice" }),
        ).rejects.toMatchObject({
          code: "STALE_SCHEMA_VERSION",
          details: { expected: 1, actual: 2 },
        });
        expect(validate).not.toHaveBeenCalled();
        expect(db.all(sql`SELECT id FROM typegraph_nodes`)).toEqual([]);
      } finally {
        db.run(sql`ROLLBACK`);
      }
    } finally {
      await backend.close();
    }
  });

  it("falls back to the ordinary fence inside a caller-adopted SQLite transaction", async () => {
    const { backend, db } = createLocalSqliteBackend();
    const observed = countAdoptedFallbackStatements(backend);
    try {
      const [store] = await createAdapterStoreWithSchema(
        graph("schema_fused_adopted"),
        observed.backend,
      );
      db.run(sql.raw("BEGIN IMMEDIATE"));
      try {
        const txStore = store.withTransaction(db);
        await txStore.nodes.Person.create({ name: "Alice" });
        expect(observed.counts).toEqual({ edge: 0, fence: 1, node: 1 });
        db.run(sql.raw("COMMIT"));
      } catch (error) {
        db.run(sql.raw("ROLLBACK"));
        throw error;
      }
    } finally {
      await backend.close();
    }
  });

  it("falls back to the ordinary node and matching-edge paths when a SQLite transaction wrapper is unmarked", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await assertUnmarkedTransactionFallback(
        backend,
        "schema_fused_unmarked_sqlite",
      );
    } finally {
      await backend.close();
    }
  });

  it("falls back to the ordinary node and matching-edge paths when a PostgreSQL transaction wrapper is unmarked", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await assertUnmarkedTransactionFallback(
        backend,
        "schema_fused_unmarked_postgres",
      );
    } finally {
      await backend.close();
    }
  });

  it("diagnoses a zero-row fused SQLite insert with the settled active version", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [stale] = await createStoreWithSchema(
        graph("schema_fused_stale"),
        backend,
      );
      await stale.evolve(
        defineGraphExtension({
          nodes: {
            Extra: { properties: { label: { type: "string" } } },
          },
        }),
      );

      await expect(
        stale.nodes.Person.create({ name: "late" }),
      ).rejects.toMatchObject({
        details: { actual: 2, expected: 1 },
      });
    } finally {
      await backend.close();
    }
  });

  it("diagnoses a zero-row fused PostgreSQL insert with the settled active version", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      const [stale] = await createStoreWithSchema(
        graph("schema_fused_stale_postgres"),
        backend,
      );
      await stale.evolve(
        defineGraphExtension({
          nodes: {
            Extra: { properties: { label: { type: "string" } } },
          },
        }),
      );

      await expect(
        stale.nodes.Person.create({ name: "late" }),
      ).rejects.toMatchObject({
        details: { actual: 2, expected: 1 },
      });
    } finally {
      await backend.close();
    }
  });

  it("continues a schema-current SQLite zero-row result to its duplicate and endpoint diagnostics", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await assertZeroRowContinuation(backend, "schema_fused_continue_sqlite");
    } finally {
      await backend.close();
    }
  });

  it("continues a schema-current PostgreSQL zero-row result to its duplicate and endpoint diagnostics", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await assertZeroRowContinuation(
        backend,
        "schema_fused_continue_postgres",
      );
    } finally {
      await backend.close();
    }
  });
});

describe("single-statement autocommit eligibility", () => {
  it("refuses every node guard and does not trust derived backends", async () => {
    const { backend } = createLocalSqliteBackend();
    const plainSchema = z.object({ name: z.string() });
    const candidate: NodeAutocommitSingleStatementCandidate = {
      backend,
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
      identityEnabled: false,
      idGenerated: true,
      kindRegistered: true,
      uniqueConstraintCount: 0,
      uniqueClaimsAreLocal: true,
      disjointKindCount: 0,
      schema: plainSchema,
    };
    const eligible = (
      overrides: Partial<
        Omit<NodeAutocommitSingleStatementCandidate, "schemaVersion">
      > &
        Readonly<{ schemaVersion?: number | undefined }> = {},
    ) =>
      isAutocommitSingleStatementWrite({
        kind: "node",
        candidate: { ...candidate, ...overrides },
      });

    try {
      expect(eligible()).toBe(true);
      expect(eligible({ schemaVersion: undefined })).toBe(false);
      expect(eligible({ historyEnabled: true })).toBe(false);
      expect(eligible({ revisionTrackingEnabled: true })).toBe(false);
      expect(eligible({ identityEnabled: true })).toBe(false);
      expect(eligible({ idGenerated: false })).toBe(false);
      expect(eligible({ kindRegistered: false })).toBe(false);
      expect(eligible({ uniqueConstraintCount: 1 })).toBe(false);
      expect(eligible({ disjointKindCount: 1 })).toBe(false);
      expect(eligible({ schema: z.object({ name: searchable() }) })).toBe(
        false,
      );
      expect(eligible({ schema: z.object({ vector: embedding(2) }) })).toBe(
        false,
      );
      expect(eligible({ backend: deriveBackend(backend, {}) })).toBe(false);
    } finally {
      await backend.close();
    }
  });

  it("refuses every edge guard and only accepts a plain many-edge create", async () => {
    const { backend } = createLocalSqliteBackend();
    const candidate: EdgeAutocommitSingleStatementCandidate = {
      backend,
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
      kindRegistered: true,
      convergesDynamically: false,
      constrained: false,
    };
    const eligible = (
      overrides: Partial<
        Omit<EdgeAutocommitSingleStatementCandidate, "schemaVersion">
      > &
        Readonly<{ schemaVersion?: number | undefined }> = {},
    ) =>
      isAutocommitSingleStatementWrite({
        kind: "edge",
        candidate: { ...candidate, ...overrides },
      });

    try {
      expect(eligible()).toBe(true);
      expect(eligible({ schemaVersion: undefined })).toBe(false);
      expect(eligible({ historyEnabled: true })).toBe(false);
      expect(eligible({ revisionTrackingEnabled: true })).toBe(false);
      expect(eligible({ kindRegistered: false })).toBe(false);
      expect(eligible({ convergesDynamically: true })).toBe(false);
      // `constrained` folds BOTH origins `edgeWriteNeedsConstraintFence`
      // classifies — a constrained cardinality axis (source or target) and
      // `acyclic: true` — since no native single-statement program applies
      // either check; such a create must decline the fused path and
      // re-enter the portable one. Each origin's own contribution to this
      // fold is unit-tested separately (constraint-fence-capability.test.ts,
      // edge-acyclicity.test.ts).
      expect(eligible({ constrained: true })).toBe(false);
      expect(eligible({ backend: deriveBackend(backend, {}) })).toBe(false);
    } finally {
      await backend.close();
    }
  });

  it("centralizes schema-fence eligibility independently of interactive transactions", async () => {
    const { backend } = createLocalSqliteBackend();
    const plainSchema = z.object({ name: z.string() });
    const derivedNoninteractive = deriveBackend(backend, {
      capabilities: {
        ...backend.capabilities,
        execution: {
          ...backend.capabilities.execution,
          interactiveTransactions: false,
        },
      },
    });
    const nodeCandidate: NodeAutocommitSingleStatementCandidate = {
      backend,
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
      identityEnabled: false,
      idGenerated: true,
      kindRegistered: true,
      uniqueConstraintCount: 0,
      uniqueClaimsAreLocal: true,
      disjointKindCount: 0,
      schema: plainSchema,
    };
    const edgeCandidate: EdgeAutocommitSingleStatementCandidate = {
      backend,
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
      kindRegistered: true,
      convergesDynamically: false,
      constrained: false,
    };

    try {
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: nodeCandidate,
        }),
      ).toBe(true);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: { ...nodeCandidate, backend: derivedNoninteractive },
        }),
      ).toBe(false);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: { ...nodeCandidate, idGenerated: false },
        }),
      ).toBe(true);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: { ...nodeCandidate, identityEnabled: true },
        }),
      ).toBe(true);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: {
            ...nodeCandidate,
            idGenerated: false,
            identityEnabled: true,
          },
        }),
      ).toBe(false);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "edge",
          candidate: edgeCandidate,
        }),
      ).toBe(true);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "edge",
          candidate: { ...edgeCandidate, backend: derivedNoninteractive },
        }),
      ).toBe(false);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "edge",
          candidate: { ...edgeCandidate, convergesDynamically: true },
        }),
      ).toBe(false);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "edge",
          candidate: { ...edgeCandidate, constrained: true },
        }),
      ).toBe(false);
    } finally {
      await backend.close();
    }
  });

  it("keeps missing-endpoint precedence before a durable same-id conflict", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(
        durableGraph("schema_fused_durable_endpoint_precedence"),
        backend,
      );
      const source = await store.nodes.Person.create({ name: "Source" });
      const target = await store.nodes.Person.create({ name: "Target" });
      await store.edges.durableKnows.create(
        source,
        target,
        { label: "friend" },
        { id: "durable-owner" },
      );

      await expect(
        store.edges.durableKnows.create(
          source,
          { kind: "Person", id: "missing" },
          { label: "friend" },
          { id: "durable-owner" },
        ),
      ).rejects.toMatchObject({
        details: { endpoint: "to", nodeId: "missing" },
      });

      await expect(
        store.edges.durableKnows.create(
          source,
          target,
          { label: "friend" },
          { id: "durable-owner" },
        ),
      ).rejects.toMatchObject({
        code: "EDGE_MATCH_IDENTITY_CONFLICT",
      });
    } finally {
      await backend.close();
    }
  });
});
