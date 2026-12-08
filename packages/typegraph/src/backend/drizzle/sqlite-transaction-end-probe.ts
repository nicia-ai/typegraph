/**
 * The transaction-end probe each SQLite driver offers a transaction session
 * (`../transaction-end-probe.ts`), declared per driver as data.
 */
import type {
  TransactionEndProbe,
  TransactionEndProbeDeclaration,
} from "../transaction-end-probe";
import {
  isBetterSqlite3Client,
  isBunSqliteClient,
  isDurableObjectStorageClient,
  isSqlJsClient,
} from "./execution/sqlite-execution";
import { isLibsqlClient } from "./libsql-client";

/**
 * Which probe a SQLite transaction session gets, by the driver it runs on:
 *
 * - better-sqlite3 and bun:sqlite report the connection's own autocommit
 *   state (`inTransaction`);
 * - a local `@libsql/client` transaction object (`client.transaction()`)
 *   holds one connection and reports `closed` from that connection's
 *   autocommit state;
 * - a local `@libsql/client` whose transaction is raw BEGIN/COMMIT framing
 *   on the client's shared session hides that session's connection;
 * - a remote `@libsql/client` transaction's `closed` is the client's own
 *   bookkeeping of its stream, which an engine-ended transaction does not
 *   change;
 * - sql.js and Durable Object storage expose no transaction state;
 * - any other driver is not known to expose one.
 */
export const SQLITE_TRANSACTION_END_PROBES = {
  "better-sqlite3": "connection-in-transaction",
  "bun:sqlite": "connection-in-transaction",
  "libsql-local-transaction": "transaction-handle-closed",
  "libsql-local-session": "none",
  "libsql-remote": "none",
  "sql.js": "none",
  "durable-object": "none",
  unknown: "none",
} as const satisfies Readonly<Record<string, TransactionEndProbeDeclaration>>;

export type SqliteSessionDriver = keyof typeof SQLITE_TRANSACTION_END_PROBES;

/** What a SQLite transaction session runs on, as its handle shows it. */
export type SqliteSessionHandle = Readonly<{
  /** The driver client the session's statements execute on. */
  client: unknown;
  /** The per-transaction libSQL handle the session pins, if any. */
  libsqlTransaction: object | undefined;
}>;

/** The driver of a SQLite transaction session, classified once as it is built. */
export function classifySqliteSessionDriver(
  session: SqliteSessionHandle,
): SqliteSessionDriver {
  const { client, libsqlTransaction } = session;
  if (isBetterSqlite3Client(client)) return "better-sqlite3";
  if (isBunSqliteClient(client)) return "bun:sqlite";
  if (isSqlJsClient(client)) return "sql.js";
  if (isDurableObjectStorageClient(client)) return "durable-object";
  if (isLibsqlClient(client)) {
    if (client.protocol !== "file") return "libsql-remote";
    return libsqlTransaction === undefined ?
        "libsql-local-session"
      : "libsql-local-transaction";
  }
  return "unknown";
}

/**
 * The connection's autocommit state as better-sqlite3 and bun:sqlite report
 * it. An unavailable flag cannot confirm an idle connection.
 */
export function readSqliteInTransaction(client: unknown): boolean {
  const open: unknown =
    typeof client === "object" && client !== null ?
      Reflect.get(client, "inTransaction")
    : undefined;
  if (typeof open !== "boolean") {
    throw new TypeError("SQLite did not report a transaction state.");
  }
  return open;
}

/**
 * Whether a libSQL transaction object is still open: it reports `closed` once
 * its transaction has committed, rolled back, or (locally) been ended by the
 * engine, and refuses every statement from then on. No transaction object
 * is no open transaction.
 */
export function isLibsqlTransactionOpen(
  transaction: object | undefined,
): boolean {
  return (
    transaction !== undefined && Reflect.get(transaction, "closed") !== true
  );
}

/** The declared probe of a SQLite transaction session on `session`. */
export function sqliteTransactionEndProbe(
  session: SqliteSessionHandle,
): TransactionEndProbe {
  const driver = classifySqliteSessionDriver(session);
  const declaration = SQLITE_TRANSACTION_END_PROBES[driver];
  const { client, libsqlTransaction } = session;
  switch (declaration) {
    case "connection-in-transaction": {
      return {
        driver,
        declaration,
        isTransactionOpen: () => readSqliteInTransaction(client),
      };
    }
    case "transaction-handle-closed": {
      return {
        driver,
        declaration,
        isTransactionOpen: () => isLibsqlTransactionOpen(libsqlTransaction),
      };
    }
    case "none": {
      return { driver, declaration };
    }
  }
}
