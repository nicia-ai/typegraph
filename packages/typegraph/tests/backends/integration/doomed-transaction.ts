/**
 * A TypeGraph savepoint unit whose rollback fails dooms its native
 * transaction, and a callback that catches the failure cannot commit what the
 * unit left applied.
 *
 * The failure is the one this release can raise: a recorded-capture scope
 * captured a live row before the unit opened, then flushed inside the unit.
 * The unit's rollback removes the history rows the flush wrote and keeps the
 * live row, and restoring the sealed scope fails, so the unit raises
 * `SavepointRecoveryFailure`. Every case below CATCHES that failure and
 * carries on, and then reads what the database holds once the transaction
 * has ended: never the live row without its history.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import {
  batchPointReadVerdict,
  statementExecutionVerdict,
} from "../../../src/backend/capabilities/resolve";
import { SavepointRecoveryFailure } from "../../../src/backend/session-savepoint";
import type {
  AdapterBackend,
  EngineRevision,
} from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import {
  enterOperation,
  enterTransactionOperation,
  openRootTransaction,
  type Operation,
} from "../../../src/store/operation-scope";
import {
  createRecordedTransactionScope,
  runRecordedTransactionSavepoint,
} from "../../../src/store/recorded-capture";
import { requireDefined } from "../../../src/utils/presence";
import {
  prefixedTableNames,
  type TracedConnection,
} from "../../helpers/traced-connection";
import type { IntegrationTestContext } from "./test-context";

const DoomNote = defineNode("DoomNote", {
  schema: z.object({ body: z.string() }),
});

const doomGraph = defineGraph({
  id: "doomed_transaction",
  nodes: { DoomNote: { type: DoomNote } },
  edges: {},
});

function doomNote(id: string) {
  return {
    graphId: doomGraph.id,
    kind: "DoomNote",
    id,
    props: { body: id },
  } as const;
}

let tableSetSequence = 0;

/** A table set of its own per test, so no case reads another's rows. */
function freshTableNames() {
  tableSetSequence += 1;
  return prefixedTableNames(
    `dtx_${String(process.pid)}_${String(tableSetSequence)}`,
  );
}

type Fixture = Readonly<{
  connection: TracedConnection;
  root: AdapterBackend<unknown>;
  /**
   * Dooms the transaction `operation` runs on, with the unit opened through
   * `unitOperation` (by default the same one); returns the caught failure, or
   * "recovered" when the unit did not fail.
   */
  doom: (operation: Operation, unitOperation?: Operation) => Promise<unknown>;
  /** Runs a savepoint unit through `operation` that writes nothing. */
  runUnit: (operation: Operation) => Promise<void>;
  /**
   * Opens a capture scope through `operation` that captures nothing before a
   * unit, then writes and flushes inside the unit, which rolls back. Returns
   * how the unit ended.
   */
  rollBackOverFirstCapture: (operation: Operation) => Promise<string>;
  /**
   * The live DoomNote ids in `backend`'s tables (the first table set's by
   * default), and how many history rows exist there for the graph.
   */
  observe: (
    backend?: AdapterBackend<unknown>,
  ) => Promise<Readonly<{ live: readonly string[]; recorded: number }>>;
}>;

async function openFixture(
  context: IntegrationTestContext,
  tableSets = 1,
): Promise<Fixture> {
  const connection = await context.openTracedConnection(
    Array.from({ length: tableSets }, () => freshTableNames()),
  );
  const root = requireDefined(connection.backends[0]);
  const statements = statementExecutionVerdict(root);
  if (!statements.supported) {
    await connection.close();
    throw new Error("Fixture requires statement execution");
  }
  const unitStatements = statements;
  const schema = createSqlSchema(root.tableNames);

  /** Runs a savepoint unit through `operation` that writes nothing and releases. */
  function runUnit(operation: Operation): Promise<void> {
    return runRecordedTransactionSavepoint(
      operation,
      operation.backend,
      unitStatements,
      "test_later_unit",
      () => Promise.resolve({ action: "release", value: undefined }),
    );
  }

  async function doom(
    operation: Operation,
    unitOperation: Operation = operation,
  ): Promise<unknown> {
    const scope = createRecordedTransactionScope(
      operation,
      operation.backend,
      batchPointReadVerdict(root),
      schema,
    );
    // Captured before the unit opens: this live row survives a rollback to
    // the savepoint, while the history row the flush writes for it inside the
    // unit does not.
    await scope.backend.insertNode(doomNote("captured-before"));
    try {
      await runRecordedTransactionSavepoint(
        unitOperation,
        unitOperation.backend,
        unitStatements,
        "test_doomed_unit",
        async () => {
          await scope.backend.insertNode(doomNote("inside-unit"));
          await scope.flush();
          return {
            action: "rollback",
            value: undefined,
            cause: new Error("refused"),
          };
        },
      );
    } catch (error) {
      return error;
    }
    return "recovered";
  }

  async function observe(backend: AdapterBackend<unknown> = root) {
    const tables = requireDefined(backend.tableNames);
    const live = await backend.execute<{ id: string }>(
      asCompiledRowsSql(sql`
        SELECT id FROM ${sql.identifier(tables.nodes)}
        WHERE graph_id = ${doomGraph.id} AND deleted_at IS NULL
      `),
    );
    const recorded = await backend.execute<{ count: number | string }>(
      asCompiledRowsSql(sql`
        SELECT COUNT(*) AS count
        FROM ${sql.identifier(requireDefined(tables.recordedNodes))}
        WHERE graph_id = ${doomGraph.id}
      `),
    );
    return {
      live: live.map((row) => row.id).toSorted(),
      recorded: Number(requireDefined(recorded[0]).count),
    };
  }

  async function rollBackOverFirstCapture(
    operation: Operation,
  ): Promise<string> {
    const scope = createRecordedTransactionScope(
      operation,
      operation.backend,
      batchPointReadVerdict(root),
      schema,
    );
    try {
      await runRecordedTransactionSavepoint(
        operation,
        operation.backend,
        unitStatements,
        "test_first_capture_unit",
        async () => {
          await scope.backend.insertNode(doomNote("inside-unit"));
          await scope.flush();
          return {
            action: "rollback",
            value: undefined,
            cause: new Error("refused"),
          };
        },
      );
      return "rolled back";
    } catch (error) {
      return error instanceof Error ? error.name : String(error);
    }
  }

  return { connection, root, doom, runUnit, rollBackOverFirstCapture, observe };
}

async function withFixture(
  context: IntegrationTestContext,
  run: (fixture: Fixture) => Promise<void>,
  tableSets = 1,
): Promise<void> {
  const fixture = await openFixture(context, tableSets);
  try {
    await run(fixture);
  } finally {
    await fixture.connection.close();
  }
}

/**
 * How a later call on the doomed transaction ended: the error's name, whether
 * its cause is the recovery failure, and whether it rejected the promise the
 * call returned rather than throwing synchronously.
 */
async function refusalOf(
  failure: unknown,
  call: () => Promise<unknown>,
): Promise<string> {
  let pending: Promise<unknown>;
  try {
    pending = call();
  } catch (error) {
    return `threw synchronously: ${String(error)}`;
  }
  try {
    await pending;
    return "ran";
  } catch (error) {
    if (!(error instanceof TransactionDoomedError)) {
      return `rejected: ${String(error)}`;
    }
    return error.cause === failure ?
        "TransactionDoomedError(recovery failure)"
      : "TransactionDoomedError(other cause)";
  }
}

const REFUSED = "TransactionDoomedError(recovery failure)";

/** An anchor no fence reads: the doomed transaction refuses the fence first. */
const ANY_ANCHOR = "0" as unknown as EngineRevision;

/** How a synchronous adoption of the doomed transaction ended. */
function refusalOfAdoption(failure: unknown, adopt: () => unknown): string {
  try {
    adopt();
    return "adopted";
  } catch (error) {
    if (!(error instanceof TransactionDoomedError)) {
      return `threw: ${String(error)}`;
    }
    return error.cause === failure ?
        REFUSED
      : "TransactionDoomedError(other cause)";
  }
}

/** The statements a SQLite backend's construction runs to read its bind limit. */
const DRIVER_CONSTRUCTION_PROBE =
  /^(?:PRAGMA compile_options|SELECT sqlite_version\(\) AS version)$/;

class CallerRollback extends Error {}

export function registerDoomedTransactionIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a savepoint unit whose rollback fails dooms its native transaction", () => {
    it("refuses every later call on the transaction, reads included, through its context and a second context before any statement, and a new adoption of it", async () => {
      await withFixture(
        context,
        async ({ connection, root, doom, runUnit, observe }) => {
          const [store] = await createAdapterStoreWithSchema(doomGraph, root);
          const outcome = root.transactionWithNative(
            async (_target, native) => {
              const first = store.withTransaction(native);
              const second = store.withTransaction(native);
              const doomedOperation = enterTransactionOperation(first);
              const failure = await doom(doomedOperation);
              connection.reset();
              const refusals = {
                failure:
                  failure instanceof SavepointRecoveryFailure ?
                    "SavepointRecoveryFailure"
                  : String(failure),
                sameContextWrite: await refusalOf(failure, () =>
                  first.nodes.DoomNote.create({ body: "after" }),
                ),
                sameContextRead: await refusalOf(failure, () =>
                  first.nodes.DoomNote.find(),
                ),
                secondContextWrite: await refusalOf(failure, () =>
                  second.nodes.DoomNote.create({ body: "after" }),
                ),
                secondContextRead: await refusalOf(failure, () =>
                  second.nodes.DoomNote.count(),
                ),
                // The members that run on the context's own operation or its
                // read projection rather than entering one per call.
                backendRead: await refusalOf(failure, () =>
                  first.backend.getNode(doomGraph.id, "DoomNote", "before"),
                ),
                // Refused before the anchor is read, so any anchor serves.
                readSetFence: await refusalOf(failure, () =>
                  first.assertUnchangedSince(ANY_ANCHOR, []),
                ),
                // A unit opened by the operation that was running when the
                // transaction was doomed, which entered before the doom.
                unitOfEnteredOperation: await refusalOf(failure, () =>
                  runUnit(doomedOperation),
                ),
                statements: connection.statements().length,
                // `withTransaction()` returns its context synchronously, so the
                // adoption of a doomed transaction throws.
                newAdoption: refusalOfAdoption(failure, () =>
                  store.withTransaction(native),
                ),
                // Adopting builds a backend over the native handle, and that
                // construction runs the driver's own capability probes (SQLite's
                // bind-limit PRAGMAs) before any session exists. No statement of
                // the transaction's data runs.
                newAdoptionStatements: connection
                  .statements()
                  .map((statement) => statement.text)
                  .filter((text) => !DRIVER_CONSTRUCTION_PROBE.test(text)),
              };
              // The owner of this transaction rolls it back.
              throw Object.assign(new CallerRollback("roll back"), {
                refusals,
              });
            },
          );
          const rolledBack = await outcome.then(
            () => "committed",
            (error: unknown) => error,
          );
          expect(rolledBack).toBeInstanceOf(CallerRollback);
          expect(Reflect.get(requireDefined(rolledBack), "refusals")).toEqual({
            failure: "SavepointRecoveryFailure",
            sameContextWrite: REFUSED,
            sameContextRead: REFUSED,
            secondContextWrite: REFUSED,
            secondContextRead: REFUSED,
            backendRead: REFUSED,
            readSetFence: REFUSED,
            unitOfEnteredOperation: REFUSED,
            statements: 0,
            newAdoption: REFUSED,
            newAdoptionStatements: [],
          });
          expect(await observe()).toEqual({ live: [], recorded: 0 });
        },
      );
    });

    it.each(["transaction", "transactionWithReceipt"] as const)(
      "rolls back store.%s() even when the callback catches the failure and returns, and rejects with the doomed error",
      async (entry) => {
        await withFixture(context, async ({ root, doom, observe }) => {
          const [store] = await createAdapterStoreWithSchema(doomGraph, root);
          let failure: unknown;
          let laterCall: string | undefined;
          const outcome = await store[entry](async (tx) => {
            await tx.nodes.DoomNote.create(
              { body: "before" },
              { id: "before" },
            );
            failure = await doom(enterTransactionOperation(tx));
            laterCall = await refusalOf(failure, () =>
              tx.nodes.DoomNote.create({ body: "after" }),
            );
            return "returned normally";
          }).then(
            (value: unknown) => ({ resolved: value }),
            (error: unknown) => ({ rejected: error }),
          );

          expect(failure).toBeInstanceOf(SavepointRecoveryFailure);
          expect(laterCall).toBe(REFUSED);
          expect("rejected" in outcome).toBe(true);
          const rejection =
            "rejected" in outcome ? outcome.rejected : undefined;
          expect(rejection).toBeInstanceOf(TransactionDoomedError);
          expect((rejection as TransactionDoomedError).cause).toBe(failure);
          // Nothing the transaction wrote committed: not the row written before
          // the unit, and not the captured row whose history the rollback
          // removed.
          expect(await observe()).toEqual({ live: [], recorded: 0 });
        });
      },
    );

    // Savepoint-local state lives on the native transaction, so a unit opened
    // through one adoption restores a capture scope bound on another adoption
    // of the same native transaction, and its failure dooms both.
    it("a unit opened through a second adoption restores a scope bound on the first, and its failure dooms the transaction", async () => {
      await withFixture(context, async ({ root, doom, observe }) => {
        const [store] = await createAdapterStoreWithSchema(doomGraph, root);
        let unit: string | undefined;
        let laterOnFirst: string | undefined;
        await root
          .transactionWithNative(async (_target, native) => {
            const first = store.withTransaction(native);
            const failure = await doom(
              enterTransactionOperation(first),
              enterTransactionOperation(store.withTransaction(native)),
            );
            unit =
              failure instanceof SavepointRecoveryFailure ?
                "SavepointRecoveryFailure"
              : String(failure);
            // The doom raised through the second adoption reaches the first.
            laterOnFirst = await refusalOf(failure, () =>
              first.nodes.DoomNote.count(),
            );
            // The owner rolls back on a failure, as the docs instruct, and
            // commits otherwise.
            if (failure !== "recovered") throw new CallerRollback("roll back");
          })
          .catch((error: unknown) => {
            if (!(error instanceof CallerRollback)) throw error;
          });
        expect({ unit, laterOnFirst, ...(await observe()) }).toEqual({
          unit: "SavepointRecoveryFailure",
          laterOnFirst: REFUSED,
          live: [],
          recorded: 0,
        });
      });
    });

    it("does not doom a transaction whose capture scope captured nothing before the unit that rolled back over its flush", async () => {
      await withFixture(
        context,
        async ({ root, rollBackOverFirstCapture, observe }) => {
          const [store] = await createAdapterStoreWithSchema(doomGraph, root);
          let unit: string | undefined;
          await store.transaction(async (tx) => {
            await tx.nodes.DoomNote.create({ body: "kept" }, { id: "kept" });
            unit = await rollBackOverFirstCapture(
              enterTransactionOperation(tx),
            );
            await tx.nodes.DoomNote.create({ body: "after" }, { id: "after" });
          });
          // Everything the scope captured and flushed was inside the unit, so
          // the engine discarded it and there is nothing to restore.
          expect(unit).toBe("rolled back");
          expect(await observe()).toEqual({
            live: ["after", "kept"],
            recorded: 0,
          });
        },
      );
    });

    it("rolls back a transaction a call opened for itself when its work catches the failure and returns", async () => {
      await withFixture(context, async ({ root, doom, observe }) => {
        let failure: unknown;
        const outcome = await openRootTransaction(root, async (session) => {
          failure = await doom(enterOperation(session));
          return "returned normally";
        }).then(
          (value) => ({ resolved: value }),
          (error: unknown) => ({ rejected: error }),
        );

        expect(failure).toBeInstanceOf(SavepointRecoveryFailure);
        const rejection = "rejected" in outcome ? outcome.rejected : undefined;
        expect(rejection).toBeInstanceOf(TransactionDoomedError);
        expect((rejection as TransactionDoomedError).cause).toBe(failure);
        expect(await observe()).toEqual({ live: [], recorded: 0 });
      });
    });

    it("refuses an adopted history transaction's flush when its callback caught the failure on a caller-owned transaction, which the owner must roll back", async () => {
      await withFixture(
        context,
        async ({ connection, root, doom, observe }) => {
          const historyRoot = requireDefined(connection.backends[1]);
          const [plain] = await createAdapterStoreWithSchema(doomGraph, root);
          const [history] = await createAdapterStoreWithSchema(
            doomGraph,
            historyRoot,
            { history: true },
          );
          let failure: unknown;
          let adoption: unknown;
          let statementsAfterCallback: number | undefined;
          let recordedCalls: Readonly<Record<string, string>> | undefined;
          const outcome = root.transactionWithNative(
            async (_target, native) => {
              adoption = await history
                .withRecordedTransaction(native, async (tx) => {
                  await tx.nodes.DoomNote.create(
                    { body: "recorded" },
                    { id: "recorded" },
                  );
                  failure = await doom(
                    enterTransactionOperation(plain.withTransaction(native)),
                  );
                  connection.reset();
                  // The recorded transaction's own members, refused before any
                  // statement like every other call.
                  recordedCalls = {
                    upsertBatch: await refusalOf(failure, () =>
                      tx.writeNodeUpsertBatch([
                        {
                          kind: "DoomNote",
                          id: asNodeId("upserted"),
                          props: { body: "u" },
                        },
                      ]),
                    ),
                    revisionRequest: await refusalOf(failure, async () => {
                      tx.requestRecordedRevision();
                      await Promise.resolve();
                    }),
                  };
                  return "returned normally";
                })
                .then(
                  () => "resolved",
                  (error: unknown) => error,
                );
              statementsAfterCallback = connection.statements().length;
              // The adoption cannot roll back what it does not own: the owner
              // of this transaction does.
              throw new CallerRollback("roll back");
            },
          );
          await expect(outcome).rejects.toBeInstanceOf(CallerRollback);

          expect(failure).toBeInstanceOf(SavepointRecoveryFailure);
          expect(recordedCalls).toEqual({
            upsertBatch: REFUSED,
            revisionRequest: REFUSED,
          });
          expect(adoption).toBeInstanceOf(TransactionDoomedError);
          expect((adoption as TransactionDoomedError).cause).toBe(failure);
          // No flush or instant read ran after the callback.
          expect(statementsAfterCallback).toBe(0);
          expect(await observe()).toEqual({ live: [], recorded: 0 });
          expect(await observe(historyRoot)).toEqual({ live: [], recorded: 0 });
        },
        2,
      );
    });
  });
}
