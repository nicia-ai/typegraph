import {
  is,
  type QueryPromise,
  type SQL as DrizzleSql,
  sql,
} from "drizzle-orm";
import {
  type BaseSQLiteDatabase,
  SQLiteTransaction,
} from "drizzle-orm/sqlite-core";

import { CompilerInvariantError, ConfigurationError } from "../../../errors";
import { isSqlFragment } from "../../../query/sql-fragment";
import type { ConnectionQueue } from "../../serialized-execution-queue";
import { rejectSyncError, RESOLVED_VOID_PROMISE } from "../../sync-promise";
import { classifyDispatchSql } from "../../transaction-gate";
import {
  D1_MAX_BIND_PARAMETERS,
  DURABLE_OBJECT_MAX_BIND_PARAMETERS,
  MODERN_SQLITE_MAX_BIND_PARAMETERS,
  SQLITE_MAX_BIND_PARAMETERS,
} from "../../types";
import { type AdapterScope, executionForScope } from "./execution-scope";
import {
  createSqliteHandleDispatch,
  queueHandleDispatch,
  returnsLazySqliteRaw,
  type SqliteHandleDispatch,
  sqliteStatementHandle,
} from "./handle-dispatch";
import {
  isLibsqlClient,
  type LibsqlClient,
  ORDERED_AGGREGATE_PROBE_SQL,
} from "./libsql-client";
import { getLru, getOrCreateLru } from "./lru";
import {
  adapterExecutionSource,
  admitThenDispatch,
  bindPendingTransactionExecution,
  closeTransactionExecution,
  type Execution,
  type ExecutionCell,
  isExecutionTransactionRefused,
  isPendingTransactionExecution,
  mintTransactionExecution,
  noteCompiledCleanupGrant,
  registerAdapterExecution,
  requireTransactionExecution,
  ROOT_EXECUTION,
  type TransactionExecution,
} from "./transaction-execution";
import {
  type CompiledSqlQuery,
  compileQueryWithDialect,
  type ExecutableSql,
  leadingSqlText,
  type PreparedSqlStatement,
  type SqlExecutionAdapter,
  toDrizzleSql,
} from "./types";

const DEFAULT_PREPARED_STATEMENT_CACHE_MAX = 256;

export { ORDERED_AGGREGATE_PROBE_SQL } from "./libsql-client";

type PreparedAllStatement = Readonly<{
  all: (...params: readonly unknown[]) => readonly unknown[];
  /**
   * Executes a statement that returns no rows. better-sqlite3 and
   * bun:sqlite both expose it; better-sqlite3 additionally REQUIRES it for
   * non-reader statements (`all()` on those throws).
   */
  run?: (...params: readonly unknown[]) => unknown;
  /**
   * better-sqlite3's "does this statement return rows" flag. bun:sqlite
   * has no equivalent; `undefined` is treated as non-reader on the run
   * path (bun's `run()` accepts any statement).
   */
  reader?: boolean;
}>;

type SqliteClientWithPrepare = Readonly<{
  prepare: (sqlText: string) => PreparedAllStatement;
}>;

type SqliteClientCarrier = Readonly<{ $client?: unknown }>;

type D1PreparedStatement = Readonly<{
  bind: (...params: readonly unknown[]) => D1PreparedStatement;
}>;

type D1Client = Readonly<{
  prepare: (sqlText: string) => D1PreparedStatement;
  batch: (
    statements: readonly D1PreparedStatement[],
  ) => Promise<readonly unknown[]>;
}>;

type DurableObjectSqlApi = Readonly<{
  exec: (...args: readonly unknown[]) => unknown;
}>;

/**
 * Runtime shape of the Durable Object storage client exposed as
 * `drizzle(ctx.storage).$client`. Structural because Drizzle does not export
 * this client type and constructor names are not stable under bundling.
 */
export type DurableObjectStorageClient = Readonly<{
  sql: DurableObjectSqlApi;
  transaction: <Result>(run: () => Promise<Result>) => Promise<Result>;
  transactionSync: <Result>(run: () => Result) => Result;
}>;

type SqliteHostedPlatform = "d1" | "durable-object";

type SessionLike = Readonly<{
  client?: unknown;
  constructor?: Readonly<{
    name?: string;
  }>;
}>;

type DatabaseWithSession = Readonly<{
  _?: Readonly<{
    session?: SessionLike;
  }>;
  session?: SessionLike;
}>;

/**
 * Controls how the backend manages SQLite transactions.
 *
 * - `"sql"`:     TypeGraph issues BEGIN / COMMIT / ROLLBACK SQL directly on
 *                the connection. Default for sync drivers (better-sqlite3,
 *                bun:sqlite); also selected by `createLibsqlBackend` for
 *                local `@libsql/client` connections (`file:` / `:memory:`),
 *                whose `client.transaction()` permanently abandons the
 *                current connection — fatal for an in-memory database.
 * - `"drizzle"`: Delegates to Drizzle's `db.transaction()` method.
 *                Default for async drivers (remote libsql/Turso, sql.js).
 * - `"do-sqlite"`: Delegates to the Cloudflare Durable Objects async
 *                storage transaction runner (`db.$client.transaction`,
 *                i.e. `ctx.storage.transaction(async ...)`). Drizzle's
 *                own `db.transaction()` on DO is
 *                `ctx.storage.transactionSync` and cannot span `await`,
 *                so it is deliberately not used. Auto-detected for
 *                `drizzle(ctx.storage)` (#140).
 * - `"none"`:    Transactions disabled. Default for Cloudflare D1
 *                (`D1Database.batch` is transactional but not an
 *                interactive runner — tracked separately).
 */
export type SqliteTransactionMode = "sql" | "drizzle" | "none" | "do-sqlite";

export type SqliteExecutionProfileHints = Readonly<{
  isSync?: boolean;
  transactionMode?: SqliteTransactionMode;
}>;

type SqliteExecutionAdapterOptions = Readonly<{
  rootQueue?: ConnectionQueue;
  /** The connection whose live flag authorizes this compiled adapter. */
  expectedConnection?: object | undefined;
  /** Receives the client verified by the existing root preparation probe. */
  preparationProbe?: { client?: object } | undefined;
  skipProbes?: boolean;
  profileHints?: SqliteExecutionProfileHints;
  statementCacheMax?: number;
  adoptionCache?: SqliteAdoptionCache | undefined;
  /**
   * The transaction an adapter over a transaction handle dispatches for
   * (`execution-scope.ts`); absent for an adapter over a database.
   */
  scope?: AdapterScope;
}>;

export type AnySqliteDatabase = BaseSQLiteDatabase<"sync" | "async", unknown>;

export type SqliteExecutionProfile = Readonly<{
  /** Hosted runtime detected independently of caller-supplied hints. */
  hostedPlatform?: SqliteHostedPlatform;
  /** Platform ceiling that capability overrides may lower but never raise. */
  hardMaxBindParameters?: number;
  isSync: boolean;
  /**
   * Detected per-statement bound-parameter ceiling for this connection:
   * Cloudflare's documented D1 / Durable Objects cap, the probed
   * `SQLITE_MAX_VARIABLE_NUMBER` on synchronous drivers, or the conservative
   * 999 floor when the limit cannot be probed (async/remote drivers).
   */
  maxBindParameters: number;
  /** Whether this connection accepts ORDER BY within aggregate calls. */
  orderedAggregates: boolean;
  supportsCompiledExecution: boolean;
  transactionMode: SqliteTransactionMode;
}>;

/**
 * A statement of the transaction frame a SQL-mode SQLite backend opens and
 * closes on its own connection: the only statements {@link
 * SqliteExecutionAdapter.runFrame} sends.
 */
export type SqliteFrameStatement =
  "BEGIN" | "BEGIN IMMEDIATE" | "COMMIT" | "ROLLBACK";

const FRAME_STATEMENTS: Readonly<Record<SqliteFrameStatement, DrizzleSql>> = {
  BEGIN: sql`BEGIN`,
  "BEGIN IMMEDIATE": sql`BEGIN IMMEDIATE`,
  COMMIT: sql`COMMIT`,
  ROLLBACK: sql`ROLLBACK`,
};

/**
 * Refuses any statement that is not a frame's, caller SQL included: the
 * frame entry sends no statement it does not name.
 */
function assertFrameStatement(statement: SqliteFrameStatement): void {
  if (
    typeof statement !== "string" ||
    !Object.hasOwn(FRAME_STATEMENTS, statement)
  ) {
    throw new CompilerInvariantError(
      "A SQLite transaction frame was asked to send a statement that is not BEGIN, BEGIN IMMEDIATE, COMMIT or ROLLBACK.",
    );
  }
}

/** A frame statement on the compiled path: the keywords are the whole text. */
const COMPILED_FRAME_STATEMENTS: Readonly<
  Record<SqliteFrameStatement, CompiledSqlQuery>
> = {
  BEGIN: { sql: "BEGIN", params: [] },
  "BEGIN IMMEDIATE": { sql: "BEGIN IMMEDIATE", params: [] },
  COMMIT: { sql: "COMMIT", params: [] },
  ROLLBACK: { sql: "ROLLBACK", params: [] },
};

/**
 * The statement members of a SQLite surface that read the surface they are
 * called on for the execution they dispatch on: the adapter's own, or one
 * loan's ({@link lendSqliteAdapter}). Each is a method, called on its
 * surface; a detached one is a lint error (`unbound-method`) and, past it,
 * a refusal before anything is sent.
 */
export interface SqliteSurfaceMethods {
  execute<TRow>(query: ExecutableSql): Promise<readonly TRow[]>;
  executeCompiled?<TRow>(
    compiledQuery: CompiledSqlQuery,
  ): Promise<readonly TRow[]>;
  /** Executes a compiled single-row query through the prepared-statement cache. */
  executeCompiledGet?<TRow>(
    compiledQuery: CompiledSqlQuery,
  ): Promise<TRow | undefined>;
  /** Synchronously executes a compiled single-row query through the prepared-statement cache. */
  executeCompiledGetSync?<TRow>(
    compiledQuery: CompiledSqlQuery,
  ): TRow | undefined;
  /**
   * Executes a compiled statement that returns no rows through the
   * prepared-statement cache. Present only on synchronous drivers with a
   * preparable client — the CRUD write path falls back to drizzle's
   * `db.run()` when absent.
   */
  executeCompiledRun?(compiledQuery: CompiledSqlQuery): Promise<void>;
  prepare?(sqlText: string): PreparedSqlStatement;
  /** Runs one statement through Drizzle on the adapter's handle. */
  runDrizzle(query: ExecutableSql): Promise<void>;
}

/**
 * The statements one execution may send through a SQLite connection: every
 * member of a {@link SqliteExecutionAdapter} but its transaction frame. What
 * a transaction is lent ({@link lendSqliteAdapter}).
 */
export type SqliteDispatchAdapter = Readonly<
  Omit<SqlExecutionAdapter, keyof SqliteSurfaceMethods> & {
    clearStatementCache: () => void;
    profile: SqliteExecutionProfile;
    /**
     * Rebinds one cached non-reader statement for every parameter row, each
     * row a physical dispatch admitted on the execution of
     * `transactionBackend`: the owned transaction the caller was
     * constructed with, never one attached to the adapter.
     */
    executePreparedRunBatch?: (
      transactionBackend: object,
      sqlText: string,
      params: readonly (readonly unknown[])[],
    ) => Promise<void>;
    /**
     * The statements a backend issues on the adapter's handle itself
     * (`handle-dispatch.ts`), each admitted on the execution its surface
     * dispatches on when it is sent: on a connection-shared adapter, the
     * transaction's while the adapter is on loan to one
     * ({@link lendSqliteAdapter}); on a loan's own surface, always that
     * loan's transaction.
     */
    handle: SqliteHandleDispatch;
  }
> &
  // Outside `Readonly`, which would turn each method into a property.
  SqliteSurfaceMethods;

export type SqliteExecutionAdapter = SqliteDispatchAdapter &
  Readonly<{
    /**
     * Sends one statement of the transaction frame of the adapter's own
     * connection, named, never caller SQL: the frame opens and closes the
     * transaction, so it is the execution the adapter rests on that sends
     * it, even while a transaction backend has the adapter on loan.
     */
    openFrameTransaction: SqliteHandleDispatch["openTransaction"];
    runFrame: (statement: SqliteFrameStatement) => Promise<void>;
  }>;

function isD1Client(client: unknown): client is D1Client {
  if (typeof client !== "object" || client === null) return false;
  const candidate = client as Readonly<Record<string, unknown>>;
  return (
    typeof candidate["prepare"] === "function" &&
    typeof candidate["batch"] === "function"
  );
}

function rowsFromBatchResult(result: unknown): readonly unknown[] {
  if (typeof result !== "object" || result === null) {
    throw new CompilerInvariantError(
      "SQLite atomic batch returned a malformed result slot.",
      { resultType: typeof result },
    );
  }
  const candidate = result as Readonly<Record<string, unknown>>;
  if (Array.isArray(candidate["results"])) return candidate["results"];
  if (Array.isArray(candidate["rows"])) return candidate["rows"];
  throw new CompilerInvariantError(
    "SQLite atomic batch returned a result slot without rows.",
    { keys: Object.keys(candidate) },
  );
}

function assertBatchStatementWithinBindLimit(
  statement: CompiledSqlQuery,
  maxBindParameters: number,
): void {
  if (statement.params.length <= maxBindParameters) return;
  throw new ConfigurationError(
    `SQLite statement uses ${statement.params.length} bound parameters, exceeding ` +
      `this backend's limit of ${maxBindParameters}.`,
    {
      capability: "maxBindParameters",
      maxBindParameters,
      parameterCount: statement.params.length,
    },
    {
      suggestion:
        "Split the operation into smaller batches or lower the batch size before retrying.",
    },
  );
}

type SqliteAtomicBatchClient =
  | Readonly<{ kind: "d1"; client: D1Client }>
  | Readonly<{ kind: "libsql"; client: LibsqlClient }>;

function resolveAtomicBatchClient(
  db: AnySqliteDatabase,
  hostedPlatform: SqliteHostedPlatform | undefined,
): SqliteAtomicBatchClient | undefined {
  const client = (db as SqliteClientCarrier).$client;
  if (hostedPlatform === "d1" && isD1Client(client)) {
    return { kind: "d1", client };
  }
  if (isLibsqlClient(client)) return { kind: "libsql", client };
  return undefined;
}

function getSessionName(db: AnySqliteDatabase): string | undefined {
  const databaseWithSession = db as DatabaseWithSession;
  const primarySessionName = databaseWithSession.session?.constructor?.name;
  if (primarySessionName !== undefined) {
    return primarySessionName;
  }

  return databaseWithSession._?.session?.constructor?.name;
}

function isD1DatabaseBySessionName(db: AnySqliteDatabase): boolean {
  return getSessionName(db) === "SQLiteD1Session";
}

function isDurableObjectBySessionName(db: AnySqliteDatabase): boolean {
  const sessionName = getSessionName(db);
  // drizzle-orm/durable-sqlite's session class is `SQLiteDOSession`
  // (verified drizzle 0.45.x). `SQLiteDurableObjectSession` is kept as
  // a defensive alias against future drizzle renames.
  return (
    sessionName === "SQLiteDOSession" ||
    sessionName === "SQLiteDurableObjectSession"
  );
}

function isDurableObjectStorageClient(
  value: unknown,
): value is DurableObjectStorageClient {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const sqlApi = candidate["sql"];
  return (
    typeof candidate["transaction"] === "function" &&
    typeof candidate["transactionSync"] === "function" &&
    typeof sqlApi === "object" &&
    sqlApi !== null &&
    typeof (sqlApi as Record<string, unknown>)["exec"] === "function"
  );
}

/**
 * Returns the real Durable Object storage client when the Drizzle connection
 * exposes its distinctive async + sync transaction runners and SQL API.
 * Requiring the full shape avoids mistaking better-sqlite3's transaction
 * wrapper factory for the Durable Object async runner.
 */
export function getDurableObjectStorageClient(
  db: AnySqliteDatabase,
): DurableObjectStorageClient | undefined {
  const client = (db as SqliteClientCarrier).$client;
  return isDurableObjectStorageClient(client) ? client : undefined;
}

function detectHostedPlatform(
  db: AnySqliteDatabase,
): SqliteHostedPlatform | undefined {
  if (
    getDurableObjectStorageClient(db) !== undefined ||
    isDurableObjectBySessionName(db)
  ) {
    return "durable-object";
  }
  if (isD1DatabaseBySessionName(db)) return "d1";
  return undefined;
}

function isSyncDatabaseBySessionName(db: AnySqliteDatabase): boolean {
  const sessionName = getSessionName(db);
  return (
    sessionName === "BetterSQLiteSession" || sessionName === "BunSQLiteSession"
  );
}

function detectSyncProfile(
  db: AnySqliteDatabase,
  profileHints: SqliteExecutionProfileHints,
  hostedPlatform: SqliteHostedPlatform | undefined,
  probeExecution: Execution | undefined,
): boolean {
  if (hostedPlatform === "durable-object") return true;
  if (hostedPlatform === "d1") return false;
  if (profileHints.isSync !== undefined) {
    return profileHints.isSync;
  }

  const sessionName = getSessionName(db);
  if (
    sessionName === "BetterSQLiteSession" ||
    sessionName === "BunSQLiteSession"
  ) {
    return true;
  }

  if (probeExecution === undefined) return isSyncDatabaseBySessionName(db);
  try {
    // Adapter construction: a read-only probe on the handle itself.
    const probeResult = admitThenDispatch(probeExecution, "read", () =>
      db.get(sql`SELECT 1 AS __typegraph_sync_probe__`),
    );
    return !(probeResult instanceof Promise);
  } catch {
    return isSyncDatabaseBySessionName(db);
  }
}

function detectTransactionMode(
  profileHints: SqliteExecutionProfileHints,
  isSync: boolean,
  hostedPlatform: SqliteHostedPlatform | undefined,
): SqliteTransactionMode {
  // Hosted platform identity is authoritative. A stale hint must not disable
  // Durable Object rollback or opt D1 into unsupported interactive writes.
  if (hostedPlatform === "durable-object") return "do-sqlite";
  if (hostedPlatform === "d1") return "none";
  if (profileHints.transactionMode !== undefined) {
    return profileHints.transactionMode;
  }
  // Neither D1 nor Durable Object SQLite supports raw BEGIN/COMMIT SQL
  // through Drizzle's db.run(), and Drizzle's own db.transaction() on
  // Durable Objects is `ctx.storage.transactionSync` (cannot span an
  // await). Durable Objects expose an async storage transaction runner
  // (`ctx.storage.transaction(async ...)`, surfaced by Drizzle as
  // `db.$client.transaction`) — route those through "do-sqlite" (#140).
  // D1 has no equivalent interactive runner (only batch); it stays
  // "none" pending a separate batch-mode investigation.
  if (isSync) return "sql";
  return "drizzle";
}

// SQLITE_MAX_VARIABLE_NUMBER's compiled-in default rose from 999 to 32,766
// in SQLite 3.32.0. Builds that override the default list it in
// `PRAGMA compile_options`; builds that keep it do not, so the version
// decides the fallback.
const MAX_VARIABLE_NUMBER_COMPILE_OPTION = /^MAX_VARIABLE_NUMBER=(\d+)$/;
const FIRST_MODERN_BIND_LIMIT_MAJOR = 3;
const FIRST_MODERN_BIND_LIMIT_MINOR = 32;

function parseCompiledMaxVariableNumber(
  rows: readonly unknown[],
): number | undefined {
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const option = (row as Record<string, unknown>)["compile_options"];
    if (typeof option !== "string") continue;
    const match = MAX_VARIABLE_NUMBER_COMPILE_OPTION.exec(option);
    if (match !== null) return Number(match[1]);
  }
  return undefined;
}

function hasModernBindLimitByVersion(rows: readonly unknown[]): boolean {
  const first = rows[0];
  if (typeof first !== "object" || first === null) return false;
  const version = (first as Record<string, unknown>)["version"];
  if (typeof version !== "string") return false;
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return (
    major > FIRST_MODERN_BIND_LIMIT_MAJOR ||
    (major === FIRST_MODERN_BIND_LIMIT_MAJOR &&
      minor >= FIRST_MODERN_BIND_LIMIT_MINOR)
  );
}

/**
 * Resolves the connection's per-statement bound-parameter ceiling. Batch
 * chunk math derives from this value, so too high breaks batched writes at
 * runtime and too low wastes round trips (999 vs 32,766 is ~33× more
 * chunks per bulk insert).
 */
function detectHardMaxBindParameters(
  transactionMode: SqliteTransactionMode,
  hostedPlatform: SqliteHostedPlatform | undefined,
): number | undefined {
  if (hostedPlatform === "durable-object" || transactionMode === "do-sqlite") {
    return DURABLE_OBJECT_MAX_BIND_PARAMETERS;
  }
  if (hostedPlatform === "d1") return D1_MAX_BIND_PARAMETERS;
  return undefined;
}

function detectMaxBindParameters(
  sqliteClient: SqliteClientWithPrepare | undefined,
  hardMaxBindParameters: number | undefined,
  probeExecution: Execution | undefined,
  preparationProbe: SqliteExecutionAdapterOptions["preparationProbe"],
): number {
  if (hardMaxBindParameters !== undefined) return hardMaxBindParameters;
  if (sqliteClient === undefined || probeExecution === undefined) {
    return SQLITE_MAX_BIND_PARAMETERS;
  }
  try {
    // Adapter construction: read-only probes on the client itself.
    const compiled = parseCompiledMaxVariableNumber(
      admitThenDispatch(probeExecution, "read", () => {
        const sqlText = "PRAGMA compile_options";
        const statement = sqliteClient.prepare(sqlText);
        const rows = statement.all();
        // A forwarding client may expose every better-sqlite3 method while
        // returning statements that name a different physical connection.
        if (
          preparationProbe !== undefined &&
          isStatementFor(statement, sqliteClient, sqlText)
        ) {
          preparationProbe.client = sqliteClient;
        }
        return rows;
      }),
    );
    if (compiled !== undefined) return compiled;
    const isModern = hasModernBindLimitByVersion(
      admitThenDispatch(probeExecution, "read", () =>
        sqliteClient.prepare("SELECT sqlite_version() AS version").all(),
      ),
    );
    return isModern ?
        MODERN_SQLITE_MAX_BIND_PARAMETERS
      : SQLITE_MAX_BIND_PARAMETERS;
  } catch {
    // A client that can't answer the probes keeps the conservative floor.
    return SQLITE_MAX_BIND_PARAMETERS;
  }
}

/**
 * The single spelling of "this object prepares statements": returns it as a
 * property bag when it does, `undefined` otherwise. Every driver predicate
 * below and {@link resolveSqliteClient} read it, so "prepare-capable" cannot
 * drift between the execution path and the serialized-resource marking.
 */
function preparingClient(
  client: unknown,
): Readonly<Record<string, unknown>> | undefined {
  if (typeof client !== "object" || client === null) return undefined;
  const candidate = client as Readonly<Record<string, unknown>>;
  return typeof candidate["prepare"] === "function" ? candidate : undefined;
}

/** Whether every named member of `client` is a function. */
function hasMethods(
  client: Readonly<Record<string, unknown>>,
  methods: readonly string[],
): boolean {
  return methods.every((method) => typeof client[method] === "function");
}

/**
 * Whether a driver client is better-sqlite3's `Database`.
 *
 * `pragma` is the discriminator: better-sqlite3 exposes it as a method, and
 * none of the other prepare-capable SQLite clients (bun:sqlite, sql.js,
 * node:sqlite) has any counterpart. Duck-typed rather than `instanceof`, so
 * the native addon is never imported by this bundler-friendly module.
 */
export function isBetterSqlite3Client(client: unknown): boolean {
  const candidate = preparingClient(client);
  return candidate !== undefined && hasMethods(candidate, ["pragma"]);
}

/**
 * Whether a driver client is a `bun:sqlite` `Database` — what
 * `drizzle-orm/bun-sqlite` exposes as `$client`.
 *
 * ONE synchronous connection: every statement from every wrapper over it runs
 * on it, in order, exactly like better-sqlite3.
 *
 * Structural, never the session's constructor name (which bundlers rename):
 * verified against `bun-types` 1.3.x `bun:sqlite`, a `Database` carries
 * `query` (the cached-statement factory better-sqlite3 does not have),
 * `prepare`, `run`/`exec`, `serialize`, and a `filename` string — where
 * better-sqlite3 names that property `name` and sql.js has neither. The
 * combination is not satisfied by any other client this package can meet.
 */
export function isBunSqliteClient(client: unknown): boolean {
  const candidate = preparingClient(client);
  return (
    candidate !== undefined &&
    hasMethods(candidate, ["query", "run", "exec", "serialize"]) &&
    typeof candidate["filename"] === "string"
  );
}

/**
 * Whether a driver client is a DoltLite `DatabaseSync` (`@dolthub/doltlite`).
 *
 * ONE synchronous connection, like better-sqlite3. The class mirrors
 * `node:sqlite` and adds the version-control methods, which no other SQLite
 * client has and which are therefore the evidence here.
 */
export function isDoltliteClient(client: unknown): boolean {
  const candidate = preparingClient(client);
  return (
    candidate !== undefined &&
    hasMethods(candidate, ["exec", "doltCommit", "doltBranch", "doltCheckout"])
  );
}

/**
 * Whether a driver client is a `sql.js` `Database` — what
 * `drizzle-orm/sql-js` takes as its client.
 *
 * ONE in-WASM database handle, executed synchronously in-process, so two
 * wrappers over it serialize exactly as two wrappers over one better-sqlite3
 * handle do.
 *
 * Structural evidence (verified against `@types/sql.js` 1.4.x): `export`
 * (dump the database to bytes) and `getRowsModified` are sql.js's own API and
 * exist on no other SQLite client — better-sqlite3 and bun:sqlite spell the
 * dump `serialize` and have no rows-modified method at all — alongside the
 * `prepare`/`exec`/`run` trio every driver has.
 */
export function isSqlJsClient(client: unknown): boolean {
  const candidate = preparingClient(client);
  return (
    candidate !== undefined &&
    hasMethods(candidate, ["exec", "run", "export", "getRowsModified"])
  );
}

/**
 * Returns the driver client a Drizzle SQLite database prepares statements on
 * for TypeGraph's COMPILED execution path, or `undefined` when it has none it
 * can drive.
 *
 * sql.js is excluded deliberately: its `prepare` returns a sql.js `Statement`
 * (`bind`/`step`/`getAsObject`/`free`) with no `all()`, so the compiled path's
 * `prepared.all(...params)` would throw on the first statement. Drizzle's own
 * sql-js session drives that statement shape correctly, so an excluded client
 * falls back to the Drizzle path and works instead of failing — the abstention
 * is what makes the advertised sql.js support real. Every other
 * prepare-capable client returns statements with `all()` (better-sqlite3,
 * bun:sqlite, DoltLite).
 */
function resolveSqliteClient(
  db: AnySqliteDatabase,
): SqliteClientWithPrepare | undefined {
  const sqliteClient = (db as SqliteClientCarrier).$client;
  if (preparingClient(sqliteClient) === undefined) return;
  if (isSqlJsClient(sqliteClient)) return;
  return sqliteClient as SqliteClientWithPrepare;
}

/**
 * Only native statements can outlive an adoption. The public prepared
 * executor closes over an execution cell and always belongs to one binding.
 * The root adapter and other backends over the same client have their own LRUs.
 */
export type SqliteAdoptionCache = Readonly<{
  clear: () => void;
}>;

type AdoptionStatements = Readonly<{
  db: AnySqliteDatabase;
  client: SqliteClientWithPrepare;
  prepare: SqliteClientWithPrepare["prepare"];
  entries: Map<string, PreparedAllStatement>;
}>;

// The engine may invalidate the cache, but only the execution module may
// access a statement. Neither a raw driver method nor the Map can escape.
const adoptionStatements = new WeakMap<
  SqliteAdoptionCache,
  AdoptionStatements
>();

/** The local factory must validate these options before it opens a file. */
export function assertSqliteAdoptionCachePolicy(
  policy: unknown,
  interactiveTransactions: boolean | undefined,
): void {
  if (policy === undefined) return;
  if (
    (policy !== "stable-connection" && policy !== "per-adoption") ||
    interactiveTransactions === false
  ) {
    throw new ConfigurationError(
      'adoptionStatementCache requires "stable-connection" or "per-adoption" and enabled interactive transactions.',
      { option: "adoptionStatementCache" },
    );
  }
}

// Neither an accessor nor an opaque driver object can establish ownership.
// Discovering a reuse opportunity must not invoke a caller's getter.
function hasOwnDataValue(
  target: object,
  key: string,
  expected: object | string,
): boolean {
  try {
    return Object.getOwnPropertyDescriptor(target, key)?.value === expected;
  } catch {
    return false;
  }
}

function isStatementFor(
  prepared: PreparedAllStatement,
  client: SqliteClientWithPrepare,
  sqlText: string,
): boolean {
  return (
    hasOwnDataValue(prepared, "database", client) &&
    hasOwnDataValue(prepared, "source", sqlText)
  );
}

export function createSqliteAdoptionCache(
  policy: unknown,
  db: AnySqliteDatabase,
  connection: object | undefined,
  profile: SqliteExecutionProfile,
  interactiveTransactions: boolean,
): SqliteAdoptionCache | undefined {
  assertSqliteAdoptionCachePolicy(
    policy,
    interactiveTransactions && profile.transactionMode !== "none",
  );
  if (policy === "per-adoption") return;

  // A root with a detected transaction probe is the only candidate for
  // cross-adoption reuse. In particular, do not probe an arbitrary wrapper's
  // $client again just to discover that its connection cannot be pinned.
  const client =
    (
      connection !== undefined &&
      interactiveTransactions &&
      profile.isSync &&
      profile.supportsCompiledExecution &&
      profile.transactionMode === "sql" &&
      hasOwnDataValue(db, "$client", connection)
    ) ?
      resolveSqliteClient(db)
    : undefined;
  if (
    client === undefined ||
    client !== connection ||
    !isBetterSqlite3Client(client)
  ) {
    if (policy === undefined) return;
    throw new ConfigurationError(
      'adoptionStatementCache requires "stable-connection" on a synchronous better-sqlite3 database with SQL transactions and verified statement ownership.',
      { option: "adoptionStatementCache" },
    );
  }

  // The stable-connection contract covers hidden settings and the behavior
  // of prepare. Pin observable identities now, but allocate the LRU only if
  // this backend actually adopts its original database.
  let entries: Map<string, PreparedAllStatement> | undefined;
  const cache = {
    clear() {
      entries?.clear();
    },
  };
  adoptionStatements.set(cache, {
    db,
    client,
    prepare: client.prepare,
    get entries() {
      return (entries ??= new Map<string, PreparedAllStatement>());
    },
  });
  return cache;
}

function openAdoptionStatements(
  cache: SqliteAdoptionCache,
  db: AnySqliteDatabase,
  client: SqliteClientWithPrepare | undefined,
): AdoptionStatements {
  const owner = adoptionStatements.get(cache);
  if (
    owner?.db !== db ||
    owner.client !== client ||
    !hasOwnDataValue(db, "$client", client) ||
    client.prepare !== owner.prepare
  ) {
    if (owner !== undefined) cache.clear();
    throw new ConfigurationError(
      "adoptionStatementCache requires the original connection and prepare method.",
      { option: "adoptionStatementCache" },
      {
        suggestion:
          "Recreate the backend after changing the SQLite client or its preparation behavior.",
      },
    );
  }
  return owner;
}

/** On a miss, check the statement and live admission before publishing it. */
function checkedStatement(
  prepared: PreparedAllStatement,
  sqlText: string,
  owner: AdoptionStatements | undefined,
  afterPrepare: (() => void) | undefined,
): PreparedAllStatement {
  if (owner !== undefined && !isStatementFor(prepared, owner.client, sqlText)) {
    throw new ConfigurationError(
      "adoptionStatementCache requires a native statement for the requested SQL on the original connection.",
      { option: "adoptionStatementCache" },
    );
  }
  afterPrepare?.();
  return prepared;
}

function detectOrderedAggregates(
  sqliteClient: SqliteClientWithPrepare | undefined,
  probeExecution: Execution | undefined,
): boolean {
  if (sqliteClient === undefined || probeExecution === undefined) return false;
  try {
    // Adapter construction: compiles (never runs) a probe statement.
    admitThenDispatch(probeExecution, "read", () =>
      sqliteClient.prepare(ORDERED_AGGREGATE_PROBE_SQL),
    );
    return true;
  } catch {
    return false;
  }
}

function createPreparedStatementExecutor(
  sqliteClient: SqliteClientWithPrepare,
  cache: Map<string, PreparedAllStatement>,
  sqlText: string,
  cacheMax: number,
  owner: AdoptionStatements | undefined,
  execution: Readonly<ExecutionCell>,
): PreparedSqlStatement {
  const statement = { sql: sqlText };
  return {
    execute<TRow>(params: readonly unknown[]): Promise<readonly TRow[]> {
      const cached = getLru(cache, sqlText);
      return Promise.resolve(
        admitThenDispatch(
          execution.current,
          statement,
          (afterPrepare) =>
            (
              cached ??
              getOrCreateLru(cache, sqlText, cacheMax, () => {
                const prepared = sqliteClient.prepare(sqlText);
                return checkedStatement(prepared, sqlText, owner, afterPrepare);
              })
            ).all(...params),
          cached === undefined ? "preparable" : "cached",
        ) as readonly TRow[],
      );
    },
  };
}

/** The uncompiled statement `query`, as an admission reads it. */
function queryStatement(
  query: ExecutableSql,
): Readonly<{ query: object; sqlText: string }> {
  return { query, sqlText: leadingSqlText(query) };
}

/**
 * One transaction's loan of a SQLite execution adapter, owned by the code
 * that opens the transaction: it lends before the transaction backend is
 * built and releases on every exit, a failed BEGIN included.
 */
export type SqliteAdapterLoan = Readonly<{
  /**
   * The transaction's own dispatch surface. Every member admits on the
   * transaction's execution, fixed when the loan was made, never on the
   * execution the lent adapter dispatches on later: after the loan is
   * released it refuses everything, and it never acquires a later
   * transaction on the same connection.
   */
  adapter: SqliteDispatchAdapter;
  /**
   * Binds the transaction backend built over {@link adapter}, with
   * `engineOpen` as the driver's engine-open reading. Once.
   */
  bind: (backend: object, engineOpen: (() => boolean) | undefined) => void;
  /**
   * Closes the transaction's ordinary statements: its execution closes, so
   * every later dispatch through {@link adapter} is refused. The connection
   * stays on loan: a connection-shared adapter still dispatches on that
   * closed execution, so an ordinary statement its general handle sends is
   * refused too, until {@link release}. Its frame entry still runs the
   * frame's own COMMIT or ROLLBACK. Idempotent.
   */
  close: () => void;
  /**
   * Ends the loan, once the frame's COMMIT or ROLLBACK has finished (or the
   * transaction never opened): closes as {@link close} does, and a
   * connection-shared adapter returns to the execution it was built on.
   * Idempotent.
   */
  release: () => void;
}>;

/** Where an adapter this module built keeps the way it is lent. */
const ADAPTER_LENDER: unique symbol = Symbol("typegraph.sqliteAdapterLender");

type SqliteAdapterLender = () => SqliteAdapterLoan;

/**
 * Lends a shared adapter or opens a private loan on a transaction handle.
 * An adapter built for
 * the opening transaction is the transaction's own and is bound to it; a
 * database's adapter shared with the transaction (one connection) dispatches
 * on the transaction's execution for the length of the loan, so a statement
 * its general handle sends meanwhile, which on one connection runs inside
 * that transaction, is admitted by it. A shared adapter already on loan is
 * refused: a loan never stacks on another or restores another's execution.
 */
export function lendSqliteAdapter(
  ...source:
    | [shared: SqliteDispatchAdapter]
    | [
        handle: AnySqliteDatabase,
        profileHints: SqliteExecutionProfileHints,
        adoptionCache: SqliteAdoptionCache | undefined,
        expectedConnection?: object | undefined,
      ]
): SqliteAdapterLoan {
  // An opening over a private handle has no root adapter to suspend.
  // Select by the caller's explicit arguments, never by driver properties.
  if (source.length !== 1) {
    const [handle, profileHints, adoptionCache, expectedConnection] = source;
    return buildAdapter(
      handle,
      {
        profileHints,
        adoptionCache,
        expectedConnection,
        scope: { kind: "opening-transaction" },
        // A caller-owned opening has not earned admission to issue probes.
        skipProbes: true,
      },
      true,
    );
  }
  const [adapter] = source;
  const lender = (adapter as { [ADAPTER_LENDER]?: SqliteAdapterLender })[
    ADAPTER_LENDER
  ];
  if (lender === undefined) {
    throw new CompilerInvariantError(
      "An object that is not a SQLite execution adapter was lent to a transaction.",
    );
  }
  return lender();
}

/** Where a loan keeps the execution it lent. */
const LENT_EXECUTION: unique symbol = Symbol("typegraph.sqliteLentExecution");

/** A loan's own state, behind the {@link SqliteAdapterLoan} it is. */
type LentState = SqliteAdapterLoan & {
  adapter: SqliteDispatchAdapter;
  [LENT_EXECUTION]: TransactionExecution;
};

/**
 * Defines `name` on `prototype` as a member each surface builds over its own
 * execution source on first read and keeps as its own property: a member
 * callers take as a value, so it cannot read its surface at call time.
 */
function defineSurfaceMember(
  prototype: object,
  name: "handle" | "executeAtomicBatch",
  build: (source: Readonly<ExecutionCell>) => unknown,
): void {
  Object.defineProperty(prototype, name, {
    enumerable: true,
    get(this: object): unknown {
      const value = build(adapterExecutionSource(this));
      Object.defineProperty(this, name, { value, enumerable: true });
      return value;
    },
  });
}

/** The statement cache and the exact client that prepares its entries.
 * Held on the same cell the execution module already resolves for dispatch.
 * Shared loans use the root's cache. A private opening resolves its own
 * client and cache policy, even when its methods are shared.
 */
type CompiledState = Readonly<{
  db: AnySqliteDatabase;
  client: SqliteClientWithPrepare;
  statementCache: Map<string, PreparedAllStatement>;
  statementCacheMax: number;
  owner: AdoptionStatements | undefined;
}>;

type CompiledCell = ExecutionCell & Readonly<{ state: CompiledState }>;

function requireCompiledState(cell: Readonly<ExecutionCell>): CompiledState {
  const state = (cell as Partial<CompiledCell>).state;
  if (state === undefined)
    throw new CompilerInvariantError(
      "SQLite execution lacks a compiled statement client.",
    );
  return state;
}

function compiledCell(receiver: object): Readonly<CompiledCell> {
  const cell = adapterExecutionSource(receiver);
  requireCompiledState(cell);
  return cell as Readonly<CompiledCell>;
}

function runBatch(
  state: CompiledState,
): NonNullable<SqliteDispatchAdapter["executePreparedRunBatch"]> {
  return (backend, sqlText, params) =>
    executePreparedRunBatchOn(state, backend, sqlText, params);
}

function runCompiledOn(
  state: CompiledState,
  dispatchExecution: Execution,
  compiledQuery: CompiledSqlQuery,
): Promise<void> {
  const { client, statementCache, statementCacheMax, owner } = state;
  const { sql: sqlText } = compiledQuery;
  const cached = getLru(statementCache, sqlText);

  admitThenDispatch(
    dispatchExecution,
    compiledQuery,
    (afterPrepare) => {
      const preparedStatement =
        cached ??
        getOrCreateLru(statementCache, sqlText, statementCacheMax, () => {
          const prepared = client.prepare(sqlText);
          return checkedStatement(prepared, sqlText, owner, afterPrepare);
        });
      // better-sqlite3 rejects run() on reader statements and all() on
      // non-reader statements, so pick by the statement's own flag; a
      // client without run() (or without the reader flag but returning
      // rows) drains through all() and discards.
      if (
        preparedStatement.run === undefined ||
        preparedStatement.reader === true
      ) {
        preparedStatement.all(...compiledQuery.params);
      } else {
        preparedStatement.run(...compiledQuery.params);
      }
    },
    cached === undefined ? "preparable" : "cached",
  );
  return RESOLVED_VOID_PROMISE;
}

function readCompiledOn(
  state: CompiledState,
  dispatchExecution: Execution,
  compiledQuery: CompiledSqlQuery,
): readonly unknown[] {
  const { client, statementCache, statementCacheMax, owner } = state;
  const { sql: sqlText, params } = compiledQuery;
  const cached = getLru(statementCache, sqlText);

  return admitThenDispatch(
    dispatchExecution,
    compiledQuery,
    (afterPrepare) =>
      (
        cached ??
        getOrCreateLru(statementCache, sqlText, statementCacheMax, () => {
          const prepared = client.prepare(sqlText);
          return checkedStatement(prepared, sqlText, owner, afterPrepare);
        })
      ).all(...params),
    cached === undefined ? "preparable" : "cached",
  );
}

function executePreparedRunBatchOn(
  state: CompiledState,
  transactionBackend: object,
  sqlText: string,
  parameterRows: readonly (readonly unknown[])[],
): Promise<void> {
  const { client, statementCache, statementCacheMax, owner } = state;
  const binding = requireTransactionExecution(transactionBackend);
  // Even this trusted import can enter caller code on a cache miss.
  // Retain the per-row admission below for every actual send.
  const preparedStatement = getOrCreateLru(
    statementCache,
    sqlText,
    statementCacheMax,
    () =>
      admitThenDispatch(
        binding,
        { sql: sqlText },
        (afterPrepare) => {
          const prepared = client.prepare(sqlText);
          return checkedStatement(prepared, sqlText, owner, afterPrepare);
        },
        "preparable",
      ),
  );
  if (preparedStatement.run === undefined) {
    throw new Error(
      "Trusted SQLite import requires a prepared statement run() method.",
    );
  }
  const kind = classifyDispatchSql(sqlText);
  for (const params of parameterRows) {
    admitThenDispatch(binding, kind, () => preparedStatement.run?.(...params));
  }
  return Promise.resolve();
}

async function runDrizzleOn(
  db: AnySqliteDatabase,
  dispatchExecution: Execution,
  query: ExecutableSql,
): Promise<void> {
  const drizzleQuery =
    isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
  // Drizzle returns SQLiteRaw thenables that fail `instanceof Promise`
  // checks (drizzle-team/drizzle-orm#2275), so this awaits unconditionally.
  await admitThenDispatch(
    dispatchExecution,
    queryStatement(query),
    (recheck) =>
      returnsLazySqliteRaw(db) ?
        (db.run(drizzleQuery) as QueryPromise<unknown>).execute()
      : sqliteStatementHandle(db, recheck, "run").run(drizzleQuery),
    "preparable",
  );
}

function compileOn(
  db: AnySqliteDatabase,
  dispatchExecution: Execution,
  query: ExecutableSql,
): CompiledSqlQuery {
  const compiled = compileQueryWithDialect(db, query, "SQLite");
  noteCompiledCleanupGrant(dispatchExecution, query, compiled);
  return compiled;
}

/** A method selects its client and live execution together at invocation.
 * Detached compile, cache clearing and import callbacks stay on each adapter.
 */
const compiledMethods = {
  execute<TRow>(this: object, query: ExecutableSql): Promise<readonly TRow[]> {
    const source = compiledCell(this);
    const dispatchExecution = source.current;
    return Promise.resolve(
      readCompiledOn(
        source.state,
        dispatchExecution,
        compileOn(source.state.db, dispatchExecution, query),
      ) as readonly TRow[],
    );
  },
  executeCompiled<TRow>(
    this: object,
    compiledQuery: CompiledSqlQuery,
  ): Promise<readonly TRow[]> {
    const source = compiledCell(this);
    return Promise.resolve(
      readCompiledOn(
        source.state,
        source.current,
        compiledQuery,
      ) as readonly TRow[],
    );
  },
  executeCompiledGetSync<TRow>(
    this: object,
    compiledQuery: CompiledSqlQuery,
  ): TRow | undefined {
    const source = compiledCell(this);
    return readCompiledOn(source.state, source.current, compiledQuery)[0] as
      TRow | undefined;
  },
  executeCompiledGet<TRow>(
    this: object,
    compiledQuery: CompiledSqlQuery,
  ): Promise<TRow | undefined> {
    const source = compiledCell(this);
    return Promise.resolve(
      readCompiledOn(source.state, source.current, compiledQuery)[0] as
        TRow | undefined,
    );
  },
  executeCompiledRun(
    this: object,
    compiledQuery: CompiledSqlQuery,
  ): Promise<void> {
    const source = compiledCell(this);
    return runCompiledOn(source.state, source.current, compiledQuery);
  },
  prepare(this: object, sqlText: string): PreparedSqlStatement {
    const source = compiledCell(this);
    return createPreparedStatementExecutor(
      source.state.client,
      source.state.statementCache,
      sqlText,
      source.state.statementCacheMax,
      source.state.owner,
      source,
    );
  },
};

/** Opening a private transaction needs no methods for framing a second one. */
const privateMethods = {
  ...compiledMethods,
  runDrizzle(this: object, query: ExecutableSql): Promise<void> {
    const source = compiledCell(this);
    return runDrizzleOn(source.state.db, source.current, query);
  },
} satisfies SqliteSurfaceMethods;
defineSurfaceMember(privateMethods, "handle", (source) =>
  createSqliteHandleDispatch(source, requireCompiledState(source).db),
);

const loanMethods = {
  bind(
    this: LentState,
    backend: object,
    engineOpen: (() => boolean) | undefined,
  ): void {
    bindPendingTransactionExecution(
      this[LENT_EXECUTION],
      backend,
      this.adapter,
      engineOpen,
    );
  },
  close(this: LentState): void {
    closeTransactionExecution(this[LENT_EXECUTION]);
  },
  release(this: LentState): void {
    closeTransactionExecution(this[LENT_EXECUTION]);
  },
};

function openCompiledLoan(
  execution: TransactionExecution,
  state: CompiledState,
  profile: SqliteExecutionProfile,
): SqliteAdapterLoan {
  const cell = { current: execution, state };
  const adapter = Object.create(privateMethods) as {
    -readonly [Key in keyof SqliteDispatchAdapter]: SqliteDispatchAdapter[Key];
  };
  adapter.profile = profile;
  adapter.compile = (query) => compileOn(state.db, cell.current, query);
  adapter.clearStatementCache = () => {
    state.statementCache.clear();
  };
  adapter.executePreparedRunBatch = runBatch(state);
  registerAdapterExecution(adapter, cell);
  const loan = Object.create(loanMethods) as LentState;
  loan.adapter = adapter;
  loan[LENT_EXECUTION] = execution;
  return loan;
}

export function createSqliteExecutionAdapter(
  db: AnySqliteDatabase,
  statementCacheMaxOrOptions: number | SqliteExecutionAdapterOptions = {},
): SqliteExecutionAdapter {
  return buildAdapter(db, statementCacheMaxOrOptions, false);
}

function buildAdapter(
  db: AnySqliteDatabase,
  options: number | SqliteExecutionAdapterOptions,
  loan: false,
): SqliteExecutionAdapter;
function buildAdapter(
  db: AnySqliteDatabase,
  options: SqliteExecutionAdapterOptions,
  loan: true,
): SqliteAdapterLoan;
function buildAdapter(
  db: AnySqliteDatabase,
  statementCacheMaxOrOptions: number | SqliteExecutionAdapterOptions,
  immediateLoan: boolean,
): SqliteAdapterLoan | SqliteExecutionAdapter {
  const options: SqliteExecutionAdapterOptions =
    typeof statementCacheMaxOrOptions === "number" ?
      { statementCacheMax: statementCacheMaxOrOptions }
    : statementCacheMaxOrOptions;
  const statementCacheMax =
    options.statementCacheMax ?? DEFAULT_PREPARED_STATEMENT_CACHE_MAX;
  const profileHints = options.profileHints ?? {};

  // Resolve the resting execution before deciding whether a probe is legal.
  const restingExecution: Execution = executionForScope(
    options.scope,
    is(db, SQLiteTransaction),
  );
  // The construction probes are read-only bootstrap reads on the root
  // execution (pinned in tests/root-execution-boundary.test.ts). Over a
  // transaction that already refuses its dispatches (ended, aborted, doomed,
  // closed) none is sent: each detection keeps the fallback it takes when
  // its probe cannot be answered.
  const probeExecution =
    (
      options.skipProbes === true ||
      isExecutionTransactionRefused(restingExecution)
    ) ?
      undefined
    : ROOT_EXECUTION;
  const hostedPlatform = detectHostedPlatform(db);
  const isSync = detectSyncProfile(
    db,
    profileHints,
    hostedPlatform,
    probeExecution,
  );
  const sqliteClient = isSync ? resolveSqliteClient(db) : undefined;
  if (options.expectedConnection !== undefined) {
    // A Drizzle transaction handle can lack $client. Its uncompiled route
    // uses session.client, which must agree with the live connection too.
    const sessionClient = (db as DatabaseWithSession).session?.client;
    if (
      (sqliteClient ?? sessionClient) !== options.expectedConnection ||
      (sessionClient !== undefined &&
        sessionClient !== options.expectedConnection)
    ) {
      throw new ConfigurationError(
        "SQLite execution and the transaction probe require the same connection.",
      );
    }
  }
  const transactionMode = detectTransactionMode(
    profileHints,
    isSync,
    hostedPlatform,
  );
  const hardMaxBindParameters = detectHardMaxBindParameters(
    transactionMode,
    hostedPlatform,
  );
  const maxBindParameters = detectMaxBindParameters(
    sqliteClient,
    hardMaxBindParameters,
    probeExecution,
    options.preparationProbe,
  );
  const orderedAggregates = detectOrderedAggregates(
    sqliteClient,
    probeExecution,
  );
  const atomicBatchClient = resolveAtomicBatchClient(db, hostedPlatform);
  const profile: SqliteExecutionProfile = {
    ...(hostedPlatform === undefined ? {} : { hostedPlatform }),
    ...(hardMaxBindParameters === undefined ? {} : { hardMaxBindParameters }),
    isSync,
    maxBindParameters,
    orderedAggregates,
    supportsCompiledExecution: sqliteClient !== undefined,
    transactionMode,
  };

  const owner =
    options.adoptionCache === undefined ?
      undefined
    : openAdoptionStatements(options.adoptionCache, db, sqliteClient);
  const statementCache =
    owner?.entries ?? new Map<string, PreparedAllStatement>();

  const state =
    sqliteClient === undefined ? undefined : (
      { client: sqliteClient, db, statementCache, statementCacheMax, owner }
    );
  if (
    immediateLoan &&
    state !== undefined &&
    atomicBatchClient === undefined &&
    isPendingTransactionExecution(restingExecution)
  ) {
    return openCompiledLoan(
      restingExecution as TransactionExecution,
      state,
      profile,
    );
  }
  // A shared adapter can move between its resting execution and a loan.
  const execution = { current: restingExecution, state };

  /** The frame's statements, on the execution the adapter rests on. */
  let frameHandle: SqliteHandleDispatch | undefined;
  function frameDispatch(): SqliteHandleDispatch {
    frameHandle ??= createSqliteHandleDispatch(restingExecution, db);
    return frameHandle;
  }

  function runFrame(statement: SqliteFrameStatement): Promise<void> {
    try {
      assertFrameStatement(statement);
      if (state === undefined) {
        return frameDispatch().run(FRAME_STATEMENTS[statement]);
      }
      // Compiled without a cleanup grant: a frame statement is never a
      // dispatch of the transaction the adapter may be on loan to.
      return runCompiledOn(
        state,
        restingExecution,
        COMPILED_FRAME_STATEMENTS[statement],
      );
    } catch (error) {
      return rejectSyncError(error);
    }
  }

  async function executeAtomicBatchOn<TRow>(
    batchClient: NonNullable<typeof atomicBatchClient>,
    dispatchExecution: Execution,
    statements: readonly CompiledSqlQuery[],
  ): Promise<readonly (readonly TRow[])[]> {
    for (const statement of statements) {
      assertBatchStatementWithinBindLimit(statement, maxBindParameters);
    }
    if (statements.length === 0) return [];

    // One indivisible effect-bearing dispatch (D1′).
    const results = await (batchClient.kind === "d1" ?
      admitThenDispatch(dispatchExecution, "effect", () =>
        batchClient.client.batch(
          statements.map((statement) =>
            batchClient.client.prepare(statement.sql).bind(...statement.params),
          ),
        ),
      )
    : admitThenDispatch(dispatchExecution, "effect", () =>
        batchClient.client.batch(
          statements.map((statement) => ({
            sql: statement.sql,
            args: [...statement.params],
          })),
        ),
      ));
    return results.map(
      (result) => rowsFromBatchResult(result) as readonly TRow[],
    );
  }

  function executeAllOn<TRow>(
    dispatchExecution: Execution,
    query: ExecutableSql,
  ): Promise<readonly TRow[]> {
    const drizzleQuery =
      isSqlFragment(query) ? toDrizzleSql(query, "sqlite") : query;
    // Drizzle returns SQLiteRaw thenables that fail `instanceof Promise`
    // checks (drizzle-team/drizzle-orm#2275), so the result is resolved as a
    // thenable.
    return Promise.resolve(
      admitThenDispatch(
        dispatchExecution,
        queryStatement(query),
        (recheck) =>
          returnsLazySqliteRaw(db) ?
            (db.all<TRow>(drizzleQuery) as QueryPromise<TRow[]>).execute()
          : sqliteStatementHandle(db, recheck, "all").all<TRow>(drizzleQuery),
        "preparable",
      ),
    );
  }

  /**
   * The statement members every surface of this adapter shares: the
   * adapter's own, and each loan's. A member that dispatches reads the
   * execution source registered on the surface it is called on
   * ({@link adapterExecutionSource}): the adapter's cell, or the fixed
   * execution of one loan. Called off any other receiver it refuses before
   * it sends anything. `compile` sends nothing and notes its cleanup grant
   * on the adapter's own cell; `handle` and `executeAtomicBatch` are built
   * per surface, on first read, because callers take them as values.
   */
  const surfacePrototype: object = {
    clearStatementCache(): void {
      statementCache.clear();
    },
    profile,
    compile(query: ExecutableSql): CompiledSqlQuery {
      return compileOn(db, execution.current, query);
    },
    runDrizzle(this: object, query: ExecutableSql): Promise<void> {
      return runDrizzleOn(db, adapterExecutionSource(this).current, query);
    },
    ...(state === undefined ?
      {
        execute<TRow>(
          this: object,
          query: ExecutableSql,
        ): Promise<readonly TRow[]> {
          return executeAllOn<TRow>(
            adapterExecutionSource(this).current,
            query,
          );
        },
      }
    : { ...compiledMethods, executePreparedRunBatch: runBatch(state) }),
  };
  defineSurfaceMember(surfacePrototype, "handle", (source) => {
    const handle = createSqliteHandleDispatch(source, db);
    const queue = options.rootQueue;
    // A loan gets its own fixed source. The general handle must not acquire
    // the loan's authority merely because both use the same adapter.
    return source === execution && queue !== undefined ?
        queueHandleDispatch(handle, queue)
      : handle;
  });
  if (atomicBatchClient !== undefined) {
    const batchClient = atomicBatchClient;
    defineSurfaceMember(
      surfacePrototype,
      "executeAtomicBatch",
      (source) =>
        <TRow>(statements: readonly CompiledSqlQuery[]) =>
          executeAtomicBatchOn<TRow>(batchClient, source.current, statements),
    );
  }

  // The adapter's own surface, on its cell, with the frame entry only it has.
  const adapter = Object.create(surfacePrototype) as SqliteExecutionAdapter;
  registerAdapterExecution(adapter, execution);
  Object.defineProperty(adapter, "openFrameTransaction", {
    value: <Tx, T>(run: (tx: Tx) => Promise<T>, config?: object) =>
      frameDispatch().openTransaction(run, config),
  });
  Object.defineProperty(adapter, "runFrame", {
    value: runFrame,
    enumerable: true,
  });

  /**
   * What a loan of this adapter does, shared by every loan: `bind` binds the
   * loan's pending execution to the transaction backend built over the
   * loan's surface; `close` closes it, so the surface (and this adapter,
   * while it still dispatches on the loan's execution) refuses everything
   * from then on; `release` closes it and returns this adapter to its resting
   * execution if it still dispatches on the loan's. All are idempotent in
   * effect.
   */
  const loanPrototype: object = {
    ...loanMethods,
    release(this: LentState): void {
      const lent = this[LENT_EXECUTION];
      closeTransactionExecution(lent);
      // The frame's own COMMIT or ROLLBACK has finished: ordinary statements
      // of the shared adapter run on the execution it was built on again.
      if (lent !== restingExecution && execution.current === lent) {
        execution.current = restingExecution;
      }
    },
  };

  /**
   * A loan of this adapter. Over the opening transaction the adapter is the
   * transaction's own: its resting execution is the transaction's, bound
   * here. Otherwise the loan mints the transaction's execution, pending
   * until `bind`, points the adapter at it, and hands out a surface of its
   * own fixed on it.
   */
  function lend(): SqliteAdapterLoan {
    const loan = Object.create(loanPrototype) as LentState;
    if (isPendingTransactionExecution(restingExecution)) {
      loan.adapter = adapter;
      loan[LENT_EXECUTION] = restingExecution as TransactionExecution;
      return loan;
    }
    if (execution.current !== restingExecution) {
      throw new CompilerInvariantError(
        "A SQLite execution adapter was lent to a transaction while still on loan to another.",
      );
    }
    const lent = mintTransactionExecution(undefined, undefined, undefined);
    const surface = Object.create(surfacePrototype) as SqliteDispatchAdapter;
    const source = { current: lent, state };
    registerAdapterExecution(surface, source);
    execution.current = lent;
    loan.adapter = surface;
    loan[LENT_EXECUTION] = lent;
    return loan;
  }
  Object.defineProperty(adapter, ADAPTER_LENDER, {
    value: lend satisfies SqliteAdapterLender,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return immediateLoan ? lend() : adapter;
}
