/**
 * R2/R7 oracles: one frozen, admitted capture override table built once per
 * Store, resolving each transaction's sink and hooks through its dispatch
 * session identity (SQLite file and PGlite).
 *
 * - (a) Two concurrent recorded transactions on one Store each record exactly
 *   their own writes, plus concurrent kernel dispatch, nested (live nested
 *   captures and nested savepoints), and adopted cases.
 * - (b) An engine-native mutation witness (`createMutationWitness().install`
 *   with a flip-sink) sees only its own session's real writes.
 * - (c) Admitted overrides on the shared capture table preserve no-change
 *   receipt consumption and gateway no-change classification (K1B-D2-RECEIPT /
 *   K-O25b).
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
import { batchPointReadVerdict } from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createKernel } from "../src/backend/kernel";
import type {
  ChargeSink,
  GenerationStatements,
} from "../src/backend/kernel/api";
import {
  isAdmittedOverride,
  takeNoChangeReceipt,
} from "../src/backend/no-change-receipt";
import { createPostgresBackend } from "../src/backend/postgres";
import { tables as defaultSqliteTables } from "../src/backend/sqlite";
import { overrideTableMembers } from "../src/backend/statement-members";
import type {
  AdapterBackend,
  GraphBackend,
  InsertNodeParams,
  TransactionBackend,
  UpdateNodeParams,
} from "../src/backend/types";
import { createSqlSchema } from "../src/query/compiler/schema";
import {
  captureKernelSession,
  enterOperation,
  installSessionCaptureOverrides,
  openTransactionSession,
  operationEffectMarks,
  sessionSurface,
} from "../src/store/operation-scope";
import {
  createMutationWitness,
  createRecordedCaptureInstall,
  createRecordedTransactionScope,
} from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "r2_capture_per_store",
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
  id: "r2_capture_per_store_secondary",
  nodes: { Person: { type: Person } },
  edges: {},
});

const NOOP_CHARGE: ChargeSink = Object.freeze({
  effect: () => {
    // Kernel test charge sink.
  },
});

const NOOP_GENERATION_STATEMENTS: GenerationStatements = Object.freeze({
  commit: () => Promise.resolve(),
  rollback: () => Promise.resolve(),
  savepoint: () => Promise.resolve(),
  release: () => Promise.resolve(),
  rollbackTo: () => Promise.resolve(),
  classifyFailure: () =>
    ({
      abort: "none",
      effect: "none",
      engineEnded: false,
    }) satisfies ReturnType<GenerationStatements["classifyFailure"]>,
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
  readRecordedNodes: () => readonly RecordedNodeSummary[];
  close: () => Promise<void>;
}>;

type PgliteHandle = Readonly<{
  client: PGlite;
  db: PgliteDatabase;
  backend: PostgresAdapterBackend;
  readRecordedNodes: () => Promise<readonly RecordedNodeSummary[]>;
  close: () => Promise<void>;
}>;

type DialectEndpoint<
  TBackendTx,
  TNativeTx extends TBackendTx = TBackendTx,
> = Readonly<{
  backend: AdapterBackend<TBackendTx>;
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
  return {
    sqlite,
    db,
    backend,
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
  return {
    client,
    db,
    backend,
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typegraph-r2-"));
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

    it("oracle (a): isolates concurrent sessions and kernel snapshot reuse on one frozen capture table", async () => {
      const pair = await harness.openPair();
      try {
        const install = createRecordedCaptureInstall();
        expect(Object.isFrozen(install.table)).toBe(true);
        const kernel = createKernel();
        const waitForPeer = createBarrier(2);

        const runOne = async (
          backend: GraphBackend,
          nodeId: string,
        ): Promise<void> => {
          const schema = createSqlSchema(backend.tableNames);
          const batchPointRead = batchPointReadVerdict(backend);
          await backend.transaction(async (transaction: TransactionBackend) => {
            const storeSession = openTransactionSession(transaction);
            const operation = enterOperation(storeSession);
            const scope = createRecordedTransactionScope(
              operation,
              operation.backend,
              batchPointRead,
              schema,
              true,
              install,
            );
            const kernelSession = kernel.openGeneration(
              operation.backend,
              "caller",
              "adopted",
              NOOP_GENERATION_STATEMENTS,
            );
            expect(captureKernelSession(storeSession)).toBeDefined();
            kernel.installSessionCaptureOverrides(kernelSession, install.table);
            installSessionCaptureOverrides(
              storeSession,
              scope.captureOverrides,
            );
            await waitForPeer();
            const surface = sessionSurface(storeSession);
            await surface.insertNode({
              graphId: graph.id,
              kind: "Person",
              id: nodeId,
              props: { name: nodeId },
            });
            await scope.flush();
            scope.release();
          });
        };

        await Promise.all([
          runOne(pair.first.backend, "kernel-first"),
          runOne(pair.second.backend, "kernel-second"),
        ]);

        const firstRecorded = await pair.first.readRecordedNodes();
        const secondRecorded = await pair.second.readRecordedNodes();
        expect(firstRecorded.map((row) => row.id)).toEqual(["kernel-first"]);
        expect(secondRecorded.map((row) => row.id)).toEqual(["kernel-second"]);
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
              "r2_nested_keep",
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
                "r2_nested_abort",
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

    it("oracle (b): engine-native witness flip-sink sees only its own session's writes", async () => {
      const pair = await harness.openPair();
      try {
        await pair.second.backend.insertNode({
          graphId: graph.id,
          kind: "Person",
          id: "preexisting-second",
          props: { name: "seed" },
        });

        const waitAfterInstall = createBarrier(2);
        const waitAfterFirstWrite = createBarrier(2);

        const witnessA = createMutationWitness();
        const witnessB = createMutationWitness();

        const [mutatedAfterFirstWrite, finalStates] = await Promise.all([
          pair.first.backend.transaction(async (txA) => {
            const sessionA = openTransactionSession(txA);
            witnessA.install(sessionA);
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
              return witnessA.mutated;
            } finally {
              witnessA.release(sessionA);
            }
          }),
          pair.second.backend.transaction(async (txB) => {
            const sessionB = openTransactionSession(txB);
            witnessB.install(sessionB);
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
              return {
                observedBeforeOwnWrite,
                observedAfterOwnWrite: witnessB.mutated,
              };
            } finally {
              witnessB.release(sessionB);
            }
          }),
        ]);

        expect(mutatedAfterFirstWrite).toBe(true);
        expect(finalStates.observedBeforeOwnWrite).toBe(false);
        expect(finalStates.observedAfterOwnWrite).toBe(true);
      } finally {
        await pair.close();
      }
    });

    it("oracle (c): admitted overrides on the shared capture table preserve no-change receipts (K1B-D2-RECEIPT / K-O25b)", async () => {
      const pair = await harness.openPair();
      try {
        const install = createRecordedCaptureInstall();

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
          const session = openTransactionSession(tx);
          const opener = enterOperation(session);
          const scope = createRecordedTransactionScope(
            opener,
            opener.backend,
            batchPointRead,
            schema,
            true,
            install,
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
            await scope.flush();
          } finally {
            scope.release();
          }
        });

        const recorded = await pair.first.readRecordedNodes();
        expect(recorded.map((row) => row.id)).toEqual(["after-refusal"]);

        // 2. Verify `takeNoChangeReceipt` directly on the shared frozen table
        // wrapped via `overrideTableMembers` (before any gateway consumes the
        // one-shot receipt).
        await pair.first.backend.transaction(async (tx) => {
          const session = openTransactionSession(tx);
          const op = enterOperation(session);
          const scope = createRecordedTransactionScope(
            op,
            op.backend,
            batchPointRead,
            schema,
            true,
            install,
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

        expect(isAdmittedOverride(install.table.insertNode)).toBe(true);
        expect(isAdmittedOverride(install.table.updateNode)).toBe(true);
        expect(
          isAdmittedOverride(requireDefined(install.table.insertNodeIfAbsent)),
        ).toBe(true);
        expect(isAdmittedOverride(install.table["commands.execute"])).toBe(
          true,
        );

        // 3. Kernel dispatch with `install.table` refuses an unbound session
        // loudly rather than falling back to another session's sink.
        await pair.first.backend.transaction(async (tx) => {
          const kernel = createKernel();
          const kernelSession = kernel.openGeneration(
            tx,
            "caller",
            "adopted",
            NOOP_GENERATION_STATEMENTS,
          );
          kernel.installSessionCaptureOverrides(kernelSession, install.table);
          const call = kernel.startCall(kernelSession, NOOP_CHARGE, "write");
          await expect(
            kernel.dispatch(call, "insertNode", {
              graphId: graph.id,
              kind: "Person",
              id: "unbound-kernel-node",
              props: { name: "unbound" },
            }),
          ).rejects.toThrow("A recorded write has no capture binding.");
          kernel.endCall(call, "failure", "no");
        });
      } finally {
        await pair.close();
      }
    });
  });
}

registerOracles(sqliteFileHarness);
registerOracles(pgliteHarness);
