/**
 * libsql backend for TypeGraph.
 *
 * This module wraps `@libsql/client` with the correct execution profile
 * for use with TypeGraph. It is compatible with any `@libsql/client`
 * instance (local file, remote Turso, embedded replicas).
 *
 * @example In-memory database
 * ```typescript
 * import { createClient } from "@libsql/client";
 * import { createLibsqlBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql";
 *
 * const client = createClient({ url: "file::memory:" });
 * const { backend } = await createLibsqlBackend(client);
 * const store = createStore(graph, backend);
 * ```
 *
 * @example Remote Turso database
 * ```typescript
 * import { createClient } from "@libsql/client";
 * import { createLibsqlBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql";
 *
 * const client = createClient({ url: "libsql://my-db.turso.io", authToken: "..." });
 * const { backend } = await createLibsqlBackend(client);
 * const store = createStore(graph, backend);
 * ```
 */
import type { Client } from "@libsql/client";
import { getTableName } from "drizzle-orm";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";

import { BaseSchemaMigrationError } from "../../errors";
import { libsqlVectorStrategy } from "../../query/dialect/vector/libsql-strategy";
import { requireDefined } from "../../utils/presence";
import { isSqliteMissingEdgeMatchIdentityColumnError } from "../../utils/sql-errors";
import {
  generateSqliteMigrationSQL,
  quoteDdlIdentifier,
  recordedAnchorRetentionColumnAdoption,
} from "../drizzle/ddl";
import {
  type AnySqliteDatabase,
  ORDERED_AGGREGATE_PROBE_SQL,
} from "../drizzle/execution";
export type { AnySqliteDatabase } from "../drizzle/execution";
import { detectLibsqlTransactionMode } from "../drizzle/execution/libsql-client";
import {
  executeOnClient,
  executeScriptOnClient,
  ROOT_EXECUTION,
} from "../drizzle/execution/transaction-execution";
import {
  createSqliteBackend,
  type SqliteTables,
  tables as defaultTables,
} from "../drizzle/sqlite";
import { adoptSqliteColumns } from "../drizzle/sqlite-column-adoption";
import type { AdapterBackend, SchemaProvisioning } from "../types";

export type {
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionRepairEntry,
  ContributionRepairResult,
} from "../types";

async function installLibsqlBaseSchema(
  client: Client,
  tables: SqliteTables,
  backend: AdapterBackend<AnySqliteDatabase>,
): Promise<void> {
  const assertCurrent = requireDefined(backend.assertBaseSchemaCurrent);
  try {
    await assertCurrent();
  } catch (error) {
    if (
      !(error instanceof BaseSchemaMigrationError) ||
      error.details.reason === "newer"
    )
      throw error;
    if (error.details.reason === "missing") {
      // A marker-less installation script publishes the current version. Finish
      // any existing clock's additive upgrade before that script can stamp it.
      const clockTable = getTableName(tables.recordedClock);
      await adoptSqliteColumns(
        recordedAnchorRetentionColumnAdoption(clockTable),
        {
          async readColumns() {
            const result = await executeOnClient(
              ROOT_EXECUTION,
              client,
              `PRAGMA table_info(${quoteDdlIdentifier(clockTable)})`,
            );
            return result.rows.map((row) => ({ name: row["name"] }));
          },
          async execute(statement) {
            await executeOnClient(ROOT_EXECUTION, client, statement);
          },
        },
      );
    }
  }
  const installationSql = generateSqliteMigrationSQL(tables);
  try {
    await executeScriptOnClient(ROOT_EXECUTION, client, installationSql);
    await assertCurrent();
  } catch (error) {
    const requiresLifecycleAdoption =
      isSqliteMissingEdgeMatchIdentityColumnError(error) ||
      (error instanceof BaseSchemaMigrationError &&
        error.details.reason !== "newer");
    if (!requiresLifecycleAdoption) throw error;
    // The fast script is fresh-installation DDL, not an upgrade planner. A
    // legacy or stale database must re-enter the numbered lifecycle so future
    // releases cannot be stamped without every missing adoption step. The
    // marker-error arm is intentionally dormant at v1: it becomes reachable
    // when a later release can observe a missing or stale older marker.
    await requireDefined(backend.bootstrapTables)();
  }
}

async function detectOrderedAggregates(client: Client): Promise<boolean> {
  try {
    await executeOnClient(ROOT_EXECUTION, client, ORDERED_AGGREGATE_PROBE_SQL);
    return true;
  } catch {
    return false;
  }
}

// ============================================================
// Types
// ============================================================

/**
 * Options for creating a libsql backend.
 */
export type LibsqlBackendOptions = Readonly<{
  schemaProvisioning?: SchemaProvisioning;
  /**
   * Custom table definitions.
   * Defaults to standard TypeGraph table names.
   */
  tables?: SqliteTables;
}>;

/**
 * Result of creating a libsql backend.
 */
export type LibsqlBackendResult = Readonly<{
  /**
   * The GraphBackend instance for use with createStore.
   */
  backend: AdapterBackend<AnySqliteDatabase>;

  /**
   * The underlying Drizzle database instance.
   * Useful for direct SQL access or sharing the connection.
   */
  db: LibSQLDatabase;
}>;

// ============================================================
// Factory Function
// ============================================================

/**
 * Creates a TypeGraph backend backed by `@libsql/client`.
 *
 * Handles DDL execution and configures the correct execution profile.
 * Local clients (`client.protocol === "file"`, covering `file:` paths and
 * `:memory:` databases — see `isLocalLibsqlClient`) from `@libsql/client`
 * before 0.18 run transactions as raw BEGIN/COMMIT statements on the client's
 * single stable connection (`transactionMode: "sql"`): there,
 * `client.transaction()` permanently hands that connection to the transaction
 * and lazily opens a fresh one afterwards, which for an in-memory database is
 * a fresh, empty database. From 0.18 local clients pool their connections and
 * `client.transaction()` returns its connection to the pool, so they run each
 * transaction through Drizzle's `db.transaction()` (`transactionMode:
 * "drizzle"`), as remote clients (`http` / `ws`) always have. Which behavior a
 * local client has is probed once, at creation. The caller retains ownership
 * of the client and is responsible for closing it.
 *
 * Because that single local connection is also what makes a snapshot export and
 * a concurrent write mutually exclusive, `createSqliteBackend` marks the backend
 * with a local client as its serialized transaction resource — so two backends
 * over ONE local client are recognized as one connection by the streaming
 * import guard and the working-copy cloner. Remote clients are deliberately not
 * marked.
 *
 * @param client - An `@libsql/client` Client instance
 * @param options - Configuration options
 * @returns Backend and Drizzle database instances
 *
 * @example
 * ```typescript
 * import { createClient } from "@libsql/client";
 * import { createLibsqlBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql";
 *
 * const client = createClient({ url: "file::memory:" });
 * const { backend } = await createLibsqlBackend(client);
 * ```
 */
export async function createLibsqlBackend(
  client: Client,
  options: LibsqlBackendOptions = {},
): Promise<LibsqlBackendResult> {
  const tables = options.tables ?? defaultTables;
  const db = drizzle(client);
  const transactionMode = await detectLibsqlTransactionMode(client);
  const orderedAggregates = await detectOrderedAggregates(client);
  const backend = createSqliteBackend(db, {
    ...(options.schemaProvisioning === undefined ?
      {}
    : { schemaProvisioning: options.schemaProvisioning }),
    capabilities: { orderedAggregates },
    executionProfile: {
      isSync: false,
      transactionMode,
    },
    tables,
    // libSQL ships native vector search in core — no extension to load —
    // so the strategy is wired unconditionally.
    vector: libsqlVectorStrategy,
  });

  await installLibsqlBaseSchema(client, tables, backend);

  return { backend, db };
}
export type { GraphIdentityConfig } from "../../core/define-graph";
export { libsqlVectorStrategy } from "../../query/dialect/vector/libsql-strategy";
