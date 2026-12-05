/**
 * `tx.clear()`'s PostgreSQL clear fence against another session that really
 * holds what the fence waits on.
 *
 * Every fence statement (the isolation probe, the Position 0, 1 and 2 locks,
 * the Position 3 table drain) is dispatched through the clearing call's write
 * gateway, as control or as a read: none is an effect. Two consequences hold
 * only on a server, where a second session can hold a lock:
 *
 *  - G1: the drain's `NOWAIT` conflicts with a writer's table lock. The
 *    conflict is refused before the call's first effect, so the transaction
 *    stays usable, and the clear is retried in it once the writer is gone.
 *  - G3: a blocking fence lock gives up at the session's `lock_timeout`,
 *    which aborts the transaction. The gateway records the abort, so the
 *    next call is refused as doomed before it sends a statement.
 *
 * The PGlite cases of the same contract inject the server error in place of
 * the statement (`tests/store-clear-pglite.test.ts`); these run where the
 * contention is real.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStore, defineGraph, defineNode } from "../../../src";
import { advisoryLockSingleExpression } from "../../../src/backend/drizzle/postgres-fence-sql";
import { isClearTableDrainConflictError } from "../../../src/backend/schema-clear-fence";
import { postgresServerSqlState } from "../../../src/backend/statement-failure-evidence";
import type { AdapterBackend } from "../../../src/backend/types";
import {
  TransactionConflictError,
  TransactionDoomedError,
  TransactionRolledBackError,
} from "../../../src/errors";
import { sql, type SqlFragment } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { isRetryableConflictError } from "../../../src/utils/sql-errors";
import { createGate } from "../../concurrency-utils";
import {
  prefixedTableNames,
  type TracedConnection,
} from "../../helpers/traced-connection";
import type { SkipContext } from "./caller-transaction";
import type { IntegrationTestContext } from "./test-context";

const FencedNote = defineNode("FencedNote", {
  schema: z.object({ body: z.string() }),
});

/** A graph of its own per case: the advisory keys are the graph id's. */
function fencedGraph() {
  return defineGraph({
    id: `clear_fence_gateway_${globalThis.crypto.randomUUID().slice(0, 8)}`,
    nodes: { FencedNote: { type: FencedNote } },
    edges: {},
  });
}

let tableSetSequence = 0;

function freshTableNames() {
  tableSetSequence += 1;
  return prefixedTableNames(
    `cfg_${String(process.pid)}_${String(tableSetSequence)}`,
  );
}

/** The lane's own backend, when a second session can hold a lock against a case. */
function requireServerConcurrency(
  context: IntegrationTestContext,
  ctx: SkipContext,
): AdapterBackend<unknown> {
  const backend = context.getBackend();
  if (backend.dialect !== "postgres" || !context.serverLaneConcurrency) {
    ctx.skip(
      "a second PostgreSQL session must hold the lock the fence waits on",
    );
  }
  return backend;
}

/** The name of `error`'s class, or what settled when nothing was thrown. */
function outcomeName(error: unknown): string {
  if (error === undefined) return "settled";
  return error instanceof Error ? error.constructor.name : typeof error;
}

function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      return;
    },
    (error: unknown) => error,
  );
}

type Holder = Readonly<{
  /** Ends the holding transaction; repeated calls wait for the same end. */
  release: () => Promise<void>;
}>;

/**
 * Opens a transaction on `backend`, another session than any case's, that
 * runs `statement` and holds whatever it locked until released.
 */
async function holdLock(
  backend: AdapterBackend<unknown>,
  statement: SqlFragment,
): Promise<Holder> {
  const held = createGate();
  const released = createGate();
  const holding = backend.transaction(async (transaction) => {
    await transaction.execute(asCompiledRowsSql(statement));
    held.open();
    await released.opened;
  });
  await Promise.race([held.opened, holding]);
  return {
    release: async () => {
      released.open();
      await holding;
    },
  };
}

async function openFencedStore(
  context: IntegrationTestContext,
  graph: ReturnType<typeof fencedGraph>,
) {
  const names = freshTableNames();
  const connection: TracedConnection = await context.openTracedConnection([
    names,
  ]);
  const store = createAdapterStore(
    graph,
    requireDefined(connection.backends[0]),
  );
  await store.nodes.FencedNote.create({ body: "seed" });
  return { connection, names, store };
}

export function registerClearFenceGatewayIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("tx.clear() fence statements through the write gateway against another session", () => {
    it("leaves a fresh tx.clear()'s transaction usable and the clear retryable after its NOWAIT drain conflicts with a writer (G1)", async (ctx) => {
      const lane = requireServerConcurrency(context, ctx);
      const graph = fencedGraph();
      const { connection, names, store } = await openFencedStore(
        context,
        graph,
      );
      const writer = await holdLock(
        lane,
        sql`LOCK TABLE ${sql.identifier(names.nodes)} IN ROW EXCLUSIVE MODE`,
      );
      try {
        const outcome = await store.transaction(async (tx) => {
          const conflict = await captureRejection(tx.clear());
          const visible = await tx.nodes.FencedNote.find();
          await writer.release();
          await tx.clear();
          await tx.nodes.FencedNote.create({ body: "after retry" });
          return {
            conflict: outcomeName(conflict),
            retryable: isRetryableConflictError(conflict),
            drainConflict: isClearTableDrainConflictError(conflict),
            conflictCause: postgresServerSqlState(conflict),
            visible: visible.map((note) => note.body),
          };
        });

        expect(outcome).toEqual({
          conflict: TransactionConflictError.name,
          retryable: true,
          drainConflict: true,
          conflictCause: "55P03",
          visible: ["seed"],
        });
        const committed = await store.nodes.FencedNote.find();
        expect(committed.map((note) => note.body)).toEqual(["after retry"]);
      } finally {
        await writer.release();
        await connection.close();
      }
    }, 30_000);

    it("refuses the next call without sending a statement once a fresh tx.clear()'s blocking fence lock times out and aborts the transaction (G3)", async (ctx) => {
      const lane = requireServerConcurrency(context, ctx);
      const graph = fencedGraph();
      const { connection, store } = await openFencedStore(context, graph);
      const root = requireDefined(connection.backends[0]);
      // Session-level, on the traced connection's one session: a fresh clear
      // takes Position 0 blocking, so the statement that gives up at this
      // bound runs outside any savepoint and aborts the whole transaction.
      await root.execute(asCompiledRowsSql(sql`SET lock_timeout = '200ms'`));
      const schemaClearHolder = await holdLock(
        lane,
        sql`SELECT ${advisoryLockSingleExpression(graph.id)}`,
      );
      try {
        let clearFailure: unknown;
        let nextCall: unknown;
        let sentAfterAbort: readonly string[] = [];
        const transaction = await captureRejection(
          store.transaction(async (tx) => {
            clearFailure = await captureRejection(tx.clear());
            const from = connection.statements().length;
            nextCall = await captureRejection(tx.nodes.FencedNote.find());
            sentAfterAbort = connection
              .statements()
              .slice(from)
              .map((statement) => statement.text);
          }),
        );

        expect({
          clear: postgresServerSqlState(clearFailure),
          nextCall: outcomeName(nextCall),
          nextCallCause: postgresServerSqlState(nextCall),
          sentAfterAbort,
          transaction: outcomeName(transaction),
          transactionCause: postgresServerSqlState(transaction),
        }).toEqual({
          clear: "55P03",
          nextCall: TransactionDoomedError.name,
          nextCallCause: "55P03",
          sentAfterAbort: [],
          transaction: TransactionRolledBackError.name,
          transactionCause: "55P03",
        });
      } finally {
        await schemaClearHolder.release();
      }
      try {
        const surviving = await store.nodes.FencedNote.find();
        expect(surviving.map((note) => note.body)).toEqual(["seed"]);
      } finally {
        await connection.close();
      }
    }, 30_000);
  });
}
