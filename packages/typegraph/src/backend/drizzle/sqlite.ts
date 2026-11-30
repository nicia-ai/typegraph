/**
 * SQLite engine profile for TypeGraph.
 *
 * `createSqliteBackend` builds a `SqlEngineProfile`
 * (`buildSqliteEngineProfile`) and hands it to `createSqlBackend`
 * (`./engine`), which assembles the mirrored member groups — fulltext,
 * vector, contribution, identity, graph-template, base-schema,
 * index-materialization, kind-removal, schema-version — that this file
 * shares with `postgres.ts` through `./engine/members/*.ts`. What stays
 * here is the SQLite-owned island `createSqlBackend` cannot share: the
 * execution adapter and its per-driver transaction-mode detection, the
 * per-connection write fence (SQLite has no per-graph lock to take),
 * transaction framing across all four transaction modes
 * (`EngineLateMembers.transactions` / `fence` / `rawSql` / `maintenance` /
 * `trustedImport` / `extensions`), the DDL provisioning `EngineProvisioning`
 * wires through, the dialect's own operation-backend construction (deferred,
 * via `assembleEngine`'s `buildOperations`, until the contribution
 * materializer exists), `hybridSearch` (an embedding-adjacent member kept
 * inline on both dialects rather than part of the shared assembly), and
 * the per-backend serialized execution queue that orders top-level
 * operations against SQLite's single-writer constraint.
 *
 * Works with any Drizzle SQLite database instance:
 * - better-sqlite3
 * - libsql / Turso
 * - Cloudflare D1
 * - bun:sqlite
 * - sql.js
 *
 * @example
 * ```typescript
 * import { drizzle } from "drizzle-orm/better-sqlite3";
 * import Database from "better-sqlite3";
 * import { createSqliteBackend, tables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
 *
 * const sqlite = new Database("app.db");
 * const db = drizzle(sqlite);
 * const backend = createSqliteBackend(db, { tables });
 * ```
 */
import {
  and,
  eq,
  getTableName,
  inArray,
  is,
  isNull,
  lte,
  type SQL,
  sql,
} from "drizzle-orm";
import { BaseSQLiteDatabase, SQLiteTransaction } from "drizzle-orm/sqlite-core";

import { ConfigurationError, SchemaFenceTimeoutError } from "../../errors";
import {
  adjacencyIndexAdoptionDdl,
  sinceIndexAdoptionDdl,
} from "../../indexes/system";
import { sqlValueList } from "../../query/compiler/predicate-utils";
import type { ResolvedSqlTableNames } from "../../query/compiler/schema";
import {
  fts5Strategy,
  type FulltextStrategy,
} from "../../query/dialect/fulltext-strategy";
import {
  assertVectorSearchLimit,
  resolveEfSearchOverride,
  vectorSearchFrontierTuning,
  type VectorSlot,
  type VectorStrategy,
} from "../../query/dialect/vector-strategy";
import { sql as portableSql } from "../../query/sql-fragment";
import {
  asCompiledRowsSql,
  type CompiledRowsSql,
} from "../../query/sql-intent";
import { settleOwnedTransaction } from "../../store/native-transaction-state";
import {
  admitBindingStatement,
  rootStatementRefusal,
  runRootSavepointUnit,
} from "../../store/root-savepoint-units";
import { requireDefined } from "../../utils/presence";
import {
  isMissingTableError,
  isSqliteNotAuthorizedError,
  isSqliteWriterSlotBusy,
} from "../../utils/sql-errors";
import {
  type AtomicSqlProgramExecutor,
  createAtomicSqlProgramExecutor,
} from "../capabilities/atomic-sql-program";
import {
  batchRefusalDetails,
  batchRefusalSuffix,
  resolveBatchWriteVerdict,
} from "../capabilities/batch-write-verdict";
import {
  assertNoLegacyTransactionCapability,
  sealCapabilityDeclaration,
} from "../capabilities/declarations";
import { downgradeAtomicBatch } from "../capabilities/execution";
import { resolveNodeRowLockPlan } from "../capabilities/node-row-lock-plan";
import { markSchemaFencedInsertEligibleUnderFence } from "../capabilities/schema-fenced-insert";
import {
  markFirstPartyFactory,
  registerFirstPartyProfile,
  requireWriteFence,
  resolveWriteFencePlan,
  type WriteFenceTarget,
} from "../capabilities/write-fence";
import { FIND_EDGES_ENDPOINT_FIXED_PARAM_COUNT } from "../edge-endpoint-sets";
import { buildLiveNodeCandidates } from "../live-node-candidates";
import {
  type ConnectionTransactionProbe,
  createNativeTransactionToken,
  identifyNativeTransaction,
  type NativeHandle,
  publishConnectionNativeTransaction,
  recordEngineSavepoint,
  recordNativeTransactionHandle,
  recordOpenedNativeTransaction,
} from "../native-transaction-handle";
import {
  REVISION_JOURNAL_ENTITY,
  type RevisionJournalEntity,
} from "../revision-journal";
import {
  createSerializedExecutionQueue,
  refusingSerializedExecutionQueue,
  runWithSerializedQueue,
  type SerializedExecutionQueue,
} from "../serialized-execution-queue";
import { engineSerializedWriterSlotStatement } from "../sqlite-writer-slot";
import {
  type AdapterBackend,
  type AdoptedSchemaWriteTransaction,
  type BackendCapabilities,
  type BackendCatalogProbes,
  type BundledBackendCapabilityOverrides,
  type CatalogColumn,
  type EngineRecordedTimeMembers,
  type GraphAnalyticsCapabilities,
  type GraphBackend,
  type HybridSearchParams,
  type HybridSearchRow,
  type IndexState,
  INTERNAL_TEMPORARY_WRITES,
  type InternalTransactionOptions,
  type LineageMembers,
  type LockSchemaVersionForWriteParams,
  type NormalizedColumnKind,
  normalizeGraphAnalyticsCapabilities,
  type RecordKindRemovalParams,
  type SchemaProvisioning,
  type SchemaWriteTransactionBackend,
  SQLITE_CAPABILITIES,
  SQLITE_MAX_BIND_PARAMETERS,
  type TableState,
  type TransactionBackend,
  type TrustedImportOptions,
  type TrustedImportSession,
  type VectorSearchParams,
} from "../types";
import { runHandleStatement } from "./execution/handle-statement";
import {
  type AnySqliteDatabase,
  createSqliteExecutionAdapter,
  createSqliteTransactionExecutionView,
  getDurableObjectStorageClient,
  isBetterSqlite3Client,
  isBunSqliteClient,
  isSqlJsClient,
  type SqliteExecutionAdapter,
  type SqliteExecutionProfile,
  type SqliteExecutionProfileHints,
} from "./execution/sqlite-execution";
import {
  openTransactionView,
  type TransactionViewRole,
} from "./execution/transaction-view";
import { type ExecutableSql, toDrizzleSql } from "./execution/types";
import {
  copyGraphTemplateContributionMarkersStatement,
  sqliteInstantiateGraphTemplateStatement,
} from "./graph-template-sql";
import { isLibsqlTransaction, isLocalLibsqlClient } from "./libsql-client";
import { adoptSqliteColumns } from "./sqlite-column-adoption";
import {
  EMBEDDING_UPSERT_PARAM_COUNT,
  mapVectorWriteError,
  vectorSlotFromParams,
} from "./vector-runtime";
export type { SqliteTransactionMode } from "./execution/sqlite-execution";
import {
  createEdgeRowMapper,
  createNodeRowMapper,
  createSchemaVersionRowMapper,
  createUniqueRowMapper,
  nowIso,
  SQLITE_ROW_MAPPER_CONFIG,
} from "../row-mappers";
import {
  captureSerializedResourceDeclaration,
  type ConnectionIdentity,
  resolveConnectionIdentity,
  resolveDeclaredBackendResource,
  type SerializedResourceDeclaration,
} from "../transaction-resource";
import { assertBaseSchemaVersionCurrent } from "./base-schema";
import {
  admitContributionReadsThroughView,
  buildContributionInsertValues,
  buildContributionOnConflictSet,
  type ContributionMaterializer,
  createSessionMarkerBatchRead,
  ensureAdoptedVectorSlots,
  gateFulltext,
  type RawContributionMaterializationRow,
  SQLITE_CONTRIBUTION_MAT_TIMESTAMPS,
} from "./contribution-materializations";
import {
  edgeMatchIdentityColumnAdoption,
  generateSqliteCreateIndexSQL,
  generateSqliteCreateTableSQL,
  generateSqliteDDL,
  recordedAnchorRetentionColumnAdoption,
  sqliteContributions,
} from "./ddl";
import {
  type BaseSchemaRuntime,
  type ContributionRuntime,
  createSqlBackend,
  type EngineProvisioning,
  type GraphTemplateRuntime,
  type IdentityRuntime,
  type IndexMaterializationRuntime,
  type KindRemovalRuntime,
  type SqlEngineProfile,
} from "./engine";
import { assembleEngine } from "./engine/assembly";
import { createContributionOperationMembers } from "./engine/members/contribution-members";
import { createFulltextMembers } from "./engine/members/fulltext-members";
import { createVectorMembers } from "./engine/members/vector-members";
import {
  buildCommonOperationOptions,
  createEngineOperationBackend,
} from "./engine/operation-layer";
import {
  type EngineAssemblyContext,
  type EngineLateMembers,
  type EngineOperationsContext,
  resolveSchemaProvisioning,
} from "./engine/profile";
import { holdBindingMembers } from "./engine/root-call-admission";
import {
  buildMaterializationInsertValues,
  buildMaterializationOnConflictSet,
  SQLITE_INDEX_MAT_TIMESTAMPS,
} from "./index-materializations";
import {
  buildKindRemovalInsertValues,
  buildKindRemovalOnConflictSet,
  SQLITE_KIND_REMOVAL_TIMESTAMPS,
} from "./kind-removals";
import {
  assertActiveSchemaVersion,
  assertAdoptedDialect,
  createCommonOperationBackend,
  type InternalOperationBackend,
} from "./operation-backend-core";
import { mapHybridSearchRow } from "./operations/hybrid";
import {
  createSqliteOperationStrategy,
  tableExistsFromRow,
} from "./operations/strategy";
import {
  createSqliteTables as buildSqliteTables,
  type SqliteTables,
  tables as defaultTables,
} from "./schema/sqlite";
import {
  analyzeImportedTables,
  assertTrustedImportDatabaseEmpty,
  createSqliteTrustedImportSession,
  restoreSecondaryIndexes,
  suspendSqliteSecondaryIndexes,
} from "./trusted-import";

// ============================================================
// Types
// ============================================================

/**
 * Options for creating a SQLite backend.
 */
export type SqliteBackendOptions = Readonly<{
  /** Opt in to transactional DDL in a caller-owned schema transaction. */
  schemaProvisioning?: SchemaProvisioning;
  /**
   * Custom table definitions. Use createSqliteTables() to customize table names.
   * Defaults to standard TypeGraph table names.
   */
  tables?: SqliteTables;
  /**
   * Optional execution profile hints used to avoid runtime driver reflection.
   * Set `transactionMode: "none"` for drivers without transactions (e.g.
   * Cloudflare D1). Durable Objects (`drizzle(ctx.storage)`) auto-detect
   * `transactionMode: "do-sqlite"` and do not need a hint. Hosted platform
   * identity is authoritative when it conflicts with a stale hint.
   */
  executionProfile?: SqliteExecutionProfileHints;
  /**
   * Fulltext strategy override. Defaults to `fts5Strategy` (SQLite's
   * built-in FTS5 virtual table). Most users should leave this alone.
   *
   * Pass `false` to disable fulltext support entirely. The backend then
   * advertises no `capabilities.fulltext` and omits the fulltext CRUD/
   * search methods, mirroring `vector` left unset. A fulltext predicate, a
   * `searchable()` field, `store.search.fulltext`, and hybrid search all
   * refuse with a typed error instead of running SQL against a table
   * this backend never creates. Required for a SQLite build without
   * FTS5 compiled in.
   */
  fulltext?: FulltextStrategy | false;
  /**
   * Vector strategy override. When present, the backend owns per-`(kind,
   * field)` typed storage through this strategy (DDL, upsert, delete,
   * similarity search, ANN index lifecycle) and advertises
   * `strategy.capabilities` as `capabilities.vector`. `createLibsqlBackend`
   * passes `libsqlVectorStrategy` unconditionally; `createLocalSqliteBackend`
   * passes `sqliteVecStrategy` when the extension loads. When absent the
   * backend exposes no vector capability and embedding values pass through
   * writes without being indexed — matching existing behavior for SQLite
   * connections without a vector extension.
   */
  vector?: VectorStrategy;
  /**
   * Override specific backend capabilities. Useful for custom SQLite builds
   * or tests that need to simulate an engine-level capability gap. Overrides
   * may lower, but cannot raise, a hosted platform's hard parameter ceiling.
   */
  capabilities?: BundledBackendCapabilityOverrides;
  /**
   * Declare the connection this backend serializes every statement onto, when
   * TypeGraph's driver predicates cannot see it (`expo-sqlite`, `op-sqlite`,
   * `sqlite-proxy`, a bespoke adapter) — or declare that it serializes on
   * nothing, when detection is wrong for your topology.
   *
   * Defaults to `{ mode: "detect" }`. See
   * {@link SerializedResourceDeclaration} for what each mode means and for the
   * one refusal it cannot lift (`same-sqlite-backend`: one backend object
   * exporting into itself).
   */
  serializedResource?: SerializedResourceDeclaration;
}>;

const NODE_INSERT_PARAM_COUNT = 9;
const SCHEMA_FENCE_PARAM_COUNT = 2;
/**
 * The keyed namespace a `row`-mechanism schema write fence acquires under —
 * the identical literal `postgres.ts`'s `acquireSchemaWriteFence` /
 * `lockActiveSchemaVersion` pair uses, so a `typegraph:schema-commit:<graphId>`
 * row means the same thing regardless of which dialect wrote it.
 */
const SCHEMA_COMMIT_FENCE_NAMESPACE = "typegraph:schema-commit";
// Durable edge rows bind match-identity name and key in addition to the
// ordinary edge shape. Budget for the widest supported row so native batches
// never cross the driver's parameter ceiling.
const EDGE_INSERT_PARAM_COUNT = 14;
const GET_NODES_FIXED_PARAM_COUNT = 2;
const GET_EDGES_FIXED_PARAM_COUNT = 1;
const CHECK_UNIQUE_BATCH_FIXED_PARAM_COUNT = 3;
const FULLTEXT_UPSERT_PARAM_COUNT = 6;
const FULLTEXT_DELETE_FIXED_PARAM_COUNT = 2;
const UNIQUE_DELETE_FIXED_PARAM_COUNT = 2;
const UNIQUE_INSERT_PARAM_COUNT = 6;

/**
 * `PRAGMA analysis_limit` value `refreshStatistics()` sets before running
 * `ANALYZE`. Unlike Postgres (whose `ANALYZE` always examines a bounded
 * sample sized off `default_statistics_target`), SQLite's `ANALYZE`
 * defaults to a full table/index scan — O(table size) per call. A caller
 * streaming a bulk load through repeated `bulkInsert()` calls (the only
 * practical pattern for a multi-million-row load) re-triggers
 * `refreshStatistics()` on every batch once that batch's row count crosses
 * `AUTO_REFRESH_STATISTICS_ROW_THRESHOLD`; without this bound, per-call
 * cost grows with total table size, integrating to O(n²) total load time.
 * 1000 is SQLite's own documented suggestion for large databases.
 */
export const SQLITE_ANALYZE_ROW_LIMIT = 1000;

/**
 * Batch chunk sizes for the SQLite operation backend, derived from the
 * connection's bound-parameter budget. Keys mirror the operation backend's
 * `batchConfig`.
 */
export type SqliteBatchChunkSizes = Readonly<{
  checkUniqueBatchChunkSize: number;
  edgeInsertBatchSize: number;
  edgeSchemaFencedInsertBatchSize: number;
  /** Rows per embedding batch upsert (5 binds per row). */
  embeddingUpsertBatchSize: number;
  /** Rows per fulltext batch upsert (6 binds per row on FTS5). */
  fulltextUpsertBatchSize: number;
  /** Node ids per fulltext batch delete (2 fixed binds + one per id). */
  fulltextDeleteChunkSize: number;
  /** Endpoint ids per `findEdgesByKind` `fromIds` / `toIds` statement. */
  findEdgesEndpointChunkSize: number;
  getEdgesChunkSize: number;
  getNodesChunkSize: number;
  nodeInsertBatchSize: number;
  /** Rows per node insert after reserving the two schema-fence binds. */
  nodeSchemaFencedInsertBatchSize: number;
  /** Node ids per uniqueness-sidecar hard delete. */
  uniqueDeleteChunkSize: number;
  uniqueInsertBatchSize: number;
}>;

/**
 * Derives batch chunk sizes from a per-statement bound-parameter budget.
 * The budget varies by driver — better-sqlite3 compiles in 32,766, D1 caps
 * at ~100, undetectable async drivers keep the 999 floor — so chunk math is
 * computed per backend instance rather than fixed at module scope.
 */
export function computeSqliteBatchChunkSizes(
  maxBindParameters: number,
): SqliteBatchChunkSizes {
  return {
    checkUniqueBatchChunkSize: Math.max(
      1,
      maxBindParameters - CHECK_UNIQUE_BATCH_FIXED_PARAM_COUNT,
    ),
    embeddingUpsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / EMBEDDING_UPSERT_PARAM_COUNT),
    ),
    fulltextUpsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / FULLTEXT_UPSERT_PARAM_COUNT),
    ),
    fulltextDeleteChunkSize: Math.max(
      1,
      maxBindParameters - FULLTEXT_DELETE_FIXED_PARAM_COUNT,
    ),
    edgeInsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / EDGE_INSERT_PARAM_COUNT),
    ),
    edgeSchemaFencedInsertBatchSize: Math.max(
      1,
      Math.floor(
        (maxBindParameters - SCHEMA_FENCE_PARAM_COUNT) /
          EDGE_INSERT_PARAM_COUNT,
      ),
    ),
    findEdgesEndpointChunkSize: Math.max(
      1,
      maxBindParameters - FIND_EDGES_ENDPOINT_FIXED_PARAM_COUNT,
    ),
    getEdgesChunkSize: Math.max(
      1,
      maxBindParameters - GET_EDGES_FIXED_PARAM_COUNT,
    ),
    getNodesChunkSize: Math.max(
      1,
      maxBindParameters - GET_NODES_FIXED_PARAM_COUNT,
    ),
    nodeInsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / NODE_INSERT_PARAM_COUNT),
    ),
    nodeSchemaFencedInsertBatchSize: Math.max(
      1,
      Math.floor(
        (maxBindParameters - SCHEMA_FENCE_PARAM_COUNT) /
          NODE_INSERT_PARAM_COUNT,
      ),
    ),
    uniqueDeleteChunkSize: Math.max(
      1,
      maxBindParameters - UNIQUE_DELETE_FIXED_PARAM_COUNT,
    ),
    uniqueInsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / UNIQUE_INSERT_PARAM_COUNT),
    ),
  };
}

// ============================================================
// Utilities
// ============================================================

const toNodeRow = createNodeRowMapper(SQLITE_ROW_MAPPER_CONFIG);
const toEdgeRow = createEdgeRowMapper(SQLITE_ROW_MAPPER_CONFIG);
const toUniqueRow = createUniqueRowMapper(SQLITE_ROW_MAPPER_CONFIG);
const toSchemaVersionRow = createSchemaVersionRowMapper(
  SQLITE_ROW_MAPPER_CONFIG,
);

/** Every SQLite "atomic transactions unavailable" refusal shares this shape. */
type RevisionJournalTableNames = Readonly<{
  nodes: string;
  edges: string;
  identityAssertions: string;
  recordedClock: string;
  revisionChanges: string;
}>;

function quoteRevisionJournalIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function sqliteRevisionChangeTriggerSpecs(
  names: RevisionJournalTableNames,
): readonly Readonly<{
  name: string;
  table: string;
  action: "INSERT" | "UPDATE" | "DELETE";
  entity: RevisionJournalEntity;
  complete: 0 | 1;
}>[] {
  const targets = [
    { entity: REVISION_JOURNAL_ENTITY.node, table: names.nodes, complete: 1 },
    { entity: REVISION_JOURNAL_ENTITY.edge, table: names.edges, complete: 1 },
    {
      entity: REVISION_JOURNAL_ENTITY.identity,
      table: names.identityAssertions,
      complete: 0,
    },
  ] as const;
  const actions = ["INSERT", "UPDATE", "DELETE"] as const;
  return targets.flatMap(({ entity, table, complete }) =>
    actions.map((action) => ({
      name: `tg_rc_${table.slice(0, 38)}_${entity}_${action.toLowerCase()}`,
      table,
      action,
      entity,
      complete,
    })),
  );
}

function sqliteRevisionChangeTriggers(
  names: RevisionJournalTableNames,
): readonly string[] {
  return sqliteRevisionChangeTriggerSpecs(names).map(
    ({ name, table, action, entity, complete }) => {
      const row = action === "DELETE" ? "OLD" : "NEW";
      const recordsKey = entity !== REVISION_JOURNAL_ENTITY.identity;
      const kind = recordsKey ? `${row}.kind` : "''";
      const id = recordsKey ? `${row}.id` : "''";
      return `CREATE TRIGGER IF NOT EXISTS ${quoteRevisionJournalIdentifier(name)} AFTER ${action} ON ${quoteRevisionJournalIdentifier(table)} BEGIN INSERT INTO ${quoteRevisionJournalIdentifier(names.revisionChanges)} (entry_id, graph_id, revision, complete, entity, kind, id) SELECT lower(hex(randomblob(16))), ${row}.graph_id, COALESCE((SELECT revision FROM ${quoteRevisionJournalIdentifier(names.recordedClock)} WHERE graph_id = ${row}.graph_id), 0) + 1, ${complete}, '${entity}', ${kind}, ${id}; END`;
    },
  );
}

function throwSqliteTransactionsDisabled(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new ConfigurationError(message, {
    backend: "sqlite",
    capability: "execution.interactiveTransactions",
    supportsInteractiveTransactions: false,
    ...details,
  });
}

// `fulltext` and `vector` are deliberately absent from the returned shape:
// both are derived once, from `profile.fulltext` / `profile.vector`, by
// `finalizeEngineCapabilities` (`./engine/capabilities`) — baking either
// here would give this profile's `declaredCapabilities` a copy that a
// caller overriding the strategy field could leave stale.
function buildSqliteCapabilities(
  options: Readonly<{
    transactionMode: SqliteExecutionAdapter["profile"]["transactionMode"];
    maxBindParameters: number;
    orderedAggregates: boolean;
  }>,
): BackendCapabilities {
  const base =
    options.transactionMode === "none" ?
      {
        ...SQLITE_CAPABILITIES,
        execution: {
          ...SQLITE_CAPABILITIES.execution,
          interactiveTransactions: false,
        },
        graphAnalytics: {
          ...(SQLITE_CAPABILITIES.graphAnalytics ?? {
            mathFunctions: false,
          }),
          supported: false,
        },
      }
    : SQLITE_CAPABILITIES;
  return {
    ...base,
    maxBindParameters: options.maxBindParameters,
    ...(options.orderedAggregates ? { orderedAggregates: true } : {}),
  };
}

function resolveMaxBindParametersCapability(
  profile: SqliteExecutionProfile,
  override: number | undefined,
): number {
  const requested = override ?? profile.maxBindParameters;
  return profile.hardMaxBindParameters === undefined ?
      requested
    : Math.min(requested, profile.hardMaxBindParameters);
}

function resolveSqliteGraphAnalyticsCapabilities(
  profile: SqliteExecutionProfile,
  override: GraphAnalyticsCapabilities | undefined,
): GraphAnalyticsCapabilities {
  const requested = override ??
    SQLITE_CAPABILITIES.graphAnalytics ?? {
      supported: false,
      mathFunctions: false,
    };
  if (
    profile.transactionMode !== "do-sqlite" &&
    profile.transactionMode !== "none"
  ) {
    return requested;
  }
  return { ...requested, supported: false };
}

/**
 * Normalizes one SQLite declared column type to the family
 * `catalog.columnTypes` reports, by type AFFINITY — the same substring
 * rule SQLite itself applies when deciding how to store a value, since a
 * declared type is otherwise free text SQLite does not enforce.
 */
function normalizeSqliteColumnKind(declaredType: string): NormalizedColumnKind {
  if (declaredType.includes("int")) return "integer";
  if (
    declaredType.includes("char") ||
    declaredType.includes("clob") ||
    declaredType.includes("text")
  ) {
    return "text";
  }
  return "other";
}

/**
 * SQLite has no invalid-build leftover state
 * (`indexBehavior.hasInvalidIndexState` is `false`): every index either
 * exists and is usable, or does not exist. Nothing to drop.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-function
async function dropSqliteInvalidIndex(_name: string): Promise<void> {}

/**
 * Builds this dialect's `catalog` probes bound to one execution session —
 * the profile's own connection for the root backend, or a transaction's
 * own adapter for a transaction-scoped backend, via `executionAdapter`
 * supplied by the caller. Bound this way rather than closed over the
 * profile's own connection, so a probe issued through a transaction-scoped
 * backend's `catalog` runs on that transaction's own session — reading its
 * own uncommitted state, not the outer connection's.
 *
 * Every probe runs through the SAME `serializedQueue` every other root
 * operation does (`undefined` on a transaction-scoped backend, which
 * carries no queue of its own — see `CreateSqliteTransactionBackendOptions`)
 * — a catalog read has no special exemption from the ordering guarantee
 * the queue gives every other backend call issued against this connection.
 */
function createSqliteCatalogProbes(
  executionAdapter: SqliteExecutionAdapter,
  operationStrategy: ReturnType<typeof createSqliteOperationStrategy>,
  serializedQueue: SerializedExecutionQueue | undefined,
): BackendCatalogProbes {
  return {
    tableExists(tableName: string): Promise<boolean> {
      return runWithSerializedQueue(serializedQueue, async () => {
        const rows = await executionAdapter.execute<Record<string, unknown>>(
          operationStrategy.buildTableExists(tableName),
        );
        return tableExistsFromRow(rows[0]);
      });
    },
    tablesExist(names: readonly string[]): Promise<readonly TableState[]> {
      return runWithSerializedQueue(serializedQueue, async () => {
        if (names.length === 0) return [];
        const rows = await executionAdapter.execute<{ name: string }>(
          portableSql`
          SELECT name
          FROM sqlite_master
          WHERE type = 'table'
            AND name IN (${sqlValueList(names)})
        `,
        );
        const existing = new Set(rows.map((row) => row.name));
        return names.map((name) => ({ name, exists: existing.has(name) }));
      });
    },
    indexStates(names: readonly string[]): Promise<readonly IndexState[]> {
      return runWithSerializedQueue(serializedQueue, async () => {
        if (names.length === 0) return [];
        const rows = await executionAdapter.execute<{ name: string }>(
          portableSql`
          SELECT name
          FROM sqlite_master
          WHERE type = 'index'
            AND name IN (${sqlValueList(names)})
        `,
        );
        const existing = new Set(rows.map((row) => row.name));
        return names.map((name) => ({
          name,
          exists: existing.has(name),
          invalid: false,
        }));
      });
    },
    dropInvalidIndex: dropSqliteInvalidIndex,
    columnTypes(table: string): Promise<readonly CatalogColumn[]> {
      return runWithSerializedQueue(serializedQueue, async () => {
        const rows = await executionAdapter.execute<{
          name: unknown;
          type: unknown;
        }>(portableSql`PRAGMA table_info(${portableSql.identifier(table)})`);
        return rows.flatMap((row) => {
          if (typeof row.name !== "string" || typeof row.type !== "string") {
            return [];
          }
          const declaredType = row.type.trim().toLowerCase();
          return [
            {
              name: row.name,
              kind: normalizeSqliteColumnKind(declaredType),
              declaredType,
            },
          ];
        });
      });
    },
    indexBehavior: {
      concurrentBuilds: false,
      hasInvalidIndexState: false,
      supportsGinFamily: false,
    },
  };
}

// ============================================================
// Backend Factory
// ============================================================

type CreateSqliteOperationBackendOptions = Readonly<{
  capabilities: GraphBackend["capabilities"];
  db: AnySqliteDatabase;
  executionAdapter: SqliteExecutionAdapter;
  atomicSqlProgramExecutor?: AtomicSqlProgramExecutor;
  operationStrategy: ReturnType<typeof createSqliteOperationStrategy>;
  serializedQueue?: SerializedExecutionQueue;
  tableNames: ResolvedSqlTableNames;
  /** Absent when this backend has no fulltext support (`fulltext: false`). */
  fulltextStrategy: FulltextStrategy | undefined;
  /**
   * Active vector strategy, or `undefined` when the connection has no
   * vector extension. When present, the backend exposes upsertEmbedding /
   * deleteEmbedding / vectorSearch / createVectorIndex / dropVectorIndex,
   * all routed through this strategy's per-`(kind, field)` storage.
   */
  vectorStrategy?: VectorStrategy | undefined;
  /**
   * Shared durable-marker materializer. The vector methods assert a
   * slot's marker (SELECT, never DDL) on the hot path and `createVectorIndex`
   * ensures it (privileged) — replacing the old in-process ensure-latch.
   * Shared across the outer backend and every transaction-scoped backend
   * so a slot's marker is resolved at most once per process.
   */
  contributionMaterializer: ContributionMaterializer;
  /** Whether this operation backend is bound to an explicit transaction. */
  transactionScoped: boolean;
  /**
   * The factory's shared write-fence target. `lockSchemaVersionForWrite`
   * resolves its plan instead of assuming the engine-serialized read is
   * always correct, so a managed write and a `row`-mechanism schema commit
   * (`postgres.ts`'s `acquireSchemaWriteFence`/`lockActiveSchemaVersion`
   * pair, mirrored here) contend on the same fence row.
   */
  fenceTarget: WriteFenceTarget;
  /**
   * The root backend's own `catalog` bag, threaded through so this call
   * exposes the SAME object rather than building a second one from `db` /
   * `executionAdapter` — see `EngineProvisioning.catalog`. Omitted on the
   * transaction-scoped call, which has no root bag to share and instead
   * builds its own probes bound to the transaction's own session.
   */
  catalog?: BackendCatalogProbes | undefined;
  /**
   * The root backend's own `lineage` bag, threaded through so a
   * transaction-scoped call exposes the SAME object — see
   * `EngineProvisioning.lineage`. Unlike `catalog`, there is nothing to
   * rebuild when this is omitted: a profile-supplied `lineage` is a
   * read-only bag of engine-wide queries bound to nothing session-specific,
   * so a transaction-scoped call with no `lineage` passed through simply
   * carries none, matching the root.
   */
  lineage?: LineageMembers | undefined;
  /**
   * The root backend's own `recordedTime` bag, threaded through so a
   * transaction-scoped call exposes the SAME object — see
   * `EngineProvisioning.recordedTime`. Like `lineage`, there is nothing to
   * rebuild when this is omitted: a profile-supplied `recordedTime` is a
   * read-only source function and revision-clock read bound to nothing
   * session-specific, so a transaction-scoped call with no `recordedTime`
   * passed through simply carries none, matching the root.
   */
  recordedTime?: EngineRecordedTimeMembers | undefined;
}>;

type CreateSqliteTransactionBackendOptions = Readonly<{
  capabilities: GraphBackend["capabilities"];
  db: AnySqliteDatabase;
  executionAdapter?: SqliteExecutionAdapter;
  operationStrategy: ReturnType<typeof createSqliteOperationStrategy>;
  profileHints: SqliteExecutionProfileHints;
  tableNames: ResolvedSqlTableNames;
  /** Absent when this backend has no fulltext support (`fulltext: false`). */
  fulltextStrategy: FulltextStrategy | undefined;
  /** Active vector strategy. See {@link CreateSqliteOperationBackendOptions}. */
  vectorStrategy?: VectorStrategy | undefined;
  /** Shared durable-marker materializer. See {@link CreateSqliteOperationBackendOptions}. */
  contributionMaterializer: ContributionMaterializer;
  /** Shared write-fence target. See {@link CreateSqliteOperationBackendOptions}. */
  fenceTarget: WriteFenceTarget;
  /**
   * Whether the transaction handle this call builds should carry
   * `markFirstPartyFactory` — the caller's own resolved standing, never
   * re-derived here. `false` on the `adoptTransaction` path regardless of
   * the profile's own standing: an adopted transaction's lifetime is the
   * caller's, not one TypeGraph has audited.
   */
  isFirstParty: boolean;
  /** The root backend's own `lineage` bag. See {@link CreateSqliteOperationBackendOptions}. */
  lineage?: LineageMembers | undefined;
  /** The root backend's own `recordedTime` bag. See {@link CreateSqliteOperationBackendOptions}. */
  recordedTime?: EngineRecordedTimeMembers | undefined;
  /**
   * The identity of the transaction this call's caller is opening on the
   * connection-level `db` (`createNativeTransactionToken`), recorded as the
   * native transaction this bind runs on. Absent for a bind on a transaction
   * that is already open.
   */
  nativeTransaction?: object | undefined;
  /**
   * The root backend's own `serializedResource` declaration, so the native
   * transaction record names the connection the audit names
   * (`resolveConnectionIdentity`).
   */
  serializedResource: SerializedResourceDeclaration | undefined;
  /**
   * Whether this bind opened the transaction and its runner closes the view
   * at the end (`owner`), or adopts a transaction already open (`adoption`):
   * see `openTransactionView`.
   */
  viewRole: TransactionViewRole;
  /**
   * Whether TypeGraph opened this transaction asking for SQLite's writer slot
   * (`BEGIN IMMEDIATE`). On a local libSQL client, which runs that `BEGIN`
   * when the transaction opens, no other connection can commit while it is
   * open, so a root marker read sees what this transaction sees even though
   * it runs on a libSQL session of its own (`createTransactionBackend`).
   * Absent for an adopted transaction and for one opened deferred.
   */
  requestedWriterSlot?: boolean | undefined;
  /**
   * The connection the root backend's reads run on
   * (`nativeTransactionConnection` of the root `db`). A transaction whose own
   * handle resolves to the same connection reads what the root reads, so its
   * marker reads share the root's cache; any other runs them on its own
   * session (`createTransactionBackend`).
   */
  rootConnection: object;
}>;

/** What a runner knows about an owned transaction when it binds it. */
type OwnedTransactionBinding = Pick<
  CreateSqliteTransactionBackendOptions,
  "nativeTransaction" | "requestedWriterSlot"
>;

type TransactionBinding = OwnedTransactionBinding &
  Pick<CreateSqliteTransactionBackendOptions, "viewRole">;

function createSqliteOperationBackend(
  options: CreateSqliteOperationBackendOptions,
): InternalOperationBackend {
  const {
    capabilities,
    executionAdapter,
    atomicSqlProgramExecutor,
    operationStrategy,
    serializedQueue,
    tableNames,
    fulltextStrategy,
    vectorStrategy,
    contributionMaterializer,
    transactionScoped,
    fenceTarget,
    catalog,
    lineage,
    recordedTime,
  } = options;

  // CRUD statements route through the execution adapter's compiled path on
  // synchronous drivers so a repeated operation shape re-binds parameters
  // against a cached prepared statement instead of re-preparing through
  // drizzle's session on every call. Async drivers (remote libsql, D1)
  // have no statement cache and keep the drizzle fallback.
  const compiledExecute = executionAdapter.executeCompiled;

  function execGet<T>(query: ExecutableSql): Promise<T | undefined> {
    // Fallback uses db.all()[0], not db.get(): drizzle-team/drizzle-orm#1049
    // — db.get() crashes with the libsql driver when no rows match
    // (normalizeRow receives undefined).
    //
    // The fallback branches use `await` unconditionally rather than
    // `instanceof Promise` because Drizzle returns SQLiteRaw thenables
    // that are NOT Promise instances (drizzle-team/drizzle-orm#2275).
    return runWithSerializedQueue(serializedQueue, async () => {
      if (compiledExecute === undefined) {
        const rows = await executionAdapter.execute<T>(query);
        return rows[0];
      }
      const rows = await compiledExecute<T>(executionAdapter.compile(query));
      return rows[0];
    });
  }

  function execAll<T>(query: ExecutableSql): Promise<T[]> {
    return runWithSerializedQueue(serializedQueue, async () => {
      if (compiledExecute === undefined) {
        return [...(await executionAdapter.execute<T>(query))];
      }
      return [...(await compiledExecute<T>(executionAdapter.compile(query)))];
    });
  }

  function execRun(query: ExecutableSql): Promise<void> {
    return runWithSerializedQueue(serializedQueue, async () =>
      executionAdapter.executeRun(query),
    );
  }

  const batchConfig = computeSqliteBatchChunkSizes(
    capabilities.maxBindParameters ?? SQLITE_MAX_BIND_PARAMETERS,
  );

  const fulltextMembers =
    fulltextStrategy === undefined ?
      createFulltextMembers({ fulltextStrategy: undefined })
    : createFulltextMembers({
        fulltextStrategy,
        strategy: operationStrategy,
        execution: { execAll, execRun },
        batchConfig,
      });

  const contributionOperationMembers = createContributionOperationMembers({
    execRun,
    operationStrategy,
  });

  const commonOperationMembers = createCommonOperationBackend(
    buildCommonOperationOptions({
      batchConfig,
      commandSession: transactionScoped ? "transaction" : "root",
      execution: {
        compile: executionAdapter.compile,
        execAll,
        execGet,
        execRun,
      },
      atomicSqlProgramExecutor,
      nowIso,
      maxBindParameters:
        capabilities.maxBindParameters ?? SQLITE_MAX_BIND_PARAMETERS,
      operationStrategy,
      rowMappers: {
        toEdgeRow,
        toNodeRow,
        toSchemaVersionRow,
        toUniqueRow,
      },
      schemaFenceLockClause: sql.raw(""),
      nodeRowLocks: resolveNodeRowLockPlan(resolveWriteFencePlan(fenceTarget)),
      contributionMaterializer,
      fusion: { atomicProgramsAtTransactionScope: false },
    }),
  );

  const executeCompiled = executionAdapter.executeCompiled;
  const executeRawMethod: Pick<TransactionBackend, "executeRaw"> =
    executeCompiled === undefined ?
      {}
    : {
        executeRaw<T>(
          sqlText: string,
          params: readonly unknown[],
        ): Promise<readonly T[]> {
          return runWithSerializedQueue(serializedQueue, async () =>
            executeCompiled<T>({ params, sql: sqlText }),
          );
        },
      };

  // Embedding write/search/index methods are present only when a vector
  // strategy is wired — mirroring a fulltext-less backend. Shared verbatim
  // with the PostgreSQL backend via `createVectorMembers`; the two genuine
  // per-engine differences (the GUC-wrapped, ceiling-validated search
  // override and the serial-fallback index build) are threaded through as
  // `applySearchOverrides` and `runIndexBuild`.
  const vectorMembers =
    vectorStrategy === undefined ?
      createVectorMembers({
        vectorStrategy: undefined,
        refusesContributionAdministration: transactionScoped,
      })
    : createVectorMembers({
        refusesContributionAdministration: transactionScoped,
        vectorStrategy,
        execution: { execRun },
        batchConfig,
        tableNames,
        contributionMaterializer,
        operationStrategy,
        async applySearchOverrides(query, params) {
          // Apply-or-refuse for the per-search ANN frontier. No SQLite
          // engine TypeGraph bundles has one (sqlite-vec's vec0 takes only
          // `k`; libSQL's `vector_top_k` takes only (index, query, k)), so
          // the shared predicate refuses `efSearch` here with the engine's
          // own reason instead of accepting it and searching as if it were
          // never passed. `undefined` — the overwhelmingly common case —
          // returns without touching anything.
          resolveEfSearchOverride({
            efSearch: params.efSearch,
            indexType: params.indexType,
            tuning: vectorSearchFrontierTuning(vectorStrategy),
            interactiveTransactions:
              capabilities.execution.interactiveTransactions,
            dialect: "SQLite",
            engine: vectorStrategy.name,
          });
          return execAll<{ node_id: string; score: number }>(query);
        },
        async runIndexBuild({ indexStatement }) {
          await execRun(indexStatement);
        },
      });

  // `hybridSearch` is the one embedding-adjacent member NOT shared with
  // PostgreSQL (it composes the vector leg with `operationStrategy`'s
  // single-statement hybrid SQL, which is dialect-owned) — kept inline,
  // gated the same way `vectorEmbeddingMethods` always has been. It also
  // needs an active fulltext strategy for its fulltext leg, so it is
  // additionally gated on `fulltextStrategy` — a fulltext-off backend
  // falls back to the store's multi-statement RRF path just like a
  // vector-off one already does.
  const vectorEmbeddingMethods =
    vectorStrategy === undefined || fulltextStrategy === undefined ?
      {}
    : {
        // Single-statement hybrid needs ROW_NUMBER(); a capability profile
        // that disables window functions keeps the store's multi-statement
        // fallback by simply not exposing the member.
        ...(capabilities.windowFunctions ?
          {
            async hybridSearch(
              params: HybridSearchParams,
            ): Promise<readonly HybridSearchRow[]> {
              assertVectorSearchLimit(params.limit);
              // Source depths get the same boundary validation the
              // fallback path applies (vectorSearch validates its limit;
              // the fulltext depth is validated inside
              // buildFulltextSearch).
              assertVectorSearchLimit(params.vector.k);
              // The hybrid statement's vector leg carries the same option on
              // the same engine, so it takes the same refusal. This path built
              // its own `VectorSearchParams` and dropped
              // `params.vector.efSearch` while doing so — the silent ignore in
              // its second location.
              resolveEfSearchOverride({
                efSearch: params.vector.efSearch,
                indexType: params.vector.indexType,
                tuning: vectorSearchFrontierTuning(vectorStrategy),
                interactiveTransactions:
                  capabilities.execution.interactiveTransactions,
                dialect: "SQLite",
                engine: vectorStrategy.name,
              });
              const slot = vectorSlotFromParams({
                graphId: params.graphId,
                nodeKind: params.nodeKind,
                fieldPath: params.vector.fieldPath,
                dimensions: params.vector.dimensions,
                metric: params.vector.metric,
                indexType: params.vector.indexType,
              });
              // Read-only, not marker-gated — see
              // `createVectorMembers`'s vectorSearch
              // (engine/members/vector-members.ts) for why.
              const candidates =
                params.candidates ??
                buildLiveNodeCandidates(
                  tableNames.nodes,
                  params.graphId,
                  params.nodeKind,
                  nowIso(),
                );
              const vectorParams: VectorSearchParams = {
                graphId: params.graphId,
                nodeKind: params.nodeKind,
                fieldPath: params.vector.fieldPath,
                queryEmbedding: params.vector.queryEmbedding,
                metric: params.vector.metric,
                dimensions: params.vector.dimensions,
                indexType: params.vector.indexType,
                limit: params.vector.k,
                ...(params.vector.minScore === undefined ?
                  {}
                : { minScore: params.vector.minScore }),
              };
              // The vector leg references the statement's shared
              // tg_hybrid_cand CTE; the actual candidates SQL is emitted
              // once by buildHybridSearch.
              const vectorSql = vectorStrategy.buildSearch(
                slot,
                vectorParams,
                portableSql.raw("SELECT node_id FROM tg_hybrid_cand"),
              );
              const statement = operationStrategy.buildHybridSearch(
                { ...params, candidates },
                toDrizzleSql(vectorSql, "sqlite"),
                params.vector.metric === "cosine",
              );
              let raw: readonly Record<string, unknown>[];
              try {
                raw = await execAll<Record<string, unknown>>(statement);
              } catch (error) {
                throw mapVectorWriteError(error, vectorParams);
              }
              return raw.map((row) => mapHybridSearchRow(row, toNodeRow));
            },
          }
        : {}),
      };

  /**
   * The write-fence half of a managed write on SQLite.
   *
   * Under this engine's default `mechanism: "engine-serialized"` (and under
   * `"caller-serialized"`), an ordinary read suffices — unlike Postgres'
   * `FOR SHARE` fence — because SQLite serializes writers through BEGIN
   * IMMEDIATE (or the deployment's own promise): no schema commit can be
   * mid-flight while this transaction holds the writer slot, and a SQLite
   * read has no post-wait row recheck that could drop the active row from
   * its own snapshot. An absent row here therefore always means the graph
   * genuinely has no active schema.
   *
   * Under a declared `mechanism: "row"` that guarantee does not hold — a row
   * target has no serialized-writer slot of its own — so this instead takes
   * the SAME portable fence row `postgres.ts`'s `acquireSchemaWriteFence`/
   * `lockActiveSchemaVersion` pair takes on both the commit and write sides,
   * as a preceding statement in this transaction, before the plain read
   * below. That gives a concurrent schema commit and this write the row to
   * contend on, exactly as PostgreSQL's `FOR UPDATE`/`FOR SHARE` pair does
   * under `mechanism: "lock"`. Resolving the plan here — rather than trusting
   * the engine-serialized comment unconditionally — is what makes a declared
   * `"row"` mechanism actually apply instead of silently being dropped at
   * this site.
   */
  async function lockSchemaVersionForWrite(
    params: LockSchemaVersionForWriteParams,
  ): Promise<void> {
    if (!transactionScoped) {
      throw new ConfigurationError(
        "The schema write fence requires an explicit SQLite transaction.",
        {
          code: "SCHEMA_WRITE_FENCE_TRANSACTION_REQUIRED",
          graphId: params.graphId,
        },
      );
    }
    const plan = requireWriteFence(
      resolveWriteFencePlan(fenceTarget),
      "The SQLite schema write fence",
      "keyed",
    );
    if (plan.kind === "row") {
      await execRun(
        toDrizzleSql(
          plan.sql.acquireKeyed(SCHEMA_COMMIT_FENCE_NAMESPACE, params.graphId),
          "sqlite",
        ),
      );
    }
    const active = await commonOperationMembers.getActiveSchema(params.graphId);
    assertActiveSchemaVersion(
      params.graphId,
      params.expectedVersion,
      active?.version ?? 0,
    );
  }

  const operations = createEngineOperationBackend({
    commonOperationMembers,
    contributionOperationMembers,
    vectorMembers,
    fulltextMembers,
    rawSqlMembers: {
      ...executeRawMethod,
      async execute<T>(query: CompiledRowsSql): Promise<readonly T[]> {
        return runWithSerializedQueue(serializedQueue, async () =>
          executionAdapter.execute<T>(query),
        );
      },
    },
    lockSchemaVersionForWrite,
    compile: executionAdapter.compile,
    capabilities,
    dialect: "sqlite",
    tableNames,
    fulltextStrategy,
    ...(vectorStrategy === undefined ? {} : { vectorStrategy }),
  });

  // `hybridSearch` is not part of the shared assembly — see
  // `vectorEmbeddingMethods`'s own comment above. `catalog` is the root's
  // own bag when the caller supplied one (`options.catalog`, threaded
  // through from `EngineProvisioning.catalog` — the SAME object exposed as
  // `backend.catalog`, built once); when absent — the transaction-scoped
  // call, which shares no bag of its own — this builds a fresh one bound to
  // THIS call's own `executionAdapter` (the transaction's own adapter), so
  // every catalog probe on a transaction-scoped backend runs on the
  // transaction's own session. `lineage` and `recordedTime`, unlike
  // `catalog`, have no transaction-scoped fallback to build: each is simply
  // carried through (`options.lineage`/`options.recordedTime`, the SAME
  // objects exposed as `backend.lineage`/`backend.recordedTime`) so a
  // profile-supplied capability reaches a `transaction()` handle exactly as
  // `catalog` does, and stays absent when the profile declares none.
  return {
    ...operations,
    ...vectorEmbeddingMethods,
    catalog:
      catalog ??
      createSqliteCatalogProbes(
        executionAdapter,
        operationStrategy,
        serializedQueue,
      ),
    ...(lineage === undefined ? {} : { lineage }),
    ...(recordedTime === undefined ? {} : { recordedTime }),
  };
}

/**
 * Whether a driver client is a LOCAL `@libsql/client`: before 0.18, one stable
 * connection that every statement from every wrapper over it runs on, in
 * order; from 0.18, a small pool of connections to one local database.
 *
 * `protocol === "file"` is the client's own answer to "am I local?" — it covers
 * `file:` paths, `:memory:` databases, and an embedded replica's local file. An
 * embedded replica (`protocol: "file"` PLUS a `syncUrl`) is deliberately marked
 * on the same evidence as any other local client: `syncUrl` names where the
 * replica pulls FROM, while every statement this client executes still routes
 * through the one local handle, so an open export snapshot on one wrapper still
 * holds the connection another wrapper's import needs. A REMOTE client
 * (`http` / `ws`) opens an independent stream per transaction and
 * must never be treated as one serialized resource; refusing concurrent work
 * there would refuse work that succeeds. The libsql methods are required
 * alongside the protocol so an unrelated object that happens to carry
 * `protocol: "file"` is not adopted, and none of it imports `@libsql/client`,
 * which this bundler-friendly module must not depend on.
 *
 * Single owner of the local/remote distinction. `detectLibsqlTransactionMode`
 * asks here before probing a local client for whether raw BEGIN/COMMIT can
 * span its `execute()` calls; remote clients always use Drizzle's per-stream
 * `db.transaction()`. The serialized-resource mark stays on every local
 * client, pooled or not: an in-memory database or embedded replica is still
 * one connection, and for a pooled file the mark refuses concurrent streams
 * conservatively rather than risk one waiting on the other's lock.
 */
export { isLocalLibsqlClient } from "./libsql-client";

/**
 * Returns the single connection a Drizzle database serializes every statement
 * onto, if its driver is one we can positively identify as such.
 *
 * Five drivers qualify, each by its own named predicate — a driver is marked on
 * evidence of WHAT IT IS, never on the absence of a disqualifier:
 *
 * - **better-sqlite3** ({@link isBetterSqlite3Client}): a single, synchronous
 *   connection, so an open transaction on one wrapper is an open transaction
 *   for all of them.
 * - **bun:sqlite** ({@link isBunSqliteClient}): the same one synchronous
 *   connection, reached through `drizzle-orm/bun-sqlite`.
 * - **sql.js** ({@link isSqlJsClient}): one in-WASM database handle; every
 *   wrapper's statements run on it in order.
 * - **Cloudflare Durable Object storage** (`drizzle(ctx.storage)`): one storage
 *   connection whose transaction frame is AMBIENT on the storage object rather
 *   than a handle passed to the callback (see `runDoSqliteStorageTransaction`:
 *   `transactionMode: "do-sqlite"` binds the OUTER `db`). A second wrapper's
 *   writes therefore land inside the first
 *   wrapper's open export snapshot, and because the DO backend reports
 *   `capabilities.execution.interactiveTransactions: true` nothing else abstains for it. Identified by
 *   {@link getDurableObjectStorageClient}, the same full-shape evidence the
 *   transaction runner requires, so the framing and the mark cannot drift apart.
 * - **a local `@libsql/client`**: one stable connection before 0.18, and still
 *   one for in-memory databases and embedded replicas after it (see
 *   {@link isLocalLibsqlClient} for why pooled files stay marked). libsql
 *   clients expose no `prepare`, so no prepare-capable predicate can see them
 *   and the driver client is read directly here.
 *
 * Unrecognized clients stay unmarked: SEPARATE connections to the same file are
 * genuinely concurrent under WAL and must not be treated as one serialized
 * resource, and a driver whose dispatch we cannot attribute proves nothing.
 * The full classification — marked, deliberately unmarked, and the remaining
 * gaps — is the inventory in `../transaction-resource.ts`.
 */
function getSerializedSqliteConnection(
  db: AnySqliteDatabase,
): object | undefined {
  const client = (db as Readonly<{ $client?: unknown }>).$client;
  if (
    isBetterSqlite3Client(client) ||
    isBunSqliteClient(client) ||
    isSqlJsClient(client)
  ) {
    return client as object;
  }
  // The storage object IS the serialized resource: every wrapper built over the
  // same `ctx.storage` shares its one connection and its ambient transaction.
  const storageClient = getDurableObjectStorageClient(db);
  if (storageClient !== undefined) return storageClient;
  return isLocalLibsqlClient(client) ? client : undefined;
}

/**
 * Whether two backends built over `client` would be treated as one serialized
 * connection. The marking predicate itself, exposed for the driver-shape unit
 * tests (mirrors `isSerializedPostgresClient`); production code reaches it only
 * through {@link createSqliteBackend}.
 */
export function isSerializedSqliteClient(client: unknown): boolean {
  return (
    getSerializedSqliteConnection({
      $client: client,
    } as unknown as AnySqliteDatabase) !== undefined
  );
}

/**
 * Creates a TypeGraph backend for SQLite databases (better-sqlite3, libsql,
 * Cloudflare D1, bun:sqlite, sql.js).
 *
 * @param db - A Drizzle SQLite database instance
 * @param options - Backend configuration
 * @returns A GraphBackend implementation
 */
export function createSqliteBackend(
  db: AnySqliteDatabase,
  options: SqliteBackendOptions = {},
): AdapterBackend<AnySqliteDatabase> {
  return createSqlBackend(buildSqliteEngineProfile(db, options));
}

/**
 * Builds the SQLite {@link SqlEngineProfile} `createSqlBackend` (from
 * `./engine`) assembles into a backend: the head data and dialect-owned
 * late members (`transactions`, `fence`, `rawSql`, `maintenance`,
 * `trustedImport`, `extensions`) only SQLite supplies, plus the runtime deps
 * (`contributionRuntime`, `identityRuntime`, `graphTemplateRuntime`,
 * `baseSchemaRuntime`, `indexMaterializationRuntime`, `kindRemovalRuntime`)
 * `createSqlBackend` uses to assemble the mirrored member groups from
 * `members/*.ts`.
 */
export function buildSqliteEngineProfile(
  db: AnySqliteDatabase,
  options: SqliteBackendOptions = {},
): SqlEngineProfile<AnySqliteDatabase> {
  assertNoLegacyTransactionCapability(options.capabilities);
  // Resolved before the backend exists so marking below is a lookup, never
  // work that could fail after wrappers already observed an unmarked backend.
  // A `serializedResource` declaration that contradicts detection is refused
  // here too, before any object a caller could hold has been built.
  const serializedResource = captureSerializedResourceDeclaration(
    options.serializedResource,
  );
  const resourceAudit = resolveDeclaredBackendResource(
    getSerializedSqliteConnection(db),
    serializedResource,
  );
  const tables = options.tables ?? defaultTables;
  // `fulltext: false` disables fulltext entirely — mirroring `vector`
  // left unset, required for a SQLite build with no FTS5 support to build
  // a TypeGraph backend without a stub strategy.
  const fulltextStrategy =
    options.fulltext === false ? undefined : (options.fulltext ?? fts5Strategy);
  const profileHints = options.executionProfile ?? {};
  const executionAdapter = adoptTransactionHandleView(
    db,
    serializedResource,
    createSqliteExecutionAdapter(db, { profileHints }),
  );
  const atomicSqlProgramExecutor =
    createAtomicSqlProgramExecutor(executionAdapter);
  const { isSync, transactionMode } = executionAdapter.profile;
  // The active vector strategy gates upsertEmbedding / deleteEmbedding /
  // vectorSearch and supplies the per-`(kind, field)` storage. Passed by
  // the caller that knows the connection's vector capability
  // (`createLibsqlBackend` always; `createLocalSqliteBackend` when the
  // extension loads); absent for plain SQLite drivers with no extension.
  const vectorStrategy = options.vector;
  const capabilityOverrides = options.capabilities ?? {};
  const baseCapabilities = buildSqliteCapabilities({
    transactionMode,
    maxBindParameters: executionAdapter.profile.maxBindParameters,
    orderedAggregates: executionAdapter.profile.orderedAggregates,
  });
  const declaredCapabilities = sealCapabilityDeclaration(
    normalizeGraphAnalyticsCapabilities({
      ...baseCapabilities,
      ...capabilityOverrides,
      execution: {
        ...baseCapabilities.execution,
        ...capabilityOverrides.execution,
      },
      maxBindParameters: resolveMaxBindParametersCapability(
        executionAdapter.profile,
        capabilityOverrides.maxBindParameters,
      ),
      graphAnalytics: resolveSqliteGraphAnalyticsCapabilities(
        executionAdapter.profile,
        capabilityOverrides.graphAnalytics,
      ),
    }),
  );
  // `declaredCapabilities` above is this profile's contribution; the
  // capability tail (`finalizeEngineCapabilities`, `./engine/capabilities`)
  // that derives `execution.atomicBatch`, `vector` (from `vectorStrategy`
  // below), `fulltext` (from `fulltextStrategy`), and `contributions` from it
  // runs once, in `createSqlBackend`, which then hands the finalized result
  // back through `EngineOperationsContext.capabilities` / `EngineAssemblyContext
  // .capabilities` — `buildOperations` and `lateMembers` below read it off
  // `ctx` rather than re-deriving a local copy.

  const tableNames = {
    schemaVersions: getTableName(tables.schemaVersions),
    nodes: getTableName(tables.nodes),
    edges: getTableName(tables.edges),
    recordedNodes: getTableName(tables.recordedNodes),
    recordedEdges: getTableName(tables.recordedEdges),
    recordedClock: getTableName(tables.recordedClock),
    recordedAnchors: getTableName(tables.recordedAnchors),
    storeOperations: getTableName(tables.storeOperations),
    revisionOrigins: getTableName(tables.revisionOrigins),
    revisionChanges: getTableName(tables.revisionChanges),
    identityAssertions: getTableName(tables.identityAssertions),
    recordedIdentityAssertions: getTableName(tables.recordedIdentityAssertions),
    identityClosure: getTableName(tables.identityClosure),
    identitySeparation: getTableName(tables.identitySeparation),
    identityTransitions: getTableName(tables.identityTransitions),
    identityTransitionRetention: getTableName(
      tables.identityTransitionRetention,
    ),
    fulltext: tables.fulltextTableName,
    uniques: getTableName(tables.uniques),
    edgeClaims: getTableName(tables.edgeClaims),
    fences: getTableName(tables.fences),
    indexMaterializations: getTableName(tables.indexMaterializations),
    contributionMaterializations: getTableName(
      tables.contributionMaterializations,
    ),
    kindRemovals: getTableName(tables.kindRemovals),
    reconciliationMarkers: getTableName(tables.reconciliationMarkers),
  } satisfies ResolvedSqlTableNames;
  // refreshStatistics() scopes ANALYZE to these — matching the Postgres
  // backend, which never touches unrelated tables sharing the database.
  // The recorded and identity relations are ANALYZEd separately under a
  // missing-table guard: a schema created before recorded-time history or
  // Operational Identity landed (bring-your-own-connection, no DDL re-run)
  // has no recorded_* / identity_* tables.
  const coreAnalyzeTables = [
    tableNames.nodes,
    tableNames.edges,
    tableNames.uniques,
    ...(fulltextStrategy === undefined ? [] : [tableNames.fulltext]),
  ];
  const guardedAnalyzeTables = [
    tableNames.recordedNodes,
    tableNames.recordedEdges,
    tableNames.recordedClock,
    tableNames.recordedIdentityAssertions,
    tableNames.identityAssertions,
    tableNames.identityClosure,
    tableNames.identitySeparation,
  ] as const;
  const operationStrategy = createSqliteOperationStrategy(
    tables,
    fulltextStrategy,
    vectorStrategy,
  );
  // Serialize top-level operations per backend on every transaction-capable
  // mode ("sql", "drizzle", "do-sqlite"). SQLite is single-writer, and two
  // concurrent `transaction()` calls on one connection open overlapping BEGINs
  // and collide with SQLITE_BUSY; the queue makes each top-level operation —
  // including a whole transaction — run to completion before the next starts.
  // A transaction's inner reads/writes run on the tx-scoped backend, which
  // does not carry the queue (see CreateSqliteTransactionBackendOptions);
  // awaiting a ROOT-backend operation from inside the transaction callback
  // would deadlock, so the queue rejects such re-entrant submissions with a
  // typed error (see rejectReentrantQueueSubmission). `none` drivers (D1 /
  // neon-http) have no transactions and manage their own concurrency, so they
  // stay unqueued.
  // The connection the root backend's own reads run on, as the
  // native-transaction record names it: a transaction proven to run on it
  // shares the root's contribution-marker cache.
  const rootConnection = nativeTransactionConnection(db);
  const serializedQueue =
    transactionMode === "none" ? undefined : (
      createSerializedExecutionQueue({
        // Best-effort: undetected reentrancy here degrades to the deadlock
        // this queue has always risked when AsyncLocalStorage is
        // unavailable, not a broken correctness promise — SQLite's own
        // engine-serialized fence never depended on this detection.
        reentrancy: "detect",
        subject: "sqlite",
      })
    );
  // The queue the backend's operations submit to. Over a caller's
  // transaction object, an operation's statement on it is refused while
  // another call's savepoint unit is open there; the transactions this
  // backend opens submit to `serializedQueue` itself and are refused by
  // their own unit instead (`runSqliteEngineTransaction`).
  const operationQueue =
    serializedQueue === undefined || !isSqliteTransactionHandle(db) ?
      serializedQueue
    : refusingSerializedExecutionQueue(serializedQueue, () =>
        sqliteRootStatementRefusal(db, serializedResource),
      );

  // Durable fulltext + vector materialization (#135): the dialect-specific
  // marker-table primitives. Orchestration (materialize / assert /
  // per-instance cache) lives once in `createContributionMaterializer`,
  // shared by the outer backend and every transaction-scoped backend so a
  // slot's marker is resolved at most once per process. Built before
  // `operations` so the operation backend's vector methods can assert/
  // ensure through it instead of issuing DDL on the hot path.
  const matTable = tables.contributionMaterializations;

  // Runs one idempotent DDL statement — `CREATE ... IF NOT EXISTS`. SQLite
  // has no concurrent-create race to retry, so this needs no retry logic,
  // unlike PostgreSQL's `executeConcurrentCreateDdl`; it backs both the
  // contribution members' `ensureTable` dep and `provisioning.ensureTable`
  // below.
  const runDdlStatement = async (ddl: string): Promise<void> => {
    // On `db` itself: over a caller's transaction object, refused while
    // another call's savepoint unit is open on it, and admitted through the
    // transaction's view (`runHandleStatement`).
    const refusal = sqliteRootStatementRefusal(db, serializedResource);
    if (refusal !== undefined) throw refusal;
    await runHandleStatement(executionAdapter, () => db.run(sql.raw(ddl)));
  };

  // Deps for `createContributionMembers` (`./engine/members/contribution-members`),
  // beyond what `createSqlBackend` supplies itself: `dialect`/`fulltextStrategy`/
  // `vectorStrategy` (the profile head), `fenceTarget` (built by `createSqlBackend`
  // from its finalized capabilities), `ensureTable`/`execute`/`operationStrategy`
  // (`provisioning`/`execution`/`strategy`), and `schemaWriteTransaction` (the
  // fence's own late member, once it exists).
  const contributionRuntime: ContributionRuntime = {
    fulltextTableName: tables.fulltextTableName,
    contributionTableDdl: generateSqliteCreateTableSQL(matTable),
    reconciliationMarkersTableDdl: generateSqliteCreateTableSQL(
      tables.reconciliationMarkers,
    ),
    timestamps: SQLITE_CONTRIBUTION_MAT_TIMESTAMPS,
    contributionMarkerColumns: matTable,
    contributionMarkerRows: {
      selectWhere: (condition) =>
        runHandleStatement(executionAdapter, () =>
          db.select().from(matTable).where(condition),
        ),
      async upsert(params) {
        await runHandleStatement(executionAdapter, () =>
          db
            .insert(matTable)
            .values(
              buildContributionInsertValues(
                params,
                SQLITE_CONTRIBUTION_MAT_TIMESTAMPS.encode,
              ),
            )
            .onConflictDoUpdate({
              target: [
                matTable.graphId,
                matTable.logicalName,
                matTable.owner,
                matTable.tableName,
              ],
              set: buildContributionOnConflictSet(
                matTable.materializedAt,
                params.materializedAt,
              ),
            }),
        );
      },
      async deleteWhere(condition) {
        await runHandleStatement(executionAdapter, () =>
          db.delete(matTable).where(condition),
        );
      },
    },
    reconciliationMarkerColumns: tables.reconciliationMarkers,
    reconciliationMarkerRows: {
      selectWhere: (condition) =>
        runHandleStatement(executionAdapter, () =>
          db.select().from(tables.reconciliationMarkers).where(condition),
        ),
      async upsert(graphId, version) {
        await runHandleStatement(executionAdapter, () =>
          db
            .insert(tables.reconciliationMarkers)
            .values({ graphId, reconciledToVersion: version })
            .onConflictDoUpdate({
              target: tables.reconciliationMarkers.graphId,
              set: { reconciledToVersion: version },
            }),
        );
      },
    },
  };

  // Deps for `createIdentityMembers`, beyond `ensureTable` (`provisioning`)
  // and `contributionTableExists` (from the contribution member group
  // `createSqlBackend` builds first). No `primaryKeyConstraintNameFor`:
  // SQLite does not name PRIMARY KEY constraints separately.
  const identityRuntime: IdentityRuntime = {
    revisionOriginsTableDdl: generateSqliteCreateTableSQL(
      tables.revisionOrigins,
    ),
    revisionChangesTableDdl: generateSqliteCreateTableSQL(
      tables.revisionChanges,
    ),
    revisionChangesTriggerDdl: sqliteRevisionChangeTriggers(tableNames),
    revisionChangesJournalReady: () =>
      runWithSerializedQueue(serializedQueue, async () => {
        const specifications = sqliteRevisionChangeTriggerSpecs(tableNames);
        const names = [
          tableNames.revisionChanges,
          ...specifications.map((specification) => specification.name),
        ];
        const rows = await executionAdapter.execute<
          Readonly<{
            type: string;
            name: string;
            tbl_name: string;
            sql: string | null;
          }>
        >(portableSql`
          SELECT type, name, tbl_name, sql FROM sqlite_master
          WHERE name IN (${sqlValueList(names)})
        `);
        if (
          !rows.some(
            (row) =>
              row.type === "table" && row.name === tableNames.revisionChanges,
          )
        )
          return false;
        return specifications.every((specification) =>
          rows.some(
            (row) =>
              row.type === "trigger" &&
              row.name === specification.name &&
              row.tbl_name === specification.table &&
              row.sql?.includes(
                `AFTER ${specification.action} ON ${quoteRevisionJournalIdentifier(specification.table)}`,
              ) === true &&
              row.sql.includes(
                `INSERT INTO ${quoteRevisionJournalIdentifier(tableNames.revisionChanges)}`,
              ),
          ),
        );
      }),
    executeDdl: runDdlStatement,
    contributionsForTableNames: (overrides) =>
      sqliteContributions(
        buildSqliteTables(overrides),
        fulltextStrategy ?? false,
      ),
  };

  /**
   * Builds this profile's top-level `InternalOperationBackend`, deferred
   * until `createSqlBackend` has resolved the assembled pipeline's
   * capabilities and contribution materializer (`ctx` — its
   * `buildCommonOperationOptions` assembly needs the materializer for the
   * projection-evidence callbacks) — everything else here is a plain
   * closure capture, unchanged from when this call site built `operations`
   * directly.
   */
  function buildOperations(
    ctx: EngineOperationsContext,
  ): InternalOperationBackend {
    return createSqliteOperationBackend({
      capabilities: ctx.capabilities,
      db,
      executionAdapter,
      ...(atomicSqlProgramExecutor === undefined ?
        {}
      : { atomicSqlProgramExecutor }),
      operationStrategy,
      tableNames,
      fulltextStrategy,
      vectorStrategy,
      contributionMaterializer: ctx.contributionMaterializer,
      transactionScoped: false,
      fenceTarget: ctx.fenceTarget,
      ...(operationQueue === undefined ?
        {}
      : { serializedQueue: operationQueue }),
      // The SAME object exposed as `backend.catalog` (via
      // `provisioning.catalog`), not a second one built from this call's own
      // `executionAdapter` — see `CreateSqliteOperationBackendOptions.catalog`.
      catalog: provisioning.catalog,
    });
  }

  function columnAdoptionDriver(tableName: string) {
    return {
      readColumns: () =>
        executionAdapter.execute<{ name?: unknown }>(
          sql`PRAGMA table_info(${sql.identifier(tableName)})`,
        ),
      execute: async (statement: string) => {
        await runHandleStatement(executionAdapter, () =>
          db.run(sql.raw(statement)),
        );
      },
    };
  }

  async function ensureRecordedAnchorRetentionStorage(
    clockProvisioned: boolean,
  ): Promise<void> {
    if (!clockProvisioned)
      await provisioning.ensureTable(
        generateSqliteCreateTableSQL(tables.recordedClock),
      );
    const tableName = getTableName(tables.recordedClock);
    await adoptSqliteColumns(
      recordedAnchorRetentionColumnAdoption(tableName),
      columnAdoptionDriver(tableName),
    );
  }

  async function ensureEdgeMatchIdentityStorage(): Promise<void> {
    const tableName = getTableName(tables.edges);
    await adoptSqliteColumns(
      edgeMatchIdentityColumnAdoption(tableName),
      columnAdoptionDriver(tableName),
    );
  }

  /**
   * Reads the base-schema marker on this backend's handle by default, or on
   * `callerSession`, a caller-owned transaction a schema-write adoption
   * checks on (not this backend's handle, so not admitted through its view).
   */
  async function readBaseSchemaVersion(
    callerSession?: Pick<AnySqliteDatabase, "select">,
  ): Promise<number | undefined> {
    const marker = tables.baseSchemaVersions;
    try {
      const rows = await (callerSession === undefined ?
        runHandleStatement(executionAdapter, () =>
          db
            .select({ version: marker.version })
            .from(marker)
            .where(eq(marker.installation, 1)),
        )
      : callerSession
          .select({ version: marker.version })
          .from(marker)
          .where(eq(marker.installation, 1)));
      return rows.at(0)?.version;
    } catch (error) {
      if (isMissingTableError(error)) return undefined;
      throw error;
    }
  }

  async function writeBaseSchemaVersion(
    version: number,
  ): Promise<number | undefined> {
    const marker = tables.baseSchemaVersions;
    const timestamp = nowIso();
    await runHandleStatement(executionAdapter, () =>
      db
        .insert(marker)
        .values({ installation: 1, version, updatedAt: timestamp })
        .onConflictDoUpdate({
          target: marker.installation,
          set: { version, updatedAt: timestamp },
          setWhere: lte(marker.version, version),
        }),
    );
    // Read back on this backend's primary connection: remote adapters do not
    // all support RETURNING. The monotonic upsert plus same-primary read makes
    // this two-statement observation safe when a concurrent adopter is ahead.
    return readBaseSchemaVersion();
  }

  const provisioning: EngineProvisioning = {
    executeDdl: runDdlStatement,
    ensureTable: runDdlStatement,
    generateDdl: () => generateSqliteDDL(tables, fulltextStrategy ?? false),
    catalog: createSqliteCatalogProbes(
      executionAdapter,
      operationStrategy,
      operationQueue,
    ),
  };

  // Deps for `createGraphTemplateMembers`, beyond `ensureTable`
  // (`provisioning`) and `execute` (the operation layer's own `execute`,
  // built once `createSqlBackend` has a contribution materializer to hand
  // `buildOperations`).
  const graphTemplateRuntime: GraphTemplateRuntime = {
    graphTemplatesTableDdl: generateSqliteCreateTableSQL(tables.graphTemplates),
    tableNames: {
      schemaVersions: getTableName(tables.schemaVersions),
      graphTemplates: getTableName(tables.graphTemplates),
      contributionMaterializations: getTableName(
        tables.contributionMaterializations,
      ),
    },
    instantiateStatement: (params, execute) =>
      execute(
        asCompiledRowsSql(sqliteInstantiateGraphTemplateStatement(params)),
      ),
    toSchemaVersionRow,
    rowAccess: {
      async insertIgnoringConflict(params) {
        const t = tables.graphTemplates;
        await runHandleStatement(executionAdapter, () =>
          db
            .insert(t)
            .values({
              templateId: params.templateId,
              schemaHash: params.schemaHash,
              schemaDoc: JSON.stringify(params.schemaDoc),
              createdAt: nowIso(),
            })
            .onConflictDoNothing(),
        );
      },
      async selectByTemplateId(templateId) {
        const t = tables.graphTemplates;
        const templateRows = await runHandleStatement(executionAdapter, () =>
          db.select().from(t).where(eq(t.templateId, templateId)),
        );
        const row = templateRows.at(0);
        if (row === undefined) return;
        return {
          templateId: row.templateId,
          schemaHash: row.schemaHash,
          schemaDoc: row.schemaDoc,
          createdAt: row.createdAt,
        };
      },
    },
    // SQLite cannot put a data-modifying CTE beside the schema INSERT, so
    // the marker copy runs as a second DML statement after the schema row
    // is confirmed (see `graph-template-sql.ts`). Takes `execute` as a
    // parameter rather than closing over the operation layer directly: this
    // closure is profile head data built before that layer exists, and
    // `createGraphTemplateMembers` passes its own already-resolved `execute`
    // when it actually invokes this callback.
    async copyContributionMarkers(execute, params) {
      await execute<Record<string, unknown>>(
        copyGraphTemplateContributionMarkersStatement(params),
      );
    },
  };

  // Deps for `createBaseSchemaMembers`, beyond `ensureTable`/`executeDdl`/
  // `generateDdl` (`provisioning`) and `ensureGraphTemplatesTable` (from the
  // graph-template member group `createSqlBackend` builds first).
  const baseSchemaRuntime: BaseSchemaRuntime = {
    baseSchemaVersionsTableDdl: generateSqliteCreateTableSQL(
      tables.baseSchemaVersions,
    ),
    readVersion: readBaseSchemaVersion,
    writeVersion: writeBaseSchemaVersion,
    ensureEdgeMatchIdentityStorage,
    fencesTableDdl: generateSqliteCreateTableSQL(tables.fences),
    storeOperationsDdl: [generateSqliteCreateTableSQL(tables.storeOperations)],
    ensureRecordedAnchorRetentionStorage,
    recordedAnchorsDdl: [
      generateSqliteCreateTableSQL(tables.recordedAnchors),
      ...generateSqliteCreateIndexSQL(tables.recordedAnchors),
    ],
    adjacencyIndexDdl: adjacencyIndexAdoptionDdl(
      getTableName(tables.recordedEdges),
      "sqlite",
    ),
    sinceIndexDdl: [
      generateSqliteCreateTableSQL(tables.recordedNodes),
      ...generateSqliteCreateIndexSQL(tables.recordedNodes),
      generateSqliteCreateTableSQL(tables.recordedEdges),
      ...generateSqliteCreateIndexSQL(tables.recordedEdges),
      generateSqliteCreateTableSQL(tables.recordedIdentityAssertions),
      ...generateSqliteCreateIndexSQL(tables.recordedIdentityAssertions),
      ...sinceIndexAdoptionDdl({
        recordedNodes: getTableName(tables.recordedNodes),
        recordedEdges: getTableName(tables.recordedEdges),
        recordedIdentityAssertions: getTableName(
          tables.recordedIdentityAssertions,
        ),
      }),
    ],
    identityTransitionsTableDdl: [
      generateSqliteCreateTableSQL(tables.identityTransitions),
      ...generateSqliteCreateIndexSQL(tables.identityTransitions),
    ],
    identityTransitionRetentionTableDdl: generateSqliteCreateTableSQL(
      tables.identityTransitionRetention,
    ),
    revisionChangesTableDdl: generateSqliteCreateTableSQL(
      tables.revisionChanges,
    ),
    revisionChangesIndexDdl: generateSqliteCreateIndexSQL(
      tables.revisionChanges,
    ),
    // SQLite keeps text indexes in byte order, so the graph id listing seeks
    // the graph_id-leading primary keys and version 5 adopts no index.
    graphIdOrderIndexDdl: [],
  };

  // Deps for `createIndexMaterializationMembers`, beyond `ensureTable`
  // (`provisioning`) — SQLite has no additive-column migration to run.
  const indexMaterializationRuntime: IndexMaterializationRuntime = {
    indexMaterializationsTableDdl: generateSqliteCreateTableSQL(
      tables.indexMaterializations,
    ),
    tableName: getTableName(tables.indexMaterializations),
    timestamps: SQLITE_INDEX_MAT_TIMESTAMPS,
    rowAccess: {
      async selectByIndexName(indexName) {
        const t = tables.indexMaterializations;
        return runHandleStatement(executionAdapter, () =>
          db.select().from(t).where(eq(t.indexName, indexName)),
        );
      },
      async selectByIndexNames(indexNames) {
        const t = tables.indexMaterializations;
        return runHandleStatement(executionAdapter, () =>
          db
            .select()
            .from(t)
            .where(inArray(t.indexName, [...indexNames])),
        );
      },
      async upsert(params) {
        const t = tables.indexMaterializations;
        await runHandleStatement(executionAdapter, () =>
          db
            .insert(t)
            .values(
              buildMaterializationInsertValues(
                params,
                SQLITE_INDEX_MAT_TIMESTAMPS.encode,
              ),
            )
            .onConflictDoUpdate({
              target: t.indexName,
              set: buildMaterializationOnConflictSet(params.materializedAt),
            }),
        );
      },
    },
  };

  // Deps for `createKindRemovalMembers`, beyond `ensureTable` (`provisioning`).
  const kindRemovalRuntime: KindRemovalRuntime = {
    kindRemovalsTableDdl: generateSqliteCreateTableSQL(tables.kindRemovals),
    timestamps: SQLITE_KIND_REMOVAL_TIMESTAMPS,
    rowAccess: {
      async selectPending(graphId) {
        const t = tables.kindRemovals;
        return runHandleStatement(executionAdapter, () =>
          db
            .select()
            .from(t)
            .where(and(eq(t.graphId, graphId), isNull(t.removedAt))),
        );
      },
      async selectAll(graphId) {
        const t = tables.kindRemovals;
        return runHandleStatement(executionAdapter, () =>
          db.select().from(t).where(eq(t.graphId, graphId)),
        );
      },
      async upsert(params: RecordKindRemovalParams) {
        const t = tables.kindRemovals;
        await runHandleStatement(executionAdapter, () =>
          db
            .insert(t)
            .values(
              buildKindRemovalInsertValues(
                params,
                SQLITE_KIND_REMOVAL_TIMESTAMPS.encode,
              ),
            )
            .onConflictDoUpdate({
              target: [t.graphId, t.kindName, t.entity, t.schemaVersion],
              set: buildKindRemovalOnConflictSet(t.removedAt, params.removedAt),
            }),
        );
      },
    },
  };

  function lateMembers(
    ctx: EngineAssemblyContext<AnySqliteDatabase>,
  ): EngineLateMembers<AnySqliteDatabase> {
    // The factory's finalized capabilities, resolved fence plan, and
    // first-party standing — resolved once by `createSqlBackend`, never
    // re-derived here. Aliased to bare names so every existing
    // capabilities-gated call below reads exactly as it did when this
    // dialect built its own (stale-prone) copy.
    const { capabilities, fencePlan, fenceTarget, isFirstParty } = ctx;
    const nativeRootClient = (db as Readonly<{ $client?: unknown }>).$client;
    const supportsSchemaWriteAdoption =
      transactionMode !== "none" &&
      transactionMode !== "do-sqlite" &&
      typeof nativeRootClient === "object" &&
      nativeRootClient !== null &&
      "inTransaction" in nativeRootClient;

    /**
     * #140: the `transactionMode: "do-sqlite"` primitive. Cloudflare
     * Durable Objects expose an async storage transaction runner —
     * `ctx.storage.transaction(async () => ...)`, surfaced by Drizzle as
     * `db.$client.transaction` — that rolls back SQL writes across
     * `await`. There is no Drizzle tx handle on DO: the storage
     * transaction is ambient on the object, so callers bind the *outer*
     * `db` (as the "sql" path binds the outer connection). Drizzle's own
     * `db.transaction()` here is `ctx.storage.transactionSync` and cannot
     * span an await, so it is deliberately not used. Shared by
     * `transaction()` (business writes) and `runSchemaWriteTransaction()`.
     * Ordinary schema-version commits are data-only; administrative removal
     * cleanup may execute transaction-scoped DDL.
     */
    function runDoSqliteStorageTransaction<T>(
      run: (nativeTransaction: object) => Promise<T>,
    ): Promise<T> {
      const storage = getDurableObjectStorageClient(db);
      if (storage === undefined) {
        throwSqliteTransactionsDisabled(
          "transactionMode 'do-sqlite' requires a Drizzle Durable Objects " +
            "database (drizzle(ctx.storage)) whose `$client` exposes the SQL, " +
            "transactionSync, and async transaction runners.",
        );
      }
      // Inside the storage callback the transaction has begun. The storage
      // object reports no transaction state, so its token proves nothing
      // through the connection: only the opener's own binds record it.
      return runWithSerializedQueue(serializedQueue, () =>
        storage.transaction(() => {
          const nativeTransaction = createNativeTransactionToken(
            sqliteConnectionProbe(db, serializedResource),
          );
          return publishConnectionNativeTransaction(nativeTransaction, () =>
            run(nativeTransaction),
          );
        }),
      );
    }

    /**
     * Executes a transaction-frame statement (BEGIN IMMEDIATE / COMMIT /
     * ROLLBACK) through the prepared-statement cache when the driver has one.
     * These are the hottest statements on the per-write path (every single
     * write is its own transaction). Local libsql also uses "sql" transaction
     * mode but is async (no compiled path) and keeps the drizzle fallback.
     */
    async function runFrameStatement(query: SQL): Promise<void> {
      const compiledRun = executionAdapter.executeCompiledRun;
      if (compiledRun === undefined) {
        await db.run(query);
        return;
      }
      await compiledRun(executionAdapter.compile(query));
    }

    /**
     * Rolls the manually framed transaction back on the failure path WITHOUT ever
     * throwing: the caller rethrows the original error immediately after.
     *
     * SQLite rolls a transaction back by itself on some errors (SQLITE_FULL,
     * SQLITE_IOERR, SQLITE_NOMEM), so by the time this runs the frame can already
     * be gone and the ROLLBACK fails with "cannot rollback - no transaction is
     * active". A bare `await ROLLBACK; throw error` replaces the caller's
     * actionable failure ("disk image is malformed") with that secondary one and
     * never reaches its own rethrow — the masking that `closeAfterFailure` and the
     * index-materialization claim release exist to prevent, applied here too.
     *
     * The two reasons a ROLLBACK can fail are NOT told apart here, deliberately.
     * SQLite reports the already-closed frame only as a message ("cannot rollback
     * - no transaction is active"), with no result code that distinguishes it, so
     * a classifier would have to match text through whatever wrapper the driver
     * applied — and it would buy nothing, because the handling is identical
     * either way: never mask the caller's error, always report. The report
     * therefore states both possibilities rather than asserting the benign one,
     * so an operator reading the log is not told "nothing is leaked" about a
     * failure that did leave the frame open. When it did, nothing here can close
     * it (the statement that would is the one that just failed) and the next
     * BEGIN on this connection fails loudly rather than silently joining it.
     */
    async function rollbackFrameQuietly(): Promise<void> {
      try {
        await runFrameStatement(sql`ROLLBACK`);
      } catch (rollbackError) {
        console.warn(
          "typegraph: ROLLBACK failed while unwinding a failed SQLite " +
            "transaction; the original failure is the one thrown. Either the " +
            "frame was already closed (SQLite auto-rolls-back on SQLITE_FULL / " +
            "SQLITE_IOERR / SQLITE_NOMEM) and nothing is leaked, or it is still " +
            "open on this connection, in which case the next BEGIN here fails.",
          rollbackError,
        );
      }
    }

    /**
     * Runs `fn` inside a SQLite write transaction (BEGIN IMMEDIATE) so that
     * the read-then-write inside `commitSchemaVersion` / `setActiveVersion`
     * is serialized against concurrent writers — a deferred BEGIN would let
     * two transactions race past the CAS read and one would later fail
     * with SQLITE_BUSY instead of producing a clean StaleVersionError. The
     * same BEGIN IMMEDIATE already owns SQLite's serialized writer slot for
     * `commitSchemaVersionIfKindsEmpty`'s populated-kind counts and its final
     * schema CAS, so that multi-statement read-then-write shares this one
     * ordinary-write fence too, with no locking of its own to add.
     *
     * Refuses on `transactionMode: "none"`. The orphan-row crash window
     * cannot be eliminated without atomicity.
     *
     * Never wrapped in `runRetriedUnit`, unlike PostgreSQL's own
     * `runSchemaWriteTransaction`: every path above takes SQLite's writer
     * slot (`BEGIN IMMEDIATE`, or the Durable Object storage transaction)
     * BEFORE the fence row's own statement ever runs, so a second acquirer
     * WAITS for the slot rather than racing to a commit-time conflict at
     * COMMIT. That holds even under a declaration naming `conflict:
     * "commit-time"` — `capabilities.execution.unitOfWork` could still
     * derive `"optimistic-retry"` for this backend, but no commit-time
     * failure the retry would ever catch can occur here to retry.
     */
    function runSchemaWriteTransaction<T>(
      fn: (tx: InternalOperationBackend) => Promise<T>,
    ): Promise<T> {
      if (transactionMode === "none") {
        const verdict = resolveBatchWriteVerdict(ctx.self(), {
          needs: "schema-commit",
        });
        throwSqliteTransactionsDisabled(
          "Schema writes and removal cleanup require atomic transactions, " +
            "but this SQLite backend has transactions disabled. Configure a " +
            "driver that supports transactions (better-sqlite3, libsql, " +
            "bun:sqlite) to use schema commits." +
            batchRefusalSuffix(verdict),
          batchRefusalDetails(verdict),
        );
      }

      if (transactionMode === "sql") {
        return runWithSerializedQueue(serializedQueue, async () => {
          // Write-lock is held here, so the schema-write-capable
          // InternalOperationBackend is used intentionally (see its type).
          const nativeTransaction = createNativeTransactionToken(
            sqliteConnectionProbe(db, serializedResource),
          );
          const bound = createTransactionBackend({
            capabilities,
            serializedResource,
            db,
            executionAdapter,
            operationStrategy,
            profileHints: { isSync },
            tableNames,
            fulltextStrategy,
            vectorStrategy,
            contributionMaterializer: ctx.contributionMaterializer,
            rootConnection,
            fenceTarget,
            lineage: provisioning.lineage,
            recordedTime: provisioning.recordedTime,
            isFirstParty,
            nativeTransaction,
            viewRole: "owner",
          });
          await runFrameStatement(sql`BEGIN IMMEDIATE`);
          // Published from BEGIN succeeding to COMMIT or ROLLBACK finishing:
          // a bind on this connection records this transaction only while it
          // is open.
          return publishConnectionNativeTransaction(
            nativeTransaction,
            async () => {
              try {
                const result = await runInTransactionView(bound, fn);
                await runFrameStatement(sql`COMMIT`);
                return result;
              } catch (error) {
                await rollbackFrameQuietly();
                throw error;
              }
            },
          );
        });
      }

      if (transactionMode === "do-sqlite") {
        // No interactive lock-mode control on the DO storage runner; the
        // serialized queue (always present — DO is sync) provides the
        // single-writer ordering that "immediate" gives the other paths.
        // Raw txBackend (no `gateFulltext`, unlike the business
        // `transaction()` do-sqlite branch). Schema-version commits remain
        // data-only; administrative removal cleanup may use the target's
        // transaction-scoped DDL primitive.
        return runDoSqliteStorageTransaction(async (nativeTransaction) =>
          runInTransactionView(
            createTransactionBackend({
              capabilities,
              serializedResource,
              db,
              operationStrategy,
              profileHints: { isSync },
              tableNames,
              fulltextStrategy,
              vectorStrategy,
              contributionMaterializer: ctx.contributionMaterializer,
              rootConnection,
              fenceTarget,
              lineage: provisioning.lineage,
              recordedTime: provisioning.recordedTime,
              isFirstParty,
              nativeTransaction,
              viewRole: "owner",
            }),
            fn,
          ),
        );
      }

      // transactionMode === "drizzle". Drizzle's sqlite-core transaction
      // accepts a `behavior` option that maps to BEGIN / BEGIN IMMEDIATE /
      // BEGIN EXCLUSIVE; "immediate" is what we need to acquire a reserved
      // write lock at the start of the transaction.
      return runSqliteEngineTransaction(db, serializedResource, () =>
        runWithSerializedQueue(
          serializedQueue,
          async () =>
            db.transaction(
              async (tx) => {
                recordSqliteEngineSavepoint(db, tx, serializedResource);
                return runInTransactionView(
                  createTransactionBackend({
                    capabilities,
                    serializedResource,
                    db: tx,
                    operationStrategy,
                    profileHints: { isSync },
                    tableNames,
                    fulltextStrategy,
                    vectorStrategy,
                    contributionMaterializer: ctx.contributionMaterializer,
                    rootConnection,
                    fenceTarget,
                    lineage: provisioning.lineage,
                    recordedTime: provisioning.recordedTime,
                    isFirstParty,
                    // BEGIN IMMEDIATE, below.
                    requestedWriterSlot: true,
                    viewRole: "owner",
                  }),
                  fn,
                );
              },
              { behavior: "immediate" },
            ) as Promise<T>,
        ),
      );
    }

    // Shared by the "drizzle"/"do-sqlite" branches of `transaction()`
    // (TypeGraph opens the tx) and `adoptTransaction()` (#134 — the caller
    // already opened it): bind a tx-scoped backend to the *literal* `tx`
    // client and gate fulltext on the durable marker (a cached SELECT,
    // never DDL). `txIsFirstParty` is threaded explicitly rather than
    // closing over the outer `isFirstParty` alias: `adoptTransaction`
    // passes `false` regardless of this profile's own standing, since an
    // adopted transaction's lifetime is the caller's, not one TypeGraph has
    // audited.
    function bindTransactionBackend(
      tx: AnySqliteDatabase,
      txIsFirstParty: boolean,
      binding: TransactionBinding,
    ): Readonly<{
      backend: TransactionBackend;
      route: TransactionStatementRoute;
      drainAndClose: () => Promise<void>;
    }> {
      const {
        backend: txBackend,
        route,
        contributionReadGate,
        drainAndClose,
      } = createTransactionBackend({
        capabilities,
        serializedResource,
        db: tx,
        operationStrategy,
        profileHints: { isSync },
        tableNames,
        fulltextStrategy,
        vectorStrategy,
        contributionMaterializer: ctx.contributionMaterializer,
        rootConnection,
        fenceTarget,
        lineage: provisioning.lineage,
        recordedTime: provisioning.recordedTime,
        isFirstParty: txIsFirstParty,
        ...binding,
      });
      return {
        backend: gateFulltext(
          txBackend,
          contributionReadGate.assertInitialized,
          contributionReadGate.refuseUnavailableFulltext,
        ),
        route,
        drainAndClose,
      };
    }

    /**
     * Runs `fn` on a backend bound to a transaction TypeGraph opened, and ends
     * that backend's view when `fn` settles — before the runner's COMMIT /
     * ROLLBACK. See {@link runInTransactionView}.
     */
    async function runOnOwnedTransaction<T>(
      tx: AnySqliteDatabase,
      fn: (
        backend: TransactionBackend,
        route: TransactionStatementRoute,
      ) => Promise<T>,
      binding: OwnedTransactionBinding = {},
    ): Promise<T> {
      const { backend, route, drainAndClose } = bindTransactionBackend(
        tx,
        isFirstParty,
        { viewRole: "owner", ...binding },
      );
      // Doomed by any session or adoption of it, the transaction rolls back
      // (`settleOwnedTransaction`).
      // On a transaction object `tx` is a savepoint inside the caller's
      // transaction, whose end is not this runner's
      // (`transactionEndScopeOf`).
      return settleOwnedTransaction(backend, drainAndClose, () =>
        fn(markSchemaFencedInsertEligibleUnderFence(backend, fencePlan), route),
      );
    }

    function bindPrivilegedTransactionBackend(
      tx: AnySqliteDatabase,
    ): InternalOperationBackend {
      // Adopted: the caller ends this transaction. It shares the view of a
      // transaction TypeGraph opened only on proof (`openTransactionView`).
      return createTransactionBackend({
        capabilities,
        serializedResource,
        db: tx,
        operationStrategy,
        profileHints: { isSync },
        tableNames,
        fulltextStrategy,
        vectorStrategy,
        contributionMaterializer: ctx.contributionMaterializer,
        rootConnection,
        fenceTarget,
        lineage: provisioning.lineage,
        recordedTime: provisioning.recordedTime,
        isFirstParty: false,
        viewRole: "adoption",
      }).backend;
    }

    /**
     * Opens a transaction TypeGraph owns and runs `fn` on its backend, its
     * native handle, and the execution adapter behind the backend's view.
     * `transactionWithNative` is this minus the adapter; `trustedImport`
     * issues its batches through the adapter, so they are admitted by the
     * same view the backend's own statements are and refused once the
     * transaction ends.
     */
    async function openTransaction<T>(
      fn: (
        tx: TransactionBackend,
        sql: AnySqliteDatabase,
        route: TransactionStatementRoute,
      ) => Promise<T>,
      options?: InternalTransactionOptions,
    ): Promise<T> {
      const temporaryWrites =
        options?.temporaryWrites === INTERNAL_TEMPORARY_WRITES;
      if (temporaryWrites && options.accessMode !== "read_only") {
        throw new ConfigurationError(
          "Temporary-write transactions must be semantically read-only.",
          { dialect: "sqlite" },
        );
      }
      if (transactionMode === "none") {
        throwSqliteTransactionsDisabled(
          "This SQLite backend does not support atomic transactions. " +
            "Operations within a transaction are not rolled back on failure. " +
            "Use backend.capabilities.execution.interactiveTransactions to check for transaction support, " +
            "or use individual operations with manual error handling.",
        );
      }

      // A backend built over a transaction's handle opens its transaction on
      // that transaction's session: refused, as its statements are, once
      // that transaction ended. The Drizzle-run path below admits it inside
      // its unit, before its SAVEPOINT; every other path, before its first
      // frame statement.
      if (isSqliteTransactionHandle(db) && transactionMode !== "drizzle") {
        await runHandleStatement(executionAdapter, () => Promise.resolve());
      }

      // #134/#135: NO DDL or ensure here. The tx-scoped backend
      // exposes raw fulltext methods without self-ensure wrappers; the
      // single gate is `Store.transaction()`, which asserts the durable
      // contribution marker (one cached SELECT) before this method is
      // reached. The caller's BEGIN never carries CREATE statements.
      if (transactionMode === "sql") {
        return runWithSerializedQueue(serializedQueue, async () => {
          // Not `bindTransactionBackend(...)`: this path frames the tx
          // with manual BEGIN/COMMIT on the *outer* `db`, so it must
          // reuse that connection's already-built `executionAdapter`
          // rather than synthesize a fresh one for a distinct handle.
          // Serves sync drivers AND local libsql clients before 0.18:
          // both keep one stable connection, where raw BEGIN/COMMIT
          // composes and Drizzle's `db.transaction()` (which for those
          // libsql clients abandons the client's connection — fatal for
          // `:memory:`) must be avoided.
          const nativeTransaction = createNativeTransactionToken(
            sqliteConnectionProbe(db, serializedResource),
          );
          const bound = createTransactionBackend({
            capabilities,
            serializedResource,
            db,
            executionAdapter,
            operationStrategy,
            profileHints: { isSync },
            tableNames,
            fulltextStrategy,
            vectorStrategy,
            contributionMaterializer: ctx.contributionMaterializer,
            rootConnection,
            fenceTarget,
            lineage: provisioning.lineage,
            recordedTime: provisioning.recordedTime,
            isFirstParty,
            nativeTransaction,
            viewRole: "owner",
          });
          // Read-only multi-statement operations need one snapshot but must not
          // reserve SQLite's single writer slot. Business transactions retain
          // BEGIN IMMEDIATE so read-then-write cannot lose a lock-upgrade race.
          await runFrameStatement(
            options?.accessMode === "read_only" || temporaryWrites ?
              sql`BEGIN`
            : sql`BEGIN IMMEDIATE`,
          );

          // Published from BEGIN succeeding to COMMIT or ROLLBACK
          // finishing: a bind on this connection records this
          // transaction only while it is open.
          return publishConnectionNativeTransaction(
            nativeTransaction,
            async () => {
              try {
                // The view is ended before COMMIT and before ROLLBACK, both
                // of which run on this same outer connection, and both
                // inside this publication span: a statement the callback
                // left running settles first, a later one is refused
                // rather than landing after the frame closed, and the
                // token is withdrawn only after the frame has ended.
                const result = await runInTransactionView(bound, (txBackend) =>
                  fn(
                    markSchemaFencedInsertEligibleUnderFence(
                      gateFulltext(
                        txBackend,
                        bound.contributionReadGate.assertInitialized,
                        bound.contributionReadGate.refuseUnavailableFulltext,
                      ),
                      fencePlan,
                    ),
                    db,
                    bound.route,
                  ),
                );
                await runFrameStatement(sql`COMMIT`);
                return result;
              } catch (error) {
                await rollbackFrameQuietly();
                throw error;
              }
            },
          );
        });
      }

      if (transactionMode === "do-sqlite") {
        return runDoSqliteStorageTransaction(async (nativeTransaction) =>
          runOnOwnedTransaction(
            db,
            (txBackend, route) => fn(txBackend, db, route),
            { nativeTransaction },
          ),
        );
      }

      // transactionMode === "drizzle". Read-only work uses a deferred snapshot;
      // business transactions retain BEGIN IMMEDIATE for safe lock upgrades.
      const behavior =
        options?.accessMode === "read_only" || temporaryWrites ?
          "deferred"
        : "immediate";
      // A backend built over a transaction's handle opens its transaction
      // (a savepoint) on that transaction's session: refused, as its
      // statements are, once that transaction ended. Admitted inside the
      // unit, which registers at the call, before its SAVEPOINT.
      return runSqliteEngineTransaction(db, serializedResource, async () => {
        if (isSqliteTransactionHandle(db)) {
          await runHandleStatement(executionAdapter, () => Promise.resolve());
        }
        return runWithSerializedQueue(
          serializedQueue,
          async () =>
            db.transaction(
              async (tx) => {
                recordSqliteEngineSavepoint(db, tx, serializedResource);
                return runOnOwnedTransaction(
                  tx,
                  (txBackend, route) => fn(txBackend, tx, route),
                  { requestedWriterSlot: behavior === "immediate" },
                );
              },
              { behavior },
            ) as Promise<T>,
        );
      });
    }

    return {
      transactions: {
        async transaction<T>(
          fn: (tx: TransactionBackend) => Promise<T>,
          options?: InternalTransactionOptions,
        ): Promise<T> {
          return ctx.self().transactionWithNative((tx) => fn(tx), options);
        },

        async transactionWithNative<T>(
          fn: (tx: TransactionBackend, sql: AnySqliteDatabase) => Promise<T>,
          options?: InternalTransactionOptions,
        ): Promise<T> {
          return openTransaction((tx, native) => fn(tx, native), options);
        },

        adoptTransaction(externalTx: AnySqliteDatabase): TransactionBackend {
          // #134: parity with Postgres. Cross-store atomicity needs real
          // rollback; on a "none" driver the caller's relational write
          // would commit with no way to undo the graph write. Refuse
          // loudly rather than silently degrade.
          if (transactionMode === "none") {
            throwSqliteTransactionsDisabled(
              "Cross-store atomicity is unavailable on this SQLite backend: " +
                "transactions are disabled (transactionMode: 'none'). Adopting " +
                "an external transaction here would let the caller's relational " +
                "write commit with no way to roll back the graph write. " +
                "Configure a driver that supports transactions (better-sqlite3, " +
                "libsql, bun:sqlite).",
            );
          }
          assertAdoptedDialect(externalTx, isSqliteDrizzleHandle, "sqlite");
          // serializedQueue is deliberately NOT applied to an adopted tx: a
          // sync better-sqlite3 driver runs the adopted statements on the
          // caller's stack, so wrapping a caller-driven tx in our queue
          // could deadlock against the caller's outer `db.transaction(...)`.
          // `false` regardless of this profile's own first-party standing:
          // the caller opened this transaction, its lifetime is not one
          // TypeGraph has audited, and it must not qualify for the
          // dialect-derivation fallback or the lazy schema-fence lease.
          // Adopted: it closes with the transaction TypeGraph opened when its
          // handle is proven to run on that one, and is never closed
          // otherwise (`openTransactionView`). Each member holds its
          // admission from its first statement to its last
          // (`holdBindingMembers`).
          return holdBindingMembers(
            bindTransactionBackend(externalTx, false, {
              viewRole: "adoption",
            }).backend,
          );
        },

        ...(supportsSchemaWriteAdoption ?
          {
            adoptSchemaWriteTransaction:
              async function adoptSchemaWriteTransaction(
                externalTx: AnySqliteDatabase,
                graphId: string,
                options: Readonly<{ waitBudgetMs: number }>,
              ): Promise<AdoptedSchemaWriteTransaction> {
                if (
                  !Number.isSafeInteger(options.waitBudgetMs) ||
                  options.waitBudgetMs <= 0
                ) {
                  throw new ConfigurationError(
                    "Schema fence waitBudgetMs must be a positive finite integer.",
                    { waitBudgetMs: options.waitBudgetMs },
                  );
                }
                assertAdoptedDialect(
                  externalTx,
                  isSqliteDrizzleHandle,
                  "sqlite",
                );

                // SQLite has no SQL transaction-state query. The official sync
                // client's inTransaction fact belongs to the exact connection this
                // Drizzle transaction/session will execute on. A transaction-shaped
                // object or a successful zero-row UPDATE alone proves neither fact.
                const rootClient = (db as Readonly<{ $client?: unknown }>)
                  .$client;
                const transactionClient = sqliteHandleClient(externalTx);
                if (
                  typeof rootClient !== "object" ||
                  rootClient === null ||
                  rootClient !== transactionClient ||
                  !("inTransaction" in rootClient) ||
                  rootClient.inTransaction !== true
                ) {
                  throw new ConfigurationError(
                    "Schema adoption requires the active transaction on this backend's exact SQLite connection.",
                    {
                      capability: "sqliteClient.inTransaction",
                      transactionMode,
                    },
                  );
                }

                const backend = bindPrivilegedTransactionBackend(externalTx);
                if (!(await backend.tableExists(tableNames.nodes))) {
                  throw new ConfigurationError(
                    "Schema adoption requires TypeGraph bootstrap storage before the caller transaction.",
                    { tableName: tableNames.nodes },
                  );
                }
                // The commit this adoption admits must not land on a database
                // an earlier release still opens; the marker is read on the
                // caller's transaction, as everything this adoption decides is.
                assertBaseSchemaVersionCurrent(
                  await readBaseSchemaVersion(externalTx),
                );
                const [busyTimeout] = await externalTx.all<{ timeout: number }>(
                  sql`PRAGMA busy_timeout`,
                );
                if (
                  busyTimeout === undefined ||
                  !Number.isFinite(busyTimeout.timeout)
                ) {
                  throw new ConfigurationError(
                    "This SQLite driver cannot report its busy_timeout for bounded schema adoption.",
                    { capability: "sqlite.busy_timeout" },
                  );
                }
                const effectiveTimeout = Math.min(
                  busyTimeout.timeout,
                  options.waitBudgetMs,
                );
                await externalTx.run(
                  sql.raw(`PRAGMA busy_timeout = ${effectiveTimeout}`),
                );
                const deadline = performance.now() + options.waitBudgetMs;
                let slotError: unknown;
                try {
                  // On a DEFERRED caller transaction this no-op UPDATE reserves the
                  // one SQLite writer slot; in autocommit it would be meaningless,
                  // which is why the native inTransaction witness came first.
                  await backend.executeStatement(
                    engineSerializedWriterSlotStatement(
                      portableSql.identifier(tableNames.nodes),
                    ),
                  );
                } catch (error) {
                  slotError = error;
                }
                try {
                  // busy_timeout belongs to the connection, not the transaction;
                  // even a failed or rolled-back frame must leave it unchanged.
                  await externalTx.run(
                    sql.raw(`PRAGMA busy_timeout = ${busyTimeout.timeout}`),
                  );
                } catch (restoreError) {
                  throw new ConfigurationError(
                    "Could not restore the SQLite connection's busy_timeout after schema fencing.",
                    { graphId, previousBusyTimeout: busyTimeout.timeout },
                    { cause: restoreError },
                  );
                }
                if (slotError !== undefined) {
                  if (isSqliteWriterSlotBusy(slotError)) {
                    throw new SchemaFenceTimeoutError(
                      graphId,
                      "writer-slot",
                      options.waitBudgetMs,
                      slotError,
                    );
                  }
                  throw slotError;
                }
                if (performance.now() >= deadline) {
                  throw new SchemaFenceTimeoutError(
                    graphId,
                    "writer-slot",
                    options.waitBudgetMs,
                  );
                }
                const activeSchema = await backend.getActiveSchema(graphId);
                return {
                  backend: Object.defineProperty(
                    backend,
                    "ensureVectorSlotContributions",
                    {
                      value: (
                        slots: readonly VectorSlot[],
                        slotOptions?: Readonly<{ onDrift?: "throw" | "skip" }>,
                      ) =>
                        ensureAdoptedVectorSlots(backend, slots, slotOptions, {
                          dialect: "sqlite",
                          fenceTarget,
                          vectorStrategy,
                          fulltextStrategy,
                          fulltextTableName: tables.fulltextTableName,
                          markerTableName: getTableName(
                            tables.contributionMaterializations,
                          ),
                          decodeMarkerTimestamp:
                            SQLITE_CONTRIBUTION_MAT_TIMESTAMPS.decode,
                        }),
                      enumerable: true,
                    },
                  ) as unknown as AdoptedSchemaWriteTransaction["backend"],
                  activeSchema,
                };
              },
          }
        : {}),

        async schemaWriteTransaction<T>(
          _graphId: string,
          fn: (tx: SchemaWriteTransactionBackend) => Promise<T>,
        ): Promise<T> {
          return runSchemaWriteTransaction((target) => fn(target));
        },
      },

      fence: {
        // The graph id is unused — this backend's schema lock is per
        // connection, not per graph — but the signature stays uniform with
        // PostgreSQL's, which does lock the named graph's schema row.
        runSchemaWriteTransaction: (_graphId, fn) =>
          runSchemaWriteTransaction(fn),
      },

      rawSql: {
        execute: ctx.operations.execute,
        ...(ctx.operations.executeRaw === undefined ?
          {}
        : { executeRaw: ctx.operations.executeRaw }),
      },

      maintenance: {
        async refreshStatistics(): Promise<void> {
          // Straight through `db`: over a caller's transaction object,
          // refused while another call's savepoint unit is open on it.
          const refusal = sqliteRootStatementRefusal(db, serializedResource);
          if (refusal !== undefined) throw refusal;
          // `ANALYZE` populates `sqlite_stat1`. With no stat table, the
          // planner falls back to heuristics that, at least for FTS5
          // virtual-table queries and multi-column index selection, can be
          // an order of magnitude slower. Running it explicitly makes the
          // planner data-driven.
          //
          // Scoped to TypeGraph-managed tables only (matching the Postgres
          // backend) — a bare `ANALYZE` touches every table in the database
          // file, including unrelated ones sharing it. Bounded by
          // `analysis_limit` (see its doc comment) so cost stays roughly
          // constant per call regardless of table size — the value is a
          // fixed internal constant, not user input, so inlining it via
          // `sql.raw` is safe; SQLite's `PRAGMA` does not accept bound
          // parameters for its value.
          try {
            await runHandleStatement(executionAdapter, () =>
              db.run(
                toDrizzleSql(
                  portableSql`PRAGMA analysis_limit = ${portableSql.raw(String(SQLITE_ANALYZE_ROW_LIMIT))}`,
                  "sqlite",
                ),
              ),
            );
          } catch (error) {
            // Cloudflare D1 and Durable Object SQLite reject this performance-only
            // tuning PRAGMA through their authorizer. Continue with scoped ANALYZE,
            // which workerd permits, but keep every unexpected failure loud.
            if (!isSqliteNotAuthorizedError(error)) throw error;
          }
          for (const tableName of coreAnalyzeTables) {
            await runHandleStatement(executionAdapter, () =>
              db.run(
                toDrizzleSql(
                  portableSql`ANALYZE ${portableSql.identifier(tableName)}`,
                  "sqlite",
                ),
              ),
            );
          }
          // The recorded and identity relations may be absent on a schema
          // created before recorded-time history or Operational Identity landed
          // (bring-your-own-connection, no DDL re-run); ANALYZE on a missing
          // table errors, so skip those.
          for (const tableName of guardedAnalyzeTables) {
            try {
              await runHandleStatement(executionAdapter, () =>
                db.run(
                  toDrizzleSql(
                    portableSql`ANALYZE ${portableSql.identifier(tableName)}`,
                    "sqlite",
                  ),
                ),
              );
            } catch (error) {
              if (!isMissingTableError(error)) throw error;
            }
          }
        },
      },

      ...((
        isSync &&
        transactionMode === "sql" &&
        executionAdapter.executePreparedRunBatch !== undefined
      ) ?
        {
          async trustedImport<T>(
            fn: (session: TrustedImportSession) => Promise<T>,
            options_?: TrustedImportOptions,
          ): Promise<T> {
            return openTransaction(async (tx, _native, route) => {
              if (options_?.schemaWrite !== undefined) {
                await requireDefined(tx.lockSchemaVersionForWrite)({
                  ...options_.schemaWrite,
                });
              }
              await assertTrustedImportDatabaseEmpty(tx, tableNames);
              const indexDefinitions = await suspendSqliteSecondaryIndexes(
                tx,
                tableNames,
              );
              const result = await fn(
                createSqliteTrustedImportSession(
                  route.executionAdapter,
                  tableNames,
                  route.enterView,
                ),
              );
              await restoreSecondaryIndexes(tx, indexDefinitions);
              await analyzeImportedTables(tx, tableNames);
              return result;
            });
          },
        }
      : {}),

      extensions: {
        ensureEdgeMatchIdentityStorage,
      },
    };
  }

  // Assigned to an explicitly typed `const` rather than passed to
  // `registerFirstPartyProfile` as an inline literal: excess-property
  // checking only runs against a fresh object literal assigned to a KNOWN
  // type, and `registerFirstPartyProfile<T extends object>` would otherwise
  // infer `T` from the literal itself, checking nothing. Registered by
  // object identity on the exact object returned below — so
  // `createSqlBackend` marks this backend and its fence target first-party
  // — rather than by a field a copy or spread could carry forward.
  const profile: SqlEngineProfile<AnySqliteDatabase> = {
    dialect: "sqlite",
    tableNames,
    execution: executionAdapter,
    strategy: operationStrategy,
    fulltext: fulltextStrategy,
    vector: vectorStrategy,
    declaredCapabilities,
    schemaProvisioning: resolveSchemaProvisioning(options.schemaProvisioning),
    resourceAudit,
    autocommit: { singleStatementDurable: true },
    provisioning,
    contributionRuntime,
    identityRuntime,
    graphTemplateRuntime,
    baseSchemaRuntime,
    indexMaterializationRuntime,
    kindRemovalRuntime,
    close(): Promise<void> {
      serializedQueue?.dispose();
      return Promise.resolve();
    },
    assembly: assembleEngine({
      buildOperations,
      lateMembers,
      transactionRoot:
        isSqliteTransactionHandle(db) ?
          {
            handle: sqliteNativeHandle(db, serializedResource),
            handleOf: (transaction: unknown) =>
              typeof transaction === "object" && transaction !== null ?
                sqliteNativeHandle(
                  transaction as AnySqliteDatabase,
                  serializedResource,
                )
              : undefined,
          }
        : undefined,
    }),
  };
  return registerFirstPartyProfile(profile);
}

/**
 * How a session that issues statements of its own on a transaction (trusted
 * import) reaches it through the transaction's view, like the backend's own
 * statements.
 */
type TransactionStatementRoute = Readonly<{
  /** The execution adapter behind the backend's view. */
  executionAdapter: SqliteExecutionAdapter;
  /**
   * Admits nothing through the view: resolves while the transaction is open
   * and is refused like a statement once it ended. A session that may issue
   * no statement (an empty batch) enters here first.
   */
  enterView: () => Promise<void>;
}>;

/**
 * A transaction-scoped backend plus the hook that ends its view of the
 * connection. Every runner TypeGraph owns awaits `drainAndClose` before it
 * issues COMMIT / ROLLBACK (or lets the driver issue them); an adopted
 * transaction never calls it, because its caller ends the transaction.
 */
type BoundTransactionBackend = Readonly<{
  backend: InternalOperationBackend;
  route: TransactionStatementRoute;
  /** The marker gate `backend` uses, admitted through the same view. */
  contributionReadGate: ContributionMaterializer;
  drainAndClose: () => Promise<void>;
}>;

/**
 * Runs `fn` on a bound transaction backend TypeGraph opened, and ends the
 * transaction once `fn` settles, whichever way (`settleOwnedTransaction`):
 * no new call is admitted, the calls `fn` left running finish, then the
 * backend's view closes, so statements still running settle first and any
 * issued afterwards are refused, and nothing reaches the connection after
 * this transaction's COMMIT / ROLLBACK. Doomed, it rejects so the runner
 * rolls back.
 */
function runInTransactionView<T>(
  bound: BoundTransactionBackend,
  fn: (backend: InternalOperationBackend) => Promise<T>,
): Promise<T> {
  return settleOwnedTransaction(bound.backend, bound.drainAndClose, () =>
    fn(bound.backend),
  );
}

function createTransactionBackend(
  options: CreateSqliteTransactionBackendOptions,
): BoundTransactionBackend {
  // A fresh view per transaction (and per retried attempt): the runner closes
  // it at the boundary, and a later transaction on the same connection gets
  // its own.
  const sessionAdapter =
    options.executionAdapter ??
    createSqliteExecutionAdapter(options.db, {
      profileHints: options.profileHints,
    });
  // The native transaction this bind runs on, identified once: the view is
  // the one its owner closes, and the record is what the Store resolves.
  const nativeTransaction =
    options.nativeTransaction ??
    identifyNativeTransaction(
      sqliteNativeHandle(options.db, options.serializedResource),
    );
  const view = createSqliteTransactionExecutionView(
    sessionAdapter,
    openTransactionView(options.viewRole, nativeTransaction, options.db),
  );
  const txExecutionAdapter = view.adapter;
  // Marker reads are admitted through this transaction's view, and
  // administration is refused. A transaction shares the root materializer's
  // cache only where the root reads what it reads: its handle resolves to the
  // root's own connection (the connection identity the native-transaction
  // record names, not an assumption about the driver: a caller's transaction
  // on a second connection to the same WAL database keeps a snapshot the
  // root's reads do not see), or it runs on a local libSQL session of its
  // own that TypeGraph opened asking for the writer slot (no other connection
  // can commit while it is open; a local client runs its `BEGIN IMMEDIATE`
  // when the transaction opens, before this bind). Every other transaction
  // (a caller's adopted transaction on a session or connection of its own,
  // one opened deferred, one on a remote libSQL client, which sends its
  // `BEGIN` with the first statement) reads markers on its own session, with
  // a cache of its own that never outlives it, as PostgreSQL's transactions
  // do.
  const sharesRootMarkerReads =
    ownLibsqlSession(options.db) === undefined ?
      nativeTransactionConnection(options.db) === options.rootConnection
    : options.requestedWriterSlot === true &&
      isLocalLibsqlClient(sqliteHandleClient(options.db));
  const txContributionMaterializer = admitContributionReadsThroughView(
    sharesRootMarkerReads ?
      options.contributionMaterializer
    : options.contributionMaterializer.bindReadSession(
        createSessionMarkerBatchRead(
          // Unwrapped: the gate's member is admitted through the view as a
          // whole, so its marker read settles inside that admission.
          (query) =>
            sessionAdapter.execute<RawContributionMaterializationRow>(query),
          requireDefined(options.tableNames.contributionMaterializations),
          SQLITE_CONTRIBUTION_MAT_TIMESTAMPS.decode,
        ),
      ),
    view.admit,
  );

  // The transaction-scoped backend shares the outer backend's
  // contribution materializer: the per-field vector table is provisioned
  // (DDL) only by the privileged outer backend, so a tx-scoped vector op
  // only ASSERTS the durable marker (SELECT, never DDL) and can't poison
  // anything on rollback. Where the cache is shared (above), a slot
  // confirmed once stays a pure `Set.has` inside every later transaction.
  // Each statement is one of the native transaction's: refused while an
  // engine unit is open on the caller's handle this backend is bound over,
  // or an engine member other than a read is running there, and held as
  // running until it settles (`admitBindingStatement`,
  // `root-savepoint-units.ts`). It serializes nothing.
  const bindingStatements: SerializedExecutionQueue = {
    dispose: () => {
      // Owns no queue.
    },
    runExclusive: (task) => admitBindingStatement(txBackend, task),
  };
  const txBackend: InternalOperationBackend = createSqliteOperationBackend({
    capabilities: downgradeAtomicBatch(options.capabilities),
    db: options.db,
    executionAdapter: txExecutionAdapter,
    serializedQueue: bindingStatements,
    operationStrategy: options.operationStrategy,
    tableNames: options.tableNames,
    fulltextStrategy: options.fulltextStrategy,
    vectorStrategy: options.vectorStrategy,
    contributionMaterializer: txContributionMaterializer,
    transactionScoped: true,
    fenceTarget: options.fenceTarget,
    lineage: options.lineage,
    recordedTime: options.recordedTime,
  });
  recordSqliteNativeTransaction(txBackend, options);
  return {
    backend:
      options.isFirstParty ? markFirstPartyFactory(txBackend) : txBackend,
    route: {
      executionAdapter: txExecutionAdapter,
      enterView: () => view.admit(() => Promise.resolve()),
    },
    contributionReadGate: txContributionMaterializer,
    drainAndClose: view.drainAndClose,
  };
}

/**
 * Whether `handle` is a Drizzle SQLite transaction object: THE classifier
 * the native-transaction record and schema-write adoption share. Drizzle's
 * brand check, so a transaction of another loaded copy of Drizzle qualifies.
 */
function isSqliteTransactionHandle(handle: unknown): boolean {
  return is(handle, SQLiteTransaction);
}

/**
 * The execution a backend built over `db` runs on. A backend built over a
 * transaction object (`createSqliteBackend(tx)`, as a libSQL transaction's
 * native handle is) adopts that transaction: proven to run on a transaction
 * TypeGraph opened, it admits through the view the transaction's owner
 * closes, so a statement it issues once that transaction ended is refused
 * (`openTransactionView`). A database handle, including the connection a
 * manual-frame transaction runs on, is a root connection: its statements are
 * never refused.
 */
function adoptTransactionHandleView(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
  adapter: SqliteExecutionAdapter,
): SqliteExecutionAdapter {
  if (!isSqliteTransactionHandle(db)) return adapter;
  return createSqliteTransactionExecutionView(
    adapter,
    openTransactionView(
      "adoption",
      identifyNativeTransaction(sqliteNativeHandle(db, serializedResource)),
      db,
    ),
  ).adapter;
}

/** Whether `handle` is a Drizzle SQLite database or transaction object. */
function isSqliteDrizzleHandle(handle: unknown): handle is AnySqliteDatabase {
  return is(handle, BaseSQLiteDatabase);
}

/**
 * The driver client a SQLite handle executes on: a transaction object's
 * session client, or a database's `$client`.
 */
function sqliteHandleClient(db: AnySqliteDatabase): unknown {
  return isSqliteTransactionHandle(db) ?
      (db as unknown as Readonly<{ session?: Readonly<{ client?: unknown }> }>)
        .session?.client
    : (db as Readonly<{ $client?: unknown }>).$client;
}

/**
 * The connection a SQLite handle runs on, as the native transaction record
 * names it: the one answer `resolveConnectionIdentity` gives the
 * serialized-resource audit too — the driver client or Durable Object
 * storage detected for the handle's client (every Drizzle wrapper and
 * transaction object over one client shares it), else the resource the
 * backend's `{ mode: "shared" }` declaration names; `undefined` when neither
 * identifies one.
 *
 * Exported for the connection-identity agreement tests only; production code
 * reaches it through the native-transaction record.
 *
 * @internal
 */
export function sqliteConnectionIdentity(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
): ConnectionIdentity | undefined {
  return resolveConnectionIdentity(
    getSerializedSqliteConnection({
      $client: sqliteHandleClient(db),
    } as unknown as AnySqliteDatabase),
    serializedResource,
  );
}

/**
 * The connection a SQLite handle runs on, as detected on its own driver
 * client: the driver client or Durable Object storage the serialized-resource
 * audit detects for the handle's client (every Drizzle wrapper and
 * transaction object over one client shares it), or the handle itself when
 * the audit detects none. A declared resource is a claim and is not read
 * here: what a transaction may share with the root's marker cache rests on
 * the connection it was observed to run on.
 */
function nativeTransactionConnection(db: AnySqliteDatabase): object {
  return (
    getSerializedSqliteConnection({
      $client: sqliteHandleClient(db),
    } as unknown as AnySqliteDatabase) ?? db
  );
}

/**
 * The per-transaction libSQL handle a Drizzle libSQL transaction object's
 * session pins (`session.tx`), shared by every savepoint of that transaction;
 * `undefined` for any other handle.
 */
/**
 * The libSQL transaction handle `db` executes on when that is a driver
 * session of its own, apart from the connection the root backend's reads use:
 * the handle a Drizzle libSQL transaction object (or a savepoint of one)
 * pins, or the client of a Drizzle database opened over a libSQL
 * transaction. `undefined` for every other SQLite handle (better-sqlite3,
 * bun:sqlite, sql.js, Durable Object storage, a libSQL client, and the
 * manual `BEGIN` / `COMMIT` frame).
 */
function ownLibsqlSession(db: AnySqliteDatabase): object | undefined {
  const pinned = pinnedLibsqlTransaction(db);
  if (pinned !== undefined) return pinned;
  const client = sqliteHandleClient(db);
  return isLibsqlTransaction(client) ? client : undefined;
}

function pinnedLibsqlTransaction(db: AnySqliteDatabase): object | undefined {
  if (!isSqliteTransactionHandle(db)) return undefined;
  const pinned = (db as unknown as Readonly<{ session?: { tx?: unknown } }>)
    .session?.tx;
  return isLibsqlTransaction(pinned) ? pinned : undefined;
}

/**
 * A SQLite handle as the native-transaction record classifies it
 * (`native-transaction-handle.ts`):
 *
 * - a libSQL transaction object, or a savepoint of one: proof 2, the
 *   per-transaction libSQL handle its session pins, never the client it was
 *   opened from — a libSQL transaction does not run on that client's
 *   connection;
 * - anything else — a database, or a transaction object of a driver whose
 *   transaction session is the database's own (better-sqlite3, bun:sqlite,
 *   sql.js, Durable Object storage), which runs on whatever transaction the
 *   connection has, a later one included: the connection, proof 4 or none.
 */
function sqliteNativeHandle(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
): NativeHandle {
  const pinned = pinnedLibsqlTransaction(db);
  if (pinned === undefined) {
    const identity = sqliteConnectionIdentity(db, serializedResource);
    const probe = sqliteConnectionProbe(db, serializedResource);
    return {
      kind: "connection",
      handle: db,
      connection: identity?.connection ?? db,
      detected: identity?.source === "detected",
      ...(probe === undefined ?
        {}
      : { isTransactionOpen: probe.isTransactionOpen }),
    };
  }
  return {
    kind: "pinned",
    handle: db,
    pinned,
    // A libSQL transaction handle reports `closed` once its transaction
    // has ended, committed, rolled back or ended by the engine, and
    // refuses every statement from then on.
    isOpen: () => !(pinned as Readonly<{ closed: boolean }>).closed,
  };
}

/**
 * Whether the driver reports a transaction open on `client` right now. A
 * read that throws (a closed database) is not a confirmation.
 */
function readSqliteInTransaction(client: object): boolean {
  try {
    return (
      (client as Readonly<{ inTransaction?: unknown }>).inTransaction === true
    );
  } catch {
    return false;
  }
}

/**
 * How the driver confirms that a transaction the engine opened on `db` is
 * still open (proof 4): better-sqlite3's and bun:sqlite's `inTransaction`,
 * the connection's own autocommit state. `undefined` for a driver that
 * reports none (`@libsql/client` before 0.18 hides its connection, sql.js
 * and Durable Object storage expose no transaction state): its token is never
 * honoured through the connection.
 */
function sqliteConnectionProbe(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
): ConnectionTransactionProbe | undefined {
  const client = (db as Readonly<{ $client?: unknown }>).$client;
  if (
    (!isBetterSqlite3Client(client) && !isBunSqliteClient(client)) ||
    typeof (client as Readonly<{ inTransaction?: unknown }>).inTransaction !==
      "boolean"
  ) {
    return undefined;
  }
  const driverClient = client as object;
  // The connection the record publishes the token on: the one the audit
  // names, detected on this very client.
  const identity = sqliteConnectionIdentity(db, serializedResource);
  if (identity?.source !== "detected") return undefined;
  return {
    connection: identity.connection,
    isTransactionOpen: () => readSqliteInTransaction(driverClient),
  };
}

/**
 * Records that the engine's own `db.transaction()` on a transaction object
 * opened the savepoint `tx` in it. On a database, `tx` is a BEGIN of its own.
 */
function recordSqliteEngineSavepoint(
  db: AnySqliteDatabase,
  tx: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
): void {
  if (isSqliteTransactionHandle(db)) {
    recordEngineSavepoint(tx, sqliteNativeHandle(db, serializedResource));
  }
}

/**
 * Runs `open`, which opens one transaction with the engine's own
 * `db.transaction()`. On a transaction object that transaction is a savepoint
 * on the caller's transaction, so it runs as a unit of it: refused, before
 * its SAVEPOINT, while another call's unit is open on `db`
 * (`root-savepoint-units.ts`). On a database it is a BEGIN of its own.
 */
function runSqliteEngineTransaction<T>(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
  open: () => Promise<T>,
): Promise<T> {
  return isSqliteTransactionHandle(db) ?
      runRootSavepointUnit(sqliteNativeHandle(db, serializedResource), open)
    : open();
}

/**
 * The refusal of a statement a backend built over `db` issues on it directly:
 * over a caller's transaction object, while another call's savepoint unit is
 * open on it (`root-savepoint-units.ts`).
 */
function sqliteRootStatementRefusal(
  db: AnySqliteDatabase,
  serializedResource: SerializedResourceDeclaration | undefined,
): Error | undefined {
  return isSqliteTransactionHandle(db) ?
      rootStatementRefusal(sqliteNativeHandle(db, serializedResource))
    : undefined;
}

/**
 * Records the native transaction one bind runs on: the token of the
 * transaction its opener is opening, and otherwise what the handle proves
 * (`sqliteNativeHandle`).
 */
function recordSqliteNativeTransaction(
  txBackend: object,
  options: CreateSqliteTransactionBackendOptions,
): void {
  if (options.nativeTransaction === undefined) {
    recordNativeTransactionHandle(
      txBackend,
      sqliteNativeHandle(options.db, options.serializedResource),
    );
  } else {
    recordOpenedNativeTransaction(txBackend, options.nativeTransaction);
  }
}

// Re-export schema utilities
export type { SqliteTableNames, SqliteTables } from "./schema/sqlite";
export { createSqliteTables, tables } from "./schema/sqlite";
