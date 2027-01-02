/**
 * A transaction TypeGraph opened commits only when it is still the open,
 * healthy transaction TypeGraph began, and says so when it cannot tell.
 *
 * On PostgreSQL, a statement that fails inside a transaction aborts the whole
 * transaction even when the callback catches the error, and the server answers
 * the closing `COMMIT` with a rollback that most drivers report as success. A
 * callback that catches such a failure and returns normally must therefore see
 * its transaction reject — never resolve with nothing saved.
 *
 * Which error it sees depends on whether the native handle (`tx.sql`) was
 * read. Never read: the transaction cannot have been ended or replaced, so the
 * database's reply to its `COMMIT` (or postgres-js refusing to commit) is the
 * outcome, and it rejects with a `TransactionRolledBackError` whose cause is
 * the first engine error, and re-runs under `retry` when any engine error it observed was a
 * conflict. Read: the callback could have committed TypeGraph's transaction
 * and begun another, and an aborted transaction cannot be queried, so the
 * attempt commits only with its marker read back and is otherwise a
 * `TransactionOutcomeUnknownError` that never re-runs, whatever its cause.
 * Both follow from the backend's declared `commitOutcome` evidence
 * (`"commit-reply"`). SQLite (`"statement-scoped"`) keeps the transaction
 * usable after a failed statement, so the same callbacks commit there,
 * exactly as before.
 *
 * Each case provokes the failure through a different statement path — a write
 * with no application-side pre-check, a read, the native SQL handle, a
 * schema preflight — or ends the transaction through the native handle.
 */
import { sql as drizzleSql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  TransactionOutcomeUnknownError,
  TransactionRolledBackError,
  ValidationError,
} from "../../../src";
import { resolveRegisteredAtomicSqlBatchExecutor } from "../../../src/backend/capabilities/atomic-sql-program";
import { transactionReplayRequired } from "../../../src/backend/capabilities/retried-unit";
import {
  backendDerivationChain,
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createPostgresTransactionBackend } from "../../../src/backend/postgres";
import {
  type AdapterBackend,
  type BackendCapabilities,
  type GraphBackend,
  type TransactionBackend,
} from "../../../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionDoomedError,
} from "../../../src/errors";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledSelectSql,
} from "../../../src/query/sql-intent";
import { runRecordedTransactionSavepoint } from "../../../src/store/recorded-capture";
import { requireDefined } from "../../../src/utils/presence";
import { isSerializationFailure } from "../../../src/utils/sql-errors";
import {
  savepointUnitChild,
  savepointUnitEntry,
} from "../../helpers/savepoint-unit";
import { prefixedTableNames } from "../../helpers/traced-connection";
import { type IntegrationTestContext } from "./test-context";
import { savepointStatements } from "./transaction-session-hazards";

const OutcomeNote = defineNode("OutcomeNote", {
  schema: z.object({ body: z.string() }),
});
const outcomeLink = defineEdge("outcomeLink", {
  schema: z.object({}),
});

const outcomeGraph = defineGraph({
  id: "transaction_commit_outcome",
  nodes: { OutcomeNote: { type: OutcomeNote } },
  edges: {
    outcomeLink: { type: outcomeLink, from: [OutcomeNote], to: [OutcomeNote] },
  },
});

/** A statement every engine refuses: the relation does not exist. */
const MISSING_RELATION_SQL = "SELECT * FROM transaction_outcome_missing_table";

/** A statement PostgreSQL refuses with a serialization failure (40001). */
const POSTGRES_CONFLICT_SQL =
  "DO $$ BEGIN RAISE EXCEPTION 'synthetic conflict' USING ERRCODE = 'serialization_failure'; END $$";

const SQL_STATE = /^[\dA-Z]{5}$/;

/** The SQLSTATE of the first engine error in `error`'s cause chain. */
function engineCodeOf(error: unknown): string | undefined {
  let link: unknown = error;
  for (let depth = 0; depth < 10 && link !== undefined; depth += 1) {
    if (typeof link !== "object" || link === null) return undefined;
    const code: unknown = Reflect.get(link, "code");
    if (typeof code === "string" && SQL_STATE.test(code)) return code;
    link = Reflect.get(link, "cause");
  }
  return undefined;
}

type NativeStatementRunner = Readonly<{
  execute?: (query: ReturnType<typeof drizzleSql.raw>) => Promise<unknown>;
  run?: (query: ReturnType<typeof drizzleSql.raw>) => Promise<unknown>;
  transaction?: (
    body: (savepoint: NativeStatementRunner) => Promise<unknown>,
  ) => Promise<unknown>;
}>;

/**
 * The native Drizzle handle (`tx.sql`) of an adapter Store's transaction
 * context. The integration Stores are adapter Stores, typed generically here.
 */
function nativeHandleOf(transactionContext: object): unknown {
  return Reflect.get(transactionContext, "sql");
}

/** Runs one query through a callback's native Drizzle handle. */
async function runNativeQuery(
  native: unknown,
  query: ReturnType<typeof drizzleSql.raw>,
): Promise<unknown> {
  const runner = native as NativeStatementRunner;
  if (runner.execute !== undefined) return runner.execute(query);
  if (runner.run !== undefined) return runner.run(query);
  throw new Error("The transaction context exposes no native SQL handle.");
}

function runNative(native: unknown, statement: string): Promise<unknown> {
  return runNativeQuery(native, drizzleSql.raw(statement));
}

/** Settles `promise`, returning its failure, and fails if it succeeded. */
async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("The statement was expected to fail.");
    },
    (error: unknown) => error,
  );
}

/**
 * Runs `statement` inside a savepoint the caller opens on its native handle,
 * and returns its failure after the savepoint rolled back past it. With a
 * session marker (PostgreSQL) that is Drizzle's nested transaction, which
 * every bundled driver implements as a savepoint; SQLite takes the savepoint
 * statements directly.
 */
async function failInsideNativeSavepoint(
  native: unknown,
  usesSessionMarker: boolean,
  statement: string,
): Promise<unknown> {
  if (usesSessionMarker) {
    const runner = native as NativeStatementRunner;
    return failureOf(
      runner.transaction?.((savepoint) => runNative(savepoint, statement)) ??
        Promise.resolve(),
    );
  }
  await runNative(native, "SAVEPOINT caller_recovery");
  const failure = await failureOf(runNative(native, statement));
  await runNative(native, "ROLLBACK TO SAVEPOINT caller_recovery");
  await runNative(native, "RELEASE SAVEPOINT caller_recovery");
  return failure;
}

/**
 * The same backend, with every transaction's `getNode` a managed read that
 * runs `statement` through the transaction's statement queue and finds
 * nothing.
 */
/**
 * Captures the undecorated bundled `TransactionBackend` opened for each
 * transaction without decorating any of its members (a decorated member is
 * effect-bearing under CONTRACT.md Terms + G2), so G4 commit-outcome tests can
 * send a raw statement through the transaction's statement queue without
 * releasing the native handle.
 */
function captureTransactionRead(
  backend: GraphBackend,
  statement: string,
): Readonly<{ backend: GraphBackend; runRead: () => Promise<void> }> {
  let activeTarget: TransactionBackend | undefined;
  return {
    backend: deriveBackend(projectGraphBackend(backend), {
      transaction: (run, options) =>
        backend.transaction((target) => {
          activeTarget = target;
          return run(target);
        }, options),
    }),
    async runRead() {
      await requireDefined(activeTarget).execute(
        asCompiledSelectSql(sql.raw(statement)),
      );
    },
  };
}

/**
 * {@link captureTransactionRead} for an adapter backend, whose Store
 * transactions also hand the callback the native `tx.sql` handle.
 */
function captureAdapterTransactionReads(
  backend: AdapterBackend<unknown>,
  read: (target: TransactionBackend, id: string) => Promise<unknown>,
): Readonly<{
  backend: AdapterBackend<unknown>;
  runRead: (id: string) => Promise<void>;
}> {
  let activeTarget: TransactionBackend | undefined;
  return {
    backend: deriveBackend(backend, {
      transactionWithNative: (run, options) =>
        backend.transactionWithNative((target, native) => {
          activeTarget = target;
          return run(target, native);
        }, options),
    }),
    async runRead(id) {
      await read(requireDefined(activeTarget), id);
    },
  };
}

/**
 * Simulates a concurrent writer inserting `edgeId` between TypeGraph's G1
 * pre-insert supplied-ID probe (`getEdge`) and the subsequent `INSERT` so
 * PostgreSQL's real `23505` duplicate-key abort path is exercised.
 */
function adapterBackendWithMissedEdgeProbe<TNative>(
  backend: AdapterBackend<TNative>,
  edgeId: string,
): AdapterBackend<TNative> {
  const wrapTarget = (target: TransactionBackend): TransactionBackend =>
    deriveBackend(target, {
      getEdge: (graphId, id) =>
        id === edgeId ?
          Promise.resolve(undefined)
        : target.getEdge(graphId, id),
    });
  return deriveBackend(backend, {
    transaction: (run, options) =>
      backend.transaction((target) => run(wrapTarget(target)), options),
    transactionWithNative: (run, options) =>
      backend.transactionWithNative(
        (target, native) => run(wrapTarget(target), native),
        options,
      ),
  });
}

/**
 * {@link captureTransactionRead} for an adapter backend running one statement.
 */
function captureAdapterTransactionRead(
  backend: AdapterBackend<unknown>,
  statement: string,
): Readonly<{
  backend: AdapterBackend<unknown>;
  runRead: (id: string) => Promise<void>;
}> {
  return captureAdapterTransactionReads(backend, (target) =>
    target.execute(asCompiledSelectSql(sql.raw(statement))),
  );
}

/**
 * Runs `statement` inside TypeGraph's own savepoint on the transaction
 * session `target` (its registered atomic batch), and returns the failure
 * after TypeGraph rolled the savepoint back past it. A session with no atomic
 * batch runs the statement directly.
 */
async function failInsideTypeGraphSavepoint(
  target: TransactionBackend,
  statement: string,
): Promise<unknown> {
  for (const link of backendDerivationChain(target)) {
    const batch = resolveRegisteredAtomicSqlBatchExecutor(
      link as TransactionBackend,
    );
    if (batch !== undefined) {
      return failureOf(batch([{ sql: statement, params: [] }]));
    }
  }
  return failureOf(target.execute(asCompiledSelectSql(sql.raw(statement))));
}

/**
 * How a transaction settled, reduced to plain data so every lane shares one
 * assertion: the value it resolved with, or the error it rejected with and the
 * SQLSTATE of the engine error beneath it.
 */
type Outcome =
  | Readonly<{ kind: "committed"; value: unknown }>
  | Readonly<{
      kind: "rejected";
      errorName: string | undefined;
      engineCode: string | undefined;
      /** `details.reason` of an unknown outcome. */
      reason?: unknown;
      /** `details.conflict` of an unknown outcome. */
      conflict?: boolean;
    }>;

async function outcomeOf(promise: Promise<unknown>): Promise<Outcome> {
  try {
    return { kind: "committed", value: await promise };
  } catch (error) {
    return {
      kind: "rejected",
      errorName: error instanceof Error ? error.name : undefined,
      engineCode: engineCodeOf(error),
      ...(error instanceof TransactionOutcomeUnknownError ?
        { reason: error.details.reason, conflict: error.details.conflict }
      : {}),
    };
  }
}

function rolledBack(engineCode: string): Outcome {
  return {
    kind: "rejected",
    errorName: TransactionRolledBackError.name,
    engineCode,
  };
}

function outcomeUnknown(
  reason: TransactionOutcomeUnknownError["details"]["reason"],
  engineCode?: string,
  // Only an attempt that failed by itself can be reported as a conflict: one
  // the callback ended through the handle may have saved its writes.
  conflict = reason === "native-handle-released" && engineCode === "40001",
): Outcome {
  return {
    kind: "rejected",
    errorName: TransactionOutcomeUnknownError.name,
    engineCode,
    reason,
    conflict,
  };
}

/** What another transaction leaves a callback to reject with. */
const FOREIGN_FAILURES: Readonly<
  Record<string, (backend: AdapterBackend<unknown>) => Promise<unknown>>
> = {
  "the rollback of": (backend) =>
    failureOf(
      backend.transaction((target) =>
        target
          .execute(asCompiledRowsSql(sql.raw(POSTGRES_CONFLICT_SQL)))
          .catch(() => "caught"),
      ),
    ),
  "the request for a fresh": () =>
    Promise.resolve(transactionReplayRequired("batch", "a row came back")),
  "a statement refused (25P02) by": async (backend) => {
    let refusal: unknown;
    await failureOf(
      backend.transactionWithNative(async (_target, native) => {
        await failureOf(runNative(native, MISSING_RELATION_SQL));
        refusal = await failureOf(runNative(native, "SELECT 1"));
      }),
    );
    return refusal;
  },
};

/**
 * Whether the backend decides its commit from a session marker — on the
 * bundled backends, whether a failed statement aborts the transaction.
 */
function usesSessionMarker(
  backend: Readonly<{ capabilities: BackendCapabilities }>,
): boolean {
  return backend.capabilities.execution.commitOutcome === "commit-reply";
}

async function noteBody(
  store: Readonly<{
    nodes: Readonly<{
      OutcomeNote: Readonly<{
        getById: (id: never) => Promise<Readonly<{ body: string }> | undefined>;
      }>;
    }>;
  }>,
  id: string,
): Promise<string | undefined> {
  const note = await store.nodes.OutcomeNote.getById(id as never);
  return note?.body;
}

/**
 * A failure TypeGraph's own savepoint recovers, then a queued read the engine
 * refuses with a conflict, which the callback catches.
 */
async function recoverThenConflict(
  runRead: (id: string) => Promise<void>,
): Promise<void> {
  await runRead("recovered");
  await runRead("conflict").catch(() => "caught");
}

/** A client-side parameter error, then a caught conflict. */
async function failClientSideThenConflict(
  runRead: (id: string) => Promise<void>,
): Promise<void> {
  await runRead("client-side");
  await runRead("conflict").catch(() => "caught");
}

export function registerTransactionCommitOutcomeIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a transaction commits only while it is the transaction TypeGraph opened", () => {
    it("dooms a PostgreSQL transaction after a caught duplicate edge id and keeps SQLite usable", async () => {
      const connection = await context.openTracedConnection([
        prefixedTableNames("outcome_dup"),
      ]);
      const backend = requireDefined(connection.backends[0]);
      try {
        const postgres = usesSessionMarker(backend);
        const id = asEdgeId<typeof outcomeLink>("outcome-duplicate");
        const [store] = await createAdapterStoreWithSchema(
          outcomeGraph,
          postgres ? adapterBackendWithMissedEdgeProbe(backend, id) : backend,
        );
        const from = await store.nodes.OutcomeNote.create({ body: "from" });
        const to = await store.nodes.OutcomeNote.create({ body: "to" });
        await store.edges.outcomeLink.create(from, to, {}, { id });

        const doom = expect.any(TransactionDoomedError) as unknown;
        let refusalCause: unknown;
        const transaction = store.transaction(async (tx) => {
          const sibling = store.withTransaction(nativeHandleOf(tx));
          await tx.nodes.OutcomeNote.create(
            { body: "earlier" },
            { id: "outcome-earlier" },
          );
          // A validation-only refusal keeps native execution available.
          await expect(
            tx.nodes.OutcomeNote.create({ body: 0 } as never),
          ).rejects.toBeInstanceOf(ValidationError);
          expect(await noteBody(tx, "outcome-earlier")).toBe("earlier");
          const duplicate = await tx.edges.outcomeLink
            .create(from, to, {}, { id })
            .catch((error: unknown) => error);
          expect(duplicate).toBeInstanceOf(ValidationError);
          expect(engineCodeOf(duplicate)).toBe(postgres ? "23505" : undefined);

          const mark = connection.statements().length;
          const laterRead = await noteBody(tx, "outcome-earlier").catch(
            (error: unknown) => error,
          );
          const laterWrite = await sibling.nodes.OutcomeNote.create(
            { body: "later" },
            { id: "outcome-later" },
          ).then(
            () => "wrote",
            (error: unknown) => error,
          );
          refusalCause =
            laterRead instanceof TransactionDoomedError ?
              laterRead.cause
            : undefined;
          expect(laterRead).toEqual(postgres ? doom : "earlier");
          expect(laterWrite).toEqual(postgres ? doom : "wrote");
          expect(engineCodeOf(refusalCause)).toBe(
            postgres ? "23505" : undefined,
          );
          expect(
            laterWrite instanceof TransactionDoomedError &&
              laterWrite.cause === refusalCause,
          ).toBe(postgres);
          expect(postgres ? connection.statements().slice(mark) : []).toEqual(
            [],
          );
          return "callback returned";
        });
        const settlement = await transaction.catch((error: unknown) => error);
        expect(settlement).toEqual(postgres ? doom : "callback returned");
        expect(
          settlement instanceof TransactionDoomedError &&
            settlement.cause === refusalCause,
        ).toBe(postgres);
        expect(await noteBody(store, "outcome-earlier")).toBe(
          postgres ? undefined : "earlier",
        );
        expect(await noteBody(store, "outcome-later")).toBe(
          postgres ? undefined : "later",
        );
        expect(await store.edges.outcomeLink.getById(id)).toMatchObject({ id });
        await store.transaction((tx) =>
          tx.nodes.OutcomeNote.create(
            { body: "fresh" },
            { id: "outcome-fresh" },
          ),
        );
        expect(await noteBody(store, "outcome-fresh")).toBe("fresh");
        // An existing TypeGraph unit owns recovery of its failing statement.
        // The duplicate must escape the unit so its driver can roll back.
        await store.transaction(async (tx) => {
          const unit = savepointUnitEntry(tx);
          const child = savepointUnitChild(tx, unit[0]);
          await expect(
            runRecordedTransactionSavepoint(
              ...unit,
              savepointStatements(backend),
              "outcome_duplicate_recovery",
              async () => {
                await child.edges.outcomeLink.create(from, to, {}, { id });
                return { action: "release", value: undefined };
              },
            ),
          ).rejects.toBeInstanceOf(ValidationError);
          await tx.nodes.OutcomeNote.create(
            { body: "after unit" },
            { id: "outcome-after-unit" },
          );
        });
        expect(await noteBody(store, "outcome-after-unit")).toBe("after unit");
      } finally {
        await connection.close();
      }
    });

    it.runIf(
      context.driver === "node-postgres" ||
        context.driver === "postgres-js" ||
        context.driver === "pglite",
    )(
      "recovers an engine-owned savepoint after its callback catches the duplicate",
      async () => {
        const names = prefixedTableNames("nested_947");
        const connection = await context.openTracedConnection([names]);
        const root = requireDefined(connection.backends[0]);
        try {
          const [store] = await createAdapterStoreWithSchema(
            outcomeGraph,
            root,
          );
          const from = await store.nodes.OutcomeNote.create({ body: "from" });
          const to = await store.nodes.OutcomeNote.create({ body: "to" });
          const id = asEdgeId<typeof outcomeLink>("nested-duplicate");
          await store.edges.outcomeLink.create(from, to, {}, { id });
          await root.transactionWithNative(async (_target, native) => {
            const enclosing = store.withTransaction(native);
            await enclosing.nodes.OutcomeNote.create(
              { body: "outer" },
              { id: "nested-outer" },
            );
            const nested = createAdapterStore(
              outcomeGraph,
              adapterBackendWithMissedEdgeProbe(
                createPostgresTransactionBackend(native as never, {
                  tables: createPostgresTables(names),
                }),
                id,
              ),
            );
            let firstCause: unknown;
            const unit = nested.transaction(async (tx) => {
              await tx.nodes.OutcomeNote.create(
                { body: "nested" },
                { id: "nested-before" },
              );
              const mark = connection.statements().length;
              await expect(
                enclosing.nodes.OutcomeNote.create(
                  { body: "sibling" },
                  { id: "nested-sibling" },
                ),
              ).rejects.toBeInstanceOf(TransactionCallRefusedError);
              expect(connection.statements().slice(mark)).toEqual([]);
              const duplicate = await tx.edges.outcomeLink
                .create(from, to, {}, { id })
                .catch((error: unknown) => error);
              expect(duplicate).toBeInstanceOf(ValidationError);
              expect(engineCodeOf(duplicate)).toBe("23505");
              const after = connection.statements().length;
              const refusedRead = await tx.nodes.OutcomeNote.count().catch(
                (error: unknown) => error,
              );
              const refusedWrite = await tx.nodes.OutcomeNote.create(
                { body: "nested" },
                { id: "nested-after" },
              ).catch((error: unknown) => error);
              expect(refusedRead).toBeInstanceOf(TransactionDoomedError);
              expect(refusedWrite).toBeInstanceOf(TransactionDoomedError);
              expect(connection.statements().slice(after)).toEqual([]);
              firstCause =
                refusedRead instanceof TransactionDoomedError ?
                  refusedRead.cause
                : undefined;
              expect(engineCodeOf(firstCause)).toBe("23505");
              expect(
                refusedWrite instanceof TransactionDoomedError &&
                  refusedWrite.cause === firstCause,
              ).toBe(true);
            });
            const settlement = await unit.catch((error: unknown) => error);
            expect(
              settlement instanceof TransactionDoomedError &&
                settlement.cause === firstCause,
            ).toBe(true);
            await enclosing.nodes.OutcomeNote.create(
              { body: "after" },
              { id: "nested-outer-after" },
            );
          });
          expect(await noteBody(store, "nested-before")).toBeUndefined();
          expect(await noteBody(store, "nested-after")).toBeUndefined();
          expect(await noteBody(store, "nested-sibling")).toBeUndefined();
          expect(await noteBody(store, "nested-outer")).toBe("outer");
          expect(await noteBody(store, "nested-outer-after")).toBe("after");
          expect(await store.edges.outcomeLink.getById(id)).toMatchObject({
            id,
          });
        } finally {
          await connection.close();
        }
      },
    );

    it("rejects after a caught failing read on PostgreSQL, and commits on SQLite", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const failingRead = captureTransactionRead(
        store.backend,
        MISSING_RELATION_SQL,
      );
      const failingReadStore = createStore(outcomeGraph, failingRead.backend);

      const outcome = await outcomeOf(
        failingReadStore.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the read" },
            { id: "outcome-before-read" },
          );
          await expect(failingRead.runRead()).rejects.toThrow();
          return "callback returned";
        }),
      );

      expect(outcome).toEqual(
        marked ?
          rolledBack("42P01")
        : { kind: "committed", value: "callback returned" },
      );
      expect(await noteBody(store, "outcome-before-read")).toBe(
        marked ? undefined : "written before the read",
      );
    });

    it("reports an unknown outcome after a caught failing statement on the native handle on PostgreSQL", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the native statement" },
            { id: "outcome-before-native" },
          );
          await expect(
            runNative(nativeHandleOf(tx), MISSING_RELATION_SQL),
          ).rejects.toThrow();
          return "callback returned";
        }),
      );

      // The handle was read, so the aborted transaction cannot be shown to be
      // the one TypeGraph opened: nothing was saved, but the outcome TypeGraph
      // reports is unknown, with the failure as its cause.
      expect(outcome).toEqual(
        marked ?
          outcomeUnknown("native-handle-released", "42P01")
        : { kind: "committed", value: "callback returned" },
      );
      expect(await noteBody(store, "outcome-before-native")).toBe(
        marked ? undefined : "written before the native statement",
      );
    });

    it("commits when the caller's own savepoint rolled back past the failure", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the savepoint" },
            { id: "outcome-before-savepoint" },
          );
          const failure = await failInsideNativeSavepoint(
            nativeHandleOf(tx),
            marked,
            MISSING_RELATION_SQL,
          );
          await tx.nodes.OutcomeNote.create(
            { body: "written after the savepoint" },
            { id: "outcome-after-savepoint" },
          );
          return engineCodeOf(failure);
        }),
      );

      expect(outcome).toEqual({
        kind: "committed",
        value: marked ? "42P01" : undefined,
      });
      expect(await noteBody(store, "outcome-before-savepoint")).toBe(
        "written before the savepoint",
      );
      expect(await noteBody(store, "outcome-after-savepoint")).toBe(
        "written after the savepoint",
      );
    });

    it("does not blame a recovered conflict for the failure that ended the transaction", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await failInsideNativeSavepoint(
            nativeHandleOf(tx),
            marked,
            marked ? POSTGRES_CONFLICT_SQL : MISSING_RELATION_SQL,
          );
          await failureOf(runNative(nativeHandleOf(tx), MISSING_RELATION_SQL));
        }),
      );

      // The conflict is the first engine error, so it stays the cause.
      expect(outcome).toEqual(
        marked ?
          outcomeUnknown("native-handle-released", "40001", false)
        : { kind: "committed", value: undefined },
      );
    });

    it("retries a serialization failure, caught or not, when the native handle was never read", async () => {
      const store = await context.createStore(outcomeGraph);
      // SQLite has no statement that raises a serialization failure inside a
      // transaction, so there the statement is one that succeeds and the
      // first attempt commits.
      const marked = usesSessionMarker(store.backend);
      const conflictingRead = captureAdapterTransactionRead(
        context.getBackend(),
        marked ? POSTGRES_CONFLICT_SQL : "SELECT 1",
      );
      const conflictingReadStore = createAdapterStore(
        outcomeGraph,
        conflictingRead.backend,
      );

      for (const handling of ["propagated", "caught"] as const) {
        let attempts = 0;
        const outcome = await outcomeOf(
          conflictingReadStore.transaction(
            async (tx) => {
              attempts += 1;
              await tx.nodes.OutcomeNote.create(
                { body: `${handling} attempt ${attempts}` },
                { id: `outcome-retry-${handling}-${attempts}` },
              );
              if (attempts > 1) return attempts;
              const read = conflictingRead.runRead("conflict");
              await (handling === "propagated" ? read : (
                read.catch(() => "caught")
              ));
              return attempts;
            },
            { retry: { attempts: 2 } },
          ),
        );

        expect(outcome).toEqual({ kind: "committed", value: marked ? 2 : 1 });
        expect(await noteBody(store, `outcome-retry-${handling}-1`)).toBe(
          marked ? undefined : `${handling} attempt 1`,
        );
        expect(await noteBody(store, `outcome-retry-${handling}-2`)).toBe(
          marked ? `${handling} attempt 2` : undefined,
        );
      }

      // With no attempt left, a caught conflict is reported as a conflict
      // whose cause is the rollback, and under it the engine error.
      let exhausted: unknown;
      await conflictingReadStore
        .transaction(async () => {
          await conflictingRead.runRead("conflict").catch(() => "caught");
        })
        .catch((error: unknown) => {
          exhausted = error;
        });
      expect({
        name: exhausted instanceof Error ? exhausted.name : undefined,
        causeName:
          exhausted instanceof Error && exhausted.cause instanceof Error ?
            exhausted.cause.name
          : undefined,
        engineCode: engineCodeOf(exhausted),
      }).toEqual(
        marked ?
          {
            name: "TransactionConflictError",
            causeName: TransactionRolledBackError.name,
            engineCode: "40001",
          }
        : { name: undefined, causeName: undefined, engineCode: undefined },
      );
    });

    it("retries a caught serialization failure even when a later statement fails differently", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictStatement = marked ? POSTGRES_CONFLICT_SQL : "SELECT 1";
      const readCapture = captureAdapterTransactionReads(
        context.getBackend(),
        (target, id) =>
          target.execute(
            asCompiledSelectSql(
              // PostgreSQL parses a statement before it checks for an aborted
              // transaction, so the second read fails with its own syntax
              // error, not 25P02.
              sql.raw(id === "conflict" ? conflictStatement : "SELEC 1"),
            ),
          ),
      );
      const readStore = createAdapterStore(outcomeGraph, readCapture.backend);

      let attempts = 0;
      const outcome = await outcomeOf(
        readStore.transaction(
          async (tx) => {
            attempts += 1;
            await tx.nodes.OutcomeNote.create(
              { body: `attempt ${attempts}` },
              { id: `outcome-first-failure-${attempts}` },
            );
            if (attempts > 1) return attempts;
            await readCapture.runRead("conflict").catch(() => "caught");
            await readCapture.runRead("syntax").catch(() => "caught");
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );

      expect(outcome).toEqual({ kind: "committed", value: marked ? 2 : 1 });
      expect(await noteBody(store, "outcome-first-failure-1")).toBe(
        marked ? undefined : "attempt 1",
      );
    });

    it("retries when a queued read's conflict follows a failure TypeGraph's own savepoint recovered, and keeps that failure the cause", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictStatement = marked ? POSTGRES_CONFLICT_SQL : "SELECT 1";
      const recoveredCodes: (string | undefined)[] = [];
      const readCapture = captureAdapterTransactionReads(
        context.getBackend(),
        async (target, id) => {
          if (id === "recovered") {
            const failure = await failInsideTypeGraphSavepoint(
              target,
              MISSING_RELATION_SQL,
            );
            recoveredCodes.push(engineCodeOf(failure));
            return;
          }
          // A managed read, queued behind everything the callback sent,
          // that the engine refuses with a serialization failure.
          await target.execute(asCompiledSelectSql(sql.raw(conflictStatement)));
        },
      );
      const readStore = createAdapterStore(outcomeGraph, readCapture.backend);
      let attempts = 0;
      const outcome = await outcomeOf(
        readStore.transaction(
          async (tx) => {
            attempts += 1;
            await tx.nodes.OutcomeNote.create(
              { body: `attempt ${attempts}` },
              { id: `outcome-queued-conflict-${attempts}` },
            );
            if (attempts === 1) await recoverThenConflict(readCapture.runRead);
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );
      expect(outcome).toEqual({ kind: "committed", value: marked ? 2 : 1 });
      expect(await noteBody(store, "outcome-queued-conflict-1")).toBe(
        marked ? undefined : "attempt 1",
      );

      // With no attempt left: the conflict after the recovered failure is what
      // classified the rollback as worth re-running, and the recovered 42P01,
      // the first engine error, stays its cause.
      const exhausted = await readStore
        .transaction(async () => {
          await recoverThenConflict(readCapture.runRead);
        })
        .then(
          () => "committed",
          (error: unknown) => error,
        );
      const rollback = exhausted instanceof Error ? exhausted.cause : undefined;
      expect({
        recovered: recoveredCodes[0],
        name: exhausted instanceof Error ? exhausted.name : undefined,
        rollback:
          rollback instanceof TransactionRolledBackError ?
            { conflict: rollback.details.conflict }
          : undefined,
        retryable: isSerializationFailure(rollback),
        engineCode: engineCodeOf(exhausted),
      }).toEqual(
        marked ?
          {
            recovered: "42P01",
            name: "TransactionConflictError",
            rollback: { conflict: true },
            retryable: true,
            engineCode: "42P01",
          }
        : {
            recovered: undefined,
            name: undefined,
            rollback: undefined,
            retryable: false,
            engineCode: undefined,
          },
      );
    });

    it("never retries a queued read's conflict after the handle was read, and keeps the recovered failure the cause", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictingRead = captureAdapterTransactionRead(
        context.getBackend(),
        marked ? POSTGRES_CONFLICT_SQL : "SELECT 1",
      );
      const conflictingReadStore = createAdapterStore(
        outcomeGraph,
        conflictingRead.backend,
      );

      let attempts = 0;
      let rejection: unknown;
      const outcome = await outcomeOf(
        conflictingReadStore
          .transaction(
            async (tx) => {
              attempts += 1;
              await tx.nodes.OutcomeNote.create(
                { body: `attempt ${attempts}` },
                { id: `outcome-released-queued-conflict-${attempts}` },
              );
              await failInsideNativeSavepoint(
                nativeHandleOf(tx),
                marked,
                MISSING_RELATION_SQL,
              );
              await conflictingRead.runRead("conflict").catch(() => "caught");
              return attempts;
            },
            { retry: { attempts: 2 } },
          )
          .catch((error: unknown) => {
            rejection = error;
            throw error;
          }),
      );

      expect(attempts).toBe(1);
      // The conflict ended the attempt, so `details.conflict` reports it even
      // though the recovered failure came first and is the cause.
      expect(outcome).toEqual(
        marked ?
          outcomeUnknown("native-handle-released", "42P01", true)
        : { kind: "committed", value: 1 },
      );
      // The error itself is never classified as a conflict, which would make it
      // one to retry automatically: the handle was read.
      expect(isSerializationFailure(rejection)).toBe(false);
    });

    it("retries a conflict that follows a caught client-side parameter error, and never makes that error the cause", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictStatement = marked ? POSTGRES_CONFLICT_SQL : "SELECT 1";
      const circular: Record<string, unknown> = {};
      circular["self"] = circular;
      const clientSideCodes: (string | undefined)[] = [];
      const readCapture = captureAdapterTransactionReads(
        context.getBackend(),
        async (target, id) => {
          if (id === "client-side") {
            // The driver cannot serialize the parameter, so the statement
            // never runs. The transaction stays usable, except on
            // postgres-js 4.
            const clientSide = await failureOf(
              target.execute(
                asCompiledSelectSql(
                  marked ?
                    sql`SELECT ${circular}::jsonb AS value`
                  : sql`SELECT ${circular} AS value`,
                ),
              ),
            );
            clientSideCodes.push(engineCodeOf(clientSide));
            return;
          }
          await target.execute(asCompiledSelectSql(sql.raw(conflictStatement)));
        },
      );
      const readStore = createAdapterStore(outcomeGraph, readCapture.backend);
      let attempts = 0;
      const outcome = await outcomeOf(
        readStore.transaction(
          async () => {
            attempts += 1;
            if (attempts === 1) {
              await failClientSideThenConflict(readCapture.runRead);
            }
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );
      // postgres-js 4 aborts the transaction on the server when it cannot
      // serialize a parameter, so the conflicting statement is refused and no
      // conflict happens: nothing to retry, and no engine error to report.
      const abortedByDriver = {
        kind: "rejected",
        errorName: "TransactionRolledBackError",
        engineCode: undefined,
      };
      const driverAborts = context.driver === "postgres-js";
      expect(outcome).toEqual(
        driverAborts ? abortedByDriver : (
          { kind: "committed", value: marked ? 2 : 1 }
        ),
      );
      expect(attempts).toBe(marked && !driverAborts ? 2 : 1);
      expect(clientSideCodes[0]).toBeUndefined();

      // With no attempt left, the cause beneath the rollback is the
      // conflict, the first error that reached the engine.
      const exhausted = await outcomeOf(
        readStore.transaction(async () => {
          await failClientSideThenConflict(readCapture.runRead);
        }),
      );
      expect(exhausted).toEqual(
        driverAborts ? abortedByDriver
        : marked ?
          {
            kind: "rejected",
            errorName: "TransactionConflictError",
            engineCode: "40001",
          }
        : { kind: "committed", value: undefined },
      );
    });

    it("never retries a conflict after the handle was read, with no native transaction control, and reports the conflict as the cause", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictingRead = captureAdapterTransactionRead(
        context.getBackend(),
        marked ? POSTGRES_CONFLICT_SQL : "SELECT 1",
      );
      const conflictingReadStore = createAdapterStore(
        outcomeGraph,
        conflictingRead.backend,
      );

      for (const handling of ["propagated", "caught"] as const) {
        let attempts = 0;
        let conflict: unknown;
        let rejection: unknown;
        const outcome = await outcomeOf(
          conflictingReadStore
            .transaction(
              async (tx) => {
                attempts += 1;
                await tx.nodes.OutcomeNote.create(
                  { body: `${handling} attempt ${attempts}` },
                  { id: `outcome-read-handle-${handling}-${attempts}` },
                );
                // Read, never used.
                void nativeHandleOf(tx);
                const read = conflictingRead
                  .runRead("conflict")
                  .catch((error: unknown) => {
                    conflict = error;
                    if (handling === "propagated") throw error;
                    return "caught";
                  });
                await read;
                return attempts;
              },
              { retry: { attempts: 2 } },
            )
            .catch((error: unknown) => {
              rejection = error;
              throw error;
            }),
        );

        expect(attempts).toBe(1);
        expect(outcome).toEqual(
          marked ?
            outcomeUnknown("native-handle-released", "40001")
          : { kind: "committed", value: 1 },
        );
        // The conflict the callback met is the cause: the very object it
        // threw, or, caught, the engine error it carried.
        expect({
          causeIsTheConflict:
            rejection instanceof TransactionOutcomeUnknownError &&
            (handling === "propagated" ?
              rejection.cause === conflict
            : engineCodeOf(rejection.cause) === engineCodeOf(conflict)),
          retryable: isSerializationFailure(rejection),
        }).toEqual({ causeIsTheConflict: marked, retryable: false });
        expect(await noteBody(store, `outcome-read-handle-${handling}-1`)).toBe(
          marked ? undefined : `${handling} attempt 1`,
        );
      }
    });

    it("never replays an attempt that committed through COMMIT AND CHAIN before a caught conflict", async (testContext) => {
      const store = await context.createStore(outcomeGraph);
      // SQLite has no COMMIT AND CHAIN and no serialization failure to catch.
      if (!usesSessionMarker(store.backend)) testContext.skip();

      let attempts = 0;
      const outcome = await outcomeOf(
        store.transaction(
          async (tx) => {
            attempts += 1;
            await tx.nodes.OutcomeNote.create(
              { body: `attempt ${attempts}` },
              { id: `outcome-chain-${attempts}` },
            );
            const native = nativeHandleOf(tx);
            // Commits the attempt's write and opens a new transaction on the
            // session, which the conflict then aborts.
            await runNative(native, "COMMIT AND CHAIN");
            await runNative(native, POSTGRES_CONFLICT_SQL).catch(
              () => "caught",
            );
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );

      expect(attempts).toBe(1);
      expect(outcome).toEqual(
        outcomeUnknown("native-handle-released", "40001"),
      );
      expect(await noteBody(store, "outcome-chain-1")).toBe("attempt 1");
      expect(await noteBody(store, "outcome-chain-2")).toBeUndefined();
    });

    it("never replays an attempt whose native COMMIT preceded an uncaught conflict", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const conflictStatement = marked ? POSTGRES_CONFLICT_SQL : "SELECT 1";

      let attempts = 0;
      const outcome = await outcomeOf(
        store.transaction(
          async (tx) => {
            attempts += 1;
            await tx.nodes.OutcomeNote.create(
              { body: `attempt ${attempts}` },
              { id: `outcome-commit-then-conflict-${attempts}` },
            );
            const native = nativeHandleOf(tx);
            await runNative(native, "COMMIT");
            // Outside any transaction now: the conflict propagates.
            await runNative(native, conflictStatement);
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );

      expect(attempts).toBe(1);
      // SQLite refuses the closing COMMIT itself with its driver's error.
      expect(marked ? outcome : outcome.kind).toEqual(
        marked ? outcomeUnknown("native-handle-released", "40001") : "rejected",
      );
      expect(await noteBody(store, "outcome-commit-then-conflict-1")).toBe(
        "attempt 1",
      );
      expect(
        await noteBody(store, "outcome-commit-then-conflict-2"),
      ).toBeUndefined();
    });

    it("never commits a replacement transaction that inherited a session-level marker setting", async (testContext) => {
      const store = await context.createStore(outcomeGraph);
      // The setting is PostgreSQL's; SQLite has no session settings.
      if (!usesSessionMarker(store.backend)) testContext.skip();

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          const native = nativeHandleOf(tx);
          // A session-level value, committed so it outlives this transaction,
          // and inherited by the transaction the callback opens next.
          await runNative(
            native,
            "SELECT set_config('typegraph.transaction_marker', 'open', false)",
          );
          await runNative(native, "COMMIT");
          // postgres-js refuses a BEGIN outside its own transaction API.
          await runNative(native, "BEGIN").catch(() => "refused");
          await tx.nodes.OutcomeNote.create(
            { body: "written in the replacement" },
            { id: "outcome-session-marker" },
          );
          return "callback returned";
        }),
      );

      expect(outcome).toEqual(outcomeUnknown("transaction-ended"));
    });

    it("never retries after the callback committed through its native handle", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      let attempts = 0;
      const outcome = await outcomeOf(
        store.transaction(
          async (tx) => {
            attempts += 1;
            await tx.nodes.OutcomeNote.create(
              { body: `attempt ${attempts}` },
              { id: `outcome-native-commit-${attempts}` },
            );
            const native = nativeHandleOf(tx);
            if (marked) {
              // A conflict caught and rolled back inside a savepoint: the
              // transaction stays healthy, and the conflict was observed.
              await failInsideNativeSavepoint(
                native,
                marked,
                POSTGRES_CONFLICT_SQL,
              );
            }
            await runNative(native, "COMMIT");
            return attempts;
          },
          { retry: { attempts: 2 } },
        ),
      );

      // The native COMMIT made attempt 1 durable. Re-running the callback
      // would write it twice, so the outcome is reported, never retried.
      expect(attempts).toBe(1);
      expect(await noteBody(store, "outcome-native-commit-1")).toBe(
        "attempt 1",
      );
      // SQLite refuses the closing COMMIT itself with its driver's error.
      expect(marked ? outcome : outcome.kind).toEqual(
        marked ? outcomeUnknown("transaction-ended", "40001") : "rejected",
      );
    });

    it("reports an unknown outcome after a native ROLLBACK with no failure before it", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(
          async (tx) => {
            await tx.nodes.OutcomeNote.create(
              { body: "written before the native rollback" },
              { id: "outcome-plain-native-rollback" },
            );
            await runNative(nativeHandleOf(tx), "ROLLBACK");
            return "callback returned";
          },
          { retry: { attempts: 2 } },
        ),
      );

      expect(await noteBody(store, "outcome-plain-native-rollback")).toBe(
        undefined,
      );
      expect(marked ? outcome : outcome.kind).toEqual(
        marked ? outcomeUnknown("transaction-ended") : "rejected",
      );
    });

    it("reports an unknown outcome, not a rollback, after a caught failure and a native ROLLBACK", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the native rollback" },
            { id: "outcome-native-rollback" },
          );
          const native = nativeHandleOf(tx);
          await expect(
            runNative(native, MISSING_RELATION_SQL),
          ).rejects.toThrow();
          await runNative(native, "ROLLBACK");
          return "callback returned";
        }),
      );

      expect(await noteBody(store, "outcome-native-rollback")).toBeUndefined();
      // The session left the transaction, so a statement after the ROLLBACK
      // would have run outside it: TypeGraph cannot vouch for the outcome.
      expect(marked ? outcome : outcome.kind).toEqual(
        marked ? outcomeUnknown("transaction-ended", "42P01") : "rejected",
      );
    });

    it("never commits a transaction the callback opened after a native ROLLBACK", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the native rollback" },
            { id: "outcome-replaced-before" },
          );
          const native = nativeHandleOf(tx);
          await runNative(native, "ROLLBACK");
          // postgres-js refuses a BEGIN outside its own transaction API.
          await runNative(native, "BEGIN").catch(() => "refused");
          return "callback returned";
        }),
      );

      expect(await noteBody(store, "outcome-replaced-before")).toBeUndefined();
      // "statement-scoped" evidence cannot tell the transaction the callback
      // opened from TypeGraph's own, the documented limit on SQLite: what
      // happens next is the driver's (better-sqlite3 commits the new
      // transaction; libsql refuses its closed transaction object).
      expect(marked ? outcome : "either").toEqual(
        marked ? outcomeUnknown("transaction-ended") : "either",
      );
    });

    it("never commits after a native ROLLBACK and BEGIN sent in the same tick the handle was read", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the native rollback" },
            { id: "outcome-same-tick-before" },
          );
          // Read and used with nothing awaited in between: the marker must
          // reach the session ahead of both statements, or it would mark the
          // transaction the callback opened.
          const native = nativeHandleOf(tx);
          const rollback = runNative(native, "ROLLBACK");
          // postgres-js refuses a BEGIN outside its own transaction API.
          const begin = runNative(native, "BEGIN").catch(() => "refused");
          await Promise.all([rollback, begin]);
          return "callback returned";
        }),
      );

      expect(await noteBody(store, "outcome-same-tick-before")).toBeUndefined();
      // See "never commits a transaction the callback opened" for SQLite.
      expect(marked ? outcome : "either").toEqual(
        marked ? outcomeUnknown("transaction-ended") : "either",
      );
    });

    it("commits a transaction whose handle was read and never used", async () => {
      const store = await context.createStore(outcomeGraph);

      const outcome = await outcomeOf(
        store.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written with the handle read" },
            { id: "outcome-handle-unused" },
          );
          return nativeHandleOf(tx) === undefined ? "absent" : "read";
        }),
      );

      expect(outcome).toEqual({ kind: "committed", value: "read" });
      expect(await noteBody(store, "outcome-handle-unused")).toBe(
        "written with the handle read",
      );
    });

    it.runIf(context.serverLaneConcurrency)(
      "reports its own rollback when the aborted transaction refuses the driver's savepoint",
      async () => {
        const store = await context.createStore(outcomeGraph);

        const outcome = await outcomeOf(
          store.transaction(async (tx) => {
            const native = nativeHandleOf(tx) as NativeStatementRunner;
            await failureOf(runNative(native, POSTGRES_CONFLICT_SQL));
            // postgres-js sends this savepoint itself, out of the observer's
            // sight; an application's own error carries the refusal.
            await native
              .transaction?.(() => Promise.resolve("unreached"))
              .catch((error: unknown) => {
                throw new Error("the step failed", { cause: error });
              });
          }),
        );

        expect(outcome).toEqual(
          outcomeUnknown("native-handle-released", "40001"),
        );
      },
    );

    // Two connections: what the other transaction reported is about that one.
    it.runIf(context.serverLaneConcurrency).each([
      { foreign: "the rollback of", readsHandle: true, engineCode: "40001" },
      {
        foreign: "the request for a fresh",
        readsHandle: true,
        engineCode: undefined,
      },
      { foreign: "the rollback of", readsHandle: false },
      { foreign: "the request for a fresh", readsHandle: false },
    ])(
      "runs a callback that rejects with $foreign another transaction once if it read the handle (read: $readsHandle)",
      async ({ foreign, readsHandle, engineCode }) => {
        const store = await context.createStore(outcomeGraph);
        const other = await context.createSerializedBackend();
        let attempts = 0;
        try {
          const outcome = await outcomeOf(
            store.transaction(
              async (tx) => {
                attempts += 1;
                if (readsHandle) nativeHandleOf(tx);
                await tx.nodes.OutcomeNote.create(
                  { body: `attempt ${attempts}` },
                  { id: "outcome-foreign-report" },
                );
                if (attempts === 1) {
                  throw await requireDefined(FOREIGN_FAILURES[foreign])(
                    other.backend,
                  );
                }
                return attempts;
              },
              { retry: { attempts: 2 } },
            ),
          );

          expect({ attempts, outcome }).toEqual(
            readsHandle ?
              {
                attempts: 1,
                outcome: outcomeUnknown(
                  "native-handle-released",
                  engineCode,
                  true,
                ),
              }
            : { attempts: 2, outcome: { kind: "committed", value: 2 } },
          );
        } finally {
          await other.close();
        }
      },
    );

    it
      .runIf(context.serverLaneConcurrency)
      .each([
        { rejects: "the callback, handle unread" },
        { rejects: "the callback, handle read" },
        { rejects: "a nested transaction of the handle" },
      ])(
      "passes on a statement refused (25P02) by another transaction as the callback's own error (rejects: $rejects)",
      async ({ rejects }) => {
        const store = await context.createStore(outcomeGraph);
        const other = await context.createSerializedBackend();
        try {
          const refusal = await requireDefined(
            FOREIGN_FAILURES["a statement refused (25P02) by"],
          )(other.backend);
          expect(engineCodeOf(refusal)).toBe("25P02");
          const reject = () => Promise.reject(refusal as Error);

          const rejection = await failureOf(
            store.transaction((tx) => {
              if (rejects === "the callback, handle unread") return reject();
              const native = nativeHandleOf(tx) as NativeStatementRunner;
              if (rejects === "the callback, handle read") return reject();
              // The savepoint opens, so the refusal is not this transaction's.
              return requireDefined(native.transaction?.(reject));
            }),
          );

          expect(rejection).toBe(refusal);
        } finally {
          await other.close();
        }
      },
    );

    it("reports an unknown outcome after a caught failure on PostgreSQL when the handle is read only afterwards", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const failingRead = captureAdapterTransactionRead(
        context.getBackend(),
        MISSING_RELATION_SQL,
      );
      const failingReadStore = createAdapterStore(
        outcomeGraph,
        failingRead.backend,
      );

      const outcome = await outcomeOf(
        failingReadStore.transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "written before the read" },
            { id: "outcome-handle-after-failure" },
          );
          await expect(
            failingRead.runRead("outcome-handle-after-failure"),
          ).rejects.toThrow();
          return nativeHandleOf(tx) === undefined ? "absent" : "read";
        }),
      );

      // Read after the failure aborted the transaction, the handle still
      // released it: the outcome is unknown, never a retryable rollback.
      expect(outcome).toEqual(
        marked ?
          outcomeUnknown("native-handle-released", "42P01")
        : { kind: "committed", value: "read" },
      );
      expect(await noteBody(store, "outcome-handle-after-failure")).toBe(
        marked ? undefined : "written before the read",
      );
    });

    it("reports an unknown outcome after a transactionWithNative callback sent a native ROLLBACK", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const backend = context.getBackend();

      const outcome = await outcomeOf(
        backend.transactionWithNative(async (_tx, native) => {
          await runNative(native, "ROLLBACK");
          return "callback returned";
        }),
      );

      expect(marked ? outcome : outcome.kind).toEqual(
        marked ? outcomeUnknown("transaction-ended") : "rejected",
      );
    });

    it("rejects a schema-version flip whose preflight caught a failed statement on PostgreSQL", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const { backend } = store;
      const active = await backend.getActiveSchema(outcomeGraph.id);
      const version = active?.version ?? 1;
      const flip = backend.setActiveVersionWithPreflight;
      if (flip === undefined) {
        throw new Error("The bundled backend has no preflighted flip.");
      }

      const outcome = await outcomeOf(
        flip(
          {
            graphId: outcomeGraph.id,
            expected: { kind: "active", version },
            version,
          },
          async (target) => {
            await target
              .execute(asCompiledRowsSql(sql.raw(MISSING_RELATION_SQL)))
              .catch(() => "caught");
          },
        ).then(() => "flipped"),
      );

      // The flip's own write must not reach the aborted session and surface
      // as a raw 25P02; the rollback is reported with the preflight's error.
      expect(outcome).toEqual(
        marked ? rolledBack("42P01") : { kind: "committed", value: "flipped" },
      );
    });

    it("rejects a schema commit whose preflight caught a failed statement on PostgreSQL", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const { backend } = store;
      const active = await backend.getActiveSchema(outcomeGraph.id);
      const commit = backend.commitSchemaVersionWithPreflight;
      if (active === undefined || commit === undefined) {
        throw new Error("The bundled backend has no preflighted commit.");
      }
      const nextVersion = active.version + 1;

      const outcome = await outcomeOf(
        commit(
          {
            graphId: outcomeGraph.id,
            expected: { kind: "active", version: active.version },
            version: nextVersion,
            schemaHash: active.schema_hash,
            schemaDoc: JSON.parse(active.schema_doc) as never,
          },
          async (target) => {
            await target
              .execute(asCompiledRowsSql(sql.raw(MISSING_RELATION_SQL)))
              .catch(() => "caught");
          },
        ).then((row) => row.version),
      );

      expect(outcome).toEqual(
        marked ?
          rolledBack("42P01")
        : { kind: "committed", value: nextVersion },
      );
      const activeAfter = await backend.getActiveSchema(outcomeGraph.id);
      expect(activeAfter?.version).toBe(marked ? active.version : nextVersion);
    });

    it("never commits a schema write after its preflight ended the transaction through executeSchemaDdl", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const { backend } = store;
      const active = await backend.getActiveSchema(outcomeGraph.id);
      const commit = backend.commitSchemaVersionWithPreflight;
      if (active === undefined || commit === undefined) {
        throw new Error("The bundled backend has no preflighted commit.");
      }
      const nextVersion = active.version + 1;

      const outcome = await outcomeOf(
        commit(
          {
            graphId: outcomeGraph.id,
            expected: { kind: "active", version: active.version },
            version: nextVersion,
            schemaHash: active.schema_hash,
            schemaDoc: JSON.parse(active.schema_doc) as never,
          },
          async (target) => {
            const executeSchemaDdl = target.executeSchemaDdl;
            if (executeSchemaDdl === undefined) {
              throw new Error("The bundled preflight target runs DDL.");
            }
            // The port forwards any SQL text: it ends the transaction that
            // holds the schema fence, and opens another.
            await executeSchemaDdl("ROLLBACK");
            // postgres-js refuses a BEGIN outside its own transaction API.
            await executeSchemaDdl("BEGIN").catch(() => "refused");
          },
        ).then((row) => row.version),
      );

      // "statement-scoped" evidence cannot tell the transaction the preflight
      // opened from TypeGraph's own, the documented limit on SQLite.
      expect(marked ? outcome : "either").toEqual(
        marked ? outcomeUnknown("transaction-ended") : "either",
      );
      const activeAfter = await backend.getActiveSchema(outcomeGraph.id);
      expect(marked ? activeAfter?.version : "either").toBe(
        marked ? active.version : "either",
      );
    });

    it("never commits a public schemaWriteTransaction whose callback ended the transaction through executeSchemaDdl", async () => {
      const store = await context.createStore(outcomeGraph);
      const marked = usesSessionMarker(store.backend);
      const schemaWriteTransaction = store.backend.schemaWriteTransaction;
      if (schemaWriteTransaction === undefined) {
        throw new Error("The bundled backend has no schemaWriteTransaction.");
      }
      const chainedTable = "transaction_outcome_chained";

      const outcome = await outcomeOf(
        schemaWriteTransaction(outcomeGraph.id, async (tx) => {
          // The port forwards any SQL text: on PostgreSQL this ends the
          // transaction that holds the schema fence and chains a new one,
          // which the DDL below then writes into.
          const chained = await tx.executeSchemaDdl("ROLLBACK AND CHAIN").then(
            () => true,
            () => false,
          );
          if (chained) {
            await tx.executeSchemaDdl(
              `CREATE TABLE ${chainedTable} (id integer)`,
            );
          }
          return chained;
        }),
      );

      // SQLite has no ROLLBACK AND CHAIN; the callback returns false there.
      expect(outcome).toEqual(
        marked ?
          outcomeUnknown("transaction-ended")
        : { kind: "committed", value: false },
      );
      const created = await schemaWriteTransaction(outcomeGraph.id, (tx) =>
        tx.tableExists(chainedTable),
      );
      expect(created).toBe(false);
    });

    it("commits a clean read-only transaction, and rejects one after a caught failing read on PostgreSQL", async () => {
      const store = await context.createStore(outcomeGraph);
      await store.nodes.OutcomeNote.create(
        { body: "read me" },
        { id: "outcome-read-only" },
      );
      const failingRead = captureTransactionRead(
        store.backend,
        MISSING_RELATION_SQL,
      );
      const failingReadStore = createStore(outcomeGraph, failingRead.backend);

      expect(
        await outcomeOf(
          store.transaction(
            async (tx) => {
              const note = await tx.nodes.OutcomeNote.getById(
                "outcome-read-only" as never,
              );
              return note?.body;
            },
            { accessMode: "read_only" },
          ),
        ),
      ).toEqual({ kind: "committed", value: "read me" });

      const outcome = await outcomeOf(
        failingReadStore.transaction(
          async () => {
            await expect(failingRead.runRead()).rejects.toThrow();
            return "read-only callback returned";
          },
          { accessMode: "read_only" },
        ),
      );

      expect(outcome).toEqual(
        usesSessionMarker(store.backend) ?
          rolledBack("42P01")
        : { kind: "committed", value: "read-only callback returned" },
      );
    });

    it("rejects a history store's transaction before its capture flush, with no receipt", async () => {
      const baseBackend = context.getBackend();
      const marked = usesSessionMarker(baseBackend);
      const duplicateId = asEdgeId<typeof outcomeLink>(
        "outcome-history-duplicate",
      );
      const [store] = await createAdapterStoreWithSchema(
        outcomeGraph,
        marked ?
          adapterBackendWithMissedEdgeProbe(baseBackend, duplicateId)
        : baseBackend,
        { history: true },
      );
      const from = await store.nodes.OutcomeNote.create({ body: "from" });
      const to = await store.nodes.OutcomeNote.create({ body: "to" });
      await store.edges.outcomeLink.create(from, to, {}, { id: duplicateId });

      const outcome = await outcomeOf(
        store
          .transactionWithReceipt(async (tx) => {
            await tx.nodes.OutcomeNote.create(
              { body: "captured before the failure" },
              { id: "outcome-history-earlier" },
            );
            await expect(
              tx.edges.outcomeLink.create(
                from,
                to,
                {},
                { id: asEdgeId("outcome-history-duplicate") },
              ),
            ).rejects.toThrow();
            return "history callback returned";
          })
          .then(({ result, receipt }) => ({
            result,
            receiptRecorded: receipt.recorded !== undefined,
          })),
      );

      // A classified duplicate marks the native generation before capture
      // flush. Settlement refuses with the first driver error and no receipt.
      expect(outcome).toEqual(
        marked ?
          {
            kind: "rejected",
            errorName: TransactionDoomedError.name,
            engineCode: "23505",
          }
        : {
            kind: "committed",
            value: {
              result: "history callback returned",
              receiptRecorded: true,
            },
          },
      );
      expect(await noteBody(store, "outcome-history-earlier")).toBe(
        marked ? undefined : "captured before the failure",
      );
    });

    it("reports a post-commit hook's failure without calling the committed transaction rolled back", async () => {
      const hookFailure = new Error("onOperationEnd failed");
      const store = await context.createStore(outcomeGraph, {
        hooks: {
          onOperationEnd: () => {
            throw hookFailure;
          },
        },
      });

      const rejection = await store
        .transaction(async (tx) => {
          await tx.nodes.OutcomeNote.create(
            { body: "committed before the hook" },
            { id: "outcome-hook-failure" },
          );
        })
        .then(
          () => "resolved",
          (error: unknown) => error,
        );

      // The hook runs after COMMIT: its failure rejects the call, but the
      // write is durable and the rejection is not a rollback.
      expect(rejection).toBe(hookFailure);
      expect(await noteBody(store, "outcome-hook-failure")).toBe(
        "committed before the hook",
      );
    });
  });
}
