/**
 * The execution module's entry points for the backends built on it. Outside
 * `backend/drizzle/execution/` a module imports only this barrel, `types.ts`
 * and `transaction-binding.ts` (pinned by
 * `tests/execution-module-boundary.test.ts`): none of them exports an
 * execution or takes one, so a caller can neither name the root execution
 * nor pair an execution with a handle of its choosing. Each entry point
 * chooses its execution itself.
 */
export { type AdapterScope } from "./execution-scope";
export {
  type PostgresHandleDispatch,
  type SqliteHandleDispatch,
  transactionBackendHandleDispatch,
} from "./handle-dispatch";
export { queueHandleDispatch } from "./handle-dispatch";
export {
  detectLibsqlOrderedAggregates,
  detectLibsqlTransactionMode,
  executeLibsqlProvisioningStatement,
  isLibsqlTransaction,
  isLocalLibsqlClient,
  runLibsqlProvisioningScript,
} from "./libsql-client";
export { runMarkedPostgresTransaction } from "./postgres-commit-outcome";
export {
  adoptedHandleDispatch,
  type AnyPgDatabase,
  type AnyPgTransaction,
  createPostgresExecutionAdapter,
  executeOutsideTransaction,
  getPgliteClient,
  getPinnedPgliteTransaction,
  getPinnedPostgresTransactionConnection,
  hasFunctionProperty,
  isNeonHttpClient,
  isPgliteDatabase,
  isPostgresJsClient,
  openDatabaseTransaction,
  PGLITE_MAX_BIND_PARAMETERS,
  type PostgresDispatchAdapter,
  type PostgresExecutionAdapter,
  type PostgresExecutionAdapterOptions,
  runPgliteProvisioningScript,
} from "./postgres-execution";
export {
  bindTransactionSession,
  createPostgresTransactionSession,
} from "./postgres-transaction-session";
export { createSessionAtomicBatchAdapter } from "./session-atomic-batch";
export {
  type AnySqliteDatabase,
  assertSqliteAdoptionCachePolicy,
  createSqliteAdoptionCache,
  createSqliteExecutionAdapter,
  getDurableObjectStorageClient,
  isBetterSqlite3Client,
  isBunSqliteClient,
  isDoltliteClient,
  isSqlJsClient,
  lendSqliteAdapter,
  ORDERED_AGGREGATE_PROBE_SQL,
  type SqliteAdapterLoan,
  type SqliteAdoptionCache,
  type SqliteDispatchAdapter,
  type SqliteExecutionAdapter,
  type SqliteExecutionProfile,
  type SqliteExecutionProfileHints,
  type SqliteFrameStatement,
  type SqliteTransactionMode,
} from "./sqlite-execution";
export { createSerialExecutionAdapter } from "./statement-queue";
export { openStorageTransaction } from "./transaction-execution";
export {
  type CompiledSqlQuery,
  compileQueryWithDialect,
  type ExecutableSql,
  type PreparedSqlStatement,
  type SqlExecutionAdapter,
  toDrizzleSql,
} from "./types";
