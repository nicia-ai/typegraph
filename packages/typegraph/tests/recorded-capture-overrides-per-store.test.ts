/**
 * Per-Store shared recorded capture override table oracles (SQLite file and
 * PGlite): one frozen, admitted capture override table built once per Store,
 * resolving each transaction's sink and hooks from its dispatch session.
 *
 * - (a) Two concurrent recorded transactions on one Store each record exactly
 *   their own writes, plus nested savepoints, nested live multi-graph
 *   captures, and adopted transactions.
 * - (b) An engine-native-history Store's `withRecordedTransaction` isolates
 *   concurrent mutation witnesses, and a mutation witness stacked with the
 *   shared recorded capture table on one session stays isolated from a
 *   concurrent second session.
 * - (c) Admitted overrides on the shared capture table preserve no-change
 *   receipt consumption and zero-effect-mark classification, plain operation
 *   overlays bind no capture context, and an unbound session refuses loudly.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import {
  type BetterSQLite3Database,
  drizzle as drizzleSqlite,
} from "drizzle-orm/better-sqlite3";
import {
  drizzle as drizzlePglite,
  type PgliteDatabase,
} from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStore, defineGraph, defineNode } from "../src";
import type { EngineRecordedTimeMembers } from "../src/backend/capabilities/recorded-time";
import { batchPointReadVerdict } from "../src/backend/capabilities/resolve";
import { captureOverrideTarget } from "../src/backend/capture-override-context";
import { deriveBackend } from "../src/backend/derive-backend";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqlBackend } from "../src/backend/drizzle/engine";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import {
  buildSqliteEngineProfile,
  createSqliteBackend,
} from "../src/backend/drizzle/sqlite";
import {
  isAdmittedOverride,
  takeNoChangeReceipt,
} from "../src/backend/no-change-receipt";
import { createPostgresBackend } from "../src/backend/postgres";
import { tables as defaultSqliteTables } from "../src/backend/sqlite";
import { overrideTableMembers } from "../src/backend/statement-members";
import { dispatch } from "../src/backend/statements";
import type {
  AdapterBackend,
  InsertNodeParams,
  LineageMembers,
  UpdateNodeParams,
} from "../src/backend/types";
import { createSqlSchema } from "../src/query/compiler/schema";
import { sql as tgSql } from "../src/query/sql-fragment";
import {
  enterOperation,
  installSessionCaptureOverrides,
  openTransactionSession,
  operationEffectMarks,
  overlayOperation,
  sessionSurface,
} from "../src/store/operation-scope";
import {
  createMutationWitness,
  createRecordedCaptureInstall,
  createRecordedTransactionScope,
  registerRecordedIdentityMutationWitness,
} from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";
import { attachEngineNativeRecordedTime } from "./engine-native-recorded-time-fixture";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "shared_capture_overrides",
  nodes: {
    Person: {
      type: Person,
      unique: [
        {
          name: "person_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

const secondaryGraph = defineGraph({
  id: "shared_capture_overrides_secondary",
  nodes: { Person: { type: Person } },
  edges: {},
});

type SqliteAdapterBackend = ReturnType<typeof createSqliteBackend>;
type PostgresAdapterBackend = ReturnType<typeof createPostgresBackend>;
type SqliteBackendTx =
  SqliteAdapterBackend extends AdapterBackend<infer TTx> ? TTx : never;
type PostgresBackendTx =
  PostgresAdapterBackend extends AdapterBackend<infer TTx> ? TTx : never;
type PgliteNativeTx = Parameters<
  Parameters<PgliteDatabase["transaction"]>[0]
>[0];

type RecordedNodeSummary = Readonly<{
  graph_id: string;
  id: string;
  props: string;
}>;

type SqliteFileHandle = Readonly<{
  sqlite: Database.Database;
  db: BetterSQLite3Database;
  backend: SqliteAdapterBackend;
  engineNativeBackend: AdapterBackend<SqliteBackendTx>;
  readRecordedNodes: () => readonly RecordedNodeSummary[];
  close: () => Promise<void>;
}>;

type PgliteHandle = Readonly<{
  client: PGlite;
  db: PgliteDatabase;
  backend: PostgresAdapterBackend;
  engineNativeBackend: AdapterBackend<PostgresBackendTx>;
  readRecordedNodes: () => Promise<readonly RecordedNodeSummary[]>;
  close: () => Promise<void>;
}>;

type DialectEndpoint<
  TBackendTx,
  TNativeTx extends TBackendTx = TBackendTx,
> = Readonly<{
  backend: AdapterBackend<TBackendTx>;
  engineNativeBackend: AdapterBackend<TBackendTx>;
  runNativeTransaction: <T>(body: (tx: TNativeTx) => Promise<T>) => Promise<T>;
  runNestedNativeSavepoint: <T>(
    parent: TNativeTx,
    name: string,
    body: (nested: TNativeTx) => Promise<T>,
  ) => Promise<T>;
  readRecordedNodes: () => Promise<readonly RecordedNodeSummary[]>;
}>;

type DialectHarness<
  TBackendTx,
  TNativeTx extends TBackendTx = TBackendTx,
> = Readonly<{
  name: string;
  openPair: () => Promise<
    Readonly<{
      first: DialectEndpoint<TBackendTx, TNativeTx>;
      second: DialectEndpoint<TBackendTx, TNativeTx>;
      close: () => Promise<void>;
    }>
  >;
}>;

function parseRecordedNodeSummary(row: unknown): RecordedNodeSummary {
  if (typeof row !== "object" || row === null) {
    throw new TypeError("Expected recorded node row object.");
  }
  const graphId: unknown = Reflect.get(row, "graph_id");
  const id: unknown = Reflect.get(row, "id");
  const props: unknown = Reflect.get(row, "props");
  if (
    typeof graphId !== "string" ||
    typeof id !== "string" ||
    typeof props !== "string"
  ) {
    throw new TypeError("Unexpected recorded node row shape.");
  }
  return { graph_id: graphId, id, props };
}

function createScriptedRecordedTime(prefix: string): EngineRecordedTimeMembers {
  let counter = 0;
  return {
    source: (table) => tgSql.raw(`__engine_native_${table}__`),
    revisionNow: () => {
      counter += 1;
      return Promise.resolve({
        revision: `${prefix}-rev-${counter}`,
        recordedAt: "2026-01-01T00:00:00.000Z",
      });
    },
  };
}

function createUnusedLineage(): LineageMembers {
  return {
    revision: () => Promise.reject(new Error("lineage.revision is unused")),
    changesSince: () => Promise.resolve({ kind: "unbounded" }),
  };
}

function createEngineNativeSqliteBackend(
  db: BetterSQLite3Database,
): AdapterBackend<SqliteBackendTx> {
  const profile = buildSqliteEngineProfile(db, {
    executionProfile: { isSync: true },
    tables: defaultSqliteTables,
  });
  attachEngineNativeRecordedTime(
    profile.provisioning,
    createScriptedRecordedTime("sqlite"),
    createUnusedLineage(),
  );
  return createSqlBackend(profile);
}

function createEngineNativePgliteBackend(
  db: PgliteDatabase,
): AdapterBackend<PostgresBackendTx> {
  const profile = buildPostgresEngineProfile(db, { vector: false });
  attachEngineNativeRecordedTime(
    profile.provisioning,
    createScriptedRecordedTime("pglite"),
    createUnusedLineage(),
  );
  return createSqlBackend(profile);
}

function openSqliteFile(filePath: string): SqliteFileHandle {
  const sqlite = new Database(filePath);
  const ddl = generateSqliteDDL(defaultSqliteTables).filter(
    (statement) => !statement.includes(defaultSqliteTables.fulltextTableName),
  );
  for (const statement of ddl) sqlite.exec(statement);
  const db = drizzleSqlite(sqlite);
  const backend = createSqliteBackend(db, {
    executionProfile: { isSync: true },
    tables: defaultSqliteTables,
  });
  const engineNativeBackend = createEngineNativeSqliteBackend(db);
  return {
    sqlite,
    db,
    backend,
    engineNativeBackend,
    readRecordedNodes: () => {
      const rawRows: unknown[] = sqlite
        .prepare(
          "SELECT graph_id, id, props FROM typegraph_recorded_nodes ORDER BY graph_id, id, recorded_from",
        )
        .all();
      return rawRows.map((row) => parseRecordedNodeSummary(row));
    },
    close: () => {
      sqlite.close();
      return Promise.resolve();
    },
  };
}

async function openPgliteInstance(): Promise<PgliteHandle> {
  const client = await PGlite.create();
  const db = drizzlePglite(client);
  const backend = createPostgresBackend(db);
  await backend.bootstrapTables?.();
  const engineNativeBackend = createEngineNativePgliteBackend(db);
  return {
    client,
    db,
    backend,
    engineNativeBackend,
    readRecordedNodes: async () => {
      const result = await db.execute(
        sql`SELECT graph_id, id, props::text AS props FROM typegraph_recorded_nodes ORDER BY graph_id, id, recorded_from`,
      );
      return result.rows.map((row) => parseRecordedNodeSummary(row));
    },
    close: () => client.close(),
  };
}

function sqliteEndpoint(
  handle: SqliteFileHandle,
): DialectEndpoint<SqliteBackendTx, BetterSQLite3Database> {
  return {
    backend: handle.backend,
    engineNativeBackend: handle.engineNativeBackend,
    runNativeTransaction: async (body) => {
      handle.sqlite.exec("BEGIN");
      try {
        const value = await body(handle.db);
        handle.sqlite.exec("COMMIT");
        return value;
      } catch (error) {
        if (handle.sqlite.inTransaction) handle.sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    runNestedNativeSavepoint: async (parent, name, body) => {
      handle.sqlite.exec(`SAVEPOINT ${name}`);
      try {
        const value = await body(parent);
        handle.sqlite.exec(`RELEASE SAVEPOINT ${name}`);
        return value;
      } catch (error) {
        handle.sqlite.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        handle.sqlite.exec(`RELEASE SAVEPOINT ${name}`);
        throw error;
      }
    },
    readRecordedNodes: () => Promise.resolve(handle.readRecordedNodes()),
  };
}

function pgliteEndpoint(
  handle: PgliteHandle,
): DialectEndpoint<PostgresBackendTx, PgliteNativeTx> {
  return {
    backend: handle.backend,
    engineNativeBackend: handle.engineNativeBackend,
    runNativeTransaction: (body) => handle.db.transaction(body),
    runNestedNativeSavepoint: (parent, _name, body) => parent.transaction(body),
    readRecordedNodes: handle.readRecordedNodes,
  };
}

const sqliteFileHarness: DialectHarness<
  SqliteBackendTx,
  BetterSQLite3Database
> = {
  name: "SQLite file",
  openPair() {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "typegraph-shared-capture-"),
    );
    const first = openSqliteFile(path.join(dir, "first.db"));
    const second = openSqliteFile(path.join(dir, "second.db"));
    return Promise.resolve({
      first: sqliteEndpoint(first),
      second: sqliteEndpoint(second),
      close: async () => {
        await first.close();
        await second.close();
        fs.rmSync(dir, { recursive: true, force: true });
      },
    });
  },
};

const pgliteHarness: DialectHarness<PostgresBackendTx, PgliteNativeTx> = {
  name: "PGlite",
  async openPair() {
    const first = await openPgliteInstance();
    const second = await openPgliteInstance();
    return {
      first: pgliteEndpoint(first),
      second: pgliteEndpoint(second),
      close: async () => {
        await first.close();
        await second.close();
      },
    };
  },
};

function createBarrier(parties: number): () => Promise<void> {
  let waiting = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    waiting += 1;
    if (waiting === parties) release?.();
    await gate;
  };
}

function registerOracles<TBackendTx, TNativeTx extends TBackendTx>(
  harness: DialectHarness<TBackendTx, TNativeTx>,
): void {
  describe(`per-Store recorded capture overrides (${harness.name})`, () => {
    it("oracle (a): isolates concurrent recorded transactions on one Store", async () => {
      const pair = await harness.openPair();
      try {
        const store = createAdapterStore(graph, pair.first.backend, {
          history: true,
        });
        const waitForPeer = createBarrier(2);

        const [firstOutcome, secondOutcome] = await Promise.all([
          pair.first.runNativeTransaction((nativeTx) =>
            store.withRecordedTransaction(nativeTx, async (tx) => {
              await waitForPeer();
              const created = await tx.nodes.Person.create({
                name: "first-only",
              });
              await tx.nodes.Person.update(created.id, {
                name: "first-updated",
              });
              return created;
            }),
          ),
          pair.second.runNativeTransaction((nativeTx) =>
            store.withRecordedTransaction(nativeTx, async (tx) => {
              await waitForPeer();
              return tx.nodes.Person.create({ name: "second-only" });
            }),
          ),
        ]);

        expect(firstOutcome.receipt.writes.total).toBe(2);
        expect(secondOutcome.receipt.writes.total).toBe(1);
        expect(firstOutcome.receipt.recorded).toBeDefined();
        expect(secondOutcome.receipt.recorded).toBeDefined();

        const firstRecorded = await pair.first.readRecordedNodes();
        const secondRecorded = await pair.second.readRecordedNodes();

        expect(firstRecorded.map((row) => row.id)).toEqual([
          firstOutcome.result.id,
        ]);
        expect(JSON.parse(requireDefined(firstRecorded[0]).props)).toEqual({
          name: "first-updated",
        });

        expect(secondRecorded.map((row) => row.id)).toEqual([
          secondOutcome.result.id,
        ]);
        expect(JSON.parse(requireDefined(secondRecorded[0]).props)).toEqual({
          name: "second-only",
        });
      } finally {
        await pair.close();
      }
    });

    it("oracle (a): captures nested savepoints, nested live captures, and adopted transactions on one Store", async () => {
      const pair = await harness.openPair();
      try {
        const store = createAdapterStore(graph, pair.first.backend, {
          history: true,
        });
        const secondaryStore = createAdapterStore(
          secondaryGraph,
          pair.first.backend,
          { history: true },
        );

        // 1. Owned transaction with an internal savepoint rollback (a batch
        // that violates a uniqueness constraint rolls back its savepoint while
        // surrounding writes commit and record).
        const ownedIds = await store.transaction(async (tx) => {
          const before = await tx.nodes.Person.create({
            name: "owned-before",
          });
          await expect(
            tx.nodes.Person.bulkInsert([
              { props: { name: "batch-rolled-back" } },
              { props: { name: "owned-before" } },
            ]),
          ).rejects.toThrow();
          const after = await tx.nodes.Person.create({
            name: "owned-after",
          });
          return [before.id, after.id] as const;
        });

        // 2. Adopted transaction with a nested live capture scope (outer graph
        // wraps inner secondary graph on the same native transaction) plus a
        // nested native savepoint that commits and one that rolls back.
        let innerSecondaryId = "";
        let nestedKeptId = "";
        const adoptedOutcome = await pair.first.runNativeTransaction(
          async (outerNative) => {
            const outer = await store.withRecordedTransaction(
              outerNative,
              async (adopted) => {
                const kept = await adopted.nodes.Person.create({
                  name: "adopted-initial",
                });
                const nestedLive = await secondaryStore.withRecordedTransaction(
                  outerNative,
                  (innerTx) =>
                    innerTx.nodes.Person.create({
                      name: "nested-secondary",
                    }),
                );
                innerSecondaryId = nestedLive.result.id;
                expect(nestedLive.receipt.writes.total).toBe(1);
                expect(nestedLive.receipt.recorded).toBeDefined();

                await adopted.nodes.Person.update(kept.id, {
                  name: "adopted-updated",
                });
                return kept;
              },
            );

            await pair.first.runNestedNativeSavepoint(
              outerNative,
              "nested_keep",
              async (nestedNative) => {
                const nested = await store.withRecordedTransaction(
                  nestedNative,
                  (nestedTx) =>
                    nestedTx.nodes.Person.create({
                      name: "nested-savepoint-kept",
                    }),
                );
                nestedKeptId = nested.result.id;
                expect(nested.receipt.writes.total).toBe(1);
                expect(nested.receipt.recorded).toBeDefined();
              },
            );

            await expect(
              pair.first.runNestedNativeSavepoint(
                outerNative,
                "nested_abort",
                async (nestedNative) => {
                  await store.withRecordedTransaction(
                    nestedNative,
                    (nestedTx) =>
                      nestedTx.nodes.Person.create({
                        name: "nested-savepoint-aborted",
                      }),
                  );
                  throw new Error("abort-nested-savepoint");
                },
              ),
            ).rejects.toThrow("abort-nested-savepoint");

            return outer;
          },
        );

        expect(adoptedOutcome.receipt.recorded).toBeDefined();
        expect(adoptedOutcome.receipt.writes.total).toBe(2);

        const recorded = await pair.first.readRecordedNodes();
        const primaryRows = recorded.filter((row) => row.graph_id === graph.id);
        const secondaryRows = recorded.filter(
          (row) => row.graph_id === secondaryGraph.id,
        );

        expect(new Set(primaryRows.map((row) => row.id))).toEqual(
          new Set([...ownedIds, adoptedOutcome.result.id, nestedKeptId]),
        );
        const adoptedRow = primaryRows.find(
          (row) => row.id === adoptedOutcome.result.id,
        );
        expect(JSON.parse(requireDefined(adoptedRow).props)).toEqual({
          name: "adopted-updated",
        });
        expect(secondaryRows.map((row) => row.id)).toEqual([innerSecondaryId]);
      } finally {
        await pair.close();
      }
    });

    it("oracle (b): engine-native withRecordedTransaction isolates concurrent mutation witnesses", async () => {
      const pair = await harness.openPair();
      try {
        const engineNativeStore = createAdapterStore(
          graph,
          pair.first.engineNativeBackend,
          { history: true },
        );
        // Seed a unique Person on the second database so a concurrent
        // `getOrCreateByConstraint` there resolves as `"found"` (a write intent
        // that changes no row).
        await pair.second.runNativeTransaction((nativeTx) =>
          engineNativeStore.withRecordedTransaction(nativeTx, (tx) =>
            tx.nodes.Person.create({ name: "already-present" }),
          ),
        );

        const waitAfterStart = createBarrier(2);
        const waitAfterFirstWrite = createBarrier(2);

        const [firstOutcome, secondNoOpOutcome] = await Promise.all([
          pair.first.runNativeTransaction((nativeTx) =>
            engineNativeStore.withRecordedTransaction(nativeTx, async (tx) => {
              await waitAfterStart();
              const created = await tx.nodes.Person.create({
                name: "engine-native-first",
              });
              await waitAfterFirstWrite();
              return created;
            }),
          ),
          pair.second.runNativeTransaction((nativeTx) =>
            engineNativeStore.withRecordedTransaction(nativeTx, async (tx) => {
              await waitAfterStart();
              const found = await tx.nodes.Person.getOrCreateByConstraint(
                "person_name",
                { name: "already-present" },
              );
              await waitAfterFirstWrite();
              return found;
            }),
          ),
        ]);

        expect(firstOutcome.receipt.recorded).toBeDefined();
        expect(firstOutcome.receipt.recorded).toMatch(/^e1:/);
        expect(secondNoOpOutcome.result.action).toBe("found");
        expect(secondNoOpOutcome.receipt.recorded).toBeUndefined();

        const secondRealWrite = await pair.second.runNativeTransaction(
          (nativeTx) =>
            engineNativeStore.withRecordedTransaction(nativeTx, (tx) =>
              tx.nodes.Person.create({ name: "engine-native-second" }),
            ),
        );
        expect(secondRealWrite.receipt.recorded).toBeDefined();
        expect(secondRealWrite.receipt.recorded).toMatch(/^e1:/);
      } finally {
        await pair.close();
      }
    });

    it("oracle (b): witness and shared recorded capture table on one session stay isolated from a concurrent session", async () => {
      const pair = await harness.openPair();
      try {
        const captureTable = createRecordedCaptureInstall();
        await pair.second.backend.insertNode({
          graphId: graph.id,
          kind: "Person",
          id: "preexisting-second",
          props: { name: "seed" },
        });

        const schemaFirst = createSqlSchema(pair.first.backend.tableNames);
        const schemaSecond = createSqlSchema(pair.second.backend.tableNames);
        const batchPointReadFirst = batchPointReadVerdict(pair.first.backend);
        const batchPointReadSecond = batchPointReadVerdict(pair.second.backend);

        const waitAfterInstall = createBarrier(2);
        const waitAfterFirstWrite = createBarrier(2);

        const witnessA = createMutationWitness();
        const witnessB = createMutationWitness();

        const [mutatedAfterFirstWrite, secondStates] = await Promise.all([
          pair.first.backend.transaction(async (txA) => {
            const sessionA = openTransactionSession(txA, "adopted");
            const openerA = enterOperation(sessionA);
            const scopeA = createRecordedTransactionScope(
              openerA,
              openerA.backend,
              batchPointReadFirst,
              schemaFirst,
              true,
              captureTable,
            );
            installSessionCaptureOverrides(sessionA, scopeA.captureOverrides);
            witnessA.install(sessionA);
            // Registering the identity witness writes `sessionA.recorded.binding`
            // and must leave `sessionA.recorded.captureTarget` intact.
            registerRecordedIdentityMutationWitness(sessionA, witnessA.sink);
            try {
              const surfaceA = sessionSurface(sessionA);
              await waitAfterInstall();
              await surfaceA.insertNode({
                graphId: graph.id,
                kind: "Person",
                id: "witness-a-node",
                props: { name: "from-a" },
              });
              await waitAfterFirstWrite();
              await scopeA.flush();
              return witnessA.mutated;
            } finally {
              witnessA.release(sessionA);
              scopeA.release();
            }
          }),
          pair.second.backend.transaction(async (txB) => {
            const sessionB = openTransactionSession(txB, "adopted");
            const openerB = enterOperation(sessionB);
            const scopeB = createRecordedTransactionScope(
              openerB,
              openerB.backend,
              batchPointReadSecond,
              schemaSecond,
              true,
              captureTable,
            );
            installSessionCaptureOverrides(sessionB, scopeB.captureOverrides);
            witnessB.install(sessionB);
            registerRecordedIdentityMutationWitness(sessionB, witnessB.sink);
            try {
              const surfaceB = sessionSurface(sessionB);
              await waitAfterInstall();
              const declined = await requireDefined(
                surfaceB.insertNodeIfAbsent,
              )({
                graphId: graph.id,
                kind: "Person",
                id: "preexisting-second",
                props: { name: "should-decline" },
              });
              expect(declined).toBeUndefined();
              await waitAfterFirstWrite();
              const observedBeforeOwnWrite = witnessB.mutated;
              await surfaceB.insertNode({
                graphId: graph.id,
                kind: "Person",
                id: "witness-b-node",
                props: { name: "from-b" },
              });
              await scopeB.flush();
              return {
                observedBeforeOwnWrite,
                observedAfterOwnWrite: witnessB.mutated,
              };
            } finally {
              witnessB.release(sessionB);
              scopeB.release();
            }
          }),
        ]);

        expect(mutatedAfterFirstWrite).toBe(true);
        expect(secondStates.observedBeforeOwnWrite).toBe(false);
        expect(secondStates.observedAfterOwnWrite).toBe(true);

        const firstRecorded = await pair.first.readRecordedNodes();
        const secondRecorded = await pair.second.readRecordedNodes();
        expect(firstRecorded.map((row) => row.id)).toEqual(["witness-a-node"]);
        expect(secondRecorded.map((row) => row.id)).toEqual(["witness-b-node"]);
      } finally {
        await pair.close();
      }
    });

    it("oracle (c): admitted overrides on the shared capture table preserve no-change receipts", async () => {
      const pair = await harness.openPair();
      try {
        const captureTable = createRecordedCaptureInstall();

        await pair.first.backend.insertNode({
          graphId: graph.id,
          kind: "Person",
          id: "occupied-id",
          props: { name: "seed" },
        });

        const schema = createSqlSchema(pair.first.backend.tableNames);
        const batchPointRead = batchPointReadVerdict(pair.first.backend);

        // 1. Declined `insertNodeIfAbsent` and failed `updateNode` on a missing
        // row remain admitted through the shared capture table: zero gateway
        // effect marks charged, and a subsequent real write succeeds and records.
        await pair.first.backend.transaction(async (tx) => {
          const session = openTransactionSession(tx, "adopted");
          const opener = enterOperation(session);
          const scope = createRecordedTransactionScope(
            opener,
            opener.backend,
            batchPointRead,
            schema,
            true,
            captureTable,
          );
          installSessionCaptureOverrides(session, scope.captureOverrides);
          try {
            const callOp = enterOperation(session);
            const occupiedParams: InsertNodeParams = {
              graphId: graph.id,
              kind: "Person",
              id: "occupied-id",
              props: { name: "declined" },
            };
            const absentRow = await requireDefined(
              callOp.backend.insertNodeIfAbsent,
            )(occupiedParams);
            expect(absentRow).toBeUndefined();
            expect(operationEffectMarks(callOp)).toBe(0);

            const missingParams: UpdateNodeParams = {
              graphId: graph.id,
              kind: "Person",
              id: "missing-id",
              props: { name: "ghost" },
            };
            let updateError: unknown;
            try {
              await callOp.backend.updateNode(missingParams);
            } catch (error) {
              updateError = error;
            }
            expect(updateError).toBeDefined();
            expect(operationEffectMarks(callOp)).toBe(0);

            await callOp.backend.insertNode({
              graphId: graph.id,
              kind: "Person",
              id: "after-refusal",
              props: { name: "survived" },
            });
            expect(operationEffectMarks(callOp)).toBe(1);
            await dispatch(callOp, "insertNode", {
              graphId: graph.id,
              kind: "Person",
              id: "kernel-dispatch",
              props: { name: "kernel" },
            });
            await scope.flush();
          } finally {
            scope.release();
          }
        });

        const recorded = await pair.first.readRecordedNodes();
        expect(recorded.map((row) => row.id)).toEqual([
          "after-refusal",
          "kernel-dispatch",
        ]);

        // 2. Verify `takeNoChangeReceipt` directly on the shared frozen table
        // wrapped via `overrideTableMembers` (before any gateway consumes the
        // one-shot receipt).
        await pair.first.backend.transaction(async (tx) => {
          const session = openTransactionSession(tx, "adopted");
          const op = enterOperation(session);
          const scope = createRecordedTransactionScope(
            op,
            op.backend,
            batchPointRead,
            schema,
            true,
            captureTable,
          );
          try {
            const wrapped = deriveBackend(
              tx,
              overrideTableMembers(tx, scope.captureOverrides, true, session),
            );
            const missingParams: UpdateNodeParams = {
              graphId: graph.id,
              kind: "Person",
              id: "still-missing",
              props: { name: "ghost" },
            };
            let thrown: unknown;
            try {
              await wrapped.updateNode(missingParams);
            } catch (error) {
              thrown = error;
            }
            expect(thrown).toBeDefined();
            expect(
              takeNoChangeReceipt(thrown, [missingParams], wrapped.updateNode),
            ).toEqual({
              branch: "node-update.no-row",
              scope: "whole-submission",
            });
          } finally {
            scope.release();
          }
        });

        expect(isAdmittedOverride(captureTable.insertNode)).toBe(true);
        expect(isAdmittedOverride(captureTable.updateNode)).toBe(true);
        expect(
          isAdmittedOverride(requireDefined(captureTable.insertNodeIfAbsent)),
        ).toBe(true);
        expect(isAdmittedOverride(captureTable["commands.execute"])).toBe(true);

        // 3. Plain `overlayOperation` overlays bind no capture context, while
        // overlaying the shared capture table binds the session target.
        await pair.first.backend.transaction(async (tx) => {
          const session = openTransactionSession(tx, "adopted");
          const op = enterOperation(session);
          const scope = createRecordedTransactionScope(
            op,
            op.backend,
            batchPointRead,
            schema,
            true,
            captureTable,
          );
          try {
            let plainOverlayTarget: unknown = "unset";
            const plainOverlay = overlayOperation(
              op,
              {
                insertNode: (next, params) => {
                  plainOverlayTarget = captureOverrideTarget(next);
                  return next(params);
                },
              },
              false,
            );
            await plainOverlay.backend.insertNode({
              graphId: graph.id,
              kind: "Person",
              id: "plain-overlay-node",
              props: { name: "plain" },
            });
            expect(plainOverlayTarget).toBeUndefined();

            const captureOverlay = overlayOperation(
              op,
              scope.captureOverrides,
              true,
            );
            await captureOverlay.backend.insertNode({
              graphId: graph.id,
              kind: "Person",
              id: "capture-overlay-node",
              props: { name: "captured" },
            });
            await scope.flush();
          } finally {
            scope.release();
          }
        });
        const recordedAfterOverlay = await pair.first.readRecordedNodes();
        expect(recordedAfterOverlay.map((row) => row.id)).toEqual([
          "after-refusal",
          "capture-overlay-node",
          "kernel-dispatch",
        ]);

        // 4. Installing the shared capture table on a session without binding
        // a capture target refuses loudly rather than falling back to another
        // session's sink.
        await pair.first.backend.transaction(async (tx) => {
          const unboundSession = openTransactionSession(tx, "adopted");
          installSessionCaptureOverrides(unboundSession, captureTable);
          const surface = sessionSurface(unboundSession);
          await expect(
            surface.insertNode({
              graphId: graph.id,
              kind: "Person",
              id: "unbound-session-node",
              props: { name: "unbound" },
            }),
          ).rejects.toThrow("A recorded write has no capture binding.");
        });
      } finally {
        await pair.close();
      }
    });
  });
}

registerOracles(sqliteFileHarness);
registerOracles(pgliteHarness);
