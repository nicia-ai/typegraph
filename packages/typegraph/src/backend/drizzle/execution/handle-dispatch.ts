/**
 * Handle dispatchers: a Drizzle database or transaction handle paired, here
 * and only here, with the execution its statements admit on. A backend gets
 * one from an execution adapter (`adapter.handle`, the execution the adapter
 * dispatches on when each statement is sent, so the transaction's while the
 * adapter is on loan to one) or from a named entry point below; it never names an
 * execution itself, so it cannot run a statement on a transaction handle as
 * the root execution. Every method is one dispatch through
 * `admitThenDispatch` (D1/D3), and starts its statement inside the admitted
 * callback: Drizzle's builders, `SQLiteRaw` and `PgRaw` are lazy (their
 * `then` calls `execute`), so returning one unstarted would leave a microtask
 * between admission and the statement, in which the transaction could end or
 * its connection loan be released. Kept apart from `transaction-execution.ts` so
 * the transaction gate, which reads executions, never reaches Drizzle.
 */
import type { Column, QueryPromise, SQL as DrizzleSql } from "drizzle-orm";
import { entityKind } from "drizzle-orm";
import type {
  PgColumn,
  PgInsertValue,
  PgTable,
  PgUpdateSetSource,
} from "drizzle-orm/pg-core";
import type {
  SQLiteColumn,
  SQLiteInsertValue,
  SQLiteTable,
  SQLiteUpdateSetSource,
} from "drizzle-orm/sqlite-core";
import { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

import { UnsupportedBackendCapabilityError } from "../../../errors";
import { isSqlFragment } from "../../../query/sql-fragment";
import type { SerializedExecutionQueue } from "../../serialized-execution-queue";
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

/** The row a partial select of `TColumns` reads. */
type SelectedRow<TColumns extends Record<string, Column>> = {
  [Key in keyof TColumns]: TColumns[Key]["_"]["notNull"] extends true ?
    TColumns[Key]["_"]["data"]
  : TColumns[Key]["_"]["data"] | null;
};

/**
 * A read of the rows of `from` that match `where`, described as data: the
 * dispatcher builds the statement on its own handle and sends it as one
 * admitted read. Nothing in it can execute SQL.
 */
type SelectDescription<TTable> = Readonly<{
  from: TTable;
  where: DrizzleSql | undefined;
}>;

/** A {@link SelectDescription} of the `columns` it reads, by result key. */
type ColumnsSelectDescription<TTable, TColumns> = SelectDescription<TTable> &
  Readonly<{ columns: TColumns }>;

/**
 * What an insert does on a conflict: nothing, or update the conflicting row
 * of `target` with `set` (only where `setWhere` holds, when given).
 */
type InsertConflict<TColumn, TSet> =
  | "doNothing"
  | Readonly<{
      target: TColumn | readonly TColumn[];
      set: TSet;
      setWhere?: DrizzleSql;
    }>;

/**
 * An insert of `values` into `into`, described as data: the dispatcher
 * builds the statement on its own handle and sends it as one admitted
 * effect-bearing dispatch.
 */
type InsertDescription<TTable, TValues, TConflict> = Readonly<{
  into: TTable;
  values: TValues;
  onConflict?: TConflict;
}>;

/** A delete of the rows of `from` that match `where`, described as data. */
type DeleteDescription<TTable> = Readonly<{
  from: TTable;
  where: DrizzleSql | undefined;
}>;

/** The statements a backend issues on its SQLite handle. */
export type SqliteHandleDispatch = Readonly<{
  /** Runs `query` on the handle. */
  run: (query: ExecutableSql) => Promise<void>;
  /** Reads the rows of `query` on the handle. */
  all: <TRow>(query: ExecutableSql) => Promise<readonly TRow[]>;
  /** Reads the rows a select describes. */
  select: {
    <TTable extends SQLiteTable>(
      description: SelectDescription<TTable>,
    ): Promise<TTable["$inferSelect"][]>;
    <TTable extends SQLiteTable, TColumns extends Record<string, SQLiteColumn>>(
      description: ColumnsSelectDescription<TTable, TColumns>,
    ): Promise<SelectedRow<TColumns>[]>;
  };
  /** Runs the insert an insert description describes. */
  insert: <TTable extends SQLiteTable>(
    description: InsertDescription<
      TTable,
      SQLiteInsertValue<TTable>,
      InsertConflict<SQLiteColumn, SQLiteUpdateSetSource<TTable>>
    >,
  ) => Promise<void>;
  /** Runs the delete a delete description describes. */
  deleteFrom: <TTable extends SQLiteTable>(
    description: DeleteDescription<TTable>,
  ) => Promise<void>;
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
  /** Reads the rows a select describes. */
  select: {
    <TTable extends PgTable>(
      description: SelectDescription<TTable>,
    ): Promise<TTable["$inferSelect"][]>;
    <TTable extends PgTable, TColumns extends Record<string, PgColumn>>(
      description: ColumnsSelectDescription<TTable, TColumns>,
    ): Promise<SelectedRow<TColumns>[]>;
  };
  /** Runs the insert an insert description describes. */
  insert: <TTable extends PgTable>(
    description: InsertDescription<
      TTable,
      PgInsertValue<TTable>,
      InsertConflict<PgColumn, PgUpdateSetSource<TTable>>
    >,
  ) => Promise<void>;
  /** Runs the delete a delete description describes. */
  deleteFrom: <TTable extends PgTable>(
    description: DeleteDescription<TTable>,
  ) => Promise<void>;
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

/** A conflict target as Drizzle takes it: one column or a mutable list. */
function conflictTarget<TColumn>(
  target: TColumn | readonly TColumn[],
): TColumn | TColumn[] {
  return isColumnList(target) ? [...target] : target;
}

function isColumnList<TColumn>(
  target: TColumn | readonly TColumn[],
): target is readonly TColumn[] {
  return Array.isArray(target);
}

/**
 * Whether Drizzle's `run` / `all` on `db` return a lazy `SQLiteRaw` (a
 * `QueryPromise` that starts only when awaited) rather than the data: the
 * result kind Drizzle itself branches on, async on every driver but a sync
 * one. A send on such a handle starts the raw statement with `execute()` in
 * the same call expression.
 */
export function returnsLazySqliteRaw(db: AnySqliteDatabase): boolean {
  return Reflect.get(db, "resultKind") !== "sync";
}

function queryStatement(
  query: ExecutableSql,
): Readonly<{ query: object; sqlText: string }> {
  return { query, sqlText: leadingSqlText(query) };
}

type SqliteStatementMethod = "run" | "all" | "insert" | "delete" | "select";

/**
 * A bound or replaced method can ignore the session on the receiver.
 * Resolve the declared implementation in the handle's own Drizzle copy
 * (which may be CJS while the adapter is ESM). Never invoke an override
 * on a transaction if we cannot interpose on its prepared statement.
 */
function declaredSqliteMethod(
  db: AnySqliteDatabase,
  key: SqliteStatementMethod,
): unknown {
  for (
    let prototype: object | null = Reflect.getPrototypeOf(db);
    prototype !== null;
    prototype = Reflect.getPrototypeOf(prototype)
  ) {
    const owner: unknown = Object.getOwnPropertyDescriptor(
      prototype,
      "constructor",
    )?.value;
    if (
      typeof owner === "function" &&
      Object.hasOwn(owner, entityKind) &&
      Reflect.get(owner, entityKind) === "BaseSQLiteDatabase"
    )
      return Object.getOwnPropertyDescriptor(prototype, key)?.value;
  }
  return undefined;
}

/**
 * Synchronous Drizzle drivers compile, prepare and run inside db.run/all.
 * Project just this send's session so the original driver and logger still
 * run, with a final liveness check on the resulting statement. No mutation
 * of the caller's handle, client, statement or global prototypes.
 */
export function sqliteStatementHandle(
  db: AnySqliteDatabase,
  recheck: (() => void) | undefined,
  key: SqliteStatementMethod,
): AnySqliteDatabase {
  if (recheck === undefined || returnsLazySqliteRaw(db)) return db;
  const session = Reflect.get(db, "session") as
    | {
        constructor: { [entityKind]?: string };
        prepareQuery: (...args: unknown[]) => { stmt: object };
      }
    | undefined;
  const driver = session?.constructor[entityKind];
  if (
    session === undefined ||
    (driver !== "BetterSQLiteSession" && driver !== "SQLiteBunSession")
  )
    return db;

  // A forwarding handle may project a different prototype while returning
  // the original method. Capture it once and use that exact function on the
  // projected receiver. Other Drizzle copies have their own base prototype.
  const method: unknown = Reflect.get(db, key);
  if (
    typeof method !== "function" ||
    (method !== BaseSQLiteDatabase.prototype[key] &&
      method !== declaredSqliteMethod(db, key))
  ) {
    throw new UnsupportedBackendCapabilityError(
      `SQLite transaction ${key}`,
      "guarded statement dispatch",
      { driver, method: key },
      "Pass the original Drizzle handle without binding or overriding its statement methods.",
    );
  }
  const view = Object.create(session, {
    prepareQuery: {
      value: (...args: unknown[]) => {
        const query = session.prepareQuery(...args);
        const target = query.stmt;
        // A driver decorator may expose frozen own methods. A new target
        // keeps their property descriptors and receivers intact.
        const statement = new Proxy(
          {},
          {
            get(_view, key) {
              const member: unknown = Reflect.get(target, key, target);
              if (typeof member !== "function") return member;
              return (...params: unknown[]): unknown => {
                recheck();
                const result: unknown = Reflect.apply(member, target, params);
                return result === target ? statement : result;
              };
            },
          },
        );
        return Object.create(query, { stmt: { value: statement } }) as object;
      },
    },
  }) as object;
  return Object.create(db, {
    session: { value: view },
    [key]: { value: method },
  }) as AnySqliteDatabase;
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
        (recheck) =>
          returnsLazySqliteRaw(db) ?
            (db.run(drizzleQuery) as QueryPromise<unknown>).execute()
          : sqliteStatementHandle(db, recheck, "run").run(drizzleQuery),
        "preparable",
      );
    },
    async all<TRow>(query: ExecutableSql): Promise<readonly TRow[]> {
      const drizzleQuery: DrizzleSql =
        isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
      return await admitThenDispatch(
        currentExecution(execution),
        queryStatement(query),
        (recheck) =>
          returnsLazySqliteRaw(db) ?
            (db.all<TRow>(drizzleQuery) as QueryPromise<TRow[]>).execute()
          : sqliteStatementHandle(db, recheck, "all").all<TRow>(drizzleQuery),
        "preparable",
      );
    },
    select: (async (
      description: SelectDescription<SQLiteTable> &
        Readonly<{ columns?: Record<string, SQLiteColumn> }>,
    ): Promise<readonly unknown[]> =>
      await admitThenDispatch(
        currentExecution(execution),
        "read",
        (recheck) => {
          const handle = sqliteStatementHandle(db, recheck, "select");
          return description.columns === undefined ?
              handle
                .select()
                .from(description.from)
                .where(description.where)
                .all()
            : handle
                .select(description.columns)
                .from(description.from)
                .where(description.where)
                .all();
        },
        "preparable",
      )) as SqliteHandleDispatch["select"],
    insert: async (
      description: InsertDescription<
        SQLiteTable,
        SQLiteInsertValue<SQLiteTable>,
        InsertConflict<SQLiteColumn, SQLiteUpdateSetSource<SQLiteTable>>
      >,
    ): Promise<void> => {
      await admitThenDispatch(
        currentExecution(execution),
        "effect",
        (recheck) => {
          const handle = sqliteStatementHandle(db, recheck, "insert");
          const conflict = description.onConflict;
          // One statement per path, started here: a plain insert, or one with
          // its conflict clause.
          return (
            conflict === undefined ?
              handle.insert(description.into).values(description.values).run()
            : conflict === "doNothing" ?
              handle
                .insert(description.into)
                .values(description.values)
                .onConflictDoNothing()
                .run()
            : handle
                .insert(description.into)
                .values(description.values)
                .onConflictDoUpdate({
                  target: conflictTarget(conflict.target),
                  set: conflict.set,
                  ...(conflict.setWhere === undefined ?
                    {}
                  : { setWhere: conflict.setWhere }),
                })
                .run()
          );
        },
        "preparable",
      );
    },
    async deleteFrom(
      description: DeleteDescription<SQLiteTable>,
    ): Promise<void> {
      await admitThenDispatch(
        currentExecution(execution),
        "effect",
        (recheck) =>
          sqliteStatementHandle(db, recheck, "delete")
            .delete(description.from)
            .where(description.where)
            .run(),
        "preparable",
      );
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
        () => db.execute(drizzleQuery).execute(),
      );
    },
    select: (async (
      description: SelectDescription<PgTable> &
        Readonly<{ columns?: Record<string, PgColumn> }>,
    ): Promise<readonly unknown[]> =>
      await admitThenDispatch(currentExecution(execution), "read", () =>
        description.columns === undefined ?
          db.select().from(description.from).where(description.where).execute()
        : db
            .select(description.columns)
            .from(description.from)
            .where(description.where)
            .execute(),
      )) as PostgresHandleDispatch["select"],
    insert: async (
      description: InsertDescription<
        PgTable,
        PgInsertValue<PgTable>,
        InsertConflict<PgColumn, PgUpdateSetSource<PgTable>>
      >,
    ): Promise<void> => {
      await admitThenDispatch(currentExecution(execution), "effect", () => {
        const conflict = description.onConflict;
        // One statement per path, started here: a plain insert, or one with
        // its conflict clause.
        return (
          conflict === undefined ?
            db.insert(description.into).values(description.values).execute()
          : conflict === "doNothing" ?
            db
              .insert(description.into)
              .values(description.values)
              .onConflictDoNothing()
              .execute()
          : db
              .insert(description.into)
              .values(description.values)
              .onConflictDoUpdate({
                target: conflictTarget(conflict.target),
                set: conflict.set,
                ...(conflict.setWhere === undefined ?
                  {}
                : { setWhere: conflict.setWhere }),
              })
              .execute()
        );
      });
    },
    async deleteFrom(description: DeleteDescription<PgTable>): Promise<void> {
      await admitThenDispatch(currentExecution(execution), "effect", () =>
        db.delete(description.from).where(description.where).execute(),
      );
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

/**
 * These dispatchers are plain bags of promise-returning methods, including
 * overloaded selects. Preserve each method's argument/result pairing and
 * start the original dispatch only after admission.
 */
export function queueHandleDispatch<
  Handle extends PostgresHandleDispatch | SqliteHandleDispatch,
>(handle: Handle, queue: SerializedExecutionQueue): Handle {
  return Object.fromEntries(
    Object.entries<(...args: readonly unknown[]) => Promise<unknown>>(
      handle as Record<
        string,
        (...args: readonly unknown[]) => Promise<unknown>
      >,
    ).map(([key, member]) => [
      key,
      (...args: readonly unknown[]) => {
        const send = () => Reflect.apply(member, handle, args);
        return queue.runExclusive(send);
      },
    ]),
  ) as Handle;
}
