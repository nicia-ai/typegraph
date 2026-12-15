/**
 * A SQLite execution adapter of a database on loan to a transaction, as a
 * SQL-mode backend lends it (`bindTransactionAdapter`: a transaction
 * execution is set on the adapter, and the adapter returns to the root
 * execution it rests on when the transaction closes), here with a bound
 * execution and no transaction backend. Shared by the tests that prove
 * nothing reachable from a lent adapter runs as the root execution.
 */
import Database from "better-sqlite3";
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

import {
  createSqliteExecutionAdapter,
  type SqliteExecutionAdapter,
} from "../../../src/backend/drizzle/execution/sqlite-execution";
import {
  closeTransactionExecution,
  mintBoundTransactionExecution,
  ROOT_EXECUTION,
  setAdapterExecution,
} from "../../../src/backend/drizzle/execution/transaction-execution";
import {
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../../../src/store/native-transaction-state";

/**
 * Lends `adapter`, an adapter over a database, to the transaction `native`
 * names; returns the close, which puts it back on the root execution.
 */
export function lend(
  adapter: SqliteExecutionAdapter,
  native: NativeTransactionState,
  engineOpen: () => boolean,
): () => void {
  const execution = mintBoundTransactionExecution(native, engineOpen);
  setAdapterExecution(adapter, execution);
  return () => {
    closeTransactionExecution(execution);
    setAdapterExecution(adapter, ROOT_EXECUTION);
  };
}

export const LENT_ROWS = sqliteTable("lent_rows", {
  id: text("id").primaryKey(),
});

/** One row insert of `lent_rows`, as raw SQL text. */
export function insertText(id: string): string {
  return `INSERT INTO lent_rows (id) VALUES ('${id}')`;
}

/** A counted database: its driver, Drizzle handle, sends and durable rows. */
export type CountedDatabase = Readonly<{
  sqlite: Database.Database;
  db: BetterSQLite3Database;
  /** Every statement the driver ran, in order. */
  sent: string[];
  durableIds: () => readonly string[];
}>;

/** A counted database and its adapter, on loan to an ended transaction. */
export type LentAfterSilentEnd = CountedDatabase &
  Readonly<{ adapter: SqliteExecutionAdapter; close: () => void }>;

/**
 * A better-sqlite3 database whose driver statements (`run`/`all`/`get`/
 * `iterate` on a prepared statement) are recorded in `sent`.
 */
export function countedDatabase(): CountedDatabase {
  const sqlite = new Database(":memory:");
  sqlite.exec("CREATE TABLE lent_rows (id TEXT PRIMARY KEY)");
  const sent: string[] = [];
  const prepare = sqlite.prepare.bind(sqlite);
  Object.defineProperty(sqlite, "prepare", {
    configurable: true,
    value: (sqlText: string) => {
      const statement = prepare(sqlText);
      return new Proxy(statement, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          return (...params: unknown[]) => {
            if (
              property === "all" ||
              property === "get" ||
              property === "run" ||
              property === "iterate"
            ) {
              sent.push(sqlText);
            }
            return Reflect.apply(value, target, params) as unknown;
          };
        },
      });
    },
  });
  const db = drizzle(sqlite);
  function durableIds(): readonly string[] {
    return sqlite
      .prepare("SELECT id FROM lent_rows ORDER BY id")
      .all()
      .map((row) => (row as { id: string }).id);
  }
  return { sqlite, db, sent, durableIds };
}

/**
 * The adapter of a database, on loan to a transaction opened on its
 * connection, after an untrusted path ran on that transaction (D2′) and ended
 * it with its own ROLLBACK. `sent` is empty from here on.
 */
export function lentAfterSilentEnd(): LentAfterSilentEnd {
  const database = countedDatabase();
  const adapter = createSqliteExecutionAdapter(database.db);
  database.sqlite.exec("BEGIN IMMEDIATE");
  const native = resolveNativeTransactionState({});
  const close = lend(adapter, native, () =>
    Reflect.get(database.sqlite, "inTransaction"),
  );
  native.untrustedRan = true;
  database.sqlite.exec("ROLLBACK");
  database.sent.length = 0;
  return { ...database, adapter, close };
}
