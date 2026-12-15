/**
 * Drizzle's query builders and its async SQLite `SQLiteRaw` are lazy: the
 * statement starts only when `then` is called (`QueryPromise.then` invokes
 * `execute`). A dispatch admitted on a transaction's execution must start its
 * statement inside the admitted callback, in the turn that admitted it: a
 * builder returned from that callback and awaited later would leave a
 * microtask boundary in which the transaction can end or its connection loan
 * be released before the statement runs.
 *
 * Each route below is sent on an adapter lent to a transaction, and the
 * caller marks the turn's end (`gap`) right after the call returns, before
 * any microtask runs. The statement must already have started by then (the
 * Drizzle logger records each statement as the driver session starts it),
 * through exactly one admission. On better-sqlite3 the hazard is shown in
 * full: the transaction is rolled back and the loan released in that gap,
 * and nothing the admitted insert wrote survives.
 */
import { createClient } from "@libsql/client";
import type Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { drizzle as drizzleBetterSqlite } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { describe, expect, it, vi } from "vitest";

import {
  createSqliteExecutionAdapter,
  type SqliteDispatchAdapter,
} from "../../../src/backend/drizzle/execution/sqlite-execution";
import type * as TransactionExecution from "../../../src/backend/drizzle/execution/transaction-execution";
import { resolveNativeTransactionState } from "../../../src/store/native-transaction-state";
import {
  countedDatabase,
  insertText,
  lend,
  LENT_ROWS,
} from "./lent-adapter-fixture";

const counters = vi.hoisted(() => ({ admissions: 0 }));

// Every admission entry point imported across the execution module's
// boundary: a call on a transaction's execution is one admission.
vi.mock(
  "../../../src/backend/drizzle/execution/transaction-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof TransactionExecution>();
    const counted: Record<string, unknown> = { ...original };
    for (const name of [
      "admitThenDispatch",
      "admitExecutionDispatch",
      "admitNativeBatchDispatch",
      "admitCompiledDispatch",
      "admitQueryDispatch",
    ] as const) {
      const admit = original[name] as (...args: unknown[]) => unknown;
      counted[name] = (...args: unknown[]): unknown => {
        if (original.isTransactionExecution(args[0] as never)) {
          counters.admissions += 1;
        }
        return Reflect.apply(admit, undefined, args);
      };
    }
    return counted;
  },
);

type Route = Readonly<{
  name: string;
  send: (adapter: SqliteDispatchAdapter, id: string) => Promise<unknown>;
}>;

/** The routes whose statement Drizzle builds lazily on every SQLite driver. */
const BUILDER_ROUTES: readonly Route[] = [
  {
    name: "handle.select",
    send: (adapter, id) =>
      adapter.handle.select({ from: LENT_ROWS, where: eq(LENT_ROWS.id, id) }),
  },
  {
    name: "handle.insert",
    send: (adapter, id) =>
      adapter.handle.insert({ into: LENT_ROWS, values: { id } }),
  },
  {
    name: "handle.deleteFrom",
    send: (adapter, id) =>
      adapter.handle.deleteFrom({
        from: LENT_ROWS,
        where: eq(LENT_ROWS.id, id),
      }),
  },
];

/** The routes that return `SQLiteRaw` on an async SQLite driver. */
const RAW_ROUTES: readonly Route[] = [
  {
    name: "handle.run",
    send: (adapter, id) => adapter.handle.run(sql.raw(insertText(id))),
  },
  {
    name: "handle.all",
    send: (adapter, id) =>
      adapter.handle.all(sql.raw(`${insertText(id)} RETURNING id`)),
  },
  {
    name: "runDrizzle",
    send: (adapter, id) => adapter.runDrizzle(sql.raw(insertText(id))),
  },
  {
    name: "execute",
    send: (adapter, id) =>
      adapter.execute(sql.raw(`${insertText(id)} RETURNING id`)),
  },
];

/** Sends `route` and returns the events of the turn that sent it. */
async function sendAndMarkTurn(
  route: Route,
  adapter: SqliteDispatchAdapter,
  events: string[],
  id: string,
  inTheGap?: () => void,
): Promise<Readonly<{ events: readonly string[]; admissions: number }>> {
  const admissionsBefore = counters.admissions;
  const pending = route.send(adapter, id);
  events.push("gap");
  inTheGap?.();
  await pending;
  return { events, admissions: counters.admissions - admissionsBefore };
}

describe("a lazy Drizzle query admitted on a lent better-sqlite3 adapter", () => {
  for (const route of BUILDER_ROUTES) {
    it(`starts ${route.name} in the admitting turn, once admitted`, async () => {
      const { sqlite } = countedDatabase();
      const events: string[] = [];
      const adapter = createSqliteExecutionAdapter(
        loggedBetterSqlite(sqlite, events),
      );
      sqlite.exec("BEGIN IMMEDIATE");
      const close = lend(adapter, resolveNativeTransactionState({}), () =>
        Reflect.get(sqlite, "inTransaction"),
      );

      const result = await sendAndMarkTurn(route, adapter, events, "ordered");
      close();
      sqlite.exec("ROLLBACK");

      expect(result).toEqual({ events: ["statement", "gap"], admissions: 1 });
    });
  }

  it("keeps an admitted insert inside the transaction that admitted it, even when that transaction ends in the gap", async () => {
    const { sqlite, durableIds } = countedDatabase();
    const events: string[] = [];
    const adapter = createSqliteExecutionAdapter(
      loggedBetterSqlite(sqlite, events),
    );
    sqlite.exec("BEGIN IMMEDIATE");
    const close = lend(adapter, resolveNativeTransactionState({}), () =>
      Reflect.get(sqlite, "inTransaction"),
    );

    const result = await sendAndMarkTurn(
      requireRoute(BUILDER_ROUTES, "handle.insert"),
      adapter,
      events,
      "rolled-back",
      () => {
        // The microtask gap: the transaction ends and its loan is released.
        sqlite.exec("ROLLBACK");
        close();
      },
    );

    expect({ ...result, durable: durableIds() }).toEqual({
      events: ["statement", "gap"],
      admissions: 1,
      durable: [],
    });
  });
});

describe("a lazy Drizzle query admitted on a lent libsql adapter", () => {
  for (const route of [...RAW_ROUTES, ...BUILDER_ROUTES]) {
    it(`starts ${route.name} in the admitting turn, once admitted`, async () => {
      const events: string[] = [];
      const client = createClient({ url: ":memory:" });
      await client.execute("CREATE TABLE lent_rows (id TEXT PRIMARY KEY)");
      const adapter = createSqliteExecutionAdapter(
        drizzleLibsql(client, {
          logger: { logQuery: () => void events.push("statement") },
        }),
      );
      const close = lend(
        adapter,
        resolveNativeTransactionState({}),
        () => true,
      );

      const result = await sendAndMarkTurn(route, adapter, events, "ordered");
      close();
      client.close();

      expect(result).toEqual({ events: ["statement", "gap"], admissions: 1 });
    });
  }
});

/** A Drizzle handle on `sqlite` that records each statement it starts. */
function loggedBetterSqlite(sqlite: Database.Database, events: string[]) {
  return drizzleBetterSqlite(sqlite, {
    logger: { logQuery: () => void events.push("statement") },
  });
}

function requireRoute(routes: readonly Route[], name: string): Route {
  const route = routes.find((candidate) => candidate.name === name);
  if (route === undefined) throw new Error(`No route ${name}`);
  return route;
}
