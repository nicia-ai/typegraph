/**
 * The execution lifetime of a SQL-mode SQLite backend's transactions, on a
 * real connection. The backend lends its connection-shared execution
 * adapter to each transaction it frames with BEGIN and COMMIT, and one owner
 * (`withLentTransactionBackend`) releases that loan on every exit:
 *
 * - a BEGIN that fails (another connection holds the writer slot) leaves no
 *   transaction execution on the shared adapter, so the backend stays
 *   usable: the root statements and the next transaction run, and nothing
 *   stale is restored when that transaction ends;
 * - a transaction backend retained past its transaction can send nothing,
 *   neither on the root execution afterwards nor inside a later transaction
 *   on the same connection, which commits only its own work.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import type * as SqliteExecution from "../../../src/backend/drizzle/execution/sqlite-execution";
import {
  adapterExecution,
  ROOT_EXECUTION,
} from "../../../src/backend/drizzle/execution/transaction-execution";
import { createSqliteBackend } from "../../../src/backend/drizzle/sqlite";
import type { TransactionBackend } from "../../../src/backend/types";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledWriteRowsSql } from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { isSqliteWriterSlotBusy } from "../../../src/utils/sql-errors";

/** Every SQLite execution adapter built, in order. */
const built = vi.hoisted(() => ({ adapters: [] as object[] }));

vi.mock(
  "../../../src/backend/drizzle/execution/sqlite-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof SqliteExecution>();
    return {
      ...original,
      createSqliteExecutionAdapter(
        ...args: Parameters<typeof original.createSqliteExecutionAdapter>
      ) {
        const adapter = original.createSqliteExecutionAdapter(...args);
        built.adapters.push(adapter);
        return adapter;
      },
    };
  },
);

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "execution_lifetime",
  nodes: { Person: { type: Person } },
  edges: {},
});

let directory: string;
let connection: Database.Database;
let contender: Database.Database;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "typegraph-lifetime-"));
  const file = path.join(directory, "graph.db");
  connection = new Database(file);
  connection.pragma("journal_mode = WAL");
  // A BEGIN IMMEDIATE meeting the contender's writer slot fails at once.
  connection.pragma("busy_timeout = 0");
  contender = new Database(file);
});

afterEach(async () => {
  connection.close();
  contender.close();
  await rm(directory, { recursive: true, force: true });
});

async function openStore() {
  const before = built.adapters.length;
  const backend = createSqliteBackend(drizzle(connection));
  // The connection-shared adapter: the first one the backend builds.
  const shared = requireDefined(built.adapters[before]);
  await requireDefined(backend.bootstrapTables)();
  return {
    backend,
    store: createStore(graph, backend),
    /** Whether the shared adapter carries no transaction execution. */
    restsOnRoot: () => adapterExecution(shared) === ROOT_EXECUTION,
  };
}

/** The Person names durable on the file, read on the other connection. */
function durableNames(): readonly string[] {
  return contender
    .prepare(
      "SELECT json_extract(props, '$.name') AS name FROM typegraph_nodes WHERE kind = 'Person' AND deleted_at IS NULL ORDER BY name",
    )
    .all()
    .map((row) => (row as { name: string }).name);
}

it("stays usable after a BEGIN that failed, with no stale execution restored", async () => {
  const { store, restsOnRoot } = await openStore();
  await store.nodes.Person.create({ name: "a-before" });
  const rests: boolean[] = [];

  contender.exec("BEGIN IMMEDIATE");
  const failedOpen = await store
    .transaction(async (tx) => tx.nodes.Person.create({ name: "never" }))
    .catch((error: unknown) => error);
  contender.exec("ROLLBACK");
  expect(isSqliteWriterSlotBusy(failedOpen)).toBe(true);
  rests.push(restsOnRoot());

  // The root statements, a whole transaction, and the root statements once
  // more after that transaction restored the adapter's execution.
  await store.nodes.Person.create({ name: "b-after-failed-open" });
  await store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "c-next-transaction" });
  });
  rests.push(restsOnRoot());
  await store.nodes.Person.create({ name: "d-after-next-transaction" });
  // A second failed opening and a transaction after it, likewise.
  contender.exec("BEGIN IMMEDIATE");
  const secondFailedOpen = await store
    .transaction(async (tx) => tx.nodes.Person.create({ name: "never" }))
    .catch((error: unknown) => error);
  contender.exec("ROLLBACK");
  expect(isSqliteWriterSlotBusy(secondFailedOpen)).toBe(true);
  rests.push(restsOnRoot());
  await store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "e-last-transaction" });
  });
  rests.push(restsOnRoot());

  // After each failed opening and after each transaction that followed one.
  expect(rests).toEqual([true, true, true, true]);

  expect(connection.inTransaction).toBe(false);
  expect(durableNames()).toEqual([
    "a-before",
    "b-after-failed-open",
    "c-next-transaction",
    "d-after-next-transaction",
    "e-last-transaction",
  ]);
});

it("refuses a transaction backend retained past its transaction, on root and inside a later transaction", async () => {
  const { backend, store } = await openStore();
  let retained: TransactionBackend | undefined;
  await backend.transaction(async (tx) => {
    retained = tx;
    await Promise.resolve();
  });
  const transactionA = requireDefined(retained);
  const insertThrough = (target: TransactionBackend, name: string) =>
    target.execute(
      asCompiledWriteRowsSql(
        sql`INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, created_at, updated_at) VALUES ('execution_lifetime', 'Person', ${name}, ${JSON.stringify({ name })}, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z') RETURNING id`,
      ),
    );

  const afterA = await insertThrough(transactionA, "after-a").catch(
    (error: unknown) => error,
  );
  let duringB: unknown;
  await store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "b-own-work" });
    duringB = await insertThrough(transactionA, "during-b").catch(
      (error: unknown) => error,
    );
  });

  expect(afterA).toBeInstanceOf(Error);
  expect(duringB).toBeInstanceOf(Error);
  expect(durableNames()).toEqual(["b-own-work"]);
});
