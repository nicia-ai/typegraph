/**
 * Two sessions over one transaction object whose native transaction the
 * engine never opened: a caller-begun better-sqlite3 transaction, adopted
 * through the database's Drizzle handle. The engine records it as the
 * detected connection (proof 5, `native-transaction-handle.ts`); without that
 * record, the sessions of the one binding still share its state through the
 * binding's derivation root. Either holds the sharing pinned here.
 *
 * Savepoint-local state (the receipt, the recorded capture, the write session)
 * is registered by the session that holds it and restored by a unit that rolls
 * back. Sessions over one such object share it through the state the
 * transaction object resolves (`native-transaction-state.ts`), as the
 * savepoint registry keyed by the object's derivation root shared it before
 * the state moved onto the native transaction: a unit on one of them restores
 * what the other one wrote, and the other's calls are refused while it is
 * open.
 *
 * Revert check: drop proof 5 (`identifyUnprovenConnectionHandle`) AND resolve
 * a state of its own for every session that finds no native handle, and the
 * unit on the second session restores nothing of the first: the receipt
 * counts the rolled-back row and its recorded version survives without it.
 * Either revert alone leaves this test passing; the derivation-root fallback
 * alone is pinned by `unproven-native-transaction-state-lifetime.test.ts`, and
 * proof 5 by the caller-begun cases of `transaction-session-hazards.ts`.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables } from "../src/backend/sqlite";
import { TypeGraphError } from "../src/errors";
import {
  enterOperation,
  enterTransactionOperation,
  openTransactionSession,
  operationEntrySession,
} from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { transactionBackend } from "../src/store/runtime-port";
import type { AdapterStore } from "../src/store/store";

const Note = defineNode("Note", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "unproven_native_savepoint_sharing",
  nodes: { Note: { type: Note } },
  edges: {},
});

type SharingStore = AdapterStore<typeof graph, never>;
type AdoptedTransaction = Parameters<
  Parameters<SharingStore["withRecordedTransaction"]>[1]
>[0];

const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function openCallerConnection() {
  const connection = new Database(":memory:");
  closers.push(() => {
    connection.close();
  });
  for (const statement of generateSqliteDDL(tables)) connection.exec(statement);
  const connectionDb = drizzle(connection);
  const backend = createSqliteBackend(connectionDb, {
    executionProfile: { isSync: true },
    tables,
  });
  const [created] = await createAdapterStoreWithSchema(graph, backend);
  const statements = statementExecutionVerdict(backend);
  if (!statements.supported) throw new Error("Expected statement execution.");
  return {
    connection,
    connectionDb,
    statements,
    store: created as unknown as SharingStore,
  };
}

function outcomeOf(pending: Promise<unknown>): Promise<string> {
  return pending.then(
    () => "fulfilled",
    (error: unknown) =>
      error instanceof TypeGraphError ?
        `${error.code}:${typeof error.details["reason"] === "string" ? error.details["reason"] : error.message}`
      : String(error),
  );
}

function count(connection: Database.Database, table: string): number {
  const row = connection
    .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE graph_id = ?`)
    .get(graph.id) as { count: number };
  return row.count;
}

it("a unit on a second session over a caller-begun better-sqlite3 adoption restores the first session's receipt", async () => {
  const { connection, connectionDb, statements, store } =
    await openCallerConnection();
  connection.exec("BEGIN");
  let unit = "never run";
  let inside = "never run";
  let sharesState = false;
  const { receipt } = await store.withRecordedTransaction(
    connectionDb as never,
    async (tx: AdoptedTransaction) => {
      await tx.nodes.Note.create({ label: "kept" }, { id: "kept" });
      // A second session over the very transaction object the first holds.
      const sibling = enterOperation(
        openTransactionSession(transactionBackend(tx), "adopted"),
      );
      // One state: what a unit on the sibling restores is the registry the
      // first session registered its receipt in, not only its call count.
      sharesState =
        operationEntrySession(sibling)?.native ===
        operationEntrySession(enterTransactionOperation(tx))?.native;
      unit = await outcomeOf(
        runRecordedTransactionSavepoint(
          sibling,
          sibling.backend,
          statements,
          "unproven_sibling_unit",
          async () => {
            inside = await outcomeOf(
              tx.nodes.Note.create({ label: "lost" }, { id: "lost" }),
            );
            throw new Error("the sibling's unit fails");
          },
        ),
      );
    },
  );
  connection.exec("COMMIT");
  expect({
    sharesState,
    unit,
    inside,
    receiptTotal: receipt.writes.total,
    live: count(connection, "typegraph_nodes"),
  }).toEqual({
    sharesState: true,
    unit: "Error: the sibling's unit fails",
    inside: "TRANSACTION_CALL_REFUSED:savepoint-open",
    receiptTotal: 1,
    live: 1,
  });
});

it("control: an executeOn read on a second session over a caller-begun better-sqlite3 adoption sees the first session's writes", async () => {
  const { connection, connectionDb, store } = await openCallerConnection();
  connection.exec("BEGIN");
  const { result } = await store.withRecordedTransaction(
    connectionDb as never,
    async (tx: AdoptedTransaction) => {
      await tx.nodes.Note.create({ label: "seen" }, { id: "seen" });
      const rows = await store
        .query()
        .from("Note", "note")
        .select((select) => select.note.id)
        .executeOn(transactionBackend(tx) as never);
      return rows;
    },
  );
  connection.exec("COMMIT");
  expect(result).toEqual(["seen"]);
});
