/**
 * Drizzle's PostgreSQL query builders and `PgRaw` are lazy: the statement
 * starts only when `then` is called (`QueryPromise.then` invokes `execute`).
 * A dispatch admitted on a transaction's execution must start its statement
 * inside the admitted callback, in the turn that admitted it, never across a
 * microtask boundary in which the transaction could end first.
 *
 * Each route is sent on an adapter dispatching on a transaction's execution
 * over a PGlite transaction handle (which carries no `$client`, so the
 * adapter's own `execute` takes Drizzle's `db.execute`, a `PgRaw`). The
 * caller marks the turn's end (`gap`) right after the call returns: the
 * statement must have started by then (the Drizzle logger records each
 * statement as the driver session starts it), through exactly one admission.
 */
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  type AnyPgDatabase,
  createPostgresExecutionAdapterOn,
  type PostgresDispatchAdapter,
} from "../src/backend/drizzle/execution/postgres-execution";
import type * as TransactionExecution from "../src/backend/drizzle/execution/transaction-execution";
import { mintBoundTransactionExecution } from "../src/backend/drizzle/execution/transaction-execution";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";

const counters = vi.hoisted(() => ({ admissions: 0 }));

// Every admission entry point imported across the execution module's
// boundary: a call on a transaction's execution is one admission.
vi.mock(
  "../src/backend/drizzle/execution/transaction-execution",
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

const ROWS = pgTable("lazy_rows", { id: text("id").primaryKey() });

type Route = Readonly<{
  name: string;
  send: (adapter: PostgresDispatchAdapter, id: string) => Promise<unknown>;
}>;

const ROUTES: readonly Route[] = [
  {
    name: "handle.execute (PgRaw)",
    send: (adapter, id) =>
      adapter.handle.execute(sql`INSERT INTO lazy_rows (id) VALUES (${id})`),
  },
  {
    name: "execute (PgRaw)",
    send: (adapter, id) =>
      adapter.execute(
        sql`INSERT INTO lazy_rows (id) VALUES (${id}) RETURNING id`,
      ),
  },
  {
    name: "handle.select",
    send: (adapter, id) =>
      adapter.handle.select({ from: ROWS, where: eq(ROWS.id, id) }),
  },
  {
    name: "handle.insert",
    send: (adapter, id) =>
      adapter.handle.insert({ into: ROWS, values: { id } }),
  },
  {
    name: "handle.deleteFrom",
    send: (adapter, id) =>
      adapter.handle.deleteFrom({ from: ROWS, where: eq(ROWS.id, id) }),
  },
];

describe("a lazy Drizzle query admitted on a PostgreSQL transaction's execution", () => {
  const events: string[] = [];
  let client: PGlite;
  let db: AnyPgDatabase;

  beforeAll(async () => {
    client = await PGlite.create();
    await client.exec("CREATE TABLE lazy_rows (id TEXT PRIMARY KEY)");
    db = drizzle(client, {
      logger: { logQuery: () => void events.push("statement") },
    });
  });

  afterAll(async () => {
    await client.close();
  });

  for (const route of ROUTES) {
    it(`starts ${route.name} in the admitting turn, once admitted`, async () => {
      const result = await db.transaction(async (tx) => {
        const execution = mintBoundTransactionExecution(
          resolveNativeTransactionState({}),
          () => true,
        );
        const adapter = createPostgresExecutionAdapterOn(execution, tx);
        events.length = 0;
        const admissionsBefore = counters.admissions;
        const pending = route.send(adapter, `ordered-${route.name}`);
        events.push("gap");
        await pending;
        return {
          events: [...events],
          admissions: counters.admissions - admissionsBefore,
        };
      });

      expect(result).toEqual({ events: ["statement", "gap"], admissions: 1 });
    });
  }
});
