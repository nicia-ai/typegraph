/**
 * Local SQLite backend using better-sqlite3.
 *
 * This module depends on the `better-sqlite3` native addon and should only
 * be imported in Node.js environments. For bundler-friendly SQLite DDL
 * generation and Drizzle backend creation, import from `@nicia-ai/typegraph/adapters/drizzle/sqlite`.
 *
 * @example In-memory database (default)
 * ```typescript
 * import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
 *
 * const { backend, db } = createLocalSqliteBackend();
 * const store = createStore(graph, backend);
 * ```
 *
 * @example File-based database for persistent local development
 * ```typescript
 * import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
 *
 * const { backend, db } = createLocalSqliteBackend({ path: "./dev.db" });
 * const store = createStore(graph, backend);
 * ```
 */
import { statSync } from "node:fs";
import { createRequire } from "node:module";

import Database from "better-sqlite3";
import { getTableName } from "drizzle-orm";
import {
  type BetterSQLite3Database,
  drizzle,
} from "drizzle-orm/better-sqlite3";

import { CompilerInvariantError, ConfigurationError } from "../../errors";
import { type FulltextStrategy } from "../../query/dialect/fulltext-strategy";
import { sqliteVecStrategy } from "../../query/dialect/vector/sqlite-vec-strategy";
import {
  isMissingTableError,
  isSqliteMissingEdgeMatchIdentityColumnError,
  isSqliteReadOnlyError,
} from "../../utils/sql-errors";
import { markBundledRootAutocommitEligible } from "../capabilities/autocommit-single-statement";
import { wrapWithManagedClose } from "../derive-backend";
import {
  assertBaseSchemaVersionCurrent,
  assertBaseSchemaVersionNotNewer,
  CURRENT_BASE_SCHEMA_VERSION,
} from "../drizzle/base-schema";
import {
  edgeMatchIdentityColumnAdoption,
  generateSqliteMigrationSQL,
  quoteDdlIdentifier,
  recordedAnchorRetentionColumnAdoption,
} from "../drizzle/ddl";
import {
  type AnySqliteDatabase,
  assertSqliteAdoptionCachePolicy,
} from "../drizzle/execution";
import {
  adoptSqliteColumnsSync,
  type SqliteColumnRow,
} from "../drizzle/sqlite-column-adoption";
import { generateSqliteIndexStatisticsSql } from "../drizzle/sqlite-index-statistics";
import { deriveReadOnlyBackend } from "../read-only-backend";
export type { AnySqliteDatabase } from "../drizzle/execution";
import { assertNoLegacyTransactionCapability } from "../capabilities/declarations";
import {
  createSqliteBackend,
  type SqliteTables,
  tables as defaultTables,
} from "../drizzle/sqlite";
import {
  DEFAULT_LOCAL_SQLITE_PRAGMAS,
  type LocalSqliteJournalMode,
  type LocalSqliteOpenMode,
  type LocalSqlitePragmaOptions,
  type LocalSqliteSynchronousMode,
  refuseReadOnlyOptions,
} from "./local-options";

export {
  DEFAULT_LOCAL_SQLITE_PRAGMAS,
  type LocalSqliteJournalMode,
  type LocalSqliteOpenMode,
  type LocalSqlitePragmaOptions,
  type LocalSqliteSynchronousMode,
} from "./local-options";
import {
  type AdapterBackend,
  type BundledBackendCapabilityOverrides,
  type SchemaProvisioning,
} from "../types";
export type { BundledBackendCapabilityOverrides } from "../types";
export type {
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionRepairEntry,
  ContributionRepairResult,
} from "../types";

const nodeRequire = createRequire(import.meta.url);

/** The installed base-schema version, or `undefined` without a marker. */
function readInstalledBaseSchemaVersion(
  sqlite: Database.Database,
  tables: SqliteTables,
): number | undefined {
  try {
    const marker = sqlite
      .prepare(
        `SELECT version FROM ${quoteDdlIdentifier(getTableName(tables.baseSchemaVersions))} WHERE installation=1`,
      )
      .get() as Readonly<{ version: number }> | undefined;
    return marker?.version;
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    return;
  }
}

/**
 * Applies the connection settings and verifies the base schema of a read-only
 * database. The verification is the connection's first read, so this is also
 * where SQLite reports a database it cannot read without writing beside it: a
 * WAL database whose `-shm` file is missing and cannot be created, or one that
 * needs recovery.
 */
function prepareReadOnlyDatabase(
  sqlite: Database.Database,
  path: string,
  tables: SqliteTables,
  pragmas: LocalSqlitePragmaOptions | false | undefined,
): void {
  try {
    applyConnectionPragmas(sqlite, pragmas, "read-only");
    assertBaseSchemaVersionCurrent(
      readInstalledBaseSchemaVersion(sqlite, tables),
    );
  } catch (error) {
    const isCannotOpen =
      error instanceof Database.SqliteError &&
      error.code.startsWith("SQLITE_CANTOPEN");
    if (!isCannotOpen && !isSqliteReadOnlyError(error)) throw error;
    throw new ConfigurationError(
      `Local SQLite database cannot be read without writing beside it: ${path}`,
      { code: "LOCAL_SQLITE_READ_ONLY_UNAVAILABLE", path },
      {
        cause: error,
        suggestion:
          "SQLite needs to create or update the -shm and -wal files next to a WAL database, " +
          "or to recover an interrupted write. Make the directory writable, or convert a copy " +
          "of the database with PRAGMA journal_mode = DELETE before placing it on read-only storage.",
      },
    );
  }
}

/** Refuses the options a read-only open would otherwise have to ignore. */
function assertReadOnlyOptions(options: LocalSqliteBackendOptions): void {
  const pragmas = options.pragmas === false ? undefined : options.pragmas;
  const writeOnlyOptions = {
    "pragmas.journalMode": pragmas?.journalMode,
    "pragmas.synchronous": pragmas?.synchronous,
    "pragmas.walAutocheckpointPages": pragmas?.walAutocheckpointPages,
    schemaProvisioning:
      options.schemaProvisioning === "dml-only" ?
        undefined
      : options.schemaProvisioning,
    adoptionStatementCache: options.adoptionStatementCache,
  };
  refuseReadOnlyOptions(
    Object.entries(writeOnlyOptions)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name),
  );
}

function installLocalSqliteBaseSchema(
  sqlite: Database.Database,
  tables: SqliteTables,
  fulltextStrategy: FulltextStrategy | false | undefined,
): void {
  // Versioned installations use privileged asynchronous adoption. Marker-less
  // bootstrap must finish current storage before installation SQL stamps it:
  // v9's clock column below; its transition-log relations are covered by the
  // installation SQL's CREATE TABLE IF NOT EXISTS.
  if (CURRENT_BASE_SCHEMA_VERSION !== 9) {
    throw new CompilerInvariantError(
      "The synchronous managed SQLite bootstrap plan must be reviewed when the current base-schema version changes.",
      { currentVersion: CURRENT_BASE_SCHEMA_VERSION },
    );
  }
  const installedVersion = readInstalledBaseSchemaVersion(sqlite, tables);
  assertBaseSchemaVersionNotNewer(installedVersion);
  function columnDriver(tableName: string) {
    return {
      readColumns: () =>
        sqlite
          .prepare(`PRAGMA table_info(${quoteDdlIdentifier(tableName)})`)
          .all() as readonly SqliteColumnRow[],
      execute: (statement: string) => {
        sqlite.exec(statement);
      },
    };
  }
  // Marker-less bootstrap publishes the current release, so finish its clock
  // upgrade first. A versioned installation stays on asynchronous adoption.
  if (installedVersion === undefined) {
    const clockTable = getTableName(tables.recordedClock);
    adoptSqliteColumnsSync(
      recordedAnchorRetentionColumnAdoption(clockTable),
      columnDriver(clockTable),
    );
  }
  const installationSql = generateSqliteMigrationSQL(tables, fulltextStrategy);
  try {
    sqlite.exec(installationSql);
  } catch (error) {
    if (!isSqliteMissingEdgeMatchIdentityColumnError(error)) throw error;
    const edgeTableName = getTableName(tables.edges);
    adoptSqliteColumnsSync(
      edgeMatchIdentityColumnAdoption(edgeTableName),
      columnDriver(edgeTableName),
    );
    sqlite.exec(installationSql);
  }
  // An existing database gets its statistics when a store boots on it, which
  // looks before it writes; a new one is being written here already.
  if (installedVersion === undefined)
    sqlite.exec(generateSqliteIndexStatisticsSql(tables).join("\n"));
}

// ============================================================
// Native Addon Helpers
// ============================================================

type NodeModuleVersionMismatch = Readonly<{
  compiled: number;
  required: number;
}>;

function getUnknownErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function parseNodeModuleVersionMismatchMessage(
  message: string,
): NodeModuleVersionMismatch | undefined {
  const regexp =
    /NODE_MODULE_VERSION (?<compiled>\d+)[\s\S]*?NODE_MODULE_VERSION (?<required>\d+)/;
  const match = regexp.exec(message);
  if (!match?.groups) return undefined;

  const compiled = Number(match.groups["compiled"]);
  const required = Number(match.groups["required"]);

  if (!Number.isFinite(compiled) || !Number.isFinite(required))
    return undefined;

  return { compiled, required };
}

function isMissingDatabaseFile(error: unknown, path: string): boolean {
  // The native driver's CANTOPEN also covers inaccessible files and
  // directories. Its JS wrapper handles a missing parent before native open.
  const couldBeMissing =
    (error instanceof Database.SqliteError &&
      error.code === "SQLITE_CANTOPEN") ||
    (error instanceof TypeError &&
      error.message ===
        "Cannot open database because the directory does not exist");
  if (!couldBeMissing) return false;
  try {
    // The open flags enforce existence. Inspect the path only to classify a
    // failed open, matching the driver's trimming of the input path.
    return statSync(path.trim(), { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

function createDatabase(path: string, openMode: unknown): Database.Database {
  if (
    openMode !== "create" &&
    openMode !== "existing" &&
    openMode !== "read-only"
  ) {
    throw new ConfigurationError(
      'Local SQLite openMode must be "create", "existing" or "read-only".',
      { code: "LOCAL_SQLITE_INVALID_OPEN_MODE", openMode },
    );
  }

  const requiresFile = openMode !== "create";
  if (requiresFile) {
    const filename = typeof path === "string" ? path.trim() : "";
    if (filename === "" || filename === ":memory:" || filename.includes("\0")) {
      throw new ConfigurationError(
        `Local SQLite openMode "${openMode}" requires a database file path.`,
        { code: "LOCAL_SQLITE_OPEN_MODE_REQUIRES_FILE_PATH", openMode, path },
      );
    }
  }

  try {
    return new Database(path, {
      fileMustExist: requiresFile,
      readonly: openMode === "read-only",
    });
  } catch (error) {
    if (requiresFile && isMissingDatabaseFile(error, path)) {
      throw new ConfigurationError(
        `Local SQLite database file does not exist: ${path}`,
        { code: "LOCAL_SQLITE_DATABASE_NOT_FOUND", path },
        { cause: error, suggestion: "Check the SQLite database file path." },
      );
    }

    const message = getUnknownErrorMessage(error);
    const mismatch = parseNodeModuleVersionMismatchMessage(message);
    if (!mismatch) throw error;

    throw new ConfigurationError(
      [
        "Failed to load better-sqlite3 native addon.",
        `It was compiled for NODE_MODULE_VERSION ${mismatch.compiled}, but this Node.js runtime requires ${mismatch.required}.`,
        "This usually happens after switching Node versions without rebuilding native dependencies.",
        "Rebuild with: pnpm rebuild better-sqlite3 (or npm rebuild better-sqlite3).",
      ].join(" "),
      {
        nodeVersion: process.version,
        nodeModuleVersion: process.versions.modules,
        compiledNodeModuleVersion: mismatch.compiled,
        requiredNodeModuleVersion: mismatch.required,
      },
      { cause: error },
    );
  }
}

// ============================================================
// Types
// ============================================================

const LOCAL_SQLITE_JOURNAL_MODES: readonly LocalSqliteJournalMode[] = [
  "wal",
  "delete",
  "truncate",
  "persist",
  "memory",
  "off",
];

const LOCAL_SQLITE_SYNCHRONOUS_MODES: readonly LocalSqliteSynchronousMode[] = [
  "off",
  "normal",
  "full",
  "extra",
];

const SQLITE_MAX_WAL_AUTOCHECKPOINT_PAGES = 2_147_483_647;

function applyConnectionPragmas(
  sqlite: Database.Database,
  pragmas: LocalSqlitePragmaOptions | false | undefined,
  openMode: LocalSqliteOpenMode,
): void {
  if (pragmas === false) return;
  const resolved: Required<LocalSqlitePragmaOptions> = {
    ...DEFAULT_LOCAL_SQLITE_PRAGMAS,
    ...pragmas,
  };

  // Runtime guards mirror the compile-time unions: pragma values are spliced
  // into pragma statements, so reject anything outside the allowlists rather
  // than forwarding it to SQLite.
  if (!LOCAL_SQLITE_JOURNAL_MODES.includes(resolved.journalMode)) {
    throw new ConfigurationError(
      `Invalid journalMode pragma: ${resolved.journalMode}. ` +
        `Expected one of: ${LOCAL_SQLITE_JOURNAL_MODES.join(", ")}.`,
      { journalMode: resolved.journalMode },
    );
  }
  if (!LOCAL_SQLITE_SYNCHRONOUS_MODES.includes(resolved.synchronous)) {
    throw new ConfigurationError(
      `Invalid synchronous pragma: ${resolved.synchronous}. ` +
        `Expected one of: ${LOCAL_SQLITE_SYNCHRONOUS_MODES.join(", ")}.`,
      { synchronous: resolved.synchronous },
    );
  }
  if (
    !Number.isSafeInteger(resolved.busyTimeoutMs) ||
    resolved.busyTimeoutMs < 0
  ) {
    throw new ConfigurationError(
      `Invalid busyTimeoutMs pragma: ${String(resolved.busyTimeoutMs)}. ` +
        "Expected a non-negative integer number of milliseconds.",
      { busyTimeoutMs: resolved.busyTimeoutMs },
    );
  }
  if (
    resolved.cacheSizeKib !== undefined &&
    (!Number.isSafeInteger(resolved.cacheSizeKib) || resolved.cacheSizeKib >= 0)
  ) {
    throw new ConfigurationError(
      `Invalid cacheSizeKib pragma: ${String(resolved.cacheSizeKib)}. ` +
        "Expected a negative safe integer — SQLite's own cache_size pragma " +
        "interprets a positive value as a page count, not KiB, so a caller " +
        'who passes e.g. 131072 meaning "131072 KiB" silently gets ' +
        "131072 pages (~512MiB at the default 4KiB page size) instead.",
      { cacheSizeKib: resolved.cacheSizeKib },
    );
  }
  if (
    resolved.mmapSizeBytes !== undefined &&
    (!Number.isSafeInteger(resolved.mmapSizeBytes) ||
      resolved.mmapSizeBytes < 0)
  ) {
    throw new ConfigurationError(
      `Invalid mmapSizeBytes pragma: ${String(resolved.mmapSizeBytes)}. ` +
        "Expected a non-negative safe integer number of bytes.",
      { mmapSizeBytes: resolved.mmapSizeBytes },
    );
  }
  if (
    resolved.walAutocheckpointPages !== undefined &&
    (!Number.isSafeInteger(resolved.walAutocheckpointPages) ||
      resolved.walAutocheckpointPages < 0 ||
      resolved.walAutocheckpointPages > SQLITE_MAX_WAL_AUTOCHECKPOINT_PAGES)
  ) {
    throw new ConfigurationError(
      `Invalid walAutocheckpointPages pragma: ${String(resolved.walAutocheckpointPages)}. ` +
        `Expected an integer between 0 and ${SQLITE_MAX_WAL_AUTOCHECKPOINT_PAGES} ` +
        "WAL pages (0 disables automatic checkpointing entirely).",
      { walAutocheckpointPages: resolved.walAutocheckpointPages },
    );
  }

  // ":memory:" databases always journal in memory; SQLite answers the WAL
  // request with "memory" instead of erroring, so no special-casing needed.
  // The journal mode is stored in the file, so a read-only open leaves it.
  if (openMode !== "read-only") {
    sqlite.pragma(`journal_mode = ${resolved.journalMode}`);
    sqlite.pragma(`synchronous = ${resolved.synchronous}`);
  }
  sqlite.pragma(`busy_timeout = ${resolved.busyTimeoutMs}`);
  if (resolved.cacheSizeKib !== undefined) {
    sqlite.pragma(`cache_size = ${resolved.cacheSizeKib}`);
  }
  if (resolved.mmapSizeBytes !== undefined) {
    sqlite.pragma(`mmap_size = ${resolved.mmapSizeBytes}`);
  }
  if (resolved.walAutocheckpointPages !== undefined) {
    sqlite.pragma(`wal_autocheckpoint = ${resolved.walAutocheckpointPages}`);
  }
}

/**
 * Options for creating a local SQLite backend.
 */
export type LocalSqliteBackendOptions = Readonly<{
  /**
   * Direct adoptions on the original synchronous better-sqlite3 database
   * reuse up to 256 native statements per backend by default. Keep prepare
   * and statement settings (including defaultSafeIntegers) stable for the
   * backend lifetime. Select "per-adoption" for fresh preparation on each
   * adoption. Other handles always use a separate cache. Explicit
   * "stable-connection" requires a supported database at construction.
   */
  adoptionStatementCache?: "stable-connection" | "per-adoption";
  schemaProvisioning?: SchemaProvisioning;
  /**
   * Path to the SQLite database file.
   * Defaults to ":memory:" for an in-memory database.
   */
  path?: string;
  /**
   * Defaults to `"create"`. Use `"existing"` to require an existing database
   * file, or `"read-only"` to read one without writing to it. Read-only mode
   * refuses the options that only affect writes: the `journalMode`,
   * `synchronous` and `walAutocheckpointPages` pragmas,
   * `schemaProvisioning: "transactional"` and `adoptionStatementCache`.
   */
  openMode?: LocalSqliteOpenMode;

  /**
   * Connection pragmas applied at open. Defaults to
   * {@link DEFAULT_LOCAL_SQLITE_PRAGMAS} (WAL, `synchronous=NORMAL`, 5s busy
   * timeout, and SQLite's own tiny built-in page cache / disabled mmap
   * left untouched). Individual values merge over the defaults; pass
   * `false` to skip pragma configuration entirely and keep the driver
   * defaults (rollback journal, `synchronous=FULL`, and better-sqlite3's
   * own 5s busy timeout from its `timeout` constructor option). Set
   * `cacheSizeKib`/`mmapSizeBytes` explicitly once a database's working
   * set is known to exceed SQLite's 2MiB default cache — otherwise every
   * query pays a fresh disk read per page past that tiny working set. Set
   * `walAutocheckpointPages` explicitly for a bulk-insert-heavy workload —
   * SQLite's own default checkpoints every ~4MiB of WAL growth, which gets
   * more expensive as the database file grows over a large load.
   */
  pragmas?: LocalSqlitePragmaOptions | false;

  /**
   * Custom table definitions.
   * Defaults to standard TypeGraph table names.
   */
  tables?: SqliteTables;

  /**
   * Override the fulltext strategy. Defaults to `fts5Strategy` (SQLite's
   * built-in FTS5 virtual table). Pass `false` to disable fulltext support
   * entirely — the backend then advertises no `capabilities.fulltext` and
   * omits the fulltext CRUD/search methods, and the managed installation
   * never creates the fulltext table. Forwarded to both the installation
   * DDL and `createSqliteBackend`.
   */
  fulltext?: FulltextStrategy | false;

  /**
   * Override specific backend capabilities — e.g. to simulate an engine-level
   * gap like missing SQL window functions in tests. Forwarded to
   * createSqliteBackend.
   */
  capabilities?: BundledBackendCapabilityOverrides;
}>;

/**
 * Result of creating a local SQLite backend.
 */
export type LocalSqliteBackendResult = Readonly<{
  /**
   * The GraphBackend instance for use with createStore.
   */
  backend: AdapterBackend<AnySqliteDatabase>;

  /**
   * The underlying Drizzle database instance.
   * Useful for direct SQL access or cleanup.
   */
  db: BetterSQLite3Database;
}>;

// ============================================================
// Factory Function
// ============================================================

/**
 * Creates a SQLite backend with minimal configuration.
 *
 * This is a convenience function for local development and testing.
 * It handles database creation, schema migration, and backend setup.
 *
 * For production deployments or custom configurations, use createSqliteBackend
 * directly with your own Drizzle database instance.
 *
 * @param options - Configuration options
 * @returns Backend and database instances
 *
 * @example In-memory database (default)
 * ```typescript
 * const { backend } = createLocalSqliteBackend();
 * const store = createStore(graph, backend);
 * ```
 *
 * @example File-based database
 * ```typescript
 * const { backend, db } = createLocalSqliteBackend({ path: "./data.db" });
 * const store = createStore(graph, backend);
 * ```
 */
export function createLocalSqliteBackend(
  options: LocalSqliteBackendOptions = {},
): LocalSqliteBackendResult {
  assertNoLegacyTransactionCapability(options.capabilities);
  const { adoptionStatementCache, openMode = "create" } = options;
  assertSqliteAdoptionCachePolicy(
    adoptionStatementCache,
    options.capabilities?.execution?.interactiveTransactions,
  );
  const path = options.path ?? ":memory:";
  const tables = options.tables ?? defaultTables;

  const isReadOnly = openMode === "read-only";
  if (isReadOnly) assertReadOnlyOptions(options);

  const sqlite = createDatabase(path, openMode);
  try {
    if (isReadOnly)
      prepareReadOnlyDatabase(sqlite, path, tables, options.pragmas);
    else applyConnectionPragmas(sqlite, options.pragmas, openMode);

    // Best-effort: load sqlite-vec so embedding fields are persisted to
    // per-`(kind, field)` `vec0` storage. Without it, nodes with
    // `embedding()` fields validate and insert but their vectors are silently
    // dropped. When the user has installed sqlite-vec as a peer dep we load
    // it and wire the strategy; otherwise we proceed without vector support.
    const hasSqliteVec = tryLoadSqliteVec(sqlite);

    const db = drizzle(sqlite);

    // The managed factory owns a complete fresh installation, including the
    // deployment-wide base-schema marker consumed by verified/runtime-only
    // entrypoints. Raw generateSqliteDDL intentionally omits that marker.
    if (!isReadOnly)
      installLocalSqliteBaseSchema(sqlite, tables, options.fulltext);

    const backend = createSqliteBackend(db, {
      ...(adoptionStatementCache === undefined ?
        {}
      : { adoptionStatementCache }),
      ...(options.schemaProvisioning === undefined ?
        {}
      : { schemaProvisioning: options.schemaProvisioning }),
      executionProfile: {
        isSync: true,
      },
      tables,
      ...(hasSqliteVec ? { vector: sqliteVecStrategy } : {}),
      ...(options.fulltext === undefined ? {} : { fulltext: options.fulltext }),
      capabilities: {
        ...options.capabilities,
        graphAnalytics: {
          supported:
            options.capabilities?.graphAnalytics?.supported ??
            options.capabilities?.execution?.interactiveTransactions !== false,
          mathFunctions:
            options.capabilities?.graphAnalytics?.mathFunctions ?? true,
        },
      },
    });
    const managedBackend = wrapWithManagedClose(
      isReadOnly ? deriveReadOnlyBackend(backend) : backend,
      () => {
        sqlite.close();
      },
      sqlite,
    );

    return {
      backend:
        isReadOnly ? managedBackend : (
          markBundledRootAutocommitEligible(managedBackend)
        ),
      db,
    };
  } catch (error) {
    try {
      sqlite.close();
    } catch {
      // Preserve the provisioning error; a cleanup failure is secondary.
    }
    throw error;
  }
}

function tryLoadSqliteVec(sqlite: Database.Database): boolean {
  try {
    // `sqlite-vec` is an optional peer dep; resolved via createRequire so
    // bundlers don't mark it as a hard import. Node resolves the package
    // only when it's actually installed.
    const module_: unknown = nodeRequire("sqlite-vec");
    if (
      typeof module_ === "object" &&
      module_ !== null &&
      "load" in module_ &&
      typeof module_.load === "function"
    ) {
      (module_ as { load: (db: Database.Database) => void }).load(sqlite);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
export type { GraphIdentityConfig } from "../../core/define-graph";
