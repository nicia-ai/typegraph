/**
 * Handle dispatchers: a Drizzle database or transaction handle paired, here
 * and only here, with the execution its statements admit on. A backend gets
 * one from an execution adapter (`adapter.handle`, the execution the adapter
 * dispatches on when each statement is sent, so the transaction's while the
 * adapter is on loan to one) or from a named entry point below; it never names an
 * execution itself, so it cannot run a statement on a transaction handle as
 * the root execution. Every method is one dispatch through
 * `admitThenDispatch` (D1/D3). Kept apart from `transaction-execution.ts` so
 * the transaction gate, which reads executions, never reaches Drizzle.
 */
import type { SQL as DrizzleSql } from "drizzle-orm";

import { isSqlFragment } from "../../../query/sql-fragment";
import { rejectSyncError } from "../../sync-promise";
import type { AnyPgDatabase, AnyPgTransaction } from "./postgres-execution";
import type { AnySqliteDatabase } from "./sqlite-execution";
import {
  admitThenDispatch,
  currentExecution,
  type Execution,
  type ExecutionSource,
  isTransactionExecution,
  requireTransactionExecution,
} from "./transaction-execution";
import { type ExecutableSql, leadingSqlText, toDrizzleSql } from "./types";

/** A Drizzle query builder: renders its SQL and runs when awaited. */
export type DrizzleBuilder<T> = PromiseLike<T> &
  Readonly<{ toSQL: () => Readonly<{ sql: string }> }>;

/** The statements a backend issues on its SQLite handle. */
export type SqliteHandleDispatch = Readonly<{
  /** Runs `query` on the handle. */
  run: (query: ExecutableSql) => Promise<void>;
  /** Reads the rows of `query` on the handle. */
  all: <TRow>(query: ExecutableSql) => Promise<readonly TRow[]>;
  /** Awaits the query builder `build` makes on the handle it is handed. */
  build: <T>(build: (db: AnySqliteDatabase) => DrizzleBuilder<T>) => Promise<T>;
  /**
   * Opens a transaction through Drizzle's `transaction` on the handle: the
   * driver's own BEGIN on a database, a `SAVEPOINT` on a transaction handle.
   */
  openTransaction: <Tx, T>(
    run: (tx: Tx) => Promise<T>,
    config?: object,
  ) => Promise<T>;
}>;

/** The statements a backend issues on its PostgreSQL handle. */
export type PostgresHandleDispatch = Readonly<{
  /** Executes `query` on the handle; returns the driver's raw result. */
  execute: (query: ExecutableSql) => Promise<unknown>;
  /** Awaits the query builder `build` makes on the handle it is handed. */
  build: <T>(build: (db: AnyPgDatabase) => DrizzleBuilder<T>) => Promise<T>;
  /**
   * Opens a transaction through Drizzle's `transaction` on the handle: the
   * driver's own BEGIN on a database, a `SAVEPOINT` on a transaction handle.
   */
  openTransaction: <T>(
    run: (tx: AnyPgTransaction) => Promise<T>,
    config?: object,
  ) => Promise<T>;
}>;

type TransactionOpener = (
  this: object,
  run: (tx: never) => Promise<unknown>,
  config?: object,
) => Promise<unknown>;

/**
 * Opens a Drizzle transaction on `db`, a control dispatch admitted on
 * `execution` before the opener's first statement (a refusal is the returned
 * promise's rejection, and nothing is sent). A rejection the driver raises
 * from its own opener or closer is recorded (D3); the body's own failure is
 * relayed, already recorded by the statement that raised it.
 */
export function openTransactionOn<Tx, T>(
  execution: Execution,
  db: object,
  run: (tx: Tx) => Promise<T>,
  config: object | undefined,
): Promise<T> {
  const transaction = Reflect.get(db, "transaction") as TransactionOpener;
  try {
    if (!isTransactionExecution(execution)) {
      // The database's own BEGIN: nothing to admit or record.
      return admitThenDispatch(execution, "control", () =>
        transaction.call(db, run as (tx: never) => Promise<T>, config),
      ) as Promise<T>;
    }
    let bodyFailure: Readonly<{ error: unknown }> | undefined;
    return admitThenDispatch(
      execution,
      "control",
      () =>
        transaction.call(
          db,
          async (tx: never): Promise<T> => {
            try {
              return await run(tx);
            } catch (error) {
              bodyFailure = { error };
              throw error;
            }
          },
          config,
        ),
      (error) => bodyFailure !== undefined && error === bodyFailure.error,
    ) as Promise<T>;
  } catch (error) {
    return rejectSyncError(error);
  }
}

async function awaitBuilderOn<T>(
  execution: Execution,
  builder: DrizzleBuilder<T>,
): Promise<T> {
  return await admitThenDispatch(
    execution,
    isTransactionExecution(execution) ? { sql: builder.toSQL().sql } : "read",
    () => builder,
  );
}

function queryStatement(
  query: ExecutableSql,
): Readonly<{ query: object; sqlText: string }> {
  return { query, sqlText: leadingSqlText(query) };
}

/**
 * The dispatcher of `db`, a SQLite handle, admitting each statement on the
 * execution `execution` names when the statement is sent: an adapter's
 * dispatcher follows the adapter onto the transaction it is lent to.
 */
export function createSqliteHandleDispatch(
  execution: ExecutionSource,
  db: AnySqliteDatabase,
): SqliteHandleDispatch {
  return {
    async run(query: ExecutableSql): Promise<void> {
      const drizzleQuery: DrizzleSql =
        isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
      // Drizzle returns SQLiteRaw thenables that are not Promise instances
      // (drizzle-team/drizzle-orm#2275), so this awaits unconditionally.
      await admitThenDispatch(
        currentExecution(execution),
        queryStatement(query),
        () => db.run(drizzleQuery),
      );
    },
    async all<TRow>(query: ExecutableSql): Promise<readonly TRow[]> {
      const drizzleQuery: DrizzleSql =
        isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
      return await admitThenDispatch(
        currentExecution(execution),
        queryStatement(query),
        () => db.all(drizzleQuery),
      );
    },
    build<T>(
      build: (handle: AnySqliteDatabase) => DrizzleBuilder<T>,
    ): Promise<T> {
      return awaitBuilderOn(currentExecution(execution), build(db));
    },
    openTransaction<Tx, T>(
      run: (tx: Tx) => Promise<T>,
      config?: object,
    ): Promise<T> {
      return openTransactionOn(currentExecution(execution), db, run, config);
    },
  };
}

/**
 * The dispatcher of `db`, a PostgreSQL handle, admitting each statement on
 * the execution `execution` names when the statement is sent.
 */
export function createPostgresHandleDispatch(
  execution: ExecutionSource,
  db: AnyPgDatabase,
): PostgresHandleDispatch {
  return {
    async execute(query: ExecutableSql): Promise<unknown> {
      const drizzleQuery: DrizzleSql =
        isSqlFragment(query) ? toDrizzleSql(query, "postgres") : query;
      return await admitThenDispatch(
        currentExecution(execution),
        queryStatement(query),
        () => db.execute(drizzleQuery),
      );
    },
    build<T>(build: (handle: AnyPgDatabase) => DrizzleBuilder<T>): Promise<T> {
      return awaitBuilderOn(currentExecution(execution), build(db));
    },
    openTransaction<T>(
      run: (tx: AnyPgTransaction) => Promise<T>,
      config?: object,
    ): Promise<T> {
      return openTransactionOn(currentExecution(execution), db, run, config);
    },
  };
}

/**
 * The dispatcher of `db`, the SQLite transaction handle the transaction
 * backend `backend` is bound over, admitting on that backend's own
 * transaction execution.
 */
export function transactionBackendHandleDispatch(
  backend: object,
  db: AnySqliteDatabase,
): SqliteHandleDispatch {
  return createSqliteHandleDispatch(requireTransactionExecution(backend), db);
}
