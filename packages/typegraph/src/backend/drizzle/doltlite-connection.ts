import {
  DatabaseSync,
  type RunResult,
  type StatementSync,
} from "@dolthub/doltlite";
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import {
  BaseSQLiteDatabase,
  type SQLiteSession,
  SQLiteSyncDialect,
} from "drizzle-orm/sqlite-core";

type BetterSqlite3Client = ConstructorParameters<typeof BetterSQLiteSession>[0];

const SAVEPOINT_FRAME = [
  "SAVEPOINT typegraph_doltlite",
  "RELEASE typegraph_doltlite",
  "ROLLBACK TO typegraph_doltlite; RELEASE typegraph_doltlite",
] as const;

/**
 * A DoltLite connection with the two better-sqlite3 methods Drizzle's
 * synchronous session calls and the `node:sqlite` API lacks: a statement's
 * `raw()` and the connection's `transaction()`. With them DoltLite runs on the
 * same Drizzle session, and so the same execution path, as better-sqlite3.
 */
class DoltliteConnection extends DatabaseSync {
  override prepare(
    sql: string,
  ): StatementSync & Readonly<{ raw: () => StatementSync }> {
    const statement = super.prepare(sql);
    return Object.assign(statement, {
      raw() {
        statement.setReturnArrays(true);
        return statement;
      },
    });
  }

  /**
   * better-sqlite3's transaction wrapper: one runner per `BEGIN` behavior, each
   * a savepoint instead when a transaction is already open.
   */
  transaction<Arguments extends readonly unknown[], Result>(
    run: (...args: Arguments) => Result,
  ): Readonly<
    Record<
      "deferred" | "immediate" | "exclusive",
      (...args: Arguments) => Result
    >
  > {
    const runWith =
      (behavior: string) =>
      (...args: Arguments): Result => {
        const [begin, commit, rollback] =
          this.inTransaction ? SAVEPOINT_FRAME : (
            [`BEGIN ${behavior}`, "COMMIT", "ROLLBACK"]
          );
        this.exec(begin);
        try {
          const result = run(...args);
          if (result instanceof Promise) {
            throw new TypeError("Transaction function cannot return a promise");
          }
          this.exec(commit);
          return result;
        } catch (error) {
          // The engine may have ended the transaction itself.
          if (this.inTransaction) this.exec(rollback);
          throw error;
        }
      };
    return {
      deferred: runWith("deferred"),
      immediate: runWith("immediate"),
      exclusive: runWith("exclusive"),
    };
  }
}

/** The synchronous Drizzle database over a DoltLite connection. */
export type DoltliteDatabase = BaseSQLiteDatabase<
  "sync",
  RunResult,
  Record<string, never>
> &
  Readonly<{ $client: DatabaseSync }>;

/** Opens a DoltLite database and its Drizzle handle over the one connection. */
export function openDoltliteDatabase(
  path: string,
  options: Readonly<{ readOnly: boolean }>,
): Readonly<{ connection: DatabaseSync; db: DoltliteDatabase }> {
  const connection = new DoltliteConnection(path, options);
  const dialect = new SQLiteSyncDialect();
  // The constructor `drizzle-orm/better-sqlite3` runs, without the import of
  // the better-sqlite3 package that module makes.
  const session = new BetterSQLiteSession(
    connection as unknown as BetterSqlite3Client,
    dialect,
    undefined,
  ) as unknown as SQLiteSession<
    "sync",
    RunResult,
    Record<string, never>,
    Record<string, never>
  >;
  const db = new BaseSQLiteDatabase<"sync", RunResult, Record<string, never>>(
    "sync",
    dialect,
    session,
    undefined,
  );
  return { connection, db: Object.assign(db, { $client: connection }) };
}
