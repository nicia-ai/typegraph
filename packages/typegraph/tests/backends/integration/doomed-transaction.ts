/**
 * A TypeGraph savepoint unit whose rollback fails dooms its native
 * transaction, and a callback that catches the failure cannot commit what the
 * unit left applied.
 *
 * Either part of the rollback can fail. A recorded-capture scope captured a
 * live row before the unit opened, then flushed inside the unit: the unit's
 * rollback removes the history rows the flush wrote and keeps the live row,
 * and restoring the sealed scope fails (`doom`). Or the adapter refuses to
 * send `ROLLBACK TO SAVEPOINT` after a batch delete applied its rows, so the
 * rows stay deleted on the transaction (`refusingSavepointRollback`). Either
 * way the unit raises `SavepointRecoveryFailure`. Every case below CATCHES
 * that failure and carries on, and then reads what the database holds once
 * the transaction has ended: never the live row without its history, and
 * never part of the failed delete.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  asNodeId,
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../../../src";
import {
  batchPointReadVerdict,
  statementExecutionVerdict,
} from "../../../src/backend/capabilities/resolve";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../../src/backend/drizzle/schema/sqlite";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { SavepointRecoveryFailure } from "../../../src/backend/session-savepoint";
import { createSqliteBackend } from "../../../src/backend/sqlite";
import type {
  AdapterBackend,
  EngineRevision,
  TransactionBackend,
} from "../../../src/backend/types";
import { TransactionDoomedError } from "../../../src/errors";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql, type SqlFragment } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import type * as OperationScopeModule from "../../../src/store/operation-scope";
import {
  enterOperation,
  enterTransactionOperation,
  openRootTransaction,
  openTransactionSession,
  type Operation,
  portOperationEntry,
  type StoreTransactionBackend,
} from "../../../src/store/operation-scope";
import {
  createRecordedTransactionScope,
  runRecordedTransactionSavepoint,
} from "../../../src/store/recorded-capture";
import {
  storeBackend,
  storeRuntime,
  transactionAcquireReadFences,
} from "../../../src/store/runtime-port";
import { requireDefined } from "../../../src/utils/presence";
import { savepointUnitChild } from "../../helpers/savepoint-unit";
import {
  prefixedTableNames,
  type TracedConnection,
  type TracedTableNames,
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

const DoomLink = defineEdge("DoomLink", { schema: z.object({}) });

/** {@link doomGraph} with an edge kind, for the edge collection's reads. */
const doomLinkGraph = defineGraph({
  id: doomGraph.id,
  nodes: { DoomNote: { type: DoomNote } },
  edges: { DoomLink: { type: DoomLink, from: [DoomNote], to: [DoomNote] } },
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
  /** The table names of `root`, the first table set. */
  tableNames: TracedTableNames;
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
  const tableNameSets = Array.from({ length: tableSets }, () =>
    freshTableNames(),
  );
  const connection = await context.openTracedConnection(tableNameSets);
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

  return {
    connection,
    root,
    tableNames: requireDefined(tableNameSets[0]),
    doom,
    runUnit,
    rollBackOverFirstCapture,
    observe,
  };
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

/** The lanes with a backend built over a caller's transaction handle. */
const CALLER_TRANSACTION_DRIVERS: ReadonlySet<string> = new Set([
  "pglite",
  "node-postgres",
  "postgres-js",
  "libsql",
]);

/**
 * A backend built over the caller's transaction handle `native`, on the
 * table set `tableNames`: `createPostgresBackend(tx)` on PostgreSQL, and on
 * libSQL `createSqliteBackend(tx)` in Drizzle transaction mode.
 */
function backendOverCallerHandle(
  driver: string,
  native: unknown,
  tableNames: TracedTableNames,
): AdapterBackend<unknown> {
  return driver === "libsql" ?
      (createSqliteBackend(native as never, {
        tables: createSqliteTables(tableNames),
        executionProfile: { transactionMode: "drizzle" },
      }) as AdapterBackend<unknown>)
    : (createPostgresBackend(native as never, {
        tables: createPostgresTables(tableNames),
      }) as AdapterBackend<unknown>);
}

/** How a call ended: its doom refusal and that refusal's cause, or how else. */
async function doomOutcomeOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
    return "ran";
  } catch (error) {
    return doomRejectionOf(error);
  }
}

/** A rejection as {@link doomOutcomeOf} reports it. */
function doomRejectionOf(error: unknown): string {
  if (!(error instanceof TransactionDoomedError)) {
    return `rejected: ${String(error)}`;
  }
  return error.cause instanceof SavepointRecoveryFailure ?
      "TransactionDoomedError(SavepointRecoveryFailure)"
    : `TransactionDoomedError(${String(error.cause)})`;
}

const DOOMED_BY_RECOVERY = "TransactionDoomedError(SavepointRecoveryFailure)";

/** The name of what a call rejected with, unwrapping nothing. */
function rejectionName(error: unknown): string {
  return error instanceof Error ? error.name : String(error);
}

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

/** A transaction context a hook retained, as the hook calls it. */
type RetainedContext = Readonly<{
  nodes: Readonly<{
    DoomNote: Readonly<{ find: () => Promise<unknown> }>;
  }>;
}>;

/** The SQL text of a statement TypeGraph hands a transaction backend. */
function statementText(query: SqlFragment): string {
  return query.chunks
    .map((chunk) => (chunk.kind === "text" ? chunk.value : "?"))
    .join("");
}

type RefusedRollback = Readonly<{
  /** `root`, whose every transaction (owned or adopted) is faulted. */
  backend: AdapterBackend<unknown>;
  /**
   * Arms the fault: the next batch node delete applies its rows and then
   * fails, and the adapter rejects the `ROLLBACK TO SAVEPOINT` that follows
   * before sending it.
   */
  arm: () => void;
  /** Arms only the rollback fault: the next savepoint rollback is rejected. */
  armRollback: () => void;
  /** The rollback statements the adapter rejected. */
  refused: () => readonly string[];
}>;

/**
 * `root` with an adapter that refuses to send a savepoint rollback: the SQL
 * recovery of the unit fails, not a capture restore, and the deleted rows
 * stay deleted on the transaction.
 */
function refusingSavepointRollback(
  root: AdapterBackend<unknown>,
): RefusedRollback {
  let deleteArmed = false;
  let rollbackArmed = false;
  const refused: string[] = [];
  function decorate(raw: TransactionBackend): TransactionBackend {
    const executeStatement = requireDefined(raw.executeStatement);
    const hardDeleteNodesBatch = requireDefined(raw.hardDeleteNodesBatch);
    return deriveBackend(raw, {
      executeStatement: (query) => {
        const text = statementText(query);
        if (rollbackArmed && text.startsWith("ROLLBACK TO SAVEPOINT")) {
          rollbackArmed = false;
          refused.push(text);
          return Promise.reject(
            new Error("the adapter refused to send the savepoint rollback"),
          );
        }
        return executeStatement(query);
      },
      hardDeleteNodesBatch: async (...args) => {
        const result = await hardDeleteNodesBatch(...args);
        if (deleteArmed) {
          deleteArmed = false;
          rollbackArmed = true;
          throw new Error("injected failure after the batch delete applied");
        }
        return result;
      },
    });
  }
  return {
    backend: deriveBackend(root, {
      transaction: (fn, options) =>
        root.transaction((raw) => fn(decorate(raw)), options),
      transactionWithNative: (fn, options) =>
        root.transactionWithNative(
          (raw, native) => fn(decorate(raw), native),
          options,
        ),
      adoptTransaction: (external) => decorate(root.adoptTransaction(external)),
    }),
    arm: () => {
      deleteArmed = true;
    },
    armRollback: () => {
      rollbackArmed = true;
    },
    refused: () => [...refused],
  };
}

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

    // A backend built over the caller's transaction handle admits each of
    // its members as a call of that native transaction, by the same start
    // predicate a Store call is admitted by: on a doomed transaction its
    // reads, its writes, its own transactions and a Store over it are all
    // refused with the recovery failure as cause, before any statement.
    it.runIf(CALLER_TRANSACTION_DRIVERS.has(context.driver))(
      "refuses every member of a backend built over the doomed transaction's handle, and a Store over it, before any statement",
      async () => {
        await withFixture(
          context,
          async ({ connection, root, tableNames, doom, observe }) => {
            const [store] = await createAdapterStoreWithSchema(doomGraph, root);
            const outcome = root.transactionWithNative(
              async (_target, native) => {
                const overCaller = backendOverCallerHandle(
                  context.driver,
                  native,
                  tableNames,
                );
                const failure = await doom(
                  enterTransactionOperation(store.withTransaction(native)),
                );
                connection.reset();
                const refusals = {
                  read: await refusalOf(failure, () =>
                    overCaller.getNode(doomGraph.id, "DoomNote", "before"),
                  ),
                  write: await refusalOf(failure, () =>
                    overCaller.insertNode(doomNote("over-caller")),
                  ),
                  transaction: await refusalOf(failure, () =>
                    overCaller.transaction(() => Promise.resolve()),
                  ),
                  storeWrite: await refusalOf(failure, () =>
                    createAdapterStore(
                      doomGraph,
                      overCaller,
                    ).nodes.DoomNote.create({ body: "after" }),
                  ),
                  statements: connection
                    .statements()
                    .map((statement) => statement.text)
                    .filter((text) => !DRIVER_CONSTRUCTION_PROBE.test(text)),
                };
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
            expect(Reflect.get(requireDefined(rolledBack), "refusals")).toEqual(
              {
                read: REFUSED,
                write: REFUSED,
                transaction: REFUSED,
                storeWrite: REFUSED,
                statements: [],
              },
            );
            expect(await observe()).toEqual({ live: [], recorded: 0 });
          },
        );
      },
    );

    // The doom is the native transaction's, so it reaches every binding of
    // it, not only the contexts of the Store whose unit failed: another
    // Store's context adopted before the doom, an operation that context
    // entered before it (the unit it then tries to open), and an adoption of
    // the transaction made after it.
    it("refuses a second binding's calls and units, and a second adoption, on the doomed transaction before any statement", async () => {
      await withFixture(
        context,
        async ({ connection, root, doom, runUnit, observe }) => {
          const [store] = await createAdapterStoreWithSchema(doomGraph, root);
          const [other] = await createAdapterStoreWithSchema(doomGraph, root);
          const outcome = root.transactionWithNative(
            async (_target, native) => {
              const otherContext = other.withTransaction(native);
              const otherOperation = enterTransactionOperation(otherContext);
              const failure = await doom(
                enterTransactionOperation(store.withTransaction(native)),
              );
              connection.reset();
              let callbackRan = false;
              const refusals = {
                failure:
                  failure instanceof SavepointRecoveryFailure ?
                    "SavepointRecoveryFailure"
                  : String(failure),
                otherWrite: await refusalOf(failure, () =>
                  otherContext.nodes.DoomNote.create({ body: "after" }),
                ),
                otherRead: await refusalOf(failure, () =>
                  otherContext.nodes.DoomNote.find(),
                ),
                otherBulkHardDelete: await refusalOf(failure, () =>
                  otherContext.nodes.DoomNote.bulkHardDelete([
                    asNodeId("captured-before"),
                  ]),
                ),
                otherUnitOfEnteredOperation: await refusalOf(failure, () =>
                  runUnit(otherOperation),
                ),
                otherAdoption: refusalOfAdoption(failure, () =>
                  other.withTransaction(native),
                ),
                otherRecordedAdoption: await refusalOf(failure, () =>
                  other.withRecordedTransaction(native, async () => {
                    callbackRan = true;
                    await Promise.resolve();
                  }),
                ),
                callbackRan,
                statements: connection
                  .statements()
                  .map((statement) => statement.text)
                  .filter((text) => !DRIVER_CONSTRUCTION_PROBE.test(text)),
              };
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
            otherWrite: REFUSED,
            otherRead: REFUSED,
            otherBulkHardDelete: REFUSED,
            otherUnitOfEnteredOperation: REFUSED,
            otherAdoption: REFUSED,
            otherRecordedAdoption: REFUSED,
            callbackRan: false,
            statements: [],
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

    // Capture checkpoints are registered on the native transaction's state,
    // which every adoption of it shares, not on one adoption's binding: a
    // unit opened through the second adoption checkpoints the scope the
    // first bound, so its rollback over that scope's flush fails recovery and
    // dooms the transaction instead of leaving the live row without history.
    it("fails recovery of a unit opened through a second adoption over a scope the first bound, and dooms the transaction for both", async () => {
      await withFixture(context, async ({ root, doom, observe }) => {
        const [store] = await createAdapterStoreWithSchema(doomGraph, root);
        let unit: string | undefined;
        let laterOnFirst: string | undefined;
        let failure: unknown;
        await root
          .transactionWithNative(async (_target, native) => {
            const first = store.withTransaction(native);
            failure = await doom(
              enterTransactionOperation(first),
              enterTransactionOperation(store.withTransaction(native)),
            );
            unit =
              failure instanceof SavepointRecoveryFailure ?
                "SavepointRecoveryFailure"
              : String(failure);
            laterOnFirst = await refusalOf(failure, () =>
              first.nodes.DoomNote.create({ body: "after" }, { id: "after" }),
            );
            // The owner rolls back on a failure, as the docs instruct.
            throw new CallerRollback("roll back");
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

    it("rolls back store.transaction() whose two adoptions of tx.sql doom it, when the callback catches the failure and returns", async () => {
      await withFixture(context, async ({ root, doom, observe }) => {
        const [store] = await createAdapterStoreWithSchema(doomGraph, root);
        let failure: unknown;
        const outcome = await store
          .transaction(async (tx) => {
            const native = requireDefined(
              (tx as Readonly<{ sql?: unknown }>).sql,
            );
            failure = await doom(
              enterTransactionOperation(store.withTransaction(native)),
              enterTransactionOperation(store.withTransaction(native)),
            );
            return "returned normally";
          })
          .then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
        expect({
          failure:
            failure instanceof SavepointRecoveryFailure ?
              "SavepointRecoveryFailure"
            : String(failure),
          outcome,
          ...(await observe()),
        }).toEqual({
          failure: "SavepointRecoveryFailure",
          outcome: "TransactionDoomedError(SavepointRecoveryFailure)",
          // No live row survives without its history.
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

    it.each(["transaction", "transactionWithReceipt"] as const)(
      "rolls back store.%s() when the adapter refuses a batch delete's savepoint rollback and the callback catches the failure",
      async (entry) => {
        await withFixture(context, async ({ root, observe }) => {
          const faulted = refusingSavepointRollback(root);
          const [store] = await createAdapterStoreWithSchema(
            doomGraph,
            faulted.backend,
          );
          await store.nodes.DoomNote.bulkCreate([
            { props: { body: "s1" }, id: "s1" },
            { props: { body: "s2" }, id: "s2" },
          ]);
          let failure: string | undefined;
          let laterRead: string | undefined;
          let laterWrite: string | undefined;
          const outcome = await store[entry](async (tx) => {
            faulted.arm();
            failure = await tx.nodes.DoomNote.bulkHardDelete([
              asNodeId("s1"),
              asNodeId("s2"),
            ]).then(
              () => "deleted",
              (error: unknown) => rejectionName(error),
            );
            laterRead = await doomOutcomeOf(() => tx.nodes.DoomNote.count());
            laterWrite = await doomOutcomeOf(() =>
              tx.nodes.DoomNote.create({ body: "after" }, { id: "after" }),
            );
            return "returned normally";
          }).then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
          expect({
            failure,
            refusedRollbacks: faulted.refused().length,
            laterRead,
            laterWrite,
            outcome,
            ...(await observe()),
          }).toEqual({
            failure: "SavepointRecoveryFailure",
            refusedRollbacks: 1,
            laterRead: DOOMED_BY_RECOVERY,
            laterWrite: DOOMED_BY_RECOVERY,
            outcome: DOOMED_BY_RECOVERY,
            // Nothing of the failed delete committed.
            live: ["s1", "s2"],
            recorded: 0,
          });
        });
      },
    );

    it("refuses every later call on a caller-owned transaction when the adapter refuses a batch delete's savepoint rollback and the caller catches the failure", async () => {
      await withFixture(context, async ({ connection, root, observe }) => {
        const faulted = refusingSavepointRollback(root);
        const [store] = await createAdapterStoreWithSchema(
          doomGraph,
          faulted.backend,
        );
        await store.nodes.DoomNote.bulkCreate([
          { props: { body: "s1" }, id: "s1" },
          { props: { body: "s2" }, id: "s2" },
        ]);
        const outcome = faulted.backend.transactionWithNative(
          async (_target, native) => {
            const tx = store.withTransaction(native);
            const second = store.withTransaction(native);
            faulted.arm();
            const failure = await tx.nodes.DoomNote.bulkHardDelete([
              asNodeId("s1"),
              asNodeId("s2"),
            ]).then(
              () => "deleted",
              (error: unknown) => rejectionName(error),
            );
            connection.reset();
            const refusals = {
              failure,
              refusedRollbacks: faulted.refused().length,
              write: await doomOutcomeOf(() =>
                tx.nodes.DoomNote.create({ body: "after" }, { id: "after" }),
              ),
              read: await doomOutcomeOf(() => tx.nodes.DoomNote.find()),
              secondContextRead: await doomOutcomeOf(() =>
                second.nodes.DoomNote.count(),
              ),
              statements: connection.statements().length,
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
          refusedRollbacks: 1,
          write: DOOMED_BY_RECOVERY,
          read: DOOMED_BY_RECOVERY,
          secondContextRead: DOOMED_BY_RECOVERY,
          statements: 0,
        });
        expect(await observe()).toEqual({ live: ["s1", "s2"], recorded: 0 });
      });
    });

    it("refuses a runtime port call another copy of TypeGraph enters over the doomed session's capture surface, before any statement", async () => {
      await withFixture(context, async ({ connection, root, observe }) => {
        const faulted = refusingSavepointRollback(root);
        const [history] = await createAdapterStoreWithSchema(
          doomGraph,
          faulted.backend,
          { history: true },
        );
        await history.nodes.DoomNote.create({ body: "kept" }, { id: "kept" });
        const statements = statementExecutionVerdict(root);
        if (!statements.supported) {
          throw new Error(
            "Every integration lane provides statement execution.",
          );
        }
        // Another copy's operation mint: the registry is reset so the module
        // evaluates afresh, as an ES module and a CommonJS build of one
        // release do in one process. Its operation carries that copy's keys,
        // so this copy reads only the capture surface it was opened over.
        vi.resetModules();
        const foreign: typeof OperationScopeModule =
          await import("../../../src/store/operation-scope");
        expect(foreign.portOperationEntry).not.toBe(portOperationEntry);
        const runtime = storeRuntime(history);
        let inside: Readonly<Record<string, unknown>> | undefined;
        const outcome = await storeBackend(history)
          .transaction(async (surface) => {
            const foreignOperation = foreign.enterTargetOperation(
              surface,
            ) as Operation;
            // This copy's session of the surface runs a unit whose savepoint
            // rollback the adapter refuses: the session's transaction is
            // doomed.
            const owned = portOperationEntry(foreignOperation) as Operation;
            faulted.armRollback();
            const unit = await runRecordedTransactionSavepoint(
              owned,
              owned.control,
              statements,
              "test_foreign_unit",
              () =>
                Promise.resolve({
                  action: "rollback",
                  value: undefined,
                  cause: new Error("refused"),
                }),
            ).then(
              () => "recovered",
              (error: unknown) => rejectionName(error),
            );
            connection.reset();
            const write = await doomOutcomeOf(() =>
              runtime.deleteNodeWithPolicy(foreignOperation, {
                kind: "DoomNote",
                id: "kept",
              }),
            );
            inside = {
              unit,
              refusedRollbacks: faulted.refused().length,
              write,
              statements: connection.statements().length,
            };
            connection.reset();
            return "returned normally";
          })
          .then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
        const { live } = await observe();
        expect({
          ...inside,
          outcome,
          // The overlay's commit path issues no flush on the doomed
          // transaction before it rolls back.
          flushStatements: connection
            .statements()
            .filter((statement) => /\bINSERT\b/i.test(statement.text)).length,
          live,
        }).toEqual({
          unit: "SavepointRecoveryFailure",
          refusedRollbacks: 1,
          write: DOOMED_BY_RECOVERY,
          statements: 0,
          outcome: DOOMED_BY_RECOVERY,
          flushStatements: 0,
          live: ["kept"],
        });
      });
    });

    it("refuses a read an error hook starts while a unit's failed rollback is reported, before it issues a statement", async () => {
      await withFixture(context, async ({ connection, root, observe }) => {
        const faulted = refusingSavepointRollback(root);
        let retained: RetainedContext | undefined;
        let hookRead: Promise<string> | undefined;
        let statementsAtHook = 0;
        const [store] = await createAdapterStoreWithSchema(
          doomGraph,
          faulted.backend,
          {
            hooks: {
              onError: () => {
                if (retained === undefined) return;
                const tx = retained;
                retained = undefined;
                statementsAtHook = connection.statements().length;
                hookRead = doomOutcomeOf(() => tx.nodes.DoomNote.find());
              },
            },
          },
        );
        const statements = statementExecutionVerdict(root);
        if (!statements.supported) {
          throw new Error(
            "Every integration lane provides statement execution.",
          );
        }
        let unit: string | undefined;
        const outcome = await store
          .transaction(async (tx) => {
            const operation = enterTransactionOperation(tx);
            unit = await runRecordedTransactionSavepoint(
              operation,
              operation.backend,
              statements,
              "test_hooked_unit",
              async () => {
                // A write the unit's own call composes: a call of the
                // context's own would be refused inside the unit.
                await savepointUnitChild(tx, operation).nodes.DoomNote.create(
                  { body: "discarded" },
                  { id: "discarded" },
                );
                // The create succeeded inside the unit, so its rollback reports
                // it to `onError`; the hook reads through the context.
                retained = tx;
                faulted.armRollback();
                return {
                  action: "rollback",
                  value: "rolled back",
                  cause: new Error("refused"),
                };
              },
            ).catch((error: unknown) => rejectionName(error));
            return "returned normally";
          })
          .then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
        const read = await requireDefined(hookRead);
        expect({
          unit,
          refusedRollbacks: faulted.refused().length,
          read,
          hookStatements: connection
            .statements()
            .slice(statementsAtHook)
            .map((statement) => statement.text)
            .filter((text) => /\bSELECT\b/i.test(text)).length,
          outcome,
          ...(await observe()),
        }).toEqual({
          unit: "SavepointRecoveryFailure",
          refusedRollbacks: 1,
          read: DOOMED_BY_RECOVERY,
          hookStatements: 0,
          outcome: DOOMED_BY_RECOVERY,
          live: [],
          recorded: 0,
        });
      });
    });

    // A collection read member enters no operation of its own: each is
    // admitted where it hands the context's held backend its first statement.
    it("refuses every read member of a node and an edge collection on a doomed transaction, before any statement", async () => {
      await withFixture(context, async ({ connection, root, observe }) => {
        const faulted = refusingSavepointRollback(root);
        const [store] = await createAdapterStoreWithSchema(
          doomLinkGraph,
          faulted.backend,
        );
        await store.nodes.DoomNote.bulkCreate([
          { props: { body: "s1" }, id: "s1" },
          { props: { body: "s2" }, id: "s2" },
          { props: { body: "a1" }, id: "a1" },
          { props: { body: "a2" }, id: "a2" },
        ]);
        const a1 = { kind: "DoomNote", id: "a1" } as const;
        const a2 = { kind: "DoomNote", id: "a2" } as const;
        await store.edges.DoomLink.create(a1, a2, {}, { id: "l1" });
        let refusals: Readonly<Record<string, unknown>> | undefined;
        const outcome = await store
          .transaction(async (tx) => {
            faulted.arm();
            const failure = await tx.nodes.DoomNote.bulkHardDelete([
              asNodeId("s1"),
              asNodeId("s2"),
            ]).then(
              () => "deleted",
              (error: unknown) => rejectionName(error),
            );
            connection.reset();
            const nodes = tx.nodes.DoomNote;
            const edges = tx.edges.DoomLink;
            refusals = {
              failure,
              nodeGetById: await doomOutcomeOf(() =>
                nodes.getById(asNodeId("a1")),
              ),
              nodeGetByIds: await doomOutcomeOf(() =>
                nodes.getByIds([asNodeId("a1")]),
              ),
              nodeFind: await doomOutcomeOf(() => nodes.find()),
              nodeCount: await doomOutcomeOf(() => nodes.count()),
              // Reads the existing row before it enters its write.
              nodeUpsertById: await doomOutcomeOf(() =>
                nodes.upsertById("a1", { body: "after" }),
              ),
              edgeGetById: await doomOutcomeOf(() =>
                edges.getById(asEdgeId("l1")),
              ),
              edgeGetByIds: await doomOutcomeOf(() =>
                edges.getByIds([asEdgeId("l1")]),
              ),
              edgeFind: await doomOutcomeOf(() => edges.find()),
              edgeCount: await doomOutcomeOf(() => edges.count()),
              edgeFindFrom: await doomOutcomeOf(() => edges.findFrom(a1)),
              edgeFindTo: await doomOutcomeOf(() => edges.findTo(a2)),
              edgeBulkFindFrom: await doomOutcomeOf(() =>
                edges.bulkFindFrom([a1]),
              ),
              edgeBulkFindTo: await doomOutcomeOf(() => edges.bulkFindTo([a2])),
              edgeFindByEndpoints: await doomOutcomeOf(() =>
                edges.findByEndpoints(a1, a2),
              ),
              statements: connection.statements().length,
            };
            return "returned normally";
          })
          .then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
        expect({ refusals, outcome, ...(await observe()) }).toEqual({
          refusals: {
            failure: "SavepointRecoveryFailure",
            nodeGetById: DOOMED_BY_RECOVERY,
            nodeGetByIds: DOOMED_BY_RECOVERY,
            nodeFind: DOOMED_BY_RECOVERY,
            nodeCount: DOOMED_BY_RECOVERY,
            nodeUpsertById: DOOMED_BY_RECOVERY,
            edgeGetById: DOOMED_BY_RECOVERY,
            edgeGetByIds: DOOMED_BY_RECOVERY,
            edgeFind: DOOMED_BY_RECOVERY,
            edgeCount: DOOMED_BY_RECOVERY,
            edgeFindFrom: DOOMED_BY_RECOVERY,
            edgeFindTo: DOOMED_BY_RECOVERY,
            edgeBulkFindFrom: DOOMED_BY_RECOVERY,
            edgeBulkFindTo: DOOMED_BY_RECOVERY,
            edgeFindByEndpoints: DOOMED_BY_RECOVERY,
            statements: 0,
          },
          outcome: DOOMED_BY_RECOVERY,
          live: ["a1", "a2", "s1", "s2"],
          recorded: 0,
        });
      });
    });

    // The read-only branch of a read's fences runs on the context's own
    // operation rather than entering one, so it is admitted itself.
    it("refuses a read-only transaction's read fences once a unit's failed rollback dooms it, before any statement", async () => {
      await withFixture(context, async ({ connection, root }) => {
        const faulted = refusingSavepointRollback(root);
        const [store] = await createAdapterStoreWithSchema(
          doomGraph,
          faulted.backend,
        );
        const statements = statementExecutionVerdict(root);
        if (!statements.supported) {
          throw new Error(
            "Every integration lane provides statement execution.",
          );
        }
        let unit: string | undefined;
        let fences: string | undefined;
        let fenceStatements: number | undefined;
        const outcome = await store
          .transaction(
            async (tx) => {
              const operation = enterTransactionOperation(tx);
              faulted.armRollback();
              unit = await runRecordedTransactionSavepoint(
                operation,
                operation.backend,
                statements,
                "test_read_only_unit",
                () =>
                  Promise.resolve({
                    action: "rollback",
                    value: undefined,
                    cause: new Error("refused"),
                  }),
              ).then(
                () => "rolled back",
                (error: unknown) => rejectionName(error),
              );
              connection.reset();
              fences = await doomOutcomeOf(() =>
                transactionAcquireReadFences(
                  tx,
                  "provenance.holding(tx)",
                  operation,
                ),
              );
              fenceStatements = connection.statements().length;
              return "returned normally";
            },
            { accessMode: "read_only" },
          )
          .then(
            () => "committed",
            (error: unknown) => doomRejectionOf(error),
          );
        expect({
          unit,
          refusedRollbacks: faulted.refused().length,
          fences,
          fenceStatements,
          outcome,
        }).toEqual({
          unit: "SavepointRecoveryFailure",
          refusedRollbacks: 1,
          fences: DOOMED_BY_RECOVERY,
          fenceStatements: 0,
          outcome: DOOMED_BY_RECOVERY,
        });
      });
    });
  });

  // Every commit path of a transaction a bundled adapter opened consults the
  // doom decision before its COMMIT, not only a Store that opened it: the
  // adapter's own `transaction()`, `transactionWithNative()` (whose callback
  // may adopt the handle it is given) and `schemaWriteTransaction()` roll
  // back instead, and reject with the doom.
  describe("a transaction a bundled adapter opened refuses its commit once doomed", () => {
    type AdapterOpener = Readonly<{
      name: string;
      run: (
        root: AdapterBackend<unknown>,
        adopt: (native: unknown) => Operation,
        work: (operation: Operation) => Promise<void>,
      ) => Promise<unknown>;
    }>;
    const openers: readonly AdapterOpener[] = [
      {
        name: "transaction()",
        run: (root, _store, work) =>
          root.transaction(async (transaction) => {
            await work(
              enterOperation(
                openTransactionSession(transaction as StoreTransactionBackend),
              ),
            );
            return "returned normally";
          }),
      },
      {
        name: "transactionWithNative() whose callback adopts its handle",
        run: (root, adopt, work) =>
          root.transactionWithNative(async (_transaction, native) => {
            await work(adopt(native));
            return "returned normally";
          }),
      },
      {
        name: "schemaWriteTransaction()",
        run: (root, _store, work) =>
          requireDefined(root.schemaWriteTransaction)(
            doomGraph.id,
            async (transaction) => {
              await work(
                enterOperation(
                  openTransactionSession(
                    transaction as unknown as StoreTransactionBackend,
                  ),
                ),
              );
              return "returned normally";
            },
          ),
      },
    ];
    for (const opener of openers) {
      it(`rolls back ${opener.name} when its callback catches the failure that doomed it and returns`, async () => {
        await withFixture(context, async ({ root, doom, observe }) => {
          const [store] = await createAdapterStoreWithSchema(doomGraph, root);
          let failure: unknown;
          const outcome = await opener
            .run(
              root,
              (native) =>
                enterTransactionOperation(store.withTransaction(native)),
              async (operation) => {
                failure = await doom(operation);
              },
            )
            .then(
              (value) => ({ resolved: value }),
              (error: unknown) => ({ rejected: error }),
            );
          const rejection =
            "rejected" in outcome ? outcome.rejected : undefined;
          expect({
            failure:
              failure instanceof SavepointRecoveryFailure ?
                "SavepointRecoveryFailure"
              : String(failure),
            outcome:
              rejection === undefined ? "committed"
              : (
                rejection instanceof TransactionDoomedError &&
                rejection.cause === failure
              ) ?
                "TransactionDoomedError(recovery failure)"
              : `rejected: ${rejectionName(rejection)}`,
            // Nothing the transaction wrote, before or inside the unit, was
            // committed.
            ...(await observe()),
          }).toEqual({
            failure: "SavepointRecoveryFailure",
            outcome: REFUSED,
            live: [],
            recorded: 0,
          });
        });
      });
    }
  });
}
