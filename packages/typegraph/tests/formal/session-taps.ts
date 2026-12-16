/**
 * Driver taps for the transaction-session recorder: one per engine, each
 * reporting every statement its driver is asked to run and hashing the
 * database so the recorder can read a call's net effect.
 *
 * A tap reads nothing of TypeGraph's own bookkeeping; it sits below the
 * backend, at the driver.
 */
import { createHash } from "node:crypto";

import type { PGlite, Transaction } from "@electric-sql/pglite";
import BetterSqlite3 from "better-sqlite3";

export type Engine = "sqlite" | "pg";

export const INJECTED_FAILURE_MESSAGE = "injected statement failure";

/**
 * Receives a statement before the driver runs it. `execute` runs it; given a
 * replacement text it runs that text in its place (a tap whose injection is
 * `"server-rejects"` honors it).
 */
export type StatementObserver = (
  sql: string,
  execute: (replacementSql?: string) => unknown,
) => unknown;

export type DriverTap = Readonly<{
  engine: Engine;
  /**
   * How an injected write failure reaches the caller:
   *  - `throws`: the tap throws before the statement runs, as a
   *    statement-level failure SQLite keeps the transaction through;
   *  - `rejectWith`: the statement is replaced by this one, which the server
   *    rejects with a CHECK violation, so the engine itself sees the failure
   *    and applies its abort rule.
   */
  injection:
    Readonly<{ throws: () => Error }> | Readonly<{ rejectWith: string }>;
  /** An asynchronous hash is read through the transaction's own handle. */
  hashIsAsync: boolean;
  /** Reports every statement to `observe`; returns the detach function. */
  attach: (observe: StatementObserver) => () => void;
  /**
   * A digest of every table's rows, independent of row order. `undefined`
   * when the database cannot be read (an aborted PostgreSQL transaction).
   */
  hash: () => string | Promise<string | undefined>;
  /** Whether the engine still has a transaction open on the connection. */
  inTransaction?: () => boolean;
}>;

/** What a recorder that only watches the connection's statements needs. */
export type StatementTap = Pick<DriverTap, "attach" | "inTransaction">;

// ---------------------------------------------------------------------------
// SQLite (better-sqlite3)
// ---------------------------------------------------------------------------

type SqliteRecorder = Readonly<{
  database: BetterSqlite3.Database;
  observe: StatementObserver;
  isPaused: () => boolean;
}>;

const sqliteRecorders: SqliteRecorder[] = [];
const sqliteInstalled = { count: 0 };
const sqliteOriginals: {
  run?: (...args: unknown[]) => unknown;
  get?: (...args: unknown[]) => unknown;
  all?: (...args: unknown[]) => unknown;
  iterate?: (...args: unknown[]) => unknown;
  exec?: (sql: string) => unknown;
} = {};

function sqliteRecorderFor(
  database: BetterSqlite3.Database,
): SqliteRecorder | undefined {
  return sqliteRecorders.find((recorder) => recorder.database === database);
}

function statementPrototype(): Record<string, unknown> {
  const scratch = new BetterSqlite3(":memory:");
  try {
    return Object.getPrototypeOf(scratch.prepare("select 1")) as Record<
      string,
      unknown
    >;
  } finally {
    scratch.close();
  }
}

function tapStatementMethod(
  prototype: Record<string, unknown>,
  name: "run" | "get" | "all" | "iterate",
): void {
  const original = prototype[name] as (...args: unknown[]) => unknown;
  sqliteOriginals[name] = original;
  prototype[name] = function tapped(
    this: BetterSqlite3.Statement,
    ...args: unknown[]
  ): unknown {
    const recorder = sqliteRecorderFor(this.database);
    if (recorder === undefined || recorder.isPaused()) {
      return original.apply(this, args);
    }
    return recorder.observe(this.source, () => original.apply(this, args));
  };
}

function installSqliteTaps(): void {
  sqliteInstalled.count += 1;
  if (sqliteInstalled.count > 1) return;
  const prototype = statementPrototype();
  tapStatementMethod(prototype, "run");
  tapStatementMethod(prototype, "get");
  tapStatementMethod(prototype, "all");
  tapStatementMethod(prototype, "iterate");
  const databasePrototype = BetterSqlite3.prototype as unknown as Record<
    string,
    unknown
  >;
  const originalExec = databasePrototype["exec"] as (sql: string) => unknown;
  sqliteOriginals.exec = originalExec;
  databasePrototype["exec"] = function tappedExec(
    this: BetterSqlite3.Database,
    sql: string,
  ): unknown {
    const recorder = sqliteRecorderFor(this);
    if (recorder === undefined || recorder.isPaused()) {
      return originalExec.call(this, sql);
    }
    return recorder.observe(sql, () => originalExec.call(this, sql));
  };
}

function removeSqliteTaps(): void {
  sqliteInstalled.count -= 1;
  if (sqliteInstalled.count > 0) return;
  const prototype = statementPrototype();
  for (const name of ["run", "get", "all", "iterate"] as const) {
    if (sqliteOriginals[name] !== undefined) {
      prototype[name] = sqliteOriginals[name];
    }
  }
  if (sqliteOriginals.exec !== undefined) {
    (BetterSqlite3.prototype as unknown as Record<string, unknown>)["exec"] =
      sqliteOriginals.exec;
  }
}

/** Taps `Statement` and `exec` on the better-sqlite3 connection. */
export function sqliteTap(database: BetterSqlite3.Database): DriverTap {
  let paused = false;
  return {
    engine: "sqlite",
    injection: {
      throws: () =>
        Object.assign(new Error(INJECTED_FAILURE_MESSAGE), {
          code: "SQLITE_CONSTRAINT_CHECK",
        }),
    },
    hashIsAsync: false,
    inTransaction: () => database.inTransaction,
    attach: (observe) => {
      installSqliteTaps();
      const recorder: SqliteRecorder = {
        database,
        observe,
        isPaused: () => paused,
      };
      sqliteRecorders.push(recorder);
      return () => {
        sqliteRecorders.splice(sqliteRecorders.indexOf(recorder), 1);
        removeSqliteTaps();
      };
    },
    hash: () => {
      paused = true;
      try {
        const tables = database
          .prepare(
            "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
          )
          .all() as { name: string }[];
        const digest = createHash("sha256");
        for (const { name } of tables) {
          const rows = database
            .prepare(`select * from "${name.replaceAll('"', '""')}"`)
            .raw()
            .all();
          const lines = rows.map((row) => JSON.stringify(row)).toSorted();
          digest.update(name).update("\n").update(lines.join("\n"));
        }
        return digest.digest("hex");
      } finally {
        paused = false;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// PostgreSQL (PGlite)
// ---------------------------------------------------------------------------

const PG_CHECK_VIOLATION = "23514";
const INJECTED_PG_FAILURE_SQL = `DO $$ BEGIN RAISE EXCEPTION '${INJECTED_FAILURE_MESSAGE}' USING ERRCODE = '${PG_CHECK_VIOLATION}'; END $$`;

const PG_LIST_TABLES_SQL =
  "select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' order by table_name";

type PgRunner = Pick<PGlite | Transaction, "query">;

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** One round trip: per table, its rows as text, sorted, so order never shows. */
function pgHashSql(tables: readonly string[]): string {
  return tables
    .map(
      (table) =>
        String.raw`select ${`'${table.replaceAll("'", "''")}'`} as name, coalesce(string_agg(r::text, E'\n' order by r::text), '') as body from ${quoteIdentifier(table)} r`,
    )
    .join(" union all ");
}

function observedPgTransaction(
  transaction: Transaction,
  observe: StatementObserver,
): Transaction {
  return {
    ...transaction,
    get closed() {
      return transaction.closed;
    },
    query: ((text: string, params?: unknown[], options?: unknown) =>
      observe(text, (replacement) =>
        transaction.query(
          replacement ?? text,
          replacement === undefined ? params : undefined,
          options as Parameters<Transaction["query"]>[2],
        ),
      )) as Transaction["query"],
    exec: ((text: string, options?: unknown) =>
      observe(text, (replacement) =>
        transaction.exec(
          replacement ?? text,
          options as Parameters<Transaction["exec"]>[1],
        ),
      )) as Transaction["exec"],
  };
}

/**
 * Taps the statements run on a PGlite transaction handle. Statements outside
 * `client.transaction` are not part of a session and are not reported.
 *
 * PGlite is one serial connection: while a transaction is open, any query
 * issued on the client itself waits for it, so a hash taken mid-transaction
 * runs on that transaction's own handle.
 */
export function pgliteTap(client: PGlite): DriverTap {
  let active: Transaction | undefined;
  let tables: readonly string[] | undefined;

  async function hash(): Promise<string | undefined> {
    const runner: PgRunner = active ?? client;
    try {
      if (tables === undefined) {
        const listed = await runner.query<{ table_name: string }>(
          PG_LIST_TABLES_SQL,
        );
        tables = listed.rows.map((row) => row.table_name);
      }
      const { rows } = await runner.query<{ name: string; body: string }>(
        pgHashSql(tables),
      );
      const digest = createHash("sha256");
      for (const row of rows.toSorted((a, b) => a.name.localeCompare(b.name))) {
        digest.update(row.name).update("\n").update(row.body);
      }
      return digest.digest("hex");
    } catch {
      return undefined;
    }
  }

  return {
    engine: "pg",
    injection: { rejectWith: INJECTED_PG_FAILURE_SQL },
    hashIsAsync: true,
    hash,
    attach: (observe) => {
      const transaction = client.transaction.bind(client);
      client.transaction = (async (
        callback: (transaction: Transaction) => Promise<unknown>,
      ) =>
        transaction(async (handle) => {
          active = handle;
          try {
            return await callback(observedPgTransaction(handle, observe));
          } finally {
            active = undefined;
          }
        })) as typeof client.transaction;
      return () => {
        Reflect.deleteProperty(client, "transaction");
        active = undefined;
      };
    },
  };
}
