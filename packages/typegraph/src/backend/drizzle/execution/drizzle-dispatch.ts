/**
 * The Drizzle-handle dispatches of the execution module: each runs one
 * statement, builder or transaction opener on a Drizzle database or
 * transaction handle as a dispatch admitted on an {@link Execution}
 * (`transaction-execution.ts`) and records its rejection in its own turn
 * (R1-SPEC D1/D3). Kept apart from that module so the transaction gate,
 * which reads executions, never reaches Drizzle.
 */
import type { SQL as DrizzleSql } from "drizzle-orm";

import { isSqlFragment } from "../../../query/sql-fragment";
import { rejectSyncError } from "../../sync-promise";
import { classifyDispatchSql } from "../../transaction-gate";
import {
  admitExecutionDispatch,
  admitQueryDispatch,
  type Execution,
  isTransactionExecution,
  rejectExecutionDispatch,
} from "./transaction-execution";
import { type ExecutableSql, leadingSqlText, toDrizzleSql } from "./types";

/** A Drizzle handle that runs one statement (SQLite `run`). */
type DrizzleRunHandle = Readonly<{
  run: (query: DrizzleSql) => unknown;
}>;

/** A Drizzle handle that executes one statement (PostgreSQL `execute`). */
type DrizzleExecuteHandle = Readonly<{
  execute: (query: DrizzleSql) => unknown;
}>;

/**
 * Runs `query` on the SQLite Drizzle handle `db`, a dispatch admitted on
 * `execution` whose rejection is recorded in its own turn.
 */
export async function runOnSqliteHandle(
  execution: Execution,
  db: DrizzleRunHandle,
  query: ExecutableSql,
): Promise<void> {
  const drizzleQuery =
    isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
  const kind = admitQueryDispatch(execution, query, leadingSqlText(query));
  try {
    // Drizzle returns SQLiteRaw thenables that are not Promise instances
    // (drizzle-team/drizzle-orm#2275), so this awaits unconditionally.
    await db.run(drizzleQuery);
  } catch (error) {
    if (kind !== undefined) rejectExecutionDispatch(execution, kind, error);
    throw error;
  }
}

/**
 * Executes `query` on the PostgreSQL Drizzle handle `db`, a dispatch
 * admitted on `execution` whose rejection is recorded in its own turn.
 * Returns the driver's raw result.
 */
export async function executeOnPostgresHandle(
  execution: Execution,
  db: DrizzleExecuteHandle,
  query: ExecutableSql,
): Promise<unknown> {
  const drizzleQuery =
    isSqlFragment(query) ? toDrizzleSql(query, "postgres") : query;
  const kind = admitQueryDispatch(execution, query, leadingSqlText(query));
  try {
    return await db.execute(drizzleQuery);
  } catch (error) {
    if (kind !== undefined) rejectExecutionDispatch(execution, kind, error);
    throw error;
  }
}

/** A Drizzle query builder: renders its SQL and runs when awaited. */
type DrizzleBuilder<T> = PromiseLike<T> &
  Readonly<{ toSQL: () => Readonly<{ sql: string }> }>;

/**
 * Awaits the Drizzle query builder `builder`, a dispatch admitted on
 * `execution` by its rendered SQL and recorded on rejection.
 */
export async function awaitBuilderOn<T>(
  execution: Execution,
  builder: DrizzleBuilder<T>,
): Promise<T> {
  const kind =
    isTransactionExecution(execution) ?
      admitExecutionDispatch(
        execution,
        classifyDispatchSql(builder.toSQL().sql),
      )
    : undefined;
  try {
    return await builder;
  } catch (error) {
    if (kind !== undefined) rejectExecutionDispatch(execution, kind, error);
    throw error;
  }
}

/** A Drizzle handle that reads rows of one statement (SQLite `all`). */
type DrizzleAllHandle = Readonly<{
  all: (query: DrizzleSql) => unknown;
}>;

/**
 * Reads the rows of `query` on the SQLite Drizzle handle `db`, a dispatch
 * admitted on `execution` whose rejection is recorded in its own turn.
 */
export async function allOnSqliteHandle<TRow>(
  execution: Execution,
  db: DrizzleAllHandle,
  query: ExecutableSql,
): Promise<readonly TRow[]> {
  const drizzleQuery =
    isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
  const kind = admitQueryDispatch(execution, query, leadingSqlText(query));
  try {
    return (await db.all(drizzleQuery)) as readonly TRow[];
  } catch (error) {
    if (kind !== undefined) rejectExecutionDispatch(execution, kind, error);
    throw error;
  }
}

/**
 * Opens a transaction through Drizzle's `transaction` on `db` and runs `run`
 * in it. On a database this is the driver's own BEGIN; on a transaction
 * handle (a backend over a caller's transaction, or a nested unit) it is a
 * `SAVEPOINT` of that transaction, a control dispatch admitted on
 * `execution` before it is sent.
 */
export function openDrizzleTransaction<Tx, T>(
  execution: Execution,
  db: object,
  run: (tx: Tx) => Promise<T>,
  config?: object,
): Promise<T> {
  // Synchronous, before the opener's first statement: a refusal is the
  // returned promise's rejection and nothing is sent.
  try {
    admitExecutionDispatch(execution, "control");
  } catch (error) {
    return rejectSyncError(error);
  }
  const transaction = Reflect.get(db, "transaction") as (
    this: object,
    run: (tx: Tx) => Promise<T>,
    config?: object,
  ) => Promise<T>;
  return transaction.call(db, run, config);
}
