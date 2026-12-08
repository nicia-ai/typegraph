/**
 * A refusal TypeGraph recovers through a savepoint leaves the enclosing
 * transaction committable.
 *
 * Some writes can only learn that they lost from the database itself: a fused
 * write program whose deliberate aborting statement reports a lost unique key,
 * or an imported edge whose durable match identity is arbitrated by a unique
 * index. On PostgreSQL that failed statement aborts the transaction, so
 * TypeGraph isolates it behind a savepoint, rolls back to it, and raises the
 * typed refusal. The transaction must then commit everything written outside
 * the savepoint, on every driver — including drivers that track the first
 * failed statement of a transaction and rethrow it at commit unless it was
 * issued inside one of their own savepoint scopes.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  UniquenessError,
} from "../../../src";
import {
  batchPointReadVerdict,
  statementExecutionVerdict,
} from "../../../src/backend/capabilities/resolve";
import {
  deriveBackend,
  projectBackendWithout,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { SavepointRecoveryFailure } from "../../../src/backend/session-savepoint";
import { withOverrides } from "../../../src/backend/statements";
import { type GraphBackend } from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { type GraphData, importGraph } from "../../../src/interchange";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import {
  enterOperation,
  openTransactionSession,
  type Operation,
  type OperationBackend,
} from "../../../src/store/operation-scope";
import {
  createRecordedTransactionScope,
  recordedGraphLockMemoOf,
  type RecordedTransactionScope,
  runRecordedTransactionSavepoint,
} from "../../../src/store/recorded-capture";
import { type MeasurableTransactionContext } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { replacesNodesThroughAtomicProgram } from "../../helpers/atomic-node-replacement";
import {
  savepointUnitChild,
  savepointUnitEntry,
} from "../../helpers/savepoint-unit";
import { type IntegrationTestContext } from "./test-context";

const SavepointStamp = defineNode("SavepointStamp", {
  schema: z.object({ label: z.string() }),
});
/** Unconstrained, so writing one asserts transaction health only. */
const SavepointNote = defineNode("SavepointNote", {
  schema: z.object({ body: z.string() }),
});

const stampGraph = defineGraph({
  id: "savepoint_recovery_stamps",
  nodes: {
    SavepointStamp: {
      type: SavepointStamp,
      unique: [
        {
          name: "savepoint_stamp_label",
          fields: ["label"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
    SavepointNote: { type: SavepointNote },
  },
  edges: {},
});

const SavepointPerson = defineNode("SavepointPerson", {
  schema: z.object({ name: z.string() }),
});
const savepointKnows = defineEdge("savepointKnows", {
  schema: z.object({ label: z.string() }),
});

const identityGraph = defineGraph({
  id: "savepoint_recovery_edge_identity",
  nodes: { SavepointPerson: { type: SavepointPerson } },
  edges: {
    savepointKnows: {
      type: savepointKnows,
      from: [SavepointPerson],
      to: [SavepointPerson],
      matchIdentity: { name: "savepoint-knows-label", fields: ["label"] },
    },
  },
});

/**
 * Hides every application-side owner read of a durable edge identity, so the
 * database's unique index is what refuses a duplicate and the import has to
 * recover that failed statement through its per-row savepoint.
 */
function backendWithBlindEdgeIdentityProbes(
  backend: GraphBackend,
): GraphBackend {
  return deriveBackend(
    projectBackendWithout(projectGraphBackend(backend), [
      "insertEdgesDurableBatchReturning",
    ]),
    {
      findEdgesByHeterogeneousEndpointSet: () => Promise.resolve([]),
      transaction: (run, options) =>
        backend.transaction(
          (target) =>
            run(
              deriveBackend(
                projectBackendWithout(target, [
                  "insertEdgesDurableBatchReturning",
                ]),
                {
                  findEdgesByHeterogeneousEndpointSet: () =>
                    Promise.resolve([]),
                },
              ),
            ),
          options,
        ),
    },
  );
}

function edgeIdentityDocument(edges: GraphData["edges"]): GraphData {
  return {
    formatVersion: "2.0",
    exportedAt: "2026-01-01T00:00:00.000Z",
    source: {
      type: "typegraph-export",
      graphId: identityGraph.id,
      schemaVersion: 1,
    },
    nodes: [],
    edges,
  };
}

function knowsEdge(id: string, label: string): GraphData["edges"][number] {
  return {
    kind: "savepointKnows",
    id,
    from: { kind: "SavepointPerson", id: "owner" },
    to: { kind: "SavepointPerson", id: "target" },
    properties: { label },
  };
}

function savepointNote(id: string) {
  return {
    graphId: stampGraph.id,
    kind: "SavepointNote",
    id,
    props: { body: id },
  } as const;
}

/** Provisions a history store, and returns what the flushed-scope cases drive and read. */
async function prepareFlushedScopeFixture(context: IntegrationTestContext) {
  // Provisions the recorded relations on every lane.
  await context.createHistoryStore(stampGraph);
  const backend = context.getBackend();
  const statements = statementExecutionVerdict(backend);
  if (!statements.supported)
    throw new Error("Fixture requires statement execution");
  const schema = createSqlSchema(backend.tableNames);
  const openScope = (operation: Operation): RecordedTransactionScope =>
    createRecordedTransactionScope(
      operation,
      operation.backend,
      batchPointReadVerdict(backend),
      schema,
    );
  const liveIds = async (ids: readonly string[]) => {
    const live: string[] = [];
    for (const id of ids) {
      if (
        (await backend.getNode(stampGraph.id, "SavepointNote", id)) !==
        undefined
      )
        live.push(id);
    }
    return live;
  };
  const recordedCount = async (): Promise<number> => {
    const rows = await backend.execute<Readonly<{ count: unknown }>>(
      asCompiledRowsSql(
        sql`SELECT COUNT(*) AS count FROM ${schema.recordedNodesTable} WHERE graph_id = ${stampGraph.id}`,
      ),
    );
    return Number(rows[0]?.count);
  };
  return { backend, statements, openScope, liveIds, recordedCount };
}

export function registerSavepointRecoveryIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a refusal recovered through a savepoint", () => {
    it.each(
      [false, true].flatMap((history) =>
        [false, true].map((priorWrite) => ({ history, priorWrite })),
      ),
    )(
      "restores session state while retaining earlier writes (history: $history, prior write: $priorWrite)",
      async ({ history, priorWrite }) => {
        const options = { revisionTracking: true };
        const store =
          history ?
            await context.createHistoryStore(stampGraph, options)
          : await context.createStore(stampGraph, options);
        const statements = statementExecutionVerdict(context.getBackend());
        if (!statements.supported)
          throw new Error("Fixture requires statement execution");
        const revision = await store.revisionNow();
        const { receipt } = await store.transactionWithReceipt(async (tx) => {
          if (priorWrite)
            await tx.nodes.SavepointNote.create({ body: "survivor" });
          // The unit's own writes are children of the operation it holds.
          const [outer, outerBackend] = savepointUnitEntry(tx);
          const child = savepointUnitChild(tx, outer);
          await runRecordedTransactionSavepoint(
            outer,
            outerBackend,
            statements,
            "test_outer_rollback",
            async () => {
              await child.nodes.SavepointNote.create({ body: "rolled back" });
              await runRecordedTransactionSavepoint(
                ...savepointUnitEntry(tx, outer),
                statements,
                "test_inner_release",
                async () => {
                  await child.nodes.SavepointNote.bulkCreate([
                    { props: { body: "also rolled back" } },
                  ]);
                  return { action: "release", value: undefined };
                },
              );
              return {
                action: "rollback",
                value: undefined,
                cause: new Error("refused"),
              };
            },
          );
        });
        expect(await store.nodes.SavepointNote.find()).toHaveLength(
          priorWrite ? 1 : 0,
        );
        expect(receipt.writes.total).toBe(priorWrite ? 1 : 0);
        expect(receipt.recorded === undefined).toBe(!history || !priorWrite);
        expect((await store.revisionNow()) === revision).toBe(!priorWrite);
      },
    );

    it("publishes adopted success hooks only after the enclosing savepoint releases", async () => {
      const backend = context.getBackend();
      const ended: string[] = [];
      const [store] = await createAdapterStoreWithSchema(stampGraph, backend, {
        hooks: {
          onOperationEnd: (operation) => {
            ended.push(operation.id);
          },
          onBulkOperationEnd: () => {
            ended.push("bulk");
          },
        },
      });
      const statements = statementExecutionVerdict(backend);
      if (!statements.supported)
        throw new Error("Fixture requires statement execution");
      await backend.transactionWithNative(async (_target, native) => {
        await store.withRecordedTransaction(native, async (tx) => {
          await tx.nodes.SavepointNote.create(
            { body: "before" },
            { id: "before" },
          );
          expect(ended).toEqual(["before"]);
          const [outer, outerBackend] = savepointUnitEntry(tx);
          const child = savepointUnitChild(tx, outer);
          await runRecordedTransactionSavepoint(
            outer,
            outerBackend,
            statements,
            "test_hooks_outer",
            async () => {
              await child.nodes.SavepointNote.create(
                { body: "released" },
                { id: "released" },
              );
              await runRecordedTransactionSavepoint(
                ...savepointUnitEntry(tx, outer),
                statements,
                "test_hooks_inner",
                async () => {
                  await child.nodes.SavepointNote.updateWhere({
                    all: true,
                    patch: { body: "rolled back" },
                  });
                  return {
                    action: "rollback",
                    value: undefined,
                    cause: new Error("refused"),
                  };
                },
              );
              await child.nodes.SavepointNote.updateWhere({
                all: true,
                patch: { body: "released bulk" },
              });
              expect(ended).toEqual(["before"]);
              return { action: "release", value: undefined };
            },
          );
          expect(ended).toEqual(["before", "released", "bulk"]);
          await tx.nodes.SavepointNote.create(
            { body: "after" },
            { id: "after" },
          );
          expect(ended).toEqual(["before", "released", "bulk", "after"]);
        });
      });
      expect(await store.nodes.SavepointNote.find()).toHaveLength(3);
    });

    it.each(
      [false, true].flatMap((adopted) =>
        [false, true].flatMap((history) =>
          ["rollback", "throw"].map((decision) => ({
            adopted,
            history,
            decision,
          })),
        ),
      ),
    )(
      "settles hooks and nested receipts at the savepoint seam (adopted: $adopted, history: $history, decision: $decision)",
      async ({ adopted, history, decision }) => {
        const backend = context.getBackend();
        const started: string[] = [];
        const terminal: string[] = [];
        const ended: string[] = [];
        const errors: Error[] = [];
        const cause = new Error("savepoint refusal");
        const [store] = await createAdapterStoreWithSchema(
          stampGraph,
          backend,
          {
            history,
            revisionTracking: true,
            hooks: {
              onOperationStart: (operation) => {
                started.push(operation.operationId);
              },
              onBulkOperationStart: (operation) => {
                started.push(operation.operationId);
              },
              onOperationEnd: (operation) => {
                terminal.push(operation.operationId);
                ended.push(operation.id);
              },
              onBulkOperationEnd: (operation) => {
                terminal.push(operation.operationId);
                ended.push("bulk");
              },
              onError: (operation, error) => {
                terminal.push(operation.operationId);
                errors.push(error);
                throw new Error(
                  "an error observer must not replace the refusal",
                );
              },
            },
          },
        );
        const statements = statementExecutionVerdict(backend);
        if (!statements.supported)
          throw new Error("Fixture requires statement execution");
        const run = async (
          tx: MeasurableTransactionContext<typeof stampGraph>,
        ) => {
          const { receipt: measured } = await tx.measure(async (scoped) => {
            await scoped.nodes.SavepointNote.create(
              { body: "before" },
              { id: "before" },
            );
            const { receipt: nested } = await scoped.measure(async (inner) => {
              const [outer, outerBackend] = savepointUnitEntry(tx);
              const child = savepointUnitChild(inner, outer);
              const result = await runRecordedTransactionSavepoint(
                outer,
                outerBackend,
                statements,
                "test_effects_outer",
                async () => {
                  await child.nodes.SavepointNote.create(
                    { body: "rolled back" },
                    { id: "rolled-back" },
                  );
                  await child.nodes.SavepointNote.updateWhere({
                    all: true,
                    patch: { body: "rolled back update" },
                  });
                  await runRecordedTransactionSavepoint(
                    ...savepointUnitEntry(tx, outer),
                    statements,
                    "test_effects_inner",
                    async () => {
                      await child.nodes.SavepointNote.create(
                        { body: "released inside outer" },
                        { id: "nested" },
                      );
                      return { action: "release", value: undefined };
                    },
                  );
                  if (decision === "throw") throw cause;
                  return { action: "rollback", value: "refused", cause };
                },
              ).catch((error: unknown) => error);
              expect(result).toBe(decision === "throw" ? cause : "refused");
            });
            expect(nested.writes.total).toBe(0);
            expect(ended).toEqual(adopted ? ["before"] : []);
            expect(errors).toHaveLength(3);
            expect(errors.every((error) => error === cause)).toBe(true);
            await scoped.nodes.SavepointNote.create(
              { body: "after" },
              { id: "after" },
            );
          });
          expect(measured.writes.total).toBe(2);
        };
        const { receipt } =
          adopted ?
            await backend.transactionWithNative(async (_target, native) =>
              store.withRecordedTransaction(native, run),
            )
          : await store.transactionWithReceipt(run);
        expect(receipt.writes.total).toBe(2);
        expect(ended).toEqual(["before", "after"]);
        expect(terminal.toSorted()).toEqual(started.toSorted());
        const notes = await store.nodes.SavepointNote.find();
        expect(notes.map((note) => note.body).toSorted()).toEqual([
          "after",
          "before",
        ]);
      },
    );

    it.each([false, true])(
      "reports a savepoint failure once when the transaction also aborts (adopted: %s)",
      async (adopted) => {
        const backend = context.getBackend();
        const errors: Error[] = [];
        const cause = new Error("abort savepoint and transaction");
        const [store] = await createAdapterStoreWithSchema(
          stampGraph,
          backend,
          {
            hooks: {
              onError: (_operation, error) => {
                errors.push(error);
              },
            },
          },
        );
        const statements = statementExecutionVerdict(backend);
        if (!statements.supported)
          throw new Error("Fixture requires statement execution");
        const run = (tx: MeasurableTransactionContext<typeof stampGraph>) => {
          const [unit, unitBackend] = savepointUnitEntry(tx);
          return runRecordedTransactionSavepoint(
            unit,
            unitBackend,
            statements,
            "test_uncaught_failure",
            async () => {
              await savepointUnitChild(tx, unit).nodes.SavepointNote.create({
                body: "rolled back",
              });
              throw cause;
            },
          );
        };
        const attempt =
          adopted ?
            backend.transactionWithNative(async (_target, native) =>
              store.withRecordedTransaction(native, run),
            )
          : store.transactionWithReceipt(run);
        await expect(attempt).rejects.toBe(cause);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBe(cause);
        expect(await store.nodes.SavepointNote.find()).toEqual([]);
      },
    );

    it("lets a caller transaction commit after bulkReplaceById loses a unique key", async () => {
      const store = await context.createStore(stampGraph);
      const first = await store.nodes.SavepointStamp.create({ label: "one" });
      const second = await store.nodes.SavepointStamp.create({ label: "two" });
      await store.nodes.SavepointStamp.create({ label: "taken" });

      // The fused replacement program answers its refused claim fence with
      // no proof that it changed nothing, so where it runs the refusal dooms
      // the transaction instead.
      const dooms = replacesNodesThroughAtomicProgram(context.getBackend());
      const commit = await store
        .transaction(async (tx) => {
          await tx.nodes.SavepointNote.create(
            { body: "written before the refusal" },
            { id: "savepoint-note-before" },
          );
          await expect(
            tx.nodes.SavepointStamp.bulkReplaceById([
              { id: second.id, props: { label: "taken" } },
              { id: first.id, props: { label: "renamed" } },
            ]),
          ).rejects.toThrow(UniquenessError);
          await tx.nodes.SavepointNote.create(
            { body: "written after the refusal" },
            { id: "savepoint-note-after" },
          );
        })
        .then(
          () => "committed",
          (error: unknown) => error,
        );

      const doomed = expect.any(TransactionDoomedError) as unknown;
      expect(commit).toEqual(dooms ? doomed : "committed");
      const notes = await store.nodes.SavepointNote.find();
      expect(notes.map((note) => note.body).toSorted()).toEqual(
        dooms ?
          []
        : ["written after the refusal", "written before the refusal"],
      );
      const stamps = await store.nodes.SavepointStamp.find();
      expect(stamps.map((stamp) => stamp.label).toSorted()).toEqual([
        "one",
        "taken",
        "two",
      ]);
    });

    it("commits a history-capturing import whose deferred edge row loses its durable identity", async () => {
      const [setupStore] = await createStoreWithSchema(
        identityGraph,
        context.getBackend(),
      );
      const owner = await setupStore.nodes.SavepointPerson.create(
        { name: "Owner" },
        { id: "owner" },
      );
      const target = await setupStore.nodes.SavepointPerson.create(
        { name: "Target" },
        { id: "target" },
      );
      await setupStore.edges.savepointKnows.create(owner, target, {
        label: "taken",
      });

      const [historyStore] = await createStoreWithSchema(
        identityGraph,
        backendWithBlindEdgeIdentityProbes(context.getBackend()),
        { history: true },
      );
      // Two rows sharing an id are deferred to the per-row path, where each
      // create runs inside its own savepoint. The first is refused for its
      // oversized identity key; the second reaches the database, whose unique
      // index refuses its already-owned label inside that savepoint.
      const result = await importGraph(
        historyStore,
        edgeIdentityDocument([
          knowsEdge("savepoint-unrelated", "other"),
          knowsEdge("savepoint-conflict", "x".repeat(3000)),
          knowsEdge("savepoint-conflict", "taken"),
        ]),
        { onConflict: "error", batchSize: 100, refreshStatistics: false },
      );

      expect(result.edges.created).toBe(1);
      expect(result.errors).toHaveLength(2);
      await expect(
        historyStore.edges.savepointKnows.getById(
          asEdgeId("savepoint-unrelated"),
        ),
      ).resolves.toMatchObject({ label: "other" });
      await expect(
        historyStore.edges.savepointKnows.getById(
          asEdgeId("savepoint-conflict"),
        ),
      ).resolves.toBeUndefined();
    });
  });
  describe("a savepoint unit around a capture scope that flushed inside it", () => {
    it("recovers when the scope was created, written and flushed inside the unit: the memo is restored, the scope stays sealed, and the transaction commits the writes around the unit", async () => {
      const { backend, statements, openScope, liveIds, recordedCount } =
        await prepareFlushedScopeFixture(context);
      const before = await recordedCount();
      let scope: RecordedTransactionScope | undefined;
      let captured: OperationBackend | undefined;
      await backend.transaction(async (transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        await operation.backend.insertNode(savepointNote("kept-before"));
        await runRecordedTransactionSavepoint(
          operation,
          operation.backend,
          statements,
          "test_flushed_scope_rollback",
          async () => {
            scope = openScope(operation);
            const captureSurface = withOverrides(
              operation,
              scope.captureOverrides,
              "restate",
            ).backend;
            captured = captureSurface;
            await captureSurface.insertNode(savepointNote("rolled-back"));
            await scope.flush();
            return {
              action: "rollback",
              value: undefined,
              cause: new Error("refused"),
            };
          },
        );
        // The rollback released every graph lock the scope took inside the
        // savepoint, so its memo is back to what it was when the savepoint
        // opened: empty, as the scope had taken no lock yet.
        expect([
          ...requireDefined(recordedGraphLockMemoOf(operation)).keys(),
        ]).toEqual([]);
        // The flush sealed the scope, and the rollback reopens nothing: a
        // write through its surface is refused as it was right after the
        // flush, before any statement.
        await expect(
          requireDefined(captured).insertNode(savepointNote("after-rollback")),
        ).rejects.toThrow(/capture session is sealed/);
        await operation.backend.insertNode(savepointNote("kept-after"));
      });

      // The engine discarded the scope's live row and the history rows its
      // flush wrote; the writes on either side of the unit committed.
      expect(
        await liveIds([
          "kept-before",
          "rolled-back",
          "after-rollback",
          "kept-after",
        ]),
      ).toEqual(["kept-before", "kept-after"]);
      expect(await recordedCount()).toBe(before);
    });

    // A control, not a test of the doom guarantee: the failure escapes the
    // raw backend transaction's callback, so the adapter rolls the whole
    // transaction back whether or not the native transaction was doomed. The
    // doom guarantee, a callback that catches the failure and still commits
    // nothing, is exercised in `doomed-transaction.ts`.
    it("control: fails the unit with SavepointRecoveryFailure when the scope captured a write before the unit, and the escaped failure rolls the transaction back", async () => {
      const { backend, statements, openScope, liveIds, recordedCount } =
        await prepareFlushedScopeFixture(context);
      const before = await recordedCount();
      await expect(
        backend.transaction(async (transaction) => {
          const operation = enterOperation(
            openTransactionSession(transaction, "adopted"),
          );
          const scope = openScope(operation);
          const captured = withOverrides(
            operation,
            scope.captureOverrides,
            "restate",
          ).backend;
          // Captured by the scope before the unit opens: this live row
          // survives a rollback to the savepoint, while the history row the
          // flush writes for it inside the unit does not.
          await captured.insertNode(savepointNote("captured-before"));
          await runRecordedTransactionSavepoint(
            operation,
            operation.backend,
            statements,
            "test_flushed_scope_rollback",
            async () => {
              await captured.insertNode(savepointNote("rolled-back"));
              await scope.flush();
              return {
                action: "rollback",
                value: undefined,
                cause: new Error("refused"),
              };
            },
          );
        }),
      ).rejects.toBeInstanceOf(SavepointRecoveryFailure);

      // The escaped failure made the adapter roll the transaction back: no
      // live write survives without the history row that records it.
      expect(await liveIds(["captured-before", "rolled-back"])).toEqual([]);
      expect(await recordedCount()).toBe(before);
    });
  });
}
