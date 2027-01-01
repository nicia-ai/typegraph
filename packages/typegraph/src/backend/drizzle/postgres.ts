/**
 * PostgreSQL engine profile for TypeGraph.
 *
 * `createPostgresBackend` builds a `SqlEngineProfile`
 * (`buildPostgresEngineProfile`) and hands it to `createSqlBackend`
 * (`./engine`), which assembles the mirrored member groups — fulltext,
 * vector, contribution, identity, graph-template, base-schema,
 * index-materialization, kind-removal, schema-version — that this file
 * shares with `sqlite.ts` through `./engine/members/*.ts`. What stays here
 * is the PostgreSQL-owned island `createSqlBackend` cannot share: the
 * execution adapter and its driver-shape detection, the advisory-lock write
 * fence, the GUC-wrapped vector search path, transaction framing
 * (`EngineLateMembers.transactions` / `fence` / `rawSql` / `maintenance` /
 * `trustedImport` / `extensions`), the DDL and extension provisioning
 * `EngineProvisioning` wires through, the dialect's own operation-backend
 * construction (deferred, via `assembleEngine`'s `buildOperations`, until
 * the contribution materializer exists), and `hybridSearch` (an
 * embedding-adjacent member kept inline on both dialects rather than part
 * of the shared assembly).
 *
 * Works with any Drizzle PostgreSQL database instance. Tested against:
 * - `drizzle-orm/node-postgres` (pg Pool / Client)
 * - `drizzle-orm/postgres-js` (postgres-js tagged-template client)
 * - `drizzle-orm/neon-serverless` (@neondatabase/serverless Pool / Client)
 * - `drizzle-orm/neon-http` (@neondatabase/serverless `neon(url)`) —
 *   transactions are auto-disabled because HTTP can't hold a session;
 *   use `drizzle-orm/neon-serverless` if you need transactional writes.
 *
 * - `drizzle-orm/pglite` (PGlite, Postgres-in-WASM) — the execution
 *   fast path detects PGlite and routes it correctly (its `.query` has no
 *   named-statement form). For a batteries-included in-process setup, see
 *   `createLocalPgliteBackend` in `@nicia-ai/typegraph/adapters/drizzle/postgres/pglite`.
 *
 * Other pg-protocol Drizzle adapters (Vercel Postgres, Supabase via pg)
 * work unchanged because they all expose a compatible `db.execute()` /
 * `db.transaction()` surface.
 *
 * @example
 * ```typescript
 * import { drizzle } from "drizzle-orm/node-postgres";
 * import { Pool } from "pg";
 * import { createPostgresBackend, tables } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * const db = drizzle(pool);
 * const backend = createPostgresBackend(db, { tables });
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
import { PgTransaction, type PgTransactionConfig } from "drizzle-orm/pg-core";

import {
  BaseSchemaAdoptionTimeoutError,
  CompilerInvariantError,
  ConfigurationError,
  SchemaFenceTimeoutError,
  StaleVersionError,
  TransactionCallRefusedError,
  TransactionConflictError,
  TransactionDoomedError,
  UnsupportedBackendCapabilityError,
} from "../../errors";
import {
  adjacencyIndexAdoptionDdl,
  generateGraphIdOrderIndexDDL,
  graphIdOrderIndexTables,
  sinceIndexAdoptionDdl,
} from "../../indexes/system";
import { sqlValueList } from "../../query/compiler/predicate-utils";
import type { ResolvedSqlTableNames } from "../../query/compiler/schema";
import {
  type FulltextStrategy,
  tsvectorStrategy,
} from "../../query/dialect/fulltext-strategy";
import {
  assertPgvectorEfSearch,
  isPgvectorStrategy,
  pgvectorStrategy,
} from "../../query/dialect/vector/pgvector-strategy";
import {
  assertVectorSearchLimit,
  resolveEfSearchOverride,
  vectorSearchFrontierTuning,
  type VectorSlot,
  type VectorStrategy,
} from "../../query/dialect/vector-strategy";
import {
  isSqlFragment,
  sql as portableSql,
  type SqlFragment,
} from "../../query/sql-fragment";
import {
  annIndexScanTypes,
  asCompiledControlRowsSql,
  asCompiledControlStatementSql,
  asCompiledRowsSql,
  type CompiledRowsSql,
  type CompiledStatementSql,
} from "../../query/sql-intent";
import {
  closeEngineSavepointRecovery,
  type EngineSavepointRecovery,
  markCommitOutcomeManaged,
  openEngineSavepointRecovery,
  openTypeGraphTransaction,
  refuseDoomedCommit,
  resolveNativeTransactionState,
  resolveNativeTransactionStateOfHandle,
  transactionBodyOf,
} from "../../store/native-transaction-state";
import {
  admitBindingStatement,
  admitRootSchemaWriteAdoption,
  rootStatementRefusal,
  runRootSavepointUnit,
} from "../../store/root-savepoint-units";
import { resolveStampedValidityLowerBound } from "../../utils/date";
import { requireDefined } from "../../utils/presence";
import { settleAll } from "../../utils/settle-all";
import {
  isInsufficientResourcesError,
  isMissingTableError,
  isPostgresConcurrentDdlRaceError,
  isPostgresLockTimeout,
  isSerializationFailure,
  markRetryableConflictError,
} from "../../utils/sql-errors";
import {
  IDENTITY_ADVISORY_LOCK_NAMESPACE,
  RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
} from "../advisory-lock-namespaces";
import {
  recordBundledMemberFunction,
  recordBundledMemberValue,
  registerBundledSavepointControl,
  registerStoreAdopter,
  resolveBundledExecuteStatementForOwner,
} from "../bundled-member-trust";
import {
  type AtomicEdgeConvergenceInput,
  type AtomicEdgeConvergenceResult,
  type AtomicEdgeMutationProgramExecutor,
  type AtomicEdgeResolvedMutationSetInput,
  type AtomicEdgeResolvedMutationSetResult,
  type AtomicNodeReplacementBatchExecutor,
  type AtomicNodeResolvedMutationSetExecutor,
  carryAtomicMutationSessionRegistration,
  registerBundledAtomicMutationPrograms,
} from "../capabilities/atomic-mutation-program";
import {
  type AtomicSqlProgramExecutor,
  createAtomicSqlProgramExecutor,
  registerBundledAtomicSqlProgram,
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
import { scopeAtomicBatchToSession } from "../capabilities/execution";
import { resolveNodeRowLockPlan } from "../capabilities/node-row-lock-plan";
import {
  isOptimisticRetryTier,
  OPTIMISTIC_RETRY_ATTEMPTS,
  runRetriedUnit,
} from "../capabilities/retried-unit";
import { markSchemaFencedInsertEligibleUnderFence } from "../capabilities/schema-fenced-insert";
import { resolveStatementForms } from "../capabilities/statement-forms";
import {
  fenceRowKey,
  isFirstPartyFactory,
  markFirstPartyFactory,
  registerFirstPartyProfile,
  requireFenceLockTables,
  requireWriteFence,
  resolveWriteFencePlan,
  type WriteFencePlan,
  type WriteFenceTarget,
} from "../capabilities/write-fence";
import {
  FENCE_ISOLATION_COLUMN,
  observesEveryEarlierFenceHolder,
  readGraphWriteFenceAcquisition,
} from "../command-contract";
import {
  deriveBackend,
  deriveTransactionSessionBackend,
} from "../derive-backend";
import { FIND_EDGES_ENDPOINT_FIXED_PARAM_COUNT } from "../edge-endpoint-sets";
import {
  buildBackendMembers,
  createLazyBackendFactory,
  memoizeForContext,
  readRawLazyMember,
} from "../lazy-backend";
import { buildLiveNodeCandidates } from "../live-node-candidates";
import {
  assertNativeAdoptionLive,
  type NativeHandle,
  recordEngineSavepoint,
  recordNativeTransactionHandle,
  registerBundledTransactionBackend,
  registerNativeAdoptionClassifier,
  withWitnessedTransaction,
} from "../native-transaction-handle";
import {
  deferNativeHandle,
  defersNativeHandle,
  guardNativeTransactionSavepoint,
  nativeHandleForCallback,
  releaseNativeTransaction,
  sendsOwnSchemaDdl,
} from "../native-transaction-release";
import {
  registerRawSqlReleasingView,
  resolveRawSqlReleasingView,
} from "../raw-sql-release-view";
import {
  RECORDED_ANCHOR_RETENTION_COLUMN,
  RECORDED_ERASURE_FLOOR_COLUMN,
  recordedAnchorAdoptionTimeoutBudget,
} from "../recorded-storage";
import { REVISION_JOURNAL_ENTITY } from "../revision-journal";
import {
  createEdgeRowMapper,
  createNodeRowMapper,
  createSchemaVersionRowMapper,
  createUniqueRowMapper,
  nowIso,
  POSTGRES_ROW_MAPPER_CONFIG,
} from "../row-mappers";
import {
  type AdmittedFenceSavepointRunner,
  markClearTableDrainConflictError,
  registerOwnedSchemaWriteOpener,
  registerSchemaClearFence,
  type SchemaClearFence,
  type SchemaClearFenceMode,
  type SchemaClearFenceParams,
  type SchemaClearFenceSession,
  type TableDrainParams,
  type TableDrainRunner,
} from "../schema-clear-fence";
import {
  type ConnectionQueue,
  connectionQueue,
  runConnectionFrame,
  runWithSerializedQueue,
} from "../serialized-execution-queue";
import {
  registerDriverSavepointScope,
  registerSavepointGuard,
  runSessionSavepoint,
  type SavepointGuard,
  SavepointRecoveryFailure,
} from "../session-savepoint";
import {
  clearGateSavepointCleanup,
  markGateSavepointCleanup,
  settleMember,
} from "../transaction-gate";
import {
  recordTypeGraphOwnedTransaction,
  withTransactionLocalSettings,
} from "../transaction-local-settings";
import {
  captureSerializedResourceDeclaration,
  resolveConnectionIdentity,
  resolveDeclaredBackendResource,
  type SerializedResourceDeclaration,
} from "../transaction-resource";
import {
  type AdapterBackend,
  type AdoptedSchemaWriteTransaction,
  type BackendCapabilities,
  type BackendCatalogProbes,
  type BundledBackendCapabilityOverrides,
  type CatalogColumn,
  type ClaimIndexMaterializationParams,
  DATABASE_EXTENSION_NAMES,
  type DatabaseExtensionName,
  type EngineRecordedTimeMembers,
  type GraphBackend,
  type GraphWriteFenceAcquisition,
  type HeterogeneousNodeUpsertParams,
  type HybridSearchParams,
  type HybridSearchRow,
  type IndexState,
  INTERNAL_TEMPORARY_WRITES,
  type InternalSchemaWriteTransactionOptions,
  type InternalTransactionOptions,
  type LineageMembers,
  type LockSchemaVersionForWriteParams,
  type NormalizedColumnKind,
  normalizeGraphAnalyticsCapabilities,
  POSTGRES_CAPABILITIES,
  POSTGRES_MAX_BIND_PARAMETERS,
  type RecordKindRemovalParams,
  type ReleaseIndexMaterializationClaimParams,
  type SchemaProvisioning,
  type SchemaWriteTransactionBackend,
  type TableState,
  type TransactionBackend,
  type TransactionOptions,
  type TrustedImportOptions,
  type TrustedImportSession,
  type VectorSearchParams,
} from "../types";
import { assertBaseSchemaVersionCurrent } from "./base-schema";
import {
  applyFulltextGate,
  bindContributionReadSession,
  buildContributionInsertValues,
  buildContributionOnConflictSet,
  type ContributionMaterializer,
  ensureAdoptedVectorSlots,
  type FulltextGate,
  POSTGRES_CONTRIBUTION_MAT_TIMESTAMPS,
} from "./contribution-materializations";
import {
  edgeMatchIdentityPairCheckName,
  edgeMatchIdentityUniqueIndexName,
  generatePgCreateIndexSQL,
  generatePgCreateTableSQL,
  generatePostgresDDL,
  generatePostgresEdgeMatchIdentityUpgradeDDL,
  postgresContributions,
  postgresIdentifierRegclassName,
  postgresRecordedClockColumnAdoptionDDL,
  type RecordedClockAddedColumn,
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
import {
  createVectorMembers,
  type VectorMembers,
} from "./engine/members/vector-members";
import {
  buildCommonOperationOptions,
  createCoreFamilyGroups,
  createEngineInlineMembers,
  type EngineInlineMembers,
} from "./engine/operation-layer";
import {
  type EngineAssemblyContext,
  type EngineLateMembers,
  type EngineOperationsContext,
  resolveSchemaProvisioning,
} from "./engine/profile";
import { bindRecordedWriteFactory } from "./engine/recorded-write-factory";
import { holdBindingMembers } from "./engine/root-call-admission";
import {
  adoptedHandleDispatch,
  type AnyPgDatabase,
  type AnyPgTransaction,
  bindTransactionSession,
  compileQueryWithDialect,
  createPostgresExecutionAdapter,
  createPostgresTransactionSession,
  createSerialExecutionAdapter,
  createSessionAtomicBatchAdapter,
  type ExecutableSql,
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
  type PostgresHandleDispatch,
  queueHandleDispatch,
  runMarkedPostgresTransaction,
  toDrizzleSql,
} from "./execution";
import {
  postgresInstantiateGraphTemplateStatement,
  postgresInstantiateGraphTemplateStatements,
} from "./graph-template-sql";
import {
  buildMaterializationInsertValues,
  buildMaterializationOnConflictSet,
  POSTGRES_INDEX_MAT_TIMESTAMPS,
} from "./index-materializations";
import {
  buildKindRemovalInsertValues,
  buildKindRemovalOnConflictSet,
  POSTGRES_KIND_REMOVAL_TIMESTAMPS,
} from "./kind-removals";
import {
  assertActiveSchemaVersion,
  assertAdoptedDialect,
  createCommonOperationFamilies,
  type InternalOperationBackend,
} from "./operation-backend-core";
import type { StatementCompiler } from "./operations/bound-statement";
import { mapHybridSearchRow } from "./operations/hybrid";
import { nodeProjectionRequirements } from "./operations/node-projections";
import {
  createCachedTableExistence,
  createPostgresOperationStrategy,
  NODE_ROW_LOCK_CLAUSES,
  tableExistsFromRow,
} from "./operations/strategy";
import {
  allocationSchemaOfTables,
  allocationSearchPath,
  backendRelationSchema,
  markAllocationSchemaBackend,
  relationInBackendSchema,
} from "./postgres-allocation-schema";
import {
  advisoryLockSingleExpression,
  postgresDdlLockStatement,
  postgresFenceSql,
  type PostgresTableDrainMode,
  postgresTableDrainSql,
  tryAdvisoryLockExpression,
  tryAdvisoryLockSingleExpression,
} from "./postgres-fence-sql";
import { createPostgresRecordedWrites } from "./postgres-recorded-write";
import { revisionChangeTriggerName } from "./revision-change-trigger-name";
import {
  createPostgresTables as buildPostgresTables,
  type PostgresTableNames,
  type PostgresTables,
  tables as defaultTables,
} from "./schema/postgres";
import { analyzedTables } from "./statistics-relations";
import {
  analyzeImportedTables,
  assertTrustedImportDatabaseEmpty,
  createPostgresTrustedImportSession,
  lockPostgresTrustedImportTables,
  restoreSecondaryIndexes,
  suspendPostgresSecondaryIndexes,
} from "./trusted-import";
import {
  EMBEDDING_UPSERT_PARAM_COUNT,
  mapVectorWriteError,
  vectorSlotFromParams,
} from "./vector-runtime";

// ============================================================
// Types
// ============================================================

/**
 * Options for creating a PostgreSQL backend.
 */
export type PostgresBackendOptions = Readonly<{
  /** Opt in to transactional DDL in a caller-owned schema transaction. */
  schemaProvisioning?: SchemaProvisioning;
  /**
   * Custom table definitions. Use createPostgresTables() to customize table names.
   * Defaults to standard TypeGraph table names.
   */
  tables?: PostgresTables;
  /**
   * Fulltext strategy override. Defaults to `tsvectorStrategy`
   * (Postgres built-in `tsvector` + GIN). Pass a custom strategy here to
   * swap the entire fulltext stack — DDL, MATCH condition, rank
   * expression, and snippet generation — for alternate Postgres
   * backends like ParadeDB (`pg_search`), pg_trgm similarity, or
   * pgroonga without forking TypeGraph.
   *
   * Pass `false` to disable fulltext support entirely. The backend then
   * advertises no `capabilities.fulltext` and omits the fulltext CRUD/
   * search methods, mirroring `vector: false`. A fulltext predicate, a
   * `searchable()` field, `store.search.fulltext`, and hybrid search all
   * refuse with a typed error instead of running SQL against a table
   * this backend never creates.
   */
  fulltext?: FulltextStrategy | false;
  /**
   * Vector strategy override. Defaults to `pgvectorStrategy` (pgvector's
   * `vector(N)` columns + HNSW/IVFFlat). The strategy owns per-`(kind,
   * field)` typed storage — DDL, upsert, delete, similarity search, and
   * ANN index lifecycle — and advertises `strategy.capabilities` as
   * `capabilities.vector`. Pass a custom strategy to swap the entire
   * vector stack for an alternate Postgres extension without forking
   * TypeGraph. For multiple TypeGraph allocations sharing a database,
   * `createPgvectorStrategy(allocationId)` gives each allocation its own
   * physical table and index namespace.
   *
   * Pass `false` to disable vector support entirely. The backend then
   * advertises no `capabilities.vector` and omits the embedding/search
   * methods, mirroring a SQLite connection without sqlite-vec. Required
   * for an in-process Postgres (e.g. PGlite) built without the pgvector
   * extension: the default `pgvectorStrategy` assumes `vector(N)` exists,
   * so any embedding write or `CREATE EXTENSION vector` would otherwise
   * hard-fail at runtime.
   */
  vector?: VectorStrategy | false;
  /**
   * Override specific backend capabilities. Useful when the underlying
   * driver doesn't support a feature TypeGraph would otherwise assume —
   * for example, an HTTP-only Postgres driver that can't hold a session
   * across statements would need
   * `{ execution: { interactiveTransactions: false } }` so TypeGraph refuses
   * paths that require an interactive transaction. Root atomic-batch support
   * is transport-derived and cannot be overridden here.
   *
   * `drizzle-orm/neon-http` is auto-detected and has interactive transactions
   * disabled without an explicit override; this option exists for
   * other HTTP-style drivers and for tests that need to simulate a
   * capability gap.
   */
  capabilities?: BundledBackendCapabilityOverrides;
  /**
   * Use server-side prepared statements (named statements cached per
   * pg connection) on the node-postgres / neon-serverless fast path.
   * Defaults to `true`. Set to `false` when pooling through pgbouncer
   * in transaction-pool mode — pgbouncer routes successive statements
   * over different backend connections, and a `name` registered on one
   * is invisible on the next.
   *
   * No effect on `drizzle-orm/postgres-js` (handles preparation
   * internally) or `drizzle-orm/neon-http` (no fast path).
   */
  prepareStatements?: boolean;
  /**
   * Cap on the number of distinct SQL strings retained in TypeGraph's
   * in-process SQL-to-statement-name lookup. Defaults to 256. Eviction never
   * reuses a name, so this does not deallocate or bound prepared statements
   * retained on live PostgreSQL connections. Set `prepareStatements: false`
   * for high-cardinality SQL text when server-side statement retention is not
   * acceptable. Ignored when `prepareStatements` is `false`.
   */
  preparedStatementCacheMax?: number;
  /**
   * Declare the connection this backend serializes every statement onto, when
   * TypeGraph's driver predicates cannot see it (Bun `SQL` at `{ max: 1 }`,
   * `pg-proxy`, a postgres-js client capped through a non-numeric string the
   * driver does not coerce) — or declare that it serializes on nothing, when
   * detection is wrong for your topology.
   *
   * Defaults to `{ mode: "detect" }`. See
   * {@link SerializedResourceDeclaration} for what each mode means and for the
   * one refusal it cannot lift (`same-sqlite-backend`, which is SQLite-only and
   * therefore never reached from here).
   */
  serializedResource?: SerializedResourceDeclaration;
}>;

const NODE_INSERT_PARAM_COUNT = 9;
const SCHEMA_FENCE_PARAM_COUNT = 2;
// Durable edge rows bind match-identity name and key in addition to the
// ordinary edge shape. Budget for the widest supported row so native batches
// never cross the driver's parameter ceiling.
const EDGE_INSERT_PARAM_COUNT = 14;
const GET_NODES_FIXED_PARAM_COUNT = 2;
const GET_EDGES_FIXED_PARAM_COUNT = 1;
const FULLTEXT_UPSERT_PARAM_COUNT = 6;
const FULLTEXT_DELETE_FIXED_PARAM_COUNT = 2;
const CHECK_UNIQUE_BATCH_FIXED_PARAM_COUNT = 3;
const UNIQUE_DELETE_FIXED_PARAM_COUNT = 2;
const UNIQUE_INSERT_PARAM_COUNT = 6;

type PostgresBatchChunkSizes = Readonly<{
  checkUniqueBatchChunkSize: number;
  edgeInsertBatchSize: number;
  edgeSchemaFencedInsertBatchSize: number;
  embeddingUpsertBatchSize: number;
  findEdgesEndpointChunkSize: number;
  fulltextDeleteChunkSize: number;
  fulltextUpsertBatchSize: number;
  getEdgesChunkSize: number;
  getNodesChunkSize: number;
  nodeInsertBatchSize: number;
  nodeSchemaFencedInsertBatchSize: number;
  uniqueDeleteChunkSize: number;
  uniqueInsertBatchSize: number;
}>;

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

const REVISION_CHANGE_FUNCTION = "typegraph_record_revision_change";

function postgresRevisionChangeTargets(names: RevisionJournalTableNames) {
  return [
    { entity: REVISION_JOURNAL_ENTITY.node, table: names.nodes },
    { entity: REVISION_JOURNAL_ENTITY.edge, table: names.edges },
    {
      entity: REVISION_JOURNAL_ENTITY.identity,
      table: names.identityAssertions,
    },
  ] as const;
}

function postgresRevisionChangeTriggers(
  names: RevisionJournalTableNames,
): readonly string[] {
  const functionDdl = `CREATE FUNCTION ${quoteRevisionJournalIdentifier(REVISION_CHANGE_FUNCTION)}()
RETURNS trigger LANGUAGE plpgsql AS $tg$
DECLARE changed_graph text; changed_kind text; changed_id text; next_revision bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    changed_graph := OLD.graph_id;
    changed_kind := COALESCE(to_jsonb(OLD)->>'kind', '');
    changed_id := COALESCE(to_jsonb(OLD)->>'id', '');
  ELSE
    changed_graph := NEW.graph_id;
    changed_kind := COALESCE(to_jsonb(NEW)->>'kind', '');
    changed_id := COALESCE(to_jsonb(NEW)->>'id', '');
  END IF;
  IF TG_ARGV[2] = 'identity' THEN
    changed_kind := '';
    changed_id := '';
  END IF;
  IF to_regclass(format('%I', TG_ARGV[1])) IS NULL THEN
    next_revision := 1;
  ELSE
    EXECUTE format('SELECT COALESCE((SELECT revision FROM %I WHERE graph_id = $1), 0) + 1', TG_ARGV[1])
      INTO next_revision USING changed_graph;
  END IF;
  EXECUTE format('INSERT INTO %I (entry_id, graph_id, revision, complete, entity, kind, id) VALUES (md5(random()::text || clock_timestamp()::text || txid_current()::text || $1), $1, $2, $3, $4, $5, $6)', TG_ARGV[0])
    USING changed_graph, next_revision, TG_ARGV[2] <> 'identity', TG_ARGV[2], changed_kind, changed_id;
  RETURN NULL;
END; $tg$`;
  const installFunctionDdl = `DO $install$ BEGIN
  ${postgresDdlLockStatement(REVISION_CHANGE_FUNCTION)}
  IF to_regprocedure('${REVISION_CHANGE_FUNCTION}()') IS NULL THEN
    EXECUTE $definition$ ${functionDdl} $definition$;
  END IF;
END; $install$`;
  const triggerDdl = postgresRevisionChangeTargets(names).map(
    ({ entity, table }) => {
      const triggerName = revisionChangeTriggerName(entity, table);
      const relation = postgresIdentifierRegclassName(table).replaceAll(
        "'",
        "''",
      );
      const trigger = triggerName.replaceAll("'", "''");
      const journal = names.revisionChanges.replaceAll("'", "''");
      const clock = names.recordedClock.replaceAll("'", "''");
      return `DO $tg$ BEGIN ${postgresDdlLockStatement(REVISION_CHANGE_FUNCTION)} IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '${trigger}' AND tgrelid = '${relation}'::regclass) THEN CREATE TRIGGER ${quoteRevisionJournalIdentifier(triggerName)} AFTER INSERT OR UPDATE OR DELETE ON ${quoteRevisionJournalIdentifier(table)} FOR EACH ROW EXECUTE FUNCTION ${quoteRevisionJournalIdentifier(REVISION_CHANGE_FUNCTION)}('${journal}', '${clock}', '${entity}'); END IF; END; $tg$`;
    },
  );
  return [installFunctionDdl, ...triggerDdl];
}

function computePostgresBatchChunkSizes(
  maxBindParameters: number,
): PostgresBatchChunkSizes {
  return {
    checkUniqueBatchChunkSize: Math.max(
      1,
      maxBindParameters - CHECK_UNIQUE_BATCH_FIXED_PARAM_COUNT,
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
    embeddingUpsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / EMBEDDING_UPSERT_PARAM_COUNT),
    ),
    findEdgesEndpointChunkSize: Math.max(
      1,
      maxBindParameters - FIND_EDGES_ENDPOINT_FIXED_PARAM_COUNT,
    ),
    fulltextDeleteChunkSize: Math.max(
      1,
      maxBindParameters - FULLTEXT_DELETE_FIXED_PARAM_COUNT,
    ),
    fulltextUpsertBatchSize: Math.max(
      1,
      Math.floor(maxBindParameters / FULLTEXT_UPSERT_PARAM_COUNT),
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

/**
 * THE one-shot retry every idempotent catalog write in this backend shares.
 *
 * PostgreSQL's IF NOT EXISTS check cannot see another session's uncommitted
 * catalog row. The loser waits for the winner and is then handed the winner's
 * conflict instead of a harmless notice; retrying after that wait observes the
 * committed object. Which failures mean that is
 * {@link isPostgresConcurrentDdlRaceError}'s single decision — anything else
 * (and anything the retry cannot clear) stays loud.
 *
 * Takes a thunk rather than a statement because one caller — the extension
 * install — runs its statement inside its own transaction, and the retry
 * decision must be the same one whether the unit of work is one statement or a
 * locked pair.
 */
async function withConcurrentCreateRetry<T>(
  run: () => Promise<T>,
  generatedDdl?: string,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isPostgresConcurrentDdlRaceError(error, generatedDdl)) throw error;
    return await run();
  }
}

/**
 * The advisory-lock key an extension install serializes on.
 *
 * Per extension rather than one global key: the fence exists to stop two
 * installers of the SAME catalog row from colliding, and a shared key would
 * additionally queue `vector` behind `pg_trgm` at boot for no benefit. The
 * names it interpolates are allowlisted before they reach here.
 */
function extensionDdlLockKey(extension: DatabaseExtensionName): string {
  return `typegraph:extension-ddl:${extension}`;
}

const NOOP_SCHEMA_CLEAR_FENCE_SESSION: SchemaClearFenceSession = {
  acquireGraphWriteLock: () => Promise.resolve(undefined),
  acquireIdentityLock: () => Promise.resolve(),
  drainWriters: () => Promise.resolve(),
};

const ROW_FENCE_UPGRADE_UNSUPPORTED_SUGGESTION =
  'A derived writeFence: { mechanism: "row", conflict: "wait" } profile does not guarantee PostgreSQL FOR UPDATE NOWAIT or lock_timeout primitives required to safely upgrade an in-progress wait-mode transaction without deadlocking. Run tx.clear() as the first operation in a TypeGraph-owned transaction, use store.clear(), or declare conflict: "commit-time" for an optimistic engine.';

const CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED_SUGGESTION =
  'A derived wait-mode PostgreSQL profile with drain: "table-lock" does not guarantee nonblocking table locks (NOWAIT) required to drain concurrent writers across multiple content tables without deadlocking. Use the bundled PostgreSQL backend, declare drain: "quiescent" when concurrent writers are excluded out of band, or declare writeFence: { mechanism: "row", conflict: "commit-time" } for an optimistic engine.';

/**
 * The keyed-exclusion namespace both halves of the schema fence acquire
 * under `mechanism: "row"` — `acquireSchemaWriteFence` (the commit side) and
 * `lockActiveSchemaVersion` (the write side) — so a concurrent commit and a
 * concurrent write contend on the SAME fence row. That serializes them on a
 * waiting engine (`conflict: "wait"`) and gives the loser a commit-time
 * conflict on an optimistic one (`conflict: "commit-time"`), matching what
 * the `FOR UPDATE`/`FOR SHARE` pair already does under `mechanism: "lock"`.
 * The fused managed-entity insert stays advisory-only under `row` (its own
 * `schemaFenceInsertLockClause` above never reads this namespace) — only
 * these two standalone statements take the fence row.
 */
const SCHEMA_COMMIT_FENCE_NAMESPACE = "typegraph:schema-commit";

/** The transaction TypeGraph opens for a schema write under the advisory fence. */
const SCHEMA_WRITE_ADVISORY_FENCE_TRANSACTION = {
  isolationLevel: "read committed",
} as const satisfies PgTransactionConfig;

/**
 * Refuses a schema write, under the advisory schema fence, whose session
 * cannot observe every managed writer that held the fence before it. Those
 * writers lock the active schema row `FOR SHARE` and change nothing, so only
 * an isolation that takes a fresh snapshot per statement sees what they
 * committed while the schema writer waited — the rows a tightening preflight
 * or an emptiness probe must check. `acquisition` is what the fence statement
 * itself read on the session.
 *
 * @throws ConfigurationError `SCHEMA_WRITE_REQUIRES_READ_COMMITTED`
 */
function assertSchemaWriteObservesEarlierWriters(
  graphId: string,
  acquisition: GraphWriteFenceAcquisition,
): void {
  if (observesEveryEarlierFenceHolder(acquisition)) return;
  throw new ConfigurationError(
    "A PostgreSQL schema write requires read_committed isolation on the session that holds the schema fence.",
    {
      code: "SCHEMA_WRITE_REQUIRES_READ_COMMITTED",
      graphId,
      isolation: acquisition.isolation,
    },
    {
      suggestion:
        "Run the schema write in a read_committed transaction. A snapshot isolation keeps a snapshot older than the writers the schema fence waited for, so its data checks would miss their rows.",
    },
  );
}

/** PostgreSQL renders lock_timeout with a duration suffix, except zero. */
function postgresLockTimeoutMilliseconds(value: string): number | undefined {
  if (value === "0") return 0;
  const match = /^(\d+(?:\.\d+)?)(ms|s|min|h|d)$/.exec(value);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? "";
  switch (unit) {
    case "ms": {
      return amount;
    }
    case "s": {
      return amount * 1000;
    }
    case "min": {
      return amount * 60_000;
    }
    case "h": {
      return amount * 3_600_000;
    }
    case "d": {
      return amount * 86_400_000;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Normalizes one PostgreSQL declared column type to the family
 * `catalog.columnTypes` reports. PostgreSQL's own type system already
 * distinguishes these exactly, unlike SQLite's affinity rules, so this is
 * an exact match rather than a substring test.
 */
function normalizePostgresColumnKind(
  declaredType: string,
): NormalizedColumnKind {
  if (declaredType === "bigint") return "integer";
  if (declaredType === "timestamp with time zone") {
    return "timestamp-with-time-zone";
  }
  return "other";
}

/** DDL PostgreSQL refuses inside a transaction block: `CREATE`/`DROP INDEX CONCURRENTLY`. */
function isTransactionRefusedDdl(ddl: string): boolean {
  return /\bCONCURRENTLY\b/iu.test(ddl);
}

/** Runs ONE DDL statement through `adapter` with no concurrency handling — see `EngineProvisioning.executeDdl`. */
async function executeRawDdl(
  ddl: string,
  adapter: PostgresExecutionAdapter,
): Promise<void> {
  await adapter.execute(portableSql.raw(ddl));
}

/**
 * The statements issued on `tx`, a transaction handle an engine transaction
 * or savepoint runs on (design §C): each a dispatch of its native
 * transaction, resolved from the handle when each statement is issued, as a
 * Store session over the same handle resolves it.
 */
function transactionHandleDispatch(tx: AnyPgDatabase): PostgresHandleDispatch {
  return adoptedHandleDispatch(postgresNativeHandle(tx, undefined));
}

/** A driver adapter over the transaction handle `tx`, admitting on its execution. */
function createTransactionHandleAdapter(
  tx: AnyPgDatabase,
  options: PostgresExecutionAdapterOptions | undefined,
): PostgresDispatchAdapter {
  return createPostgresExecutionAdapter(tx, {
    ...options,
    scope: {
      kind: "caller-transaction",
      handle: postgresNativeHandle(tx, undefined),
    },
  });
}

/**
 * The one decision that a caller-owned session may run an allocation's DDL:
 * its current schema is the allocation's. The caller owns that session's
 * search path, so it is checked, never rewritten.
 */
async function assertCallerSessionInAllocationSchema(
  adapter: PostgresExecutionAdapter,
  allocationSchema: string,
  operation: string,
): Promise<void> {
  const [session] = await adapter.execute<{ schema: string | null }>(
    sql`SELECT current_schema() AS schema`,
  );
  if (session?.schema === allocationSchema) return;
  throw new ConfigurationError(
    `${operation} over a working-copy allocation must run on a session whose current schema is "${allocationSchema}".`,
    {
      code: "ALLOCATION_SCHEMA_SESSION_MISMATCH",
      allocationSchema,
      sessionSchema: session?.schema,
    },
  );
}

/**
 * Leads the search path of `transaction`, one this backend opened, with the
 * allocation schema for the rest of that transaction, whose end ends it.
 */
async function pinAllocationSearchPath(
  transaction: AnyPgTransaction,
  schema: string,
  adapterOptions: PostgresExecutionAdapterOptions | undefined,
): Promise<void> {
  const pinned = createTransactionHandleAdapter(transaction, adapterOptions);
  await withTransactionLocalSettings(
    { execute: (query) => pinned.execute(query) },
    "transaction",
    (settings) => settings.set(allocationSearchPath(schema)),
  );
}

/**
 * Builds this dialect's `catalog` probes bound to one execution session —
 * the profile's own connection for the root backend, or a transaction's
 * pinned client for a transaction-scoped backend, via `db` and
 * `executionAdapter` supplied by the caller. Bound this way rather than
 * closed over the profile's own connection, so a probe issued through a
 * transaction-scoped backend's `catalog` runs on that transaction's own
 * session — reading its own uncommitted state, not the outer connection's.
 *
 * `transactionScoped` governs `dropInvalidIndex` only: PostgreSQL refuses
 * `DROP INDEX CONCURRENTLY` inside a transaction block (every other probe
 * here is a plain read, unaffected), so a transaction-scoped bag refuses
 * that one member instead of issuing DDL its own session cannot run.
 */
function createPostgresCatalogProbes(
  db: AnyPgDatabase,
  executionAdapter: PostgresExecutionAdapter,
  operationStrategy: ReturnType<typeof createPostgresOperationStrategy>,
  transactionScoped: boolean,
  allocationSchema: string | undefined,
): BackendCatalogProbes {
  async function indexStates(
    names: readonly string[],
  ): Promise<readonly IndexState[]> {
    if (names.length === 0) return [];
    // Scoped to `search_path`, matching the unqualified CREATE/DROP INDEX
    // DDL a caller issues against these names, unless the backend is bound to
    // an allocation: then to the allocation's schema.
    const rows = await executionAdapter.execute<{
      name: string;
      valid: boolean;
    }>(
      portableSql`
          SELECT c.relname AS name, i.indisvalid AS valid
          FROM pg_class c
          JOIN pg_index i ON i.indexrelid = c.oid
          WHERE c.relname IN (${sqlValueList(names)})
            AND ${relationInBackendSchema(allocationSchema)}
        `,
    );
    const byName = new Map(rows.map((row) => [row.name, row.valid] as const));
    return names.map((name) => {
      const valid = byName.get(name);
      return { name, exists: valid !== undefined, invalid: valid === false };
    });
  }

  const probes: BackendCatalogProbes = Object.freeze({
    async tableExists(tableName: string): Promise<boolean> {
      const rows = await executionAdapter.execute<Record<string, unknown>>(
        operationStrategy.buildTableExists(tableName),
      );
      return tableExistsFromRow(rows[0]);
    },
    async tablesExist(
      names: readonly string[],
    ): Promise<readonly TableState[]> {
      if (names.length === 0) return [];
      const rows = await executionAdapter.execute<{ name: string }>(
        portableSql`
          SELECT c.relname AS name
          FROM pg_class c
          WHERE c.relname IN (${sqlValueList(names)})
            AND c.relkind IN ('r', 'p')
            AND ${relationInBackendSchema(allocationSchema)}
        `,
      );
      const existing = new Set(rows.map((row) => row.name));
      return names.map((name) => ({ name, exists: existing.has(name) }));
    },
    indexStates,
    async dropInvalidIndex(name: string): Promise<void> {
      if (transactionScoped) {
        throw new ConfigurationError(
          "dropInvalidIndex requires a root PostgreSQL backend: PostgreSQL refuses DROP INDEX CONCURRENTLY inside a transaction block, so a transaction()-scoped catalog cannot issue it.",
          {
            code: "CATALOG_DROP_INVALID_INDEX_REQUIRES_ROOT_BACKEND",
            operation: "dropInvalidIndex",
          },
          {
            suggestion:
              "Call dropInvalidIndex through the root backend (the object createPostgresBackend returned), not a transaction() handle.",
          },
        );
      }
      // A no-op for a valid or absent index on every engine: only an
      // interrupted `CREATE INDEX CONCURRENTLY` leftover is ever dropped.
      const [state] = await indexStates([name]);
      if (!state?.invalid) return;
      const quoted = `"${name.replaceAll('"', '""')}"`;
      await runWithSerializedQueue(rootQueues.get(db)?.queue, () =>
        executeOutsideTransaction(
          db,
          sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quoted};`),
        ),
      );
    },
    async columnTypes(table: string): Promise<readonly CatalogColumn[]> {
      const rows = await executionAdapter.execute<{
        name: unknown;
        type: unknown;
      }>(
        portableSql`
          SELECT column_name AS name, data_type AS type
          FROM information_schema.columns
          WHERE table_schema = ${backendRelationSchema(allocationSchema)}
            AND table_name = ${table}
        `,
      );
      return rows.flatMap((row) => {
        if (typeof row.name !== "string" || typeof row.type !== "string") {
          return [];
        }
        const declaredType = row.type.trim().toLowerCase();
        return [
          {
            name: row.name,
            kind: normalizePostgresColumnKind(declaredType),
            declaredType,
          },
        ];
      });
    },
    indexBehavior: Object.freeze({
      concurrentBuilds: true,
      hasInvalidIndexState: true,
      supportsGinFamily: true,
    }),
  });
  recordBundledMemberValue("catalog", probes);
  return probes;
}

type ExecutePostgresStatement = (statement: ExecutableSql) => Promise<void>;

function parallelWorkerResetSql(tableName: string): string {
  return `ALTER TABLE "${tableName.replaceAll('"', '""')}" RESET (parallel_workers);`;
}

function parallelWorkerResetError(
  tableName: string,
  resetError: unknown,
): Error {
  return new Error(
    `PostgreSQL did not restore the durable parallel_workers setting on vector table ${JSON.stringify(tableName)}. Run ${parallelWorkerResetSql(tableName)} before retrying index materialization.`,
    { cause: resetError },
  );
}

function vectorSerialFallbackPreparationError(
  step: "drop-index" | "disable-parallel-workers",
  parallelBuildError: unknown,
  preparationError: unknown,
): AggregateError {
  const action =
    step === "drop-index" ?
      "drop the partial vector index"
    : "disable parallel workers for the serial retry";
  return new AggregateError(
    [preparationError],
    `PostgreSQL could not ${action} after the parallel vector index build exhausted resources.`,
    { cause: parallelBuildError },
  );
}

function reportParallelWorkerResetFailure(
  tableName: string,
  resetError: unknown,
): void {
  try {
    if (typeof console === "undefined" || typeof console.error !== "function") {
      return;
    }
    const reported = (
      console.error as (...data: readonly unknown[]) => unknown
    )(
      `[typegraph] The serial vector index rebuild failed and cleanup also failed. ${parallelWorkerResetError(tableName, resetError).message}`,
      resetError,
    );
    void Promise.resolve(reported).catch(() => {
      // Reporting must not displace the index-build failure.
    });
  } catch {
    // A hostile or replaced logger cannot displace the index-build failure.
  }
}

async function resetVectorParallelWorkers(
  execute: ExecutePostgresStatement,
  tableName: string,
): Promise<void> {
  try {
    await execute(
      portableSql`ALTER TABLE ${portableSql.identifier(tableName)} RESET (parallel_workers)`,
    );
  } catch (resetError) {
    throw parallelWorkerResetError(tableName, resetError);
  }
}

/** @internal */
export async function runVectorIndexBuildWithSerialFallback(
  execute: ExecutePostgresStatement,
  tableName: string,
  indexStatement: ExecutableSql,
  dropStatement?: ExecutableSql,
): Promise<void> {
  // The strategy table is TypeGraph-owned, and parallel_workers is only set
  // temporarily by the fallback below. Reset it before every materialization
  // attempt so cleanup survives backend and process recreation. Keep this
  // outside the resource-failure catch: a cleanup error must never be
  // mistaken for a failed parallel build whose valid index should be dropped.
  await resetVectorParallelWorkers(execute, tableName);
  try {
    await execute(indexStatement);
  } catch (error) {
    if (!isInsufficientResourcesError(error)) throw error;
    if (dropStatement !== undefined) {
      try {
        await execute(dropStatement);
      } catch (dropError) {
        throw vectorSerialFallbackPreparationError(
          "drop-index",
          error,
          dropError,
        );
      }
    }
    await runSerialVectorIndexBuild(execute, tableName, indexStatement, error);
  }
}

/** @internal */
export async function runPostgresVectorIndexBuild(
  vectorStrategy: VectorStrategy,
  execute: ExecutePostgresStatement,
  tableName: string,
  indexStatement: ExecutableSql,
  dropStatement?: ExecutableSql,
): Promise<void> {
  if (!isPgvectorStrategy(vectorStrategy)) {
    await execute(indexStatement);
    return;
  }
  await runVectorIndexBuildWithSerialFallback(
    execute,
    tableName,
    indexStatement,
    dropStatement,
  );
}

/** @internal */
export async function runSerialVectorIndexBuild(
  execute: ExecutePostgresStatement,
  tableName: string,
  indexStatement: ExecutableSql,
  parallelBuildError?: unknown,
): Promise<void> {
  const table = portableSql.identifier(tableName);
  try {
    await execute(portableSql`ALTER TABLE ${table} SET (parallel_workers = 0)`);
  } catch (setError) {
    if (parallelBuildError === undefined) throw setError;
    throw vectorSerialFallbackPreparationError(
      "disable-parallel-workers",
      parallelBuildError,
      setError,
    );
  }

  let buildFailure: Readonly<{ error: unknown }> | undefined;
  try {
    await execute(indexStatement);
  } catch (error) {
    buildFailure = { error };
  }

  try {
    await execute(portableSql`ALTER TABLE ${table} RESET (parallel_workers)`);
  } catch (resetError) {
    if (buildFailure === undefined) {
      throw parallelWorkerResetError(tableName, resetError);
    }
    reportParallelWorkerResetFailure(tableName, resetError);
  }

  if (buildFailure !== undefined) throw buildFailure.error;
}

// ============================================================
// Utilities
// ============================================================

const toNodeRow = createNodeRowMapper(POSTGRES_ROW_MAPPER_CONFIG);
const toEdgeRow = createEdgeRowMapper(POSTGRES_ROW_MAPPER_CONFIG);
const toUniqueRow = createUniqueRowMapper(POSTGRES_ROW_MAPPER_CONFIG);
const toSchemaVersionRow = createSchemaVersionRowMapper(
  POSTGRES_ROW_MAPPER_CONFIG,
);

// ============================================================
// Backend Factory
// ============================================================

/**
 * Whether `handle` is a Drizzle PostgreSQL transaction object: THE
 * classifier every site in this module that asks "is this a transaction"
 * calls — factory routing (`createPostgresBackend`,
 * `buildPostgresEngineProfile`), the adoption boundaries, lazy and
 * schema-write DDL session binding, recorded-anchor retention adoption, the
 * scoped vector-search GUC group, engine savepoint recording and the
 * native-transaction record. Drizzle's brand check, so a transaction of
 * another loaded copy of Drizzle qualifies as it does for `instanceof`'s own
 * copy; a site that asked `instanceof` instead would route such a handle as
 * a root database.
 */
function isPostgresTransactionHandle(
  handle: unknown,
): handle is AnyPgTransaction {
  return is(handle, PgTransaction);
}

/**
 * A PostgreSQL handle as the native-transaction record classifies it
 * (`native-transaction-handle.ts`):
 *
 * - a PGlite transaction object, or a savepoint of one: proof 2, the PGlite
 *   transaction client its session pins;
 * - other transaction objects need proof 3: the engine must witness the
 *   callback for the exact handle. A server driver can retain the physical
 *   connection on the object after its original transaction has ended;
 * - anything else is a connection or pool, on which the engine publishes no
 *   transaction: no proof. It names the connection `resolveConnectionIdentity`
 *   names for the serialized-resource audit (the detected client, else the
 *   declared resource), or the handle itself when neither identifies one.
 */
function postgresNativeHandle(
  db: object,
  serializedResource: SerializedResourceDeclaration | undefined,
): NativeHandle {
  if (!isPostgresTransactionHandle(db)) {
    const identity = resolveConnectionIdentity(
      getSerializedPostgresClient(db as AnyPgDatabase),
      serializedResource,
    );
    return {
      kind: "connection",
      handle: db,
      connection: identity?.connection ?? db,
      detected: identity?.source === "detected",
    };
  }
  const pinned = getPinnedPgliteTransaction(db);
  return pinned === undefined ?
      { kind: "transaction", handle: db }
    : {
        kind: "pinned",
        probe: "client",
        handle: db,
        pinned,
        // PGlite marks its transaction client closed once the transaction
        // has committed or rolled back, and refuses statements from then on.
        isOpen: () =>
          (pinned as Readonly<{ closed?: unknown }>).closed !== true,
      };
}

/** A savepoint shares the transaction's settings. Observe its actual session. */
async function assertPostgresSavepointOptions(
  target: TransactionBackend,
  isolationLevel: TransactionOptions["isolationLevel"],
  accessMode: TransactionOptions["accessMode"],
): Promise<void> {
  const isolation = requireDefined(postgresFenceSql.isolationFactExpression);
  const [observed] = await target.execute<{
    isolation_level: unknown;
    access_mode: unknown;
  }>(
    asCompiledControlRowsSql(portableSql`
      SELECT replace(${isolation()}, ' ', '_') AS isolation_level,
             CASE current_setting('transaction_read_only')
               WHEN 'on' THEN 'read_only'
               WHEN 'off' THEN 'read_write'
             END AS access_mode
    `),
  );
  if (
    (isolationLevel === undefined ||
      observed?.isolation_level === isolationLevel) &&
    (accessMode === undefined || observed?.access_mode === accessMode)
  ) {
    return;
  }
  throw new ConfigurationError(
    "The PostgreSQL savepoint's requested settings do not match the enclosing transaction.",
    {
      code: "NESTED_TRANSACTION_OPTIONS_MISMATCH",
      requested: {
        ...(isolationLevel === undefined ? {} : { isolationLevel }),
        ...(accessMode === undefined ? {} : { accessMode }),
      },
      effective: {
        isolationLevel: observed?.isolation_level,
        accessMode: observed?.access_mode,
      },
    },
    {
      suggestion:
        "Set the requested isolation level and access mode when opening the enclosing transaction.",
    },
  );
}

// A Drizzle database identifies which queue its openers must enter. The
// queue itself is shared by physical resource across every database wrapper.
type RootRegistration = Readonly<{ resource: object; queue: ConnectionQueue }>;
const rootQueues = new WeakMap<object, RootRegistration | undefined>();

function registerRootQueue(
  db: AnyPgDatabase,
  resource: object | undefined,
): ConnectionQueue | undefined {
  if (rootQueues.has(db)) {
    const existing = rootQueues.get(db);
    if (existing?.resource !== resource) {
      throw new ConfigurationError(
        "Wrappers over the same PostgreSQL database must agree on the serialized connection.",
        { reason: "serialized-resource-conflict" },
      );
    }
    return existing?.queue;
  }
  if (resource === undefined) {
    rootQueues.set(db, undefined);
    return undefined;
  }
  const connection = resource;
  const waitForPglite =
    getPgliteClient(db) === connection && "waitReady" in connection ?
      connection.waitReady
    : undefined;
  let pgliteInitialized = false;
  function assertAvailable(): void {
    // A caller may have opened a transaction directly on the driver. Never
    // issue SQL to discover it: even a probe would enter the caller's frame.
    const status: unknown =
      hasFunctionProperty(connection, "getTransactionStatus") ?
        connection.getTransactionStatus()
      : undefined;
    if (
      status === "T" ||
      status === "E" ||
      (hasFunctionProperty(connection, "isInTransaction") &&
        connection.isInTransaction() === true)
    ) {
      throw new ConfigurationError(
        "The PostgreSQL connection is already in a caller-owned transaction.",
        { code: "CONNECTION_TRANSACTION_ACTIVE" },
        {
          suggestion:
            "Finish the caller's transaction or use a supported transaction handle.",
        },
      );
    }
  }
  const queue = connectionQueue(connection, "postgres", () => {
    // PGlite's status probe needs its WASM module. Wait for its one startup
    // promise before probing; subsequent dispatches still read live status.
    if (waitForPglite instanceof Promise) {
      if (!pgliteInitialized) {
        return waitForPglite.then(() => {
          pgliteInitialized = true;
          assertAvailable();
        });
      }
    } else if (
      "ready" in connection &&
      connection.ready === false &&
      "waitReady" in connection &&
      connection.waitReady instanceof Promise
    ) {
      return connection.waitReady.then(assertAvailable);
    }
    assertAvailable();
    return;
  });
  rootQueues.set(db, { resource, queue });
  return queue;
}

/**
 * THE one opener of a transaction this engine runs with Drizzle's own
 * `db.transaction()`. On a database it is a BEGIN of its own. On a
 * transaction handle (a backend built over a caller's transaction, or a
 * savepoint of one) it is a savepoint of that transaction, and runs as a unit
 * of it (`runRootSavepointUnit`, `src/store/root-savepoint-units.ts`):
 * refused, before its SAVEPOINT, while another call's unit is open on `db` or
 * a read is in flight there, and recorded as running in `db`'s native
 * transaction. `tests/root-savepoint-unit-ratchet.test.ts` holds every other
 * Drizzle transaction opener in this package to a named exemption.
 *
 * `openOn` is what a BEGIN is sent through: `db`, or a view of the same
 * database that adds to it.
 */
function openPostgresEngineTransaction<T>(
  db: AnyPgDatabase,
  body: (tx: AnyPgTransaction) => Promise<T>,
  config?: PgTransactionConfig,
  openOn = db,
): Promise<T> {
  const run = (tx: AnyPgTransaction) =>
    getPinnedPgliteTransaction(tx) === undefined ?
      withWitnessedTransaction(tx, () => body(tx))
    : body(tx);
  if (!isPostgresTransactionHandle(db)) {
    return runConnectionFrame(rootQueues.get(db)?.queue, () =>
      openDatabaseTransaction(openOn, run, config),
    );
  }
  // A savepoint takes no transaction config: Drizzle's nested transaction
  // has none to apply. A transaction handle is classified by itself; only a
  // connection's classification reads a serialized-resource declaration.
  const handle = postgresNativeHandle(db, undefined);
  return runRootSavepointUnit(handle, async () => {
    const state = resolveNativeTransactionStateOfHandle(handle);
    const recovery: EngineSavepointRecovery = { failure: undefined };
    const rollbackSignal = new Error(
      "Roll back the failed PostgreSQL savepoint",
    );
    let escaped: Readonly<{ cause: unknown }> | undefined;
    try {
      return await adoptedHandleDispatch(handle).openTransaction(
        async (tx: AnyPgTransaction) => {
          recordEngineSavepoint(tx, handle);
          openEngineSavepointRecovery(state, recovery);
          try {
            const result = await run(tx);
            if (recovery.failure !== undefined) {
              throw new TransactionDoomedError({
                cause: recovery.failure.cause,
              });
            }
            return result;
          } catch (error) {
            if (recovery.failure === undefined) throw error;
            escaped = { cause: error };
            // Drizzle rethrows this signal only after its native rollback succeeds.
            throw rollbackSignal;
          }
        },
      );
    } catch (error) {
      if (escaped === undefined) throw error;
      if (error === rollbackSignal) throw escaped.cause;
      const failure = new SavepointRecoveryFailure(escaped.cause, error);
      settleMember(state, "postgres-savepoint", "effect", undefined, false, {
        status: "unrecoverable",
        error: failure,
      });
      throw failure;
    } finally {
      closeEngineSavepointRecovery(state, recovery);
    }
  });
}

/**
 * ONE statement per table with SKIP_LOCKED, never `ANALYZE a, b, c`:
 * ANALYZE takes a ShareUpdateExclusive lock, the same class CREATE INDEX
 * CONCURRENTLY holds for its whole build — and a CIC in another session
 * waits on every regular transaction's snapshot, ANALYZE's included. An
 * ANALYZE that queues on a CIC's table lock while that CIC waits on the
 * ANALYZE's snapshot is a two-node deadlock (observed when two
 * materializeIndexes callers race). SKIP_LOCKED makes ANALYZE skip a
 * locked table instead of queuing, so it can never join a wait cycle;
 * a skipped table is covered by the next refresh or autovacuum.
 */
function analyzeStatement(tableName: string): SqlFragment {
  return portableSql`ANALYZE (SKIP_LOCKED) ${portableSql.identifier(tableName)}`;
}

/**
 * Creates a TypeGraph backend for PostgreSQL databases.
 *
 * Works with any Drizzle PostgreSQL instance regardless of the underlying driver.
 *
 * @param db - A Drizzle PostgreSQL database instance
 * @param options - Backend configuration
 * @returns A GraphBackend implementation
 */
export function createPostgresBackend(
  db: AnyPgDatabase,
  options: PostgresBackendOptions = {},
): AdapterBackend<AnyPgTransaction> {
  if (isPostgresTransactionHandle(db)) {
    return createPostgresTransactionBackend(db, options);
  }
  return markAllocationBound(
    registerNativeAdoptionClassifier(
      createSqlBackend(buildPostgresEngineProfile(db, options)),
      (native) => postgresNativeHandle(native, undefined),
    ),
    options,
  );
}

/**
 * Creates a full PostgreSQL backend on a live transaction. Server drivers
 * require a handle from a TypeGraph transactionWithNative callback or tx.sql.
 * PGlite can also attest a live external transaction through its pinned client.
 * Every TypeGraph statement is queued on the transaction's pinned connection,
 * including statements started concurrently by one Store operation. The caller
 * must await its work before the transaction callback returns.
 *
 * Use this when TypeGraph has its own tables in a host application's
 * transaction. Pass custom `tables` when those tables use a prefix.
 */
export function createPostgresTransactionBackend(
  tx: AnyPgTransaction,
  options: PostgresBackendOptions = {},
): AdapterBackend<AnyPgTransaction> {
  assertAdoptedDialect(tx, isPostgresTransactionHandle, "postgres");
  assertNativeAdoptionLive(postgresNativeHandle(tx, undefined));
  return markAllocationBound(
    registerNativeAdoptionClassifier(
      createSqlBackend(buildPostgresEngineProfileInternal(tx, options, true)),
      (native) => postgresNativeHandle(native, undefined),
    ),
    options,
  );
}

/** Records the allocation schema the backend's tables are bound to, so a working-copy manager can attest it. */
function markAllocationBound<TBackend extends GraphBackend>(
  backend: TBackend,
  options: PostgresBackendOptions,
): TBackend {
  const schema =
    options.tables === undefined ?
      undefined
    : allocationSchemaOfTables(options.tables);
  if (schema !== undefined) markAllocationSchemaBackend(backend, schema);
  return backend;
}

/**
 * Builds the PostgreSQL {@link SqlEngineProfile} `createSqlBackend` (from
 * `./engine`) assembles into a backend: the head data and dialect-owned
 * late members (`transactions`, `fence`, `rawSql`, `maintenance`,
 * `trustedImport`, `extensions`) only PostgreSQL supplies, plus the runtime
 * deps (`contributionRuntime`, `identityRuntime`, `graphTemplateRuntime`,
 * `baseSchemaRuntime`, `indexMaterializationRuntime`, `kindRemovalRuntime`)
 * `createSqlBackend` uses to assemble the mirrored member groups from
 * `members/*.ts`.
 */
export function buildPostgresEngineProfile(
  db: AnyPgDatabase,
  options: PostgresBackendOptions = {},
): SqlEngineProfile<AnyPgTransaction> {
  if (isPostgresTransactionHandle(db)) {
    throw new ConfigurationError(
      "A PostgreSQL transaction requires createPostgresTransactionBackend(tx, options).",
      { backend: "postgres", code: "TRANSACTION_REQUIRES_SCOPED_BACKEND" },
    );
  }
  return buildPostgresEngineProfileInternal(db, options, false);
}

function buildPostgresEngineProfileInternal(
  db: AnyPgDatabase,
  options: PostgresBackendOptions,
  transactionScoped: boolean,
): SqlEngineProfile<AnyPgTransaction> {
  assertNoLegacyTransactionCapability(options.capabilities);
  // Resolved before the backend exists so marking it below is a lookup, never
  // work that could fail after a wrapper already observed an unmarked backend.
  // A `serializedResource` declaration that contradicts detection is refused
  // here too, before any object a caller could hold has been built.
  const serializedResource = captureSerializedResourceDeclaration(
    options.serializedResource,
  );
  const resourceAudit = resolveDeclaredBackendResource(
    getSerializedPostgresClient(db),
    serializedResource,
  );
  const tables = options.tables ?? defaultTables;
  // Set only for tables built from a working-copy allocation's names: every
  // DDL this backend issues then runs where the allocation lives.
  const allocationSchema = allocationSchemaOfTables(tables);
  // `fulltext: false` disables fulltext entirely — mirroring `vector`
  // below, required for an engine or role with no fulltext implementation
  // of its own to build a TypeGraph backend without a stub strategy.
  const fulltextStrategy =
    options.fulltext === false ?
      undefined
    : (options.fulltext ?? tsvectorStrategy);
  // pgvector is compiled into a standalone Postgres server, so it is wired
  // unconditionally by default (overridable for alternate Postgres vector
  // stacks). `vector: false` disables it — required for an in-process
  // Postgres (PGlite) built without the pgvector extension, where the
  // default strategy's `vector(N)` DDL would hard-fail.
  const vectorStrategy =
    options.vector === false ? undefined : (options.vector ?? pgvectorStrategy);
  // One probe per backend instance, shared with every transaction-scoped
  // backend so the pgvector version check runs — and its pre-0.8 warning
  // fires — at most once per backend, not once per `store.transaction()`.
  const iterativeScanProbe = createIterativeScanProbe();
  // `vector` and `fulltext` are deliberately absent from this base: both are
  // derived once, from `profile.vector` / `profile.fulltext`, by
  // `finalizeEngineCapabilities` (`./engine/capabilities`) — baking either
  // here would give this profile's `declaredCapabilities` a copy that a
  // caller overriding the strategy field could leave stale.
  const baseCapabilities = POSTGRES_CAPABILITIES;
  // HTTP-only drivers (notably `drizzle-orm/neon-http`) can't hold a
  // session across statements, so multi-statement transactions are
  // unavailable regardless of what we declare. Auto-detect and downgrade
  // the capability so callers get correct fallback behavior without
  // having to remember to override it themselves.
  const httpOnlyOverrides =
    isNeonHttpClient(db) ?
      {
        execution: {
          ...POSTGRES_CAPABILITIES.execution,
          interactiveTransactions: false,
          atomicBatch: "root" as const,
        },
        graphAnalytics: {
          ...(baseCapabilities.graphAnalytics ?? { mathFunctions: true }),
          supported: false,
        },
      }
    : {};
  const configuredMaxBindParameters =
    options.capabilities?.maxBindParameters ?? POSTGRES_MAX_BIND_PARAMETERS;
  const driverBindParameterOverrides =
    isPgliteDatabase(db) ?
      {
        maxBindParameters: Math.min(
          configuredMaxBindParameters,
          PGLITE_MAX_BIND_PARAMETERS,
        ),
      }
    : {};
  // A PostgreSQL pool is never itself an engine with a single writer slot,
  // so `mechanism: "engine-serialized"` is a false claim about this engine —
  // the one shape this factory refuses. `"caller-serialized"` is a
  // different claim — a promise about the DEPLOYMENT, not the engine — and
  // is accepted: this pool still carries its own `fenceSql` underneath it
  // (harmless, since every keyed and drain site under `caller-serialized`
  // already takes no statement), so nothing about this factory's assembly
  // needs to change to honor it.
  const requestedWriteFence = options.capabilities?.writeFence;
  if (requestedWriteFence?.mechanism === "engine-serialized") {
    throw new ConfigurationError(
      'PostgreSQL backend capability overrides cannot declare writeFence.mechanism: "engine-serialized".',
      { requestedWriteFence },
      {
        suggestion:
          'Declare writeFence.mechanism as "advisory" (this pool\'s own fence) or "caller-serialized" (a deployment-level promise); use a custom backend only when the underlying engine really provides a single writer slot.',
      },
    );
  }
  // A backend built over a transaction handle opens savepoints on that
  // transaction, not transactions of its own: whether they commit is decided
  // by whoever opened the enclosing transaction, so it declares no evidence,
  // and refuses a declaration of it (a root backend's forwarded capabilities)
  // rather than mark a savepoint as if its RELEASE were the COMMIT.
  // The override type has no `commitOutcome`; a forwarded `capabilities`
  // object carries one anyway, so it is read as what it may be.
  const requestedCommitOutcome: unknown = (
    options.capabilities?.execution as
      Readonly<{ commitOutcome?: unknown }> | undefined
  )?.commitOutcome;
  if (transactionScoped && requestedCommitOutcome === "commit-reply") {
    throw new ConfigurationError(
      `A PostgreSQL backend over a caller's transaction cannot declare execution.commitOutcome: "commit-reply": its transactions are savepoints of the caller's transaction, whose commit only the caller observes.`,
      {
        code: "TRANSACTION_SCOPED_COMMIT_OUTCOME",
        capability: "execution.commitOutcome",
        requestedCommitOutcome,
      },
      {
        suggestion:
          "Omit execution.commitOutcome when forwarding a root backend's capabilities to createPostgresBackend(tx) or createPostgresTransactionBackend(tx).",
      },
    );
  }
  const { commitOutcome: baseCommitOutcome, ...baseExecution } =
    baseCapabilities.execution;
  const declaredCapabilities = sealCapabilityDeclaration(
    normalizeGraphAnalyticsCapabilities({
      ...baseCapabilities,
      ...httpOnlyOverrides,
      ...options.capabilities,
      execution: {
        ...baseExecution,
        ...(transactionScoped || baseCommitOutcome === undefined ?
          {}
        : { commitOutcome: baseCommitOutcome }),
        ...httpOnlyOverrides.execution,
        ...options.capabilities?.execution,
      },
      ...driverBindParameterOverrides,
    }),
  );
  if (
    allocationSchema !== undefined &&
    !declaredCapabilities.execution.interactiveTransactions
  ) {
    throw new ConfigurationError(
      "A backend over a working-copy allocation needs interactive transactions: its DDL runs in a transaction that fixes the allocation schema, which a driver that cannot hold a session (drizzle-orm/neon-http) cannot provide.",
      {
        code: "ALLOCATION_SCHEMA_REQUIRES_INTERACTIVE_TRANSACTIONS",
        allocationSchema,
        capability: "execution.interactiveTransactions",
      },
      {
        suggestion:
          "Connect the working copy with a node-postgres, postgres-js, or neon-serverless (WebSocket) driver.",
      },
    );
  }
  // Derived last and not overridable: how far up the contribution health
  // ladder this backend goes is a structural fact about the wiring below
  // (durable markers, a catalog probe, a strategy that declares teardown
  // DDL, a transactional schema fence), and a caller who declared a
  // rebuild this backend cannot perform would be advertising a lie. The
  // HTTP-only drivers land on `rebuild: false` here because they cannot
  // hold a session across statements, so there is no fence to run under.
  const adapterOptions: PostgresExecutionAdapterOptions = {
    ...(options.prepareStatements === undefined ?
      {}
    : { prepareStatements: options.prepareStatements }),
    ...(options.preparedStatementCacheMax === undefined ?
      {}
    : { preparedStatementCacheMax: options.preparedStatementCacheMax }),
    maxBindParameters:
      declaredCapabilities.maxBindParameters ?? POSTGRES_MAX_BIND_PARAMETERS,
    interactiveAtomicBatch:
      declaredCapabilities.execution.interactiveTransactions &&
      (resourceAudit.kind === "independent" ||
        isPgliteDatabase(db) ||
        isSingleConnectionPool(db)),
  };
  // Over a caller's transaction, every statement this backend issues on it
  // directly is a dispatch of the caller's native transaction: the adapter
  // adopts it once, at construction, so its DDL, statistics, fence,
  // extension and query-builder routes are admitted like any transaction
  // statement.
  const rootQueue =
    transactionScoped ? undefined : (
      registerRootQueue(
        db,
        resolveConnectionIdentity(
          getSerializedPostgresClient(db),
          serializedResource,
        )?.connection,
      )
    );
  const unqueuedExecutionAdapter = createPostgresExecutionAdapter(
    db,
    {
      ...adapterOptions,
      ...(transactionScoped ?
        {
          scope: {
            kind: "caller-transaction",
            handle: postgresNativeHandle(db, serializedResource),
          },
        }
      : {}),
    },
    rootQueue,
  );
  const handleDispatch: PostgresHandleDispatch =
    rootQueue === undefined ?
      unqueuedExecutionAdapter.handle
    : queueHandleDispatch(unqueuedExecutionAdapter.handle, rootQueue);
  // Root callers acquire the resource before entering any statement queue.
  // The pinned session must never wait behind work waiting for its own END.
  const queueOwner =
    transactionScoped ?
      (getPinnedPostgresTransactionConnection(db) ?? db)
    : undefined;
  const executionAdapter =
    queueOwner === undefined ?
      unqueuedExecutionAdapter
    : createSerialExecutionAdapter(
        unqueuedExecutionAdapter,
        queueOwner,
        (submit) => {
          const refusal = rootStatementRefusalOnDb();
          return refusal === undefined ? submit() : Promise.reject(refusal);
        },
      );
  /**
   * Over a caller's transaction, the refusal of a statement this backend
   * issues on it directly (through its queued adapter, or straight through
   * `db`) while another call's savepoint unit is open there
   * (`root-savepoint-units.ts`); `undefined` on a pooled backend.
   */
  function rootStatementRefusalOnDb(): Error | undefined {
    return transactionScoped ?
        rootStatementRefusal(postgresNativeHandle(db, serializedResource))
      : undefined;
  }
  /** Throws {@link rootStatementRefusalOnDb}'s refusal, for a path that executes on `db` itself. */
  function refuseDirectStatementOnDb(): void {
    const refusal = rootStatementRefusalOnDb();
    if (refusal !== undefined) throw refusal;
  }
  const atomicSqlProgramExecutor =
    createAtomicSqlProgramExecutor(executionAdapter);
  // `declaredCapabilities` above is this profile's contribution; the
  // capability tail (`finalizeEngineCapabilities`, `./engine/capabilities`)
  // that derives `execution.atomicBatch`, `vector` (from `vectorStrategy`
  // above), `fulltext` (from `fulltextStrategy`), and `contributions` from it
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
    baseSchemaVersions: getTableName(tables.baseSchemaVersions),
    graphTemplates: getTableName(tables.graphTemplates),
    indexMaterializations: getTableName(tables.indexMaterializations),
    contributionMaterializations: getTableName(
      tables.contributionMaterializations,
    ),
    kindRemovals: getTableName(tables.kindRemovals),
    reconciliationMarkers: getTableName(tables.reconciliationMarkers),
  } satisfies PostgresTableNames;
  const compileStatement: StatementCompiler = (query) =>
    compileQueryWithDialect(db, query, "PostgreSQL");
  const operationStrategy = createPostgresOperationStrategy(
    tables,
    fulltextStrategy,
    vectorStrategy,
    compileStatement,
    resolveStatementForms({
      dialect: "postgres",
      capabilities: declaredCapabilities,
    }),
  );

  // Whether `tableName` currently exists, via the same catalog probe `clear()`
  // uses — so refreshStatistics() never ANALYZEs a recorded or identity
  // relation that a bring-your-own-pool schema has not yet created. The
  // Postgres probe is search_path-aware, so positive results are deliberately
  // not cached by bare table name.
  const guardedTableExists = createCachedTableExistence(
    async (tableName) => {
      const rows = await executionAdapter.execute<Record<string, unknown>>(
        operationStrategy.buildTableExists(tableName),
      );
      return rows[0];
    },
    { cacheExisting: false },
  );

  // Durable fulltext + vector materialization (#135): the dialect-specific
  // marker-table primitives. Orchestration (materialize / assert /
  // per-instance cache) lives once in `createContributionMaterializer`,
  // shared by the outer backend and every transaction-scoped backend so a
  // slot's marker is resolved at most once per process. Built before
  // `operations` so the operation backend's vector methods can assert/
  // ensure through it instead of issuing DDL on the hot path.
  const matTable = tables.contributionMaterializations;

  /**
   * Runs one IDEMPOTENT DDL statement — `CREATE ... IF NOT EXISTS` or
   * `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — with the one-shot retry a
   * concurrent boot needs.
   */
  async function executeConcurrentCreateDdl(ddl: string): Promise<void> {
    const statement = sql.raw(ddl);
    // An in-place retry on an aborted caller transaction can only mask the
    // original failure. Only the owner can roll back and start a fresh attempt.
    if (isPostgresTransactionHandle(db)) return runDdlStatement(statement);
    await withConcurrentCreateRetry(() => runDdlStatement(statement), ddl);
  }

  /**
   * Runs one DDL statement where this backend's relations live. Over an
   * allocation the statement shares a transaction with the search-path pin, so
   * an unqualified `CREATE ... IF NOT EXISTS` finds the allocation's relation
   * or creates it there, whatever the pooled connection's own `search_path`.
   * A statement PostgreSQL refuses inside a transaction (`CONCURRENTLY`) takes
   * {@link executeUnpinnedDdl}: an index is created in its table's schema, so
   * the table it names anchors it. A backend over a caller's own transaction
   * does not rewrite that session's search path: it checks the session's
   * schema instead.
   */
  async function runDdlStatement(
    statement: ReturnType<typeof sql.raw>,
  ): Promise<void> {
    refuseDirectStatementOnDb();
    if (allocationSchema === undefined) {
      await handleDispatch.execute(statement);
      return;
    }
    if (isPostgresTransactionHandle(db)) {
      await assertCallerSessionInAllocationSchema(
        executionAdapter,
        allocationSchema,
        "Lazy DDL",
      );
      await handleDispatch.execute(statement);
      return;
    }
    await openPostgresEngineTransaction(db, async (transaction) => {
      await pinAllocationSearchPath(
        transaction,
        allocationSchema,
        adapterOptions,
      );
      await transactionHandleDispatch(transaction).execute(statement);
    });
  }

  /**
   * Fixes the session a schema write's DDL runs on to the allocation schema. A
   * transaction this backend opened is pinned; when the backend was built over
   * a caller's transaction, `tx` is a savepoint whose `set_config` would
   * outlive it, so the caller's schema is checked instead.
   */
  async function bindSchemaWriteSessionToAllocation(
    tx: AnyPgTransaction,
  ): Promise<void> {
    if (allocationSchema === undefined) return;
    if (isPostgresTransactionHandle(db)) {
      await assertCallerSessionInAllocationSchema(
        createTransactionHandleAdapter(tx, adapterOptions),
        allocationSchema,
        "Schema write",
      );
      return;
    }
    await pinAllocationSearchPath(tx, allocationSchema, adapterOptions);
  }

  function executeUnpinnedDdl(ddl: string): Promise<void> {
    return executeRawDdl(ddl, executionAdapter);
  }

  /** The `executeDdl` primitive: one statement, no concurrency handling. */
  function executeSingleDdl(ddl: string): Promise<void> {
    return allocationSchema === undefined || isTransactionRefusedDdl(ddl) ?
        executeUnpinnedDdl(ddl)
      : runDdlStatement(sql.raw(ddl));
  }

  /**
   * THE one place this backend installs a database extension, for every
   * extension and every caller.
   *
   * An extension is database-global while the claims that reach it are not (an
   * index-materialization claim is per index), so two callers wanting different
   * objects still race on `pg_extension_name_index`. Two fences answer that,
   * and both are here because they answer different halves of it:
   *
   *  - the resolved write-fence plan's keyed exclusion — spelled through
   *    `fencePlan.sql.acquireKeyed`, like every other lock site, rather than
   *    inline — serializes same-key installers inside this process group so
   *    the common case never raises at all (#475). It is keyed on the
   *    extension so installing `vector` does not queue behind `pg_trgm`. This
   *    is the one lock site that DEGRADES instead of refusing: a plan that
   *    resolves `engine-serialized` or `unfenced` takes no lock, and so does
   *    `row` — a row-mechanism acquisition writes to the fences relation,
   *    which this call cannot assume exists yet (extension install can run
   *    before the base schema that creates it), and the retry-only path
   *    below needs no fences row to be correct — and falls through to the
   *    same retry-only path as the non-interactive branch below, because the
   *    retry — not the lock — is what makes a concurrent install correct;
   *  - {@link withConcurrentCreateRetry} clears the 23505 an installer that did
   *    NOT take the lock can still hand us — a peer on an older version, whose
   *    lock key differs, a `capabilities.execution.interactiveTransactions: false`
   *    backend which has no transaction to hang the lock on (#446), or a
   *    backend whose resolved plan takes no lock at all.
   *
   * The lock runs in its own transaction on purpose: a 23505 poisons an
   * enclosing transaction (the next statement fails `25P02`), so the retry is
   * sound only when the failed unit of work is one this function owns
   * end-to-end.
   */
  // Takes `capabilities` and `fencePlan` explicitly rather than closing over
  // head-level constants: this backend's finalized capabilities and its
  // resolved write-fence plan are `createSqlBackend`'s
  // (`EngineOperationsContext.capabilities` / `EngineAssemblyContext
  // .fencePlan`), and this function's only caller — `lateMembers.extensions`
  // — already has both values on `ctx`.
  async function ensureDatabaseExtension(
    capabilities: BackendCapabilities,
    fencePlan: WriteFencePlan,
    name: DatabaseExtensionName,
  ): Promise<void> {
    // The name reaches DDL by interpolation, so the allowlist — not the
    // caller's type — is what makes the identifier trustworthy at runtime.
    const validated = DATABASE_EXTENSION_NAMES.find(
      (candidate) => candidate === name,
    );
    if (validated === undefined) {
      throw new ConfigurationError(
        `Unsupported database extension "${name}".`,
        { extension: name, supported: DATABASE_EXTENSION_NAMES },
        {
          suggestion: `Request one of: ${DATABASE_EXTENSION_NAMES.join(", ")}.`,
        },
      );
    }
    const ddl = `CREATE EXTENSION IF NOT EXISTS "${validated}";`;
    if (
      !capabilities.execution.interactiveTransactions ||
      fencePlan.kind !== "lock"
    ) {
      await executeConcurrentCreateDdl(ddl);
      return;
    }
    await withConcurrentCreateRetry(async () => {
      await openPostgresEngineTransaction(db, async (tx) => {
        const txDispatch = transactionHandleDispatch(tx);
        await txDispatch.execute(
          fencePlan.sql.acquireKeyed(extensionDdlLockKey(validated), 0),
        );
        await txDispatch.execute(sql.raw(ddl));
      });
    });
  }

  // Deps for `createContributionMembers` (`./engine/members/contribution-members`),
  // beyond what `createSqlBackend` supplies itself: `dialect`/`fulltextStrategy`/
  // `vectorStrategy` (the profile head), `fenceTarget` (built by `createSqlBackend`
  // from its finalized capabilities), `ensureTable`/`execute`/`operationStrategy`
  // (`provisioning`/`execution`/`strategy`), and `schemaWriteTransaction` (the
  // fence's own late member, once it exists).
  const contributionRuntime: ContributionRuntime = {
    fulltextTableName: tables.fulltextTableName,
    contributionTableDdl: generatePgCreateTableSQL(matTable),
    reconciliationMarkersTableDdl: generatePgCreateTableSQL(
      tables.reconciliationMarkers,
    ),
    timestamps: POSTGRES_CONTRIBUTION_MAT_TIMESTAMPS,
    contributionMarkerColumns: matTable,
    contributionMarkerRows: {
      selectWhere: (condition) =>
        handleDispatch.select({ from: matTable, where: condition }),
      async upsert(params) {
        await handleDispatch.insert({
          into: matTable,
          values: buildContributionInsertValues(
            params,
            POSTGRES_CONTRIBUTION_MAT_TIMESTAMPS.encode,
          ),
          onConflict: {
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
          },
        });
      },
      async deleteWhere(condition) {
        await handleDispatch.deleteFrom({ from: matTable, where: condition });
      },
    },
    reconciliationMarkerColumns: tables.reconciliationMarkers,
    reconciliationMarkerRows: {
      selectWhere: (condition) =>
        handleDispatch.select({
          from: tables.reconciliationMarkers,
          where: condition,
        }),
      async upsert(graphId, version) {
        await handleDispatch.insert({
          into: tables.reconciliationMarkers,
          values: { graphId, reconciledToVersion: version },
          onConflict: {
            target: tables.reconciliationMarkers.graphId,
            set: { reconciledToVersion: version },
          },
        });
      },
    },
  };

  // Deps for `createIdentityMembers`, beyond `ensureTable` (`provisioning`)
  // and `contributionTableExists` (from the contribution member group
  // `createSqlBackend` builds first).
  const identityRuntime: IdentityRuntime = {
    revisionOriginsTableDdl: generatePgCreateTableSQL(tables.revisionOrigins),
    revisionChangesTableDdl: generatePgCreateTableSQL(tables.revisionChanges),
    revisionChangesTriggerDdl: postgresRevisionChangeTriggers(tableNames),
    async revisionChangesJournalReady(): Promise<boolean> {
      const expectedTriggers = portableSql.join(
        postgresRevisionChangeTargets(tableNames).map(
          ({ entity, table }) =>
            portableSql`(${postgresIdentifierRegclassName(table)}, ${revisionChangeTriggerName(entity, table)}, ${entity})`,
        ),
        portableSql`, `,
      );
      const [state] = await executionAdapter.execute<{ ready?: unknown }>(
        portableSql`SELECT
          to_regclass(${postgresIdentifierRegclassName(tableNames.revisionChanges)}) IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM (VALUES ${expectedTriggers}) AS expected(relation_name, trigger_name, entity)
            WHERE NOT EXISTS (
              SELECT 1 FROM pg_trigger AS trigger
              WHERE trigger.tgrelid = to_regclass(expected.relation_name)
                AND trigger.tgname = expected.trigger_name
                AND trigger.tgenabled IN ('O', 'A')
                AND (trigger.tgtype & 31) = 29
                AND trigger.tgfoid = to_regprocedure(${quoteRevisionJournalIdentifier(REVISION_CHANGE_FUNCTION) + "()"})
                AND trigger.tgargs =
                  convert_to(${tableNames.revisionChanges}, 'UTF8') || decode('00', 'hex') ||
                  convert_to(${tableNames.recordedClock}, 'UTF8') || decode('00', 'hex') ||
                  convert_to(expected.entity, 'UTF8') || decode('00', 'hex')
            )
          ) AS ready`,
      );
      return state?.ready === true;
    },
    executeDdl: executeSingleDdl,
    contributionsForTableNames: (overrides) =>
      postgresContributions(
        buildPostgresTables(overrides),
        fulltextStrategy ?? false,
      ),
    primaryKeyConstraintNameFor: (tableName) => `${tableName}_pkey`,
  };

  /**
   * The builders for the statement forms `capabilities` leaves this backend. A
   * derived profile may declare other forms than this builder was given; its
   * finalized declaration is the one that counts.
   */
  function operationStrategyFor(
    capabilities: BackendCapabilities,
  ): typeof operationStrategy {
    const declared = resolveStatementForms({
      dialect: "postgres",
      capabilities: declaredCapabilities,
    });
    const forms = resolveStatementForms({ dialect: "postgres", capabilities });
    return (
        forms.writesInWith === declared.writesInWith &&
          forms.rowsFromJson === declared.rowsFromJson
      ) ?
        operationStrategy
      : createPostgresOperationStrategy(
          tables,
          fulltextStrategy,
          vectorStrategy,
          compileStatement,
          forms,
        );
  }

  /**
   * Builds this profile's top-level `InternalOperationBackend`, deferred
   * until `createSqlBackend` has resolved the assembled pipeline's
   * capabilities, fence target, and contribution materializer (`ctx` — its
   * `buildCommonOperationOptions` assembly needs the materializer for the
   * projection-evidence callbacks) — everything else here is a plain
   * closure capture, unchanged from when this call site built `operations`
   * directly.
   */
  function buildOperations(
    ctx: EngineOperationsContext,
  ): InternalOperationBackend {
    const operationStrategy = operationStrategyFor(ctx.capabilities);
    return createPostgresOperationBackend({
      db,
      executionAdapter,
      ...(atomicSqlProgramExecutor === undefined ?
        {}
      : { atomicSqlProgramExecutor }),
      adapterOptions,
      operationStrategy,
      tableNames,
      capabilities: ctx.capabilities,
      fulltextStrategy,
      vectorStrategy,
      contributionMaterializer: ctx.contributionMaterializer,
      iterativeScanProbe,
      schemaVersionsTable: tables.schemaVersions,
      fenceTarget: ctx.fenceTarget,
      transactionScoped,
      // The SAME object exposed as `backend.catalog` (via
      // `provisioning.catalog`), not a second one built from this call's own
      // `db`/`executionAdapter` — see `CreatePostgresOperationBackendOptions.catalog`.
      catalog: provisioning.catalog,
    });
  }

  async function ensureEdgeMatchIdentityStorage(): Promise<void> {
    const edgeTableName = getTableName(tables.edges);
    const [storage] = await executionAdapter.execute<{
      has_check?: unknown;
      has_index?: unknown;
      has_key?: unknown;
      has_name?: unknown;
      table_name?: unknown;
    }>(
      portableSql`SELECT
        to_regclass(${postgresIdentifierRegclassName(edgeTableName)}) AS table_name,
        EXISTS (
          SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass(${postgresIdentifierRegclassName(edgeTableName)})
            AND attname = 'match_identity_name' AND NOT attisdropped
        ) AS has_name,
        EXISTS (
          SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass(${postgresIdentifierRegclassName(edgeTableName)})
            AND attname = 'match_identity_key' AND NOT attisdropped
        ) AS has_key,
        EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conrelid = to_regclass(${postgresIdentifierRegclassName(edgeTableName)})
            AND conname = ${edgeMatchIdentityPairCheckName(edgeTableName)}
        ) AS has_check,
        to_regclass(${postgresIdentifierRegclassName(edgeMatchIdentityUniqueIndexName(edgeTableName))}) IS NOT NULL AS has_index`,
    );
    if (typeof storage?.table_name !== "string") return;
    const statements =
      generatePostgresEdgeMatchIdentityUpgradeDDL(edgeTableName);
    const missingStatements = [
      storage.has_name === true ? undefined : statements[0],
      storage.has_key === true ? undefined : statements[1],
      storage.has_check === true ? undefined : statements[2],
      storage.has_index === true ? undefined : statements[3],
    ].filter((statement): statement is string => statement !== undefined);
    for (const statement of missingStatements) {
      await executeConcurrentCreateDdl(statement);
    }
  }

  /**
   * Reads the base-schema marker on `session`: the root connection by
   * default, or a caller-owned transaction a schema-write adoption checks on.
   */
  async function readBaseSchemaVersion(
    session: PostgresHandleDispatch = handleDispatch,
  ): Promise<number | undefined> {
    try {
      const rows = await session.select({
        from: tables.baseSchemaVersions,
        where: eq(tables.baseSchemaVersions.installation, 1),
        columns: { version: tables.baseSchemaVersions.version },
      });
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
    const timestamp = new Date();
    await handleDispatch.insert({
      into: marker,
      values: { installation: 1, version, updatedAt: timestamp },
      onConflict: {
        target: marker.installation,
        set: { version, updatedAt: timestamp },
        setWhere: lte(marker.version, version),
      },
    });
    // Read back on this backend's primary connection: remote adapters do not
    // all support RETURNING. The monotonic upsert plus same-primary read makes
    // this two-statement observation safe when a concurrent adopter is ahead.
    return readBaseSchemaVersion();
  }

  /**
   * PostgreSQL's additive-column migration for an index-materializations
   * table created before the build-claim columns existed; fresh installs
   * already have them from `ensureIndexMaterializationsTable`'s CREATE
   * TABLE. These take the concurrent-DDL retry for the same reason the
   * CREATE does, and it is the same loop two replicas run at boot: ADD
   * COLUMN IF NOT EXISTS cannot see another session's uncommitted
   * pg_attribute row, so the loser waits and is then handed 42701 (or
   * `tuple concurrently updated`) instead of the notice — a spuriously
   * failed boot (#445).
   */
  async function ensureIndexMaterializationColumns(
    tableName: string,
  ): Promise<void> {
    await executeConcurrentCreateDdl(
      `ALTER TABLE "${tableName}" ADD COLUMN IF NOT EXISTS "building_since" timestamptz;`,
    );
    await executeConcurrentCreateDdl(
      `ALTER TABLE "${tableName}" ADD COLUMN IF NOT EXISTS "claim_token" text;`,
    );
  }

  const provisioning: EngineProvisioning = {
    executeDdl: executeSingleDdl,
    ensureTable: executeConcurrentCreateDdl,
    generateDdl: () => generatePostgresDDL(tables, fulltextStrategy ?? false),
    ensureIndexMaterializationColumns,
    catalog: createPostgresCatalogProbes(
      db,
      executionAdapter,
      operationStrategy,
      transactionScoped,
      allocationSchema,
    ),
  };

  // Deps for `createGraphTemplateMembers`, beyond `ensureTable`
  // (`provisioning`), `execute` (the operation layer's own `execute`, built
  // once `createSqlBackend` has a contribution materializer to hand
  // `buildOperations`), and `fencePlan` (the plan `createSqlBackend` resolves
  // once, before it builds this member group — `instantiateStatement` below
  // reads it to decide whether the fused CTE's advisory lock is still sound).
  const graphTemplateRuntime: GraphTemplateRuntime = {
    graphTemplatesTableDdl: generatePgCreateTableSQL(tables.graphTemplates),
    tableNames: {
      schemaVersions: getTableName(tables.schemaVersions),
      graphTemplates: getTableName(tables.graphTemplates),
      contributionMaterializations: getTableName(
        tables.contributionMaterializations,
      ),
    },
    async instantiateStatement(params, execute, fencePlan, fenceTarget) {
      const { writesInWith } = resolveStatementForms(fenceTarget);
      if (fencePlan.kind !== "row" && writesInWith) {
        return execute<Record<string, unknown>>(
          asCompiledRowsSql(
            postgresInstantiateGraphTemplateStatement(params, fencePlan),
          ),
        );
      }
      // Under `row`, the fused CTE below carries no lock of its own (its
      // `locked` CTE is gone) — the schema-commit fence's exclusion instead
      // comes from taking the SAME fence row `acquireSchemaWriteFence`'s row
      // arm takes, as a preceding statement in an explicit transaction, so
      // the acquisition and the CTE commit or roll back together the way the
      // single fused statement always has under `mechanism: "lock"`. An engine
      // without writes inside a `WITH` needs the transaction for the marker
      // copy, which is then a statement of its own.
      if (!declaredCapabilities.execution.interactiveTransactions) {
        throw new ConfigurationError(
          "Graph-template instantiation " +
            (fencePlan.kind === "row" ?
              "under a row-mechanism write fence "
            : "without writes inside WITH (capabilities.writesInWith: false) ") +
            "requires atomic transactions, but this Postgres backend does " +
            "not provide them. The drizzle-orm/neon-http driver communicates " +
            "over HTTP and cannot hold a session across statements; use " +
            "drizzle-orm/neon-serverless (websocket) instead.",
          {
            code: "GRAPH_TEMPLATE_WRITE_FENCE_UNAVAILABLE",
            backend: "postgres",
            capability: "execution.interactiveTransactions",
            supportsInteractiveTransactions: false,
          },
        );
      }
      // Fresh `tx`/`txAdapter` every call, so a replayed attempt never
      // reuses a rolled-back attempt's connection state (the attempt-factory
      // contract `runRetriedUnit` requires of `attempt`).
      const attempt = (): Promise<readonly Record<string, unknown>[]> =>
        openPostgresEngineTransaction(db, async (tx) => {
          const txAdapter = createTransactionHandleAdapter(tx, adapterOptions);
          if (fencePlan.kind === "row") {
            await txAdapter.execute(
              fencePlan.sql.acquireKeyed(
                SCHEMA_COMMIT_FENCE_NAMESPACE,
                params.graphId,
              ),
            );
          }
          if (writesInWith) {
            return txAdapter.execute<Record<string, unknown>>(
              asCompiledRowsSql(
                postgresInstantiateGraphTemplateStatement(params, fencePlan),
              ),
            );
          }
          const { insertSchema, copyMarkers } =
            postgresInstantiateGraphTemplateStatements(params, fencePlan);
          const rows = await txAdapter.execute<Record<string, unknown>>(
            asCompiledRowsSql(insertSchema),
          );
          if (rows.length > 0) {
            await txAdapter.execute(asCompiledRowsSql(copyMarkers));
          }
          return rows;
        });
      // Under `conflict: "commit-time"` (the `"optimistic-retry"` tier) two
      // concurrent instantiations can both acquire the fence row and only one
      // COMMITs; the other's whole attempt — open, fence-row acquisition, CTE
      // — replays from the top. Every other resolved plan, including `row`
      // with `conflict: "wait"`, runs the one attempt above unchanged: a
      // waiting mechanism excludes the second acquirer instead of failing it.
      if (!isOptimisticRetryTier(fenceTarget)) return attempt();
      return runRetriedUnit(
        {
          operation: "instantiateGraphTemplate",
          attempts: OPTIMISTIC_RETRY_ATTEMPTS,
          target: fenceTarget,
        },
        attempt,
      );
    },
    toSchemaVersionRow,
    rowAccess: {
      async insertIgnoringConflict(params) {
        const t = tables.graphTemplates;
        await handleDispatch.insert({
          into: t,
          values: {
            templateId: params.templateId,
            schemaHash: params.schemaHash,
            schemaDoc: params.schemaDoc,
            createdAt: new Date(),
          },
          onConflict: "doNothing",
        });
      },
      async selectByTemplateId(templateId) {
        const t = tables.graphTemplates;
        const templateRows = await handleDispatch.select({
          from: t,
          where: eq(t.templateId, templateId),
        });
        const row = templateRows.at(0);
        if (row === undefined) return;
        return {
          templateId: row.templateId,
          schemaHash: row.schemaHash,
          schemaDoc: JSON.stringify(row.schemaDoc),
          createdAt: row.createdAt.toISOString(),
        };
      },
    },
    // `instantiateStatement` above copies the template's contribution markers
    // itself, in its statement or its transaction (`graph-template-sql.ts`),
    // so this profile supplies no `copyContributionMarkers` dep.
  };

  async function ensureRecordedClockColumn(
    column: RecordedClockAddedColumn,
    clockProvisioned: boolean,
  ): Promise<void> {
    const tableName = getTableName(tables.recordedClock);
    const relation =
      allocationSchema === undefined ?
        postgresIdentifierRegclassName(tableName)
      : `${postgresIdentifierRegclassName(allocationSchema)}.${postgresIdentifierRegclassName(tableName)}`;
    // Existing storage needs no DDL. Missing storage uses a bounded queued
    // ALTER, allowing it to make progress through overlapping writers.
    const readStorage = async () => {
      const [storage] = await executionAdapter.execute<{
        table_name?: unknown;
        has_column?: unknown;
      }>(portableSql`
        SELECT to_regclass(${relation}) AS table_name,
          EXISTS (SELECT 1 FROM pg_attribute
            WHERE attrelid=to_regclass(${relation})
              AND attname=${column} AND NOT attisdropped) AS has_column
      `);
      return storage;
    };
    const storage = await readStorage();
    if (storage?.has_column === true) return;
    if (!clockProvisioned && typeof storage?.table_name !== "string") {
      await executeConcurrentCreateDdl(
        generatePgCreateTableSQL(tables.recordedClock),
      );
      const createdStorage = await readStorage();
      if (createdStorage?.has_column === true) return;
    }
    try {
      const ddl = postgresRecordedClockColumnAdoptionDDL(tableName, column);
      if (isPostgresTransactionHandle(db)) {
        // Savepoint rollback restores both the caller's session and GUC after a timeout.
        await withConcurrentCreateRetry(() =>
          openPostgresEngineTransaction(db, async (transaction) => {
            await bindSchemaWriteSessionToAllocation(transaction);
            await transactionHandleDispatch(transaction).execute(sql.raw(ddl));
          }),
        );
      } else {
        await executeConcurrentCreateDdl(ddl);
      }
    } catch (error) {
      const waitBudgetMs = recordedAnchorAdoptionTimeoutBudget(error);
      if (waitBudgetMs === undefined) throw error;
      throw new BaseSchemaAdoptionTimeoutError(tableName, waitBudgetMs, error);
    }
  }

  // Deps for `createBaseSchemaMembers`, beyond `ensureTable`/`executeDdl`/
  // `generateDdl` (`provisioning`) and `ensureGraphTemplatesTable` (from the
  // graph-template member group `createSqlBackend` builds first).
  const baseSchemaRuntime: BaseSchemaRuntime = {
    baseSchemaVersionsTableDdl: generatePgCreateTableSQL(
      tables.baseSchemaVersions,
    ),
    readVersion: readBaseSchemaVersion,
    writeVersion: writeBaseSchemaVersion,
    ensureEdgeMatchIdentityStorage,
    fencesTableDdl: generatePgCreateTableSQL(tables.fences),
    storeOperationsDdl: [generatePgCreateTableSQL(tables.storeOperations)],
    ensureRecordedAnchorRetentionStorage: (clockProvisioned) =>
      ensureRecordedClockColumn(
        RECORDED_ANCHOR_RETENTION_COLUMN,
        clockProvisioned,
      ),
    ensureRecordedErasureFloorStorage: (clockProvisioned) =>
      ensureRecordedClockColumn(
        RECORDED_ERASURE_FLOOR_COLUMN,
        clockProvisioned,
      ),
    recordedAnchorsDdl: [
      generatePgCreateTableSQL(tables.recordedAnchors),
      ...generatePgCreateIndexSQL(tables.recordedAnchors),
    ],
    adjacencyIndexDdl: adjacencyIndexAdoptionDdl(
      getTableName(tables.recordedEdges),
      "postgres",
    ),
    sinceIndexDdl: [
      generatePgCreateTableSQL(tables.recordedNodes),
      ...generatePgCreateIndexSQL(tables.recordedNodes),
      generatePgCreateTableSQL(tables.recordedEdges),
      ...generatePgCreateIndexSQL(tables.recordedEdges),
      generatePgCreateTableSQL(tables.recordedIdentityAssertions),
      ...generatePgCreateIndexSQL(tables.recordedIdentityAssertions),
      ...sinceIndexAdoptionDdl({
        recordedNodes: getTableName(tables.recordedNodes),
        recordedEdges: getTableName(tables.recordedEdges),
        recordedIdentityAssertions: getTableName(
          tables.recordedIdentityAssertions,
        ),
      }),
    ],
    revisionChangesTableDdl: generatePgCreateTableSQL(tables.revisionChanges),
    revisionChangesIndexDdl: generatePgCreateIndexSQL(tables.revisionChanges),
    graphIdOrderIndexDdl: graphIdOrderIndexTables(tableNames).map(({ table }) =>
      generateGraphIdOrderIndexDDL(table),
    ),
    identityTransitionsTableDdl: [
      generatePgCreateTableSQL(tables.identityTransitions),
      ...generatePgCreateIndexSQL(tables.identityTransitions),
    ],
    identityTransitionRetentionTableDdl: generatePgCreateTableSQL(
      tables.identityTransitionRetention,
    ),
  };

  // Deps for `createIndexMaterializationMembers`, beyond `ensureTable` /
  // `ensureIndexMaterializationColumns` (both `provisioning`).
  const indexMaterializationRuntime: IndexMaterializationRuntime = {
    indexMaterializationsTableDdl: generatePgCreateTableSQL(
      tables.indexMaterializations,
    ),
    tableName: getTableName(tables.indexMaterializations),
    timestamps: POSTGRES_INDEX_MAT_TIMESTAMPS,
    rowAccess: {
      async selectByIndexName(indexName) {
        const t = tables.indexMaterializations;
        return handleDispatch.select({
          from: t,
          where: eq(t.indexName, indexName),
        });
      },
      async selectByIndexNames(indexNames) {
        const t = tables.indexMaterializations;
        return handleDispatch.select({
          from: t,
          where: inArray(t.indexName, [...indexNames]),
        });
      },
      async upsert(params) {
        const t = tables.indexMaterializations;
        await handleDispatch.insert({
          into: t,
          values: buildMaterializationInsertValues(
            params,
            POSTGRES_INDEX_MAT_TIMESTAMPS.encode,
          ),
          onConflict: {
            target: t.indexName,
            set: buildMaterializationOnConflictSet(params.materializedAt),
          },
        });
      },
    },
  };

  // Deps for `createKindRemovalMembers`, beyond `ensureTable` (`provisioning`).
  const kindRemovalRuntime: KindRemovalRuntime = {
    kindRemovalsTableDdl: generatePgCreateTableSQL(tables.kindRemovals),
    timestamps: POSTGRES_KIND_REMOVAL_TIMESTAMPS,
    rowAccess: {
      async selectPending(graphId) {
        const t = tables.kindRemovals;
        return handleDispatch.select({
          from: t,
          where: and(eq(t.graphId, graphId), isNull(t.removedAt)),
        });
      },
      async selectAll(graphId) {
        const t = tables.kindRemovals;
        return handleDispatch.select({
          from: t,
          where: eq(t.graphId, graphId),
        });
      },
      async upsert(params: RecordKindRemovalParams) {
        const t = tables.kindRemovals;
        await handleDispatch.insert({
          into: t,
          values: buildKindRemovalInsertValues(
            params,
            POSTGRES_KIND_REMOVAL_TIMESTAMPS.encode,
          ),
          onConflict: {
            target: [t.graphId, t.kindName, t.entity, t.schemaVersion],
            set: buildKindRemovalOnConflictSet(t.removedAt, params.removedAt),
          },
        });
      },
    },
  };

  function lateMembers(
    ctx: EngineAssemblyContext<AnyPgTransaction>,
  ): EngineLateMembers<AnyPgTransaction> {
    // The factory's finalized capabilities, ONE fence target/plan, and
    // first-party standing — resolved once by `createSqlBackend`, never
    // re-derived here. Aliased to bare names so every existing
    // capabilities/fence-gated call below reads exactly as it did when this
    // dialect built its own (stale-prone) copies.
    const { capabilities, fencePlan, fenceTarget, isFirstParty } = ctx;
    const operationStrategy = operationStrategyFor(capabilities);

    /**
     * The connection a transaction this backend opens runs on, when that
     * transaction is a savepoint on the enclosing transaction this
     * transaction-scoped backend was built over: the enclosing connection's
     * own queue owner, so the nested transaction's statements and the
     * enclosing transaction's share one statement queue. `undefined` on a
     * root backend, whose transactions each pin a connection of their own.
     */
    const nestedTransactionConnection =
      transactionScoped ? queueOwner : undefined;

    const transactionBackendFactory = createPostgresTransactionBackendFactory({
      adapterOptions,
      operationStrategy,
      tableNames,
      fulltextStrategy,
      vectorStrategy,
      iterativeScanProbe,
      schemaVersionsTable: tables.schemaVersions,
      fenceTarget,
      transactionScoped: true,
      bundledTableDrainNowait: isFirstParty || transactionScoped,
      allocationSchema,
      lineage: provisioning.lineage,
      recordedTime: provisioning.recordedTime,
    });

    /**
     * Opens one transaction this backend will commit, and runs `body` in it.
     *
     * Under `commitOutcome: "commit-reply"` the transaction's outcome is
     * decided by `./execution/postgres-commit-outcome`: the reply to its
     * `COMMIT`, plus a marker once a raw-SQL port was handed out. A
     * transaction-scoped backend declares no such evidence: its
     * `db.transaction` opens a savepoint on the enclosing transaction, whose
     * outcome is decided by whoever opened that transaction.
     *
     * `releasesHandle` states that `body` always hands the raw handle out.
     */
    function openCommittingTransaction<T>(
      config: PgTransactionConfig | undefined,
      releasesHandle: boolean,
      body: (tx: AnyPgTransaction) => Promise<T>,
    ): Promise<T> {
      if (capabilities.execution.commitOutcome !== "commit-reply") {
        return openPostgresEngineTransaction(db, body, config);
      }
      return runMarkedPostgresTransaction(
        db,
        (database, markedBody) =>
          openPostgresEngineTransaction(db, markedBody, config, database),
        body,
        {
          isConflict: (error) => isSerializationFailure(error, ctx.self()),
          fusesControl: isFirstParty,
          releasesHandle,
        },
      );
    }

    /**
     * THE one resolution of the PostgreSQL schema-commit fence, refusing an
     * unfenced backend. Shared by the transaction a schema write opens, whose
     * isolation it decides, and by {@link acquireSchemaWriteFence}, which takes
     * it, so the two cannot disagree about which fence is in force.
     */
    function resolveSchemaCommitFence() {
      return requireWriteFence(
        resolveWriteFencePlan(fenceTarget),
        "The PostgreSQL schema-commit fence",
        "keyed",
      );
    }
    type SchemaCommitFence = ReturnType<typeof resolveSchemaCommitFence>;

    /**
     * Where the advisory schema fence learns the session's isolation, which it
     * must check before trusting the data checks that follow it.
     *
     * - `read-with-lock`: a transaction TypeGraph opened reads it in the lock
     *   statement itself. A refusal there rolls that transaction (or, on a
     *   transaction-scoped backend, its savepoint) back, and the lock with it.
     * - `observed`: a caller's adopted transaction outlives a refusal, so its
     *   isolation is read before anything is acquired or changed on it and the
     *   fence refuses before its first statement.
     */
    type SchemaFenceIsolationSource =
      | Readonly<{ kind: "read-with-lock" }>
      | Readonly<{ kind: "observed"; acquisition: GraphWriteFenceAcquisition }>;

    /**
     * The per-graph schema-commit fence.
     *
     * Resolves a {@link resolveWriteFencePlan} rather than emitting the lock
     * unconditionally, so the decision has the same one owner every other lock
     * site reads — and then REFUSES, like every other fence that guards a
     * read-then-write spanning statements, rather than degrading.
     *
     * It fences a read-then-write sequence that spans STATEMENTS, not a
     * predicate carried inside one. `commitSchemaVersion` reads the row for the
     * incoming version, reads the active version, and only then runs the
     * `deactivateAll` / `activateVersion` pair — and its own comment names this
     * fence as what serializes that ("BEGIN IMMEDIATE on SQLite,
     * pg_advisory_xact_lock on Postgres"). Skipping the lock does not leave a
     * slower-but-correct path, it leaves a check-then-write window in which a
     * concurrent commit lands between the read and the flip. The partial unique
     * index on `(graph_id) WHERE is_active` still refuses a SECOND active row,
     * but it cannot order two commits that each read a version the other is
     * about to replace.
     *
     * `engine-serialized` is the exception `requireWriteFence` already encodes:
     * the writer slot IS the fence, so there is no concurrent commit to order.
     *
     * The row-locking clause rides the `lock` arm rather than a fact of its
     * own: it is never taken without the advisory lock above it, so no shipped
     * or plausible engine distinguishes them. An engine that implements
     * `pg_advisory_xact_lock` but not `FOR UPDATE` is where a `rowLocks`
     * member of `WriteFenceDeclaration` would earn its place.
     */
    async function acquireSchemaWriteFence(
      tx: AnyPgTransaction,
      graphId: string,
      plan: SchemaCommitFence,
      isolation: SchemaFenceIsolationSource,
      beforeAcquisition?: (
        phase: "schema-advisory" | "schema-row",
      ) => Promise<void>,
    ): Promise<void> {
      switch (plan.kind) {
        case "lock": {
          if (isolation.kind === "observed") {
            assertSchemaWriteObservesEarlierWriters(
              graphId,
              isolation.acquisition,
            );
          }
          await beforeAcquisition?.("schema-advisory");
          // Advisory lock: hashtext($graphId) is collision-tolerant for the
          // size of an active graph set; collisions just serialize unrelated
          // graphs which is harmless. Held until the transaction commits.
          //
          // The ONE-ARGUMENT (bigint) form is deliberate and load-bearing: it
          // occupies a different lock space than the two-argument (int4, int4)
          // form every namespaced TypeGraph lock uses (`typegraph:identity`,
          // `typegraph:identity-ddl`, the recorded-write clock). PostgreSQL
          // stores the two forms with different locktag field4 values, so a
          // bigint key can never collide with an (int4, int4) key however the
          // hashes land — the schema fence is therefore independent of every
          // lock taken INSIDE it. Normalizing this to the two-argument form
          // would merge the spaces and put that independence at the mercy of
          // `hashtext` collisions. `advisoryLockSingleExpression` is the one
          // owner of this spelling; under this same `"lock"` plan kind, the
          // graph-template instantiation statement takes the identical
          // advisory lock on the identical key so the two mutually exclude.
          // Under `"row"` (below), the graph-template statement instead
          // takes the same fence row this fence's `"row"` arm takes, as a
          // preceding statement in its own transaction — no advisory lock is
          // in play on either side.
          //
          // The session's isolation is checked before the data checks that
          // follow: a managed writer holds this schema's row `FOR SHARE`
          // without changing it, so a schema writer whose snapshot predates
          // that writer's commit gets no serialization failure when its
          // `FOR UPDATE` below is granted. Only a fresh snapshot per statement
          // lets those checks — a tightening preflight, an emptiness probe —
          // see the rows that writer committed while this one waited. A
          // transaction TypeGraph opened reads it in this same statement.
          if (isolation.kind === "read-with-lock") {
            const isolationFactExpression = requireDefined(
              plan.sql.isolationFactExpression,
              "acquireSchemaWriteFence: isolationFactExpression was validated present by the resolved advisory plan",
            );
            const [acquired] = await createTransactionHandleAdapter(
              tx,
              adapterOptions,
            ).execute<Record<string, unknown>>(
              asCompiledControlRowsSql(
                portableSql`SELECT ${advisoryLockSingleExpression(graphId)}, ${isolationFactExpression()} AS ${portableSql.raw(FENCE_ISOLATION_COLUMN)}`,
              ),
            );
            assertSchemaWriteObservesEarlierWriters(
              graphId,
              readGraphWriteFenceAcquisition(acquired),
            );
          } else {
            await transactionHandleDispatch(tx).execute(
              portableSql`SELECT ${advisoryLockSingleExpression(graphId)}`,
            );
          }
          await beforeAcquisition?.("schema-row");
          // Managed entity writers lock this row FOR SHARE. Locking it FOR
          // UPDATE before any emptiness probe makes a writer-first commit
          // wait; a schema-first snapshot-isolated writer gets PostgreSQL's
          // native serialization failure instead of validating a stale row
          // version.
          // eslint-disable-next-line unicorn/template-indent -- this SQL text is snapshot-asserted verbatim (tests/engine-profile-parity.test.ts); autofix would reindent it to this closure's nesting depth and change the captured statement text.
          await transactionHandleDispatch(tx).execute(sql`
          SELECT ${tables.schemaVersions.version}
          FROM ${tables.schemaVersions}
          WHERE ${tables.schemaVersions.graphId} = ${graphId}
            AND ${tables.schemaVersions.isActive} = TRUE
          FOR UPDATE
        `);
          return;
        }
        case "row": {
          await beforeAcquisition?.("schema-row");
          // Takes the portable fence row instead of the `pg_advisory_xact_lock`/
          // `FOR UPDATE` pair `mechanism: "lock"` uses — `lockActiveSchemaVersion`
          // takes the SAME row on the write side, so a concurrent commit and a
          // concurrent write contend on it exactly as the advisory pair does.
          // The fused schema + graph-write command still stays advisory-only
          // under `row` (`schemaFenceFusionPlan.kind === "lock"`, below): it
          // reaches the schema table inside one statement it composes itself,
          // which a standalone fence-row acquisition cannot embed into.
          await transactionHandleDispatch(tx).execute(
            plan.sql.acquireKeyed(SCHEMA_COMMIT_FENCE_NAMESPACE, graphId),
          );
          return;
        }
        case "engine-serialized":
        case "caller-serialized": {
          // The writer slot IS the fence; the commit already runs alone, which
          // is the guarantee `commitSchemaVersion`'s own comment names
          // ("BEGIN IMMEDIATE on SQLite"). Under `caller-serialized`, the
          // deployment's own serialization promise plays the same role.
          // Nothing to take.
          return;
        }
        default: {
          plan satisfies never;
        }
      }
    }

    /**
     * Runs `fn` inside a Postgres transaction, under whatever fence
     * {@link resolveSchemaCommitFence} resolves and {@link acquireSchemaWriteFence}
     * takes. On a `lock` backend that is an
     * `pg_advisory_xact_lock` keyed on the graph id, which serializes all
     * schema commits per-graph: the read-then-write CAS in
     * `commitSchemaVersion` is safe even for the initial-commit case where
     * there is no row yet to `SELECT ... FOR UPDATE`. On an `unfenced` one
     * that initial-commit case falls back to the storage layer — the partial
     * unique index on `(graph_id) WHERE is_active` fails the loser of a
     * concurrent first commit rather than admitting two active rows.
     *
     * Refuses on backends that don't support transactions
     * (`drizzle-orm/neon-http`). The orphan-row crash window cannot be
     * eliminated without atomicity, so silent best-effort degradation is
     * worse than a typed error.
     *
     * Under `conflict: "commit-time"` (the `"optimistic-retry"` tier) two
     * concurrent callers can both acquire the fence row and only one
     * COMMITs; the other's whole attempt — open, fence-row acquisition,
     * `fn` — replays through `runRetriedUnit`, `fenceTarget` naming the
     * object its serialization classifier was registered against. Every
     * other resolved plan, including `row` with `conflict: "wait"`, runs the
     * one attempt below unchanged. This is the ONE place that wraps
     * `runSchemaWriteTransaction`: `commitSchemaVersion`,
     * `commitSchemaVersionIfKindsEmpty`, `commitSchemaVersionWithPreflight`,
     * and `setActiveVersion` (`schema-version-members.ts`) all delegate to
     * this function and inherit the replay with no wrapping of their own. A
     * caller that itself retries around a call into this function — the
     * contribution rebuilder re-reads its own pre-fence state on retry, for
     * one — composes safely: {@link runRetriedUnit}'s `unwrapNestedConflict`
     * reports THIS function's own exhaustion `TransactionConflictError` by
     * its unwrapped cause, so an outer retry classifies the underlying
     * driver conflict exactly as it would a single-attempt nested unit.
     */
    function runSchemaWriteTransaction<T>(
      graphId: string,
      fn: (tx: InternalOperationBackend) => Promise<T>,
    ): Promise<T> {
      const body = transactionBodyOf(fn);
      if (!capabilities.execution.interactiveTransactions) {
        const verdict = resolveBatchWriteVerdict(ctx.self(), {
          needs: "schema-commit",
        });
        throw new ConfigurationError(
          "Schema writes and removal cleanup require atomic transactions, " +
            "but this Postgres backend does not provide them. The drizzle-orm/neon-http " +
            "driver communicates over HTTP and cannot hold a session across statements; " +
            "use drizzle-orm/neon-serverless (websocket) for transactional writes." +
            batchRefusalSuffix(verdict),
          {
            backend: "postgres",
            capability: "execution.interactiveTransactions",
            supportsInteractiveTransactions: false,
            ...batchRefusalDetails(verdict),
          },
        );
      }

      // Fresh `tx`/`txBackend` every call, so a replayed attempt never reuses
      // a rolled-back attempt's connection state (the attempt-factory
      // contract `runRetriedUnit` requires of `attempt`).
      //
      // Under the advisory fence the transaction asks for read committed
      // rather than inheriting the server's default: that fence refuses a
      // session at any other isolation (`acquireSchemaWriteFence`), and a
      // deployment whose default is a snapshot isolation would otherwise have
      // every schema write refused. The fence-row form needs no such request:
      // every managed writer advances the row it takes, so a stale snapshot
      // fails there with a serialization failure at any isolation.
      const fence = resolveSchemaCommitFence();
      const transactionConfig =
        fence.kind === "lock" ?
          SCHEMA_WRITE_ADVISORY_FENCE_TRANSACTION
        : undefined;
      const attempt = (): Promise<T> =>
        openCommittingTransaction(transactionConfig, false, async (tx) => {
          await acquireSchemaWriteFence(tx, graphId, fence, {
            kind: "read-with-lock",
          });
          // Schema writes run DDL: over an allocation, where it lives.
          await bindSchemaWriteSessionToAllocation(tx);
          // The fence resolved above is held here, so the schema-write-capable
          // InternalOperationBackend is used intentionally (see its type).
          const { backend: txBackend, drainAndClose } =
            createTransactionBackend({
              factory: transactionBackendFactory,
              db: tx,
              rootDb:
                isFirstParty && !isPostgresTransactionHandle(db) ?
                  db
                : undefined,
              serializedResource,
              connection: nestedTransactionConnection,
              adapterOptions,
              capabilities,
              contributionMaterializer: ctx.contributionMaterializer,
              contributionMaterializationsTable:
                tables.contributionMaterializations,
              isFirstParty,
              gateFulltext: false,
            });
          // `executeSchemaDdl` forwards any SQL text, transaction control
          // included: the view handed to code TypeGraph does not own (a
          // preflight, a public `schemaWriteTransaction` callback)
          // releases control of the transaction before its statement is
          // sent.
          registerRawSqlReleasingView(
            txBackend,
            deriveBackend(txBackend, {
              executeSchemaDdl(ddl: string): Promise<void> {
                releaseNativeTransaction(tx);
                return txBackend.executeSchemaDdl(ddl);
              },
            }),
          );
          return refuseDoomedCommit(
            txBackend,
            () => fn(txBackend),
            drainAndClose,
            body,
          );
        });

      if (!isOptimisticRetryTier(fenceTarget)) return attempt();
      return runRetriedUnit(
        {
          operation: "runSchemaWriteTransaction",
          attempts: OPTIMISTIC_RETRY_ATTEMPTS,
          target: fenceTarget,
        },
        attempt,
      );
    }

    // Shared by `transaction()` (TypeGraph opens the tx), `adoptTransaction()`
    // (#134 — the caller already opened it) and schema adoption: bind a
    // tx-scoped backend to the *literal* `tx` client. `isFirstParty` is
    // threaded explicitly rather than closing over the outer alias: an
    // adopted transaction passes `false` regardless of this profile's own
    // standing, since its lifetime is the caller's, not one TypeGraph has
    // audited.
    function bindTransaction(
      tx: AnyPgTransaction,
      binding: Readonly<{
        isFirstParty: boolean;
        gateFulltext: boolean;
        connection?: object | undefined;
      }>,
    ): BoundTransactionBackend {
      return createTransactionBackend({
        factory: transactionBackendFactory,
        db: tx,
        rootDb:
          binding.isFirstParty && !isPostgresTransactionHandle(db) ?
            db
          : undefined,
        serializedResource,
        connection: binding.connection,
        adapterOptions,
        capabilities,
        contributionMaterializer: ctx.contributionMaterializer,
        contributionMaterializationsTable: tables.contributionMaterializations,
        isFirstParty: binding.isFirstParty,
        gateFulltext: binding.gateFulltext,
      });
    }

    /** A business transaction's backend: fulltext gated on the durable marker (a cached SELECT, never DDL). */
    function bindTransactionBackend(
      tx: AnyPgTransaction,
      txIsFirstParty: boolean,
      connection?: object,
    ): Readonly<{
      backend: TransactionBackend;
      drainAndClose: () => Promise<void>;
    }> {
      return bindTransaction(tx, {
        isFirstParty: txIsFirstParty,
        gateFulltext: true,
        connection,
      });
    }

    /** Schema adoption's ungated backend over the caller's transaction. */
    function bindPrivilegedTransactionBackend(
      tx: AnyPgTransaction,
    ): InternalOperationBackend {
      return bindTransaction(tx, { isFirstParty: false, gateFulltext: false })
        .backend;
    }

    function adoptTransaction(
      externalTx: AnyPgTransaction,
      forStore: boolean,
    ): TransactionBackend {
      // #134: cross-store atomicity is unsafe without real rollback —
      // the caller's relational write on `externalTx` *would* still
      // commit even though the graph write could not be undone. Refuse
      // loudly rather than silently degrade.
      if (!capabilities.execution.interactiveTransactions) {
        throw new ConfigurationError(
          "Cross-store atomicity is unavailable on this Postgres backend: " +
            "its driver does not support transactions (drizzle-orm/neon-http, " +
            "Cloudflare D1). Adopting an external transaction here would let " +
            "the caller's relational write commit with no way to roll back " +
            "the graph write. Use a node-postgres or neon-serverless " +
            "(Pool/WebSocket) connection for cross-store transactions.",
          {
            backend: "postgres",
            capability: "execution.interactiveTransactions",
            supportsInteractiveTransactions: false,
          },
        );
      }
      assertAdoptedDialect(externalTx, isPostgresTransactionHandle, "postgres");
      assertNativeAdoptionLive(
        postgresNativeHandle(externalTx, serializedResource),
      );
      // The caller owns BEGIN/COMMIT/ROLLBACK via its own
      // `db.transaction(...)`. We adopt the literal `tx` client and run
      // pure DML on it — no transaction is opened or closed here, and no
      // DDL is emitted inside the caller's business transaction.
      //
      // Statements still serialize onto the pinned connection, but the queue
      // is never closed: only the caller knows when their transaction ends,
      // so it is on them to await every graph write before committing.
      // `false` regardless of this profile's own first-party standing:
      // the caller opened this transaction, its lifetime is not one
      // TypeGraph has audited, and it must not qualify for the
      // dialect-derivation fallback or the lazy schema-fence lease.
      // Each member holds its admission from its first statement to its
      // last (`holdBindingMembers`).
      const adopted = bindTransactionBackend(externalTx, false).backend;
      const held = holdBindingMembers(adopted, forStore);
      return held === adopted ? adopted : (
          carryAtomicMutationSessionRegistration(adopted, held)
        );
    }

    const publicAdoptTransaction = (externalTx: AnyPgTransaction) =>
      adoptTransaction(externalTx, false);

    async function schemaWriteTransaction<T>(
      graphId: string,
      fn: (tx: SchemaWriteTransactionBackend) => Promise<T>,
      options?: InternalSchemaWriteTransactionOptions,
    ): Promise<T> {
      // The callback's `executeSchemaDdl` forwards whatever SQL it is
      // given: it releases control of the transaction, unless the caller
      // is TypeGraph sending only DDL it generated.
      const ownDdl = sendsOwnSchemaDdl(options);
      return runSchemaWriteTransaction(graphId, (target) =>
        fn(ownDdl ? target : resolveRawSqlReleasingView(target)),
      );
    }
    if (isFirstParty && !transactionScoped)
      registerOwnedSchemaWriteOpener(schemaWriteTransaction);

    return {
      transactions: {
        async transaction<T>(
          fn: (tx: TransactionBackend) => Promise<T>,
          options?: InternalTransactionOptions,
        ): Promise<T> {
          // The native handle never leaves this method, so it is never released.
          const forward = (tx: TransactionBackend) => fn(tx);
          const open = () =>
            ctx
              .self()
              .transactionWithNative(forward, deferNativeHandle(options));
          return transactionBodyOf(fn) === "typegraph" ?
              openTypeGraphTransaction(forward, open)
            : open();
        },

        async transactionWithNative<T>(
          fn: (tx: TransactionBackend, sql: AnyPgTransaction) => Promise<T>,
          options?: InternalTransactionOptions,
        ): Promise<T> {
          const body = transactionBodyOf(fn);
          // #134/#135: NO DDL or ensure here. The tx-scoped backend's
          // fulltext-touching methods assert the durable contribution
          // marker (one cached SELECT — never DDL) at point of use, exactly
          // like the non-tx wrappers. A transaction that never touches
          // fulltext never asserts; one that does runs pure DML against an
          // already-materialized table, with the "no DDL in the business
          // transaction" guarantee backed by the durable fact.
          const temporaryWrites =
            options?.temporaryWrites === INTERNAL_TEMPORARY_WRITES;
          if (temporaryWrites && options.accessMode !== "read_only") {
            throw new ConfigurationError(
              "Temporary-write transactions must be semantically read-only.",
              { dialect: "postgres" },
            );
          }
          const txConfig =
            (
              options?.isolationLevel !== undefined ||
              options?.accessMode !== undefined ||
              temporaryWrites
            ) ?
              {
                ...(options.isolationLevel === undefined ?
                  {}
                : {
                    isolationLevel: options.isolationLevel.replace("_", " ") as
                      | "read uncommitted"
                      | "read committed"
                      | "repeatable read"
                      | "serializable",
                  }),
                ...(options.accessMode === undefined && !temporaryWrites ?
                  {}
                : {
                    accessMode:
                      temporaryWrites ?
                        ("read write" as const)
                      : (requireDefined(options.accessMode).replace(
                          "_",
                          " ",
                        ) as "read only" | "read write"),
                  }),
              }
            : undefined;

          const releases = !defersNativeHandle(options);
          return openCommittingTransaction(txConfig, releases, async (tx) => {
            const { backend: txBackend, drainAndClose } =
              bindTransactionBackend(
                tx,
                isFirstParty,
                nestedTransactionConnection,
              );
            // Over a pool or client this backend issued the BEGIN and will
            // end the transaction, so a transaction-local setting a unit on
            // it changes ends with it. Over a caller transaction `tx` is a
            // savepoint whose RELEASE keeps such a setting, so it records
            // nothing and the unit restores what it changes.
            if (!isPostgresTransactionHandle(db)) {
              recordTypeGraphOwnedTransaction(txBackend);
              markCommitOutcomeManaged(txBackend);
            }
            const target =
              options?.accessMode === "read_only" ?
                carryAtomicMutationSessionRegistration(
                  txBackend,
                  holdBindingMembers(txBackend),
                )
              : txBackend;
            const invoke = () =>
              fn(
                markSchemaFencedInsertEligibleUnderFence(target, fencePlan),
                nativeHandleForCallback(tx, options),
              );
            return refuseDoomedCommit(
              txBackend,
              transactionScoped && txConfig !== undefined ?
                () =>
                  assertPostgresSavepointOptions(
                    txBackend,
                    options?.isolationLevel,
                    temporaryWrites ? "read_write" : options?.accessMode,
                  ).then(invoke)
              : invoke,
              drainAndClose,
              body,
            );
          });
        },

        adoptTransaction:
          transactionScoped ?
            publicAdoptTransaction
          : registerStoreAdopter(publicAdoptTransaction, (externalTx) =>
              adoptTransaction(externalTx, true),
            ),

        ...(capabilities.execution.interactiveTransactions ?
          {
            adoptSchemaWriteTransaction:
              async function adoptSchemaWriteTransaction(
                externalTx: AnyPgTransaction,
                graphId: string,
                options: Readonly<{ waitBudgetMs: number }>,
              ): Promise<AdoptedSchemaWriteTransaction> {
                if (!capabilities.execution.interactiveTransactions) {
                  throw new ConfigurationError(
                    "Schema-write adoption requires an interactive PostgreSQL transaction.",
                    { capability: "execution.interactiveTransactions" },
                  );
                }
                assertAdoptedDialect(
                  externalTx,
                  isPostgresTransactionHandle,
                  "postgres",
                );
                const adoptedHandle = postgresNativeHandle(
                  externalTx,
                  serializedResource,
                );
                assertNativeAdoptionLive(adoptedHandle);
                if (
                  !Number.isSafeInteger(options.waitBudgetMs) ||
                  options.waitBudgetMs <= 0
                ) {
                  throw new ConfigurationError(
                    "Schema fence waitBudgetMs must be a positive finite integer.",
                    { waitBudgetMs: options.waitBudgetMs },
                  );
                }
                const schemaFencePlan = resolveWriteFencePlan(fenceTarget);
                if (
                  schemaFencePlan.kind !== "lock" &&
                  schemaFencePlan.kind !== "row"
                ) {
                  throw new ConfigurationError(
                    "Schema adoption requires a database-enforced PostgreSQL schema fence on the caller's session.",
                    {
                      capability: "schemaWriteAdoption.fence",
                      fenceKind: schemaFencePlan.kind,
                    },
                  );
                }

                // From the liveness probe until the active schema is read under
                // the fence, the adoption is one call of the caller's
                // transaction (`admitRootSchemaWriteAdoption`, refused as an
                // adoption, as every adoption is): a unit another backend over
                // the same handle tried to open in between would hold the fence
                // inside its savepoint, and its rollback would release the fence
                // under the privileged backend this returns. The probe is this
                // call's own unit.
                return admitRootSchemaWriteAdoption(adoptedHandle, async () => {
                  // SAVEPOINT refuses outside an explicit transaction. Release it
                  // immediately: this proves the literal pinned session is active,
                  // without opening another transaction or changing application data.
                  // The scope issues nothing, so no driver scope is needed to
                  // attribute a failure inside it. The probe is a savepoint on
                  // the caller's transaction, so it is a unit of it, and its
                  // refusal is the call's own, never a dead-session verdict.
                  try {
                    await runRootSavepointUnit(adoptedHandle, () =>
                      runSessionSavepoint(
                        {
                          executeControl: (statement) =>
                            transactionHandleDispatch(externalTx).execute(
                              sql.raw(statement),
                            ),
                        },
                        "typegraph_schema_adoption_probe",
                        () =>
                          Promise.resolve({
                            action: "release",
                            value: undefined,
                          }),
                      ),
                    );
                  } catch (error) {
                    if (error instanceof TransactionCallRefusedError)
                      throw error;
                    throw new ConfigurationError(
                      "Schema adoption requires a live caller-owned PostgreSQL transaction on this session.",
                      { capability: "postgres.activeNativeTransaction" },
                      { cause: error },
                    );
                  }

                  const privilegedBackend =
                    bindPrivilegedTransactionBackend(externalTx);
                  const schemaVersionsTableName = getTableName(
                    tables.schemaVersions,
                  );
                  if (
                    !(await privilegedBackend.tableExists(
                      schemaVersionsTableName,
                    ))
                  ) {
                    throw new ConfigurationError(
                      "Schema adoption requires TypeGraph bootstrap storage before the caller transaction.",
                      { tableName: schemaVersionsTableName },
                    );
                  }
                  // The commit this adoption admits must not land on a database
                  // an earlier release still opens. The marker is read on the
                  // caller's session: a root read would wait for the connection
                  // this very transaction holds. A missing marker table is
                  // checked first, since a failed read would abort the caller's
                  // transaction rather than refuse it.
                  assertBaseSchemaVersionCurrent(
                    (
                      (await privilegedBackend.tableExists(
                        getTableName(tables.baseSchemaVersions),
                      ))
                    ) ?
                      await readBaseSchemaVersion(
                        transactionHandleDispatch(externalTx),
                      )
                    : undefined,
                  );

                  const settingAdapter = createTransactionHandleAdapter(
                    externalTx,
                    adapterOptions,
                  );
                  if (allocationSchema !== undefined) {
                    await assertCallerSessionInAllocationSchema(
                      settingAdapter,
                      allocationSchema,
                      "Schema adoption",
                    );
                  }
                  // The caller's transaction outlives a refusal, so its
                  // isolation is read here — already fixed by the statements
                  // above, and before anything is acquired or changed on it —
                  // for the schema fence to refuse before its first statement.
                  const isolationFactExpression =
                    schemaFencePlan.sql.isolationFactExpression;
                  const [setting] = await settingAdapter.execute<
                    Record<string, unknown>
                  >(
                    asCompiledControlRowsSql(
                      isolationFactExpression === undefined ?
                        portableSql`SELECT current_setting('lock_timeout') AS value`
                      : portableSql`SELECT current_setting('lock_timeout') AS value, ${isolationFactExpression()} AS ${portableSql.raw(FENCE_ISOLATION_COLUMN)}`,
                    ),
                  );
                  const previousTimeout =
                    typeof setting?.["value"] === "string" ?
                      setting["value"]
                    : undefined;
                  const callerTimeout =
                    previousTimeout === undefined ? undefined : (
                      postgresLockTimeoutMilliseconds(previousTimeout)
                    );
                  if (
                    callerTimeout === undefined ||
                    previousTimeout === undefined
                  ) {
                    throw new ConfigurationError(
                      "Cannot preserve this transaction's PostgreSQL lock_timeout setting.",
                      { lockTimeout: previousTimeout },
                    );
                  }

                  const deadline = performance.now() + options.waitBudgetMs;
                  let phase: "schema-advisory" | "schema-row" =
                    "schema-advisory";
                  // The caller's lock_timeout, read above in the isolation
                  // statement, is restored when the fence is taken and when one
                  // of the fence's own deadline checks refuses it: each refusal
                  // is thrown between statements, with none in flight and the
                  // transaction not aborted, so the caller may go on with it.
                  // Any other failure takes no restore: an engine error has
                  // aborted the session, and a driver-side failure (a client
                  // query timeout) can leave the fence statement still running
                  // on it. The refusal stays the error reported even when the
                  // restore fails; the documented response to it is to roll
                  // the transaction back.
                  await withTransactionLocalSettings(
                    { execute: (query) => settingAdapter.execute(query) },
                    "unit",
                    async (settings) => {
                      try {
                        await acquireSchemaWriteFence(
                          externalTx,
                          graphId,
                          schemaFencePlan,
                          {
                            kind: "observed",
                            acquisition:
                              readGraphWriteFenceAcquisition(setting),
                          },
                          async (acquisitionPhase) => {
                            phase = acquisitionPhase;
                            const remainingMs = deadline - performance.now();
                            if (remainingMs <= 0) {
                              throw settings.refusal(
                                new SchemaFenceTimeoutError(
                                  graphId,
                                  acquisitionPhase,
                                  options.waitBudgetMs,
                                ),
                              );
                            }
                            const effectiveMs =
                              callerTimeout === 0 ? remainingMs : (
                                Math.min(callerTimeout, remainingMs)
                              );
                            await settings.set({
                              name: "lock_timeout",
                              value: `${Math.max(1, Math.floor(effectiveMs))}ms`,
                            });
                          },
                        );
                      } catch (error) {
                        // A database lock timeout aborts the native transaction.
                        // Do not issue a restore or diagnostic statement on that
                        // failed session.
                        if (isPostgresLockTimeout(error)) {
                          throw new SchemaFenceTimeoutError(
                            graphId,
                            phase,
                            options.waitBudgetMs,
                            error,
                          );
                        }
                        throw error;
                      }
                      // A lock_timeout is per acquisition, so confirm that the
                      // entire ordered advisory/row sequence respected the
                      // caller's deadline.
                      if (performance.now() >= deadline) {
                        throw settings.refusal(
                          new SchemaFenceTimeoutError(
                            graphId,
                            phase,
                            options.waitBudgetMs,
                          ),
                        );
                      }
                    },
                    [{ name: "lock_timeout", previous: previousTimeout }],
                  );

                  const activeSchema =
                    await privilegedBackend.getActiveSchema(graphId);
                  const ensureVectorSlotContributions = (
                    slots: readonly VectorSlot[],
                    slotOptions?: Readonly<{
                      onDrift?: "throw" | "skip";
                    }>,
                  ) =>
                    ensureAdoptedVectorSlots(
                      privilegedBackend,
                      slots,
                      slotOptions,
                      {
                        dialect: "postgres",
                        fenceTarget,
                        vectorStrategy,
                        fulltextStrategy,
                        fulltextTableName: tables.fulltextTableName,
                        markerTableName: getTableName(
                          tables.contributionMaterializations,
                        ),
                        decodeMarkerTimestamp:
                          POSTGRES_CONTRIBUTION_MAT_TIMESTAMPS.decode,
                      },
                    );
                  const adoptedBackend = deriveTransactionSessionBackend(
                    privilegedBackend as unknown as AdoptedSchemaWriteTransaction["backend"],
                    { ensureVectorSlotContributions },
                    { immutable: true },
                  );
                  registerBundledTransactionBackend(adoptedBackend, {
                    skipSnapshot: true,
                  });
                  recordBundledMemberFunction(
                    "ensureVectorSlotContributions",
                    ensureVectorSlotContributions,
                  );
                  registerBundledSavepointControl(adoptedBackend, () =>
                    resolveBundledExecuteStatementForOwner(privilegedBackend),
                  );
                  return {
                    backend: adoptedBackend,
                    activeSchema,
                  };
                });
              },
          }
        : {}),

        schemaWriteTransaction,
      },

      fence: {
        runSchemaWriteTransaction,
      },

      rawSql: {
        execute: ctx.operations.execute,
        ...(ctx.operations.executeRaw === undefined ?
          {}
        : { executeRaw: ctx.operations.executeRaw }),
      },

      maintenance: {
        async refreshStatistics(relations): Promise<void> {
          refuseDirectStatementOnDb();
          // Scoped to TypeGraph-managed tables only — we don't touch
          // unrelated tables in the same database. Without fresh stats
          // after a bulk load the planner can pick a reverse-index scan
          // with a filter (5ms forward traversal instead of 0.5ms) until
          // autovacuum catches up. Sequential per-table statements — see
          // analyzeStatement for why they are never combined.
          const { core, optional } = analyzedTables(
            tableNames,
            fulltextStrategy !== undefined,
            relations,
          );
          for (const tableName of core) {
            await handleDispatch.execute(analyzeStatement(tableName));
          }
          // The recorded and identity relations may be absent on a schema created
          // before recorded-time history or Operational Identity landed
          // (bring-your-own-pool, no DDL re-run). Postgres fails an ANALYZE naming
          // a missing relation, so ANALYZE only the guarded tables that exist.
          const tablePresence = await settleAll(
            optional.map((tableName) => async () => ({
              tableName,
              exists: await guardedTableExists(tableName),
            })),
          );
          const presentGuardedTables = tablePresence
            .filter((entry) => entry.exists)
            .map((entry) => entry.tableName);
          for (const tableName of presentGuardedTables) {
            await handleDispatch.execute(analyzeStatement(tableName));
          }
        },
      },

      ...((
        capabilities.execution.interactiveTransactions &&
        executionAdapter.executeCompiled !== undefined
      ) ?
        {
          async trustedImport<T>(
            fn: (session: TrustedImportSession) => Promise<T>,
            options_?: TrustedImportOptions,
          ): Promise<T> {
            // The import body is TypeGraph's own code.
            const importBody = async (
              tx: TransactionBackend,
              rawSql: AnyPgTransaction,
            ): Promise<T> => {
              if (options_?.schemaWrite !== undefined) {
                await requireDefined(tx.lockSchemaVersionForWrite)({
                  ...options_.schemaWrite,
                });
              }
              // The import's raw statements are dispatches of the owned
              // transaction: admitted on the transaction's own slot, bound
              // to its native state here because no Store gate wraps it,
              // and refused once the transaction's binding closes.
              const trustedExecutionAdapter = createPostgresExecutionAdapter(
                rawSql,
                {
                  ...adapterOptions,
                  useTransactionClient: true,
                  scope: { kind: "transaction-backend", backend: tx },
                },
              );
              const executeCompiled =
                trustedExecutionAdapter.executeCompiled?.bind(
                  trustedExecutionAdapter,
                );
              if (executeCompiled === undefined) {
                throw new ConfigurationError(
                  "Trusted import could not bind raw execution to the PostgreSQL transaction.",
                  { capability: "trustedImport", dialect: "postgres" },
                );
              }
              const trustedTx = deriveBackend(tx, {
                executeRaw<T>(
                  sqlText: string,
                  params: readonly unknown[],
                ): Promise<readonly T[]> {
                  return executeCompiled<T>({ params, sql: sqlText });
                },
              });
              await lockPostgresTrustedImportTables(trustedTx, tableNames);
              await assertTrustedImportDatabaseEmpty(trustedTx, tableNames);
              const indexDefinitions = await suspendPostgresSecondaryIndexes(
                trustedTx,
                tableNames,
                allocationSchema,
              );
              const result = await fn(
                createPostgresTrustedImportSession(trustedTx, tableNames),
              );
              await restoreSecondaryIndexes(trustedTx, indexDefinitions);
              await analyzeImportedTables(trustedTx, tableNames);
              return result;
            };
            return openTypeGraphTransaction(importBody, () =>
              ctx.self().transactionWithNative(
                importBody,
                // The raw handle carries only the import's own statements;
                // the session handed to `fn` exposes none.
                deferNativeHandle(undefined),
              ),
            );
          },
        }
      : {}),

      extensions: {
        ensureExtension: (name) =>
          ensureDatabaseExtension(capabilities, fencePlan, name),
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the member callers written against 0.47 still probe
        ensureTrigramExtension(): Promise<void> {
          return ensureDatabaseExtension(capabilities, fencePlan, "pg_trgm");
        },
        async claimIndexMaterialization(
          params: ClaimIndexMaterializationParams,
        ): Promise<boolean> {
          refuseDirectStatementOnDb();
          const t = tables.indexMaterializations;
          // Atomic claim: insert a fresh claim row, or take over an existing
          // row only when no live claim is on it (NULL or lease-expired
          // building_since). The WHERE on the conflict update makes losing
          // racers see zero returned rows — the row's own atomicity is the
          // mutex, so this works identically through pools and across
          // processes (unlike session advisory locks, which pin a
          // connection).
          const rows = await handleDispatch.execute(sql`
            INSERT INTO ${t} (
              "index_name", "graph_id", "entity", "kind", "signature",
              "schema_version", "last_attempted_at", "building_since",
              "claim_token"
            )
            VALUES (
              ${params.indexName}, ${params.graphId}, ${params.entity},
              ${params.kind}, ${params.signature}, ${params.schemaVersion},
              now(), now(), ${params.token}
            )
            ON CONFLICT ("index_name") DO UPDATE SET
              "building_since" = now(),
              "claim_token" = EXCLUDED."claim_token"
            WHERE ${t}."building_since" IS NULL
               OR ${t}."building_since" < now() - (${params.leaseMs} * interval '1 millisecond')
            RETURNING "index_name"
          `);
          const result = rows;
          const returned =
            Array.isArray(result) ? result : (
              ((result as Readonly<{ rows?: readonly unknown[] }>).rows ?? [])
            );
          return returned.length > 0;
        },

        async releaseIndexMaterializationClaim(
          params: ReleaseIndexMaterializationClaimParams,
        ): Promise<void> {
          refuseDirectStatementOnDb();
          const t = tables.indexMaterializations;
          // Token-guarded: a lease-expired claim taken over by another
          // materializer must not be released by the original holder.
          await handleDispatch.execute(sql`
            UPDATE ${t}
            SET "building_since" = NULL, "claim_token" = NULL
            WHERE "index_name" = ${params.indexName}
              AND "claim_token" = ${params.token}
          `);
        },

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
  const profile: SqlEngineProfile<AnyPgTransaction> = {
    dialect: "postgres",
    fenceSql: postgresFenceSql,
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
    async close(): Promise<void> {
      // Drizzle doesn't expose a close method
      // Users manage connection lifecycle themselves
    },
    assembly: assembleEngine({
      buildOperations,
      lateMembers,
      transactionRoot:
        transactionScoped ?
          {
            handle: postgresNativeHandle(db, serializedResource),
            handleOf: (transaction: unknown) =>
              typeof transaction === "object" && transaction !== null ?
                postgresNativeHandle(transaction, serializedResource)
              : undefined,
          }
        : undefined,
    }),
  };
  // The caller controls a supplied transaction's lifetime. The factory can
  // serialize its statements, but it cannot attest that the transaction was
  // opened under TypeGraph's schema-fence protocol.
  if (transactionScoped) return profile;
  bindRecordedWriteFactory(profile, ({ execution, contributions }) =>
    createPostgresRecordedWrites({
      tables,
      compile: compileStatement,
      execution,
      maxBindParameters:
        declaredCapabilities.maxBindParameters ?? POSTGRES_MAX_BIND_PARAMETERS,
      contributions,
      projections: {
        fulltextTableName: tables.fulltextTableName,
        fulltextStrategy,
        vectorStrategy,
      },
      endpointLock: NODE_ROW_LOCK_CLAUSES.postgres.edgeEndpoint,
      deleteLock: NODE_ROW_LOCK_CLAUSES.postgres.delete,
      restrictedDelete:
        operationStrategy.atomicNodeRefusalConstraints.deleteRestricted,
      toNodeRow,
      toEdgeRow,
    }),
  );
  return registerFirstPartyProfile(profile);
}

/**
 * Returns the client object a Drizzle Postgres database serializes ALL of its
 * statements onto, or `undefined` when statements can run on independent
 * connections.
 *
 * Marked (single connection — an open transaction on one wrapper blocks or
 * captures every other wrapper's statements):
 *
 * - **PGlite** — one in-process WASM Postgres connection.
 * - **A bare `pg` / `@neondatabase/serverless` `Client`** — one owned socket.
 *   An export's `BEGIN ... READ ONLY` stays open across the whole stream, so a
 *   concurrent import's INSERT lands inside it ("cannot execute INSERT in a
 *   read-only transaction").
 * - **A `Pool` whose resolved cap is one connection** — the export checks out the
 *   pool's only connection for the duration, so a concurrent import waits for a
 *   connection that is never released. Every spelling pg-pool resolves into that
 *   cap counts; {@link isSingleConnectionPgPoolCap} owns which ones those are.
 * - **A postgres-js client whose resolved cap is one connection** — the same cap
 *   on a CALLABLE client. postgres-js's `begin` reserves a connection from its
 *   own pool for the transaction, so with a pool of one an export snapshot holds
 *   the only connection every other wrapper's statement needs.
 *   {@link isSingleConnectionPostgresJsCap} owns that driver's reading of a cap,
 *   which is NOT the same decision as pg-pool's.
 *
 * Deliberately NOT marked: a default pool (independent connection per
 * checkout), a postgres-js client at default size (`max` defaults to 10), a
 * neon-http tagged template (session-less HTTP), and anything unrecognized. A
 * false positive refuses legitimate concurrent work, so the predicate requires
 * positive evidence and abstains otherwise. A pool capped at one connection by
 * means other than the cap pg-pool resolves (a global `pg.defaults.max`, a
 * `pg` connection string's `?max=1` — neither of which pg honors, so neither
 * caps anything) is therefore not detected, and a serialized-connection import
 * there still fails the way it did before this guard existed.
 */
function getSerializedPostgresClient(db: AnyPgDatabase): object | undefined {
  const pgliteClient = getPgliteClient(db);
  if (pgliteClient !== undefined) return pgliteClient;
  const client: unknown = (db as Readonly<{ $client?: unknown }>).$client;
  // Callable clients are examined before the object arms: a tagged-template
  // client is a FUNCTION, so `typeof client !== "object"` would drop it before
  // its connection cap was ever read.
  if (typeof client === "function") {
    return isSingleConnectionCallablePgClient(client) ? client : undefined;
  }
  if (typeof client !== "object" || client === null) return undefined;
  const candidate = client as Readonly<Record<string, unknown>>;
  if (!hasFunctionProperty(candidate, "query")) return undefined;
  if (isSingleConnectionPgPool(candidate)) return client;
  return isBarePgClient(candidate) ? client : undefined;
}

/**
 * Whether `db` runs over a pool capped at one connection. Its statements share
 * that connection, but a transaction checks it out: nothing else reaches it
 * until the transaction ends, which is what an atomic batch needs. A bare
 * client has no checkout, so another call's statement could land between a
 * batch's `BEGIN` and `COMMIT`.
 */
function isSingleConnectionPool(db: AnyPgDatabase): boolean {
  const client: unknown = (db as Readonly<{ $client?: unknown }>).$client;
  if (typeof client === "function") {
    return isSingleConnectionCallablePgClient(client);
  }
  return (
    typeof client === "object" &&
    client !== null &&
    hasFunctionProperty(client, "query") &&
    isSingleConnectionPgPool(client)
  );
}

/** Whether a `pg`-shaped client is a pool whose only connection is shared. */
function isSingleConnectionPgPool(
  candidate: Readonly<Record<string, unknown>>,
): boolean {
  // `options` is a pg.Pool member (pg.Client has none), and holds the resolved
  // pool configuration. The default is 10, so an absent/other `max` says
  // nothing; what a cap of one looks like is the cap predicate's decision.
  const options: unknown = candidate["options"];
  if (typeof options !== "object" || options === null) return false;
  return isSingleConnectionPgPoolCap(
    (options as Readonly<Record<string, unknown>>)["max"],
  );
}

/**
 * Whether a pg-pool `options.max` means ONE connection.
 *
 * Numeric 1 is the obvious form. A STRING `"1"` is not a typo: pg-pool's
 * `options.max = options.max || options.poolSize || 10` (pg-pool 3.x
 * `index.js:89`) never coerces, so `new Pool({ max: process.env.PG_MAX })` —
 * and the legacy `new Pool({ poolSize: "1" })`, which lands in the same
 * `options.max` — keeps a string that its own `this._clients.length >=
 * this.options.max` comparison (`index.js:120`) then coerces. The pool really
 * is capped at one.
 *
 * `"5"` is NOT evidence: `1 >= "5"` is false, so that pool genuinely opens five
 * connections. This is the whole reason the decision is per driver — postgres-js
 * reads the identical value differently, and
 * {@link isSingleConnectionPostgresJsCap} owns that reading.
 */
function isSingleConnectionPgPoolCap(value: unknown): boolean {
  return value === 1 || (typeof value === "string" && Number(value) === 1);
}

/**
 * Whether a CALLABLE Postgres client (a tagged-template `Sql`) is capped at one
 * connection, and is therefore one serialized resource for every wrapper over it.
 *
 * Two pieces of positive evidence, both required:
 *
 * - {@link isPostgresJsClient} — the driver identity, owned by the execution
 *   adapter that already discriminates postgres-js from the other callable
 *   client (neon-http). Without it, `options.max` on an unknown callable means
 *   nothing we can act on.
 * - {@link isSingleConnectionPostgresJsCap} — postgres-js exposes its RESOLVED
 *   options on the callable, and its `max` defaults to 10, so only a cap of one
 *   says "every statement lands on the same connection". An absent or larger
 *   `max` abstains: postgres-js at default size hands each `begin` its own
 *   connection and marking it would refuse concurrent work that succeeds.
 *
 * NOT covered: Bun's `SQL`. Nothing in this package positively identifies that
 * driver (the SQLite side recognizes `BunSQLiteSession`; there is no Postgres
 * equivalent), and a cap we cannot attribute to a known driver is not evidence.
 * A `Bun.SQL` capped at one connection remains a known gap (#434).
 */
function isSingleConnectionCallablePgClient(client: unknown): boolean {
  if (client === undefined || client === null) return false;
  // Read before the driver check narrows the type: postgres-js's `Sql` type
  // declares no `options` member, so the property is reached through the
  // untyped client rather than the narrowed one.
  const options: unknown = (client as Readonly<Record<string, unknown>>)[
    "options"
  ];
  if (!isPostgresJsClient(client)) return false;
  if (typeof options !== "object" || options === null) return false;
  return isSingleConnectionPostgresJsCap(
    (options as Readonly<Record<string, unknown>>)["max"],
  );
}

/**
 * Whether a postgres-js `options.max` means ONE connection.
 *
 * postgres-js resolves `max` from the options object, the URL query string and
 * the `PGMAX` environment variable. Version 4 coerces it to a number; version 3
 * does not (`max` is absent from its `ints` list, postgres@3.4.9
 * `src/index.js:447`). So `postgres(url + "?max=1")` and `PGMAX=1` yield `1` on
 * version 4 and the STRING `"1"` on version 3. Both are one connection and are
 * marked, exactly as the numeric `postgres(url, { max: 1 })` is.
 *
 * KNOWN, DELIBERATE GAP: on version 3, `[...Array(options.max)]`
 * (`src/index.js:65`) yields length 1 for ANY string, so `postgres(url +
 * "?max=5")` also opens exactly one connection there and can genuinely wedge a
 * stream pair. It is NOT marked, because that is a version 3 bug: on version 4
 * the same configuration is a five-connection pool, and the mark would refuse
 * legitimate concurrent work. This is why the decision
 * is separate from {@link isSingleConnectionPgPoolCap} — the two predicates read
 * the same value with two justifications, and it is those justifications, not
 * the bodies, that will diverge as either driver changes.
 */
function isSingleConnectionPostgresJsCap(value: unknown): boolean {
  return value === 1 || (typeof value === "string" && Number(value) === 1);
}

/** Whether a `pg`-shaped client owns exactly one connection (Client, not Pool). */
function isBarePgClient(candidate: Readonly<Record<string, unknown>>): boolean {
  // Refuse every pool marker first: `Pool` exposes checkout accounting and its
  // resolved `options`; `Client` exposes none of them.
  if (
    candidate["options"] !== undefined ||
    candidate["totalCount"] !== undefined ||
    candidate["idleCount"] !== undefined ||
    candidate["waitingCount"] !== undefined
  ) {
    return false;
  }
  // Positive `pg.Client` evidence: the connection lifecycle pair plus
  // `escapeIdentifier`, which pg defines on Client and not on Pool.
  return (
    hasFunctionProperty(candidate, "connect") &&
    hasFunctionProperty(candidate, "end") &&
    hasFunctionProperty(candidate, "escapeIdentifier")
  );
}

/**
 * Exported for unit tests that assert the marking predicate directly against
 * real `pg` `Client` / `Pool` instances; production code reaches it only
 * through {@link createPostgresBackend}.
 *
 * @internal
 */
export function isSerializedPostgresClient(client: unknown): boolean {
  return (
    getSerializedPostgresClient({
      $client: client,
    } as unknown as AnyPgDatabase) !== undefined
  );
}

/**
 * Memoized "does this server's pgvector support the iterative scan (>= 0.8)?"
 * probe, plus a one-shot warning when it does not.
 *
 * Created once per {@link createPostgresBackend} and shared with every
 * transaction-scoped operation backend, so the probe query runs once and the
 * pre-0.8 warning fires once per backend instance rather than once per
 * `store.transaction()`. The answer is connection-independent
 * (`pg_extension.extversion`), so caching it across connections is sound.
 */
export type IterativeScanProbe = Readonly<{
  isSupported: (
    execAll: <T>(query: SQL) => Promise<readonly T[]>,
  ) => Promise<boolean>;
}>;

/**
 * Exported for unit testing the memoization / warn-once behavior in isolation;
 * production code reaches it only through {@link createPostgresBackend}.
 */
export function createIterativeScanProbe(): IterativeScanProbe {
  let probe: Promise<boolean> | undefined;
  let warned = false;

  function warnUnavailable(version: string): void {
    if (warned) return;
    warned = true;
    if (typeof console === "undefined" || typeof console.warn !== "function") {
      return;
    }
    console.warn(
      `[typegraph] pgvector ${version} has no iterative scan (added in 0.8), ` +
        "so a filtered approximate vector search stays ef_search-bounded and " +
        "can return fewer rows than `limit` while more matches exist. Upgrade " +
        "pgvector to >= 0.8, or use an exact search (`approximate: false`) " +
        "where a full page matters.",
    );
  }

  return {
    isSupported(execAll) {
      // Probing the GUC directly is unreliable — extension GUCs register only
      // once the extension library has loaded into the session, so a fresh
      // pooled connection reports NULL even on 0.8+. `extversion` is truth.
      probe ??= (async () => {
        try {
          const [row] = await execAll<{ v: string | null }>(
            sql`SELECT extversion AS v FROM pg_extension WHERE extname = 'vector'`,
          );
          if (typeof row?.v !== "string") return false;
          const [major = 0, minor = 0] = row.v
            .split(".")
            .map((part) => Number.parseInt(part, 10));
          const supported = major > 0 || (major === 0 && minor >= 8);
          if (!supported) warnUnavailable(row.v);
          return supported;
        } catch (error) {
          // A refused probe read nothing: refuse its caller and probe again
          // on the next search, rather than settle on "unsupported".
          if (error instanceof TransactionCallRefusedError) {
            probe = undefined;
            throw error;
          }
          return false;
        }
      })();
      return probe;
    },
  };
}

type CreatePostgresOperationBackendOptions = Readonly<{
  db: AnyPgDatabase;
  executionAdapter: PostgresExecutionAdapter;
  atomicSqlProgramExecutor?: AtomicSqlProgramExecutor;
  /**
   * Adapter tuning (prepared-statement cache settings). Used to bind a
   * fresh, equivalently-configured adapter to a transaction client when
   * a per-search `efSearch` override opens its own transaction.
   */
  adapterOptions?: PostgresExecutionAdapterOptions | undefined;
  operationStrategy: ReturnType<typeof createPostgresOperationStrategy>;
  tableNames: ResolvedSqlTableNames;
  capabilities: BackendCapabilities;
  /**
   * Active fulltext strategy (`tsvectorStrategy` unless overridden), or
   * `undefined` when fulltext support is disabled (`fulltext: false`).
   */
  fulltextStrategy: FulltextStrategy | undefined;
  /**
   * Active vector strategy (`pgvectorStrategy` unless overridden), or
   * `undefined` when vector support is disabled (`vector: false`).
   */
  vectorStrategy: VectorStrategy | undefined;
  /**
   * Durable-marker materializer. Root operations use the root instance;
   * transaction operations receive a read gate bound to their pinned session
   * and its own cache, so an earlier transaction snapshot cannot reuse a
   * marker witnessed by another session.
   */
  contributionMaterializer: ContributionMaterializer;
  /**
   * Shared pgvector iterative-scan probe (memoized version check + one-shot
   * pre-0.8 warning). Owned by the top-level backend and reused by every
   * transaction backend so the warning fires once per backend instance.
   */
  iterativeScanProbe: IterativeScanProbe;
  schemaVersionsTable: PostgresTables["schemaVersions"];
  /**
   * The factory's shared write-fence target. `lockSchemaVersionForWrite`
   * resolves its plan instead of taking `FOR SHARE` unconditionally,
   * so a managed write and the schema commit it fences against read the
   * same decision.
   */
  fenceTarget: WriteFenceTarget;
  /** Whether this operation backend is bound to an explicit transaction. */
  transactionScoped: boolean;
  /**
   * The root backend's own `catalog` bag, threaded through so this call
   * exposes the SAME object rather than building a second one from `db` /
   * `executionAdapter` — see `EngineProvisioning.catalog`. Omitted on the
   * transaction-scoped call, which has no root bag to share and instead
   * builds its own probes bound to the transaction's own session.
   */
  catalog?: BackendCatalogProbes | undefined;
  /**
   * True when this backend came directly from a bundled PostgreSQL factory
   * (`createPostgresBackend` or `createPostgresTransactionBackend`) rather than
   * a derived profile, so PostgreSQL `LOCK TABLE ... NOWAIT` is guaranteed.
   * Governs only the transaction-scoped `drainTables` seam (used by the
   * provenance sidecar claim); `clear()` stays on `isFirstPartyFactory`.
   */
  bundledTableDrainNowait?: boolean | undefined;
  /** The allocation schema the backend's tables are bound to, if any; its catalog probes read there. */
  allocationSchema?: string | undefined;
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

type CreatePostgresTransactionBackendOptions = Readonly<{
  /** The connection's transaction backend factory (`createPostgresTransactionBackendFactory`). */
  factory: PostgresTransactionBackendFactory;
  db: AnyPgDatabase;
  /** See {@link PostgresOperationContext.rootDb}. */
  rootDb?: AnyPgDatabase | undefined;
  /**
   * The physical connection `db` runs on, the identity of its statement
   * queue. Required when `db` is a savepoint scope on an enclosing
   * transaction (a transaction opened by a transaction-scoped backend): the
   * driver may hand that scope a client object of its own (postgres-js does),
   * yet every statement still shares the enclosing transaction's connection
   * and must share its queue. Absent: the client `db` itself is pinned to.
   */
  connection?: object | undefined;
  /**
   * The root backend's own `serializedResource` declaration, so the native
   * transaction record names the connection the audit names
   * (`resolveConnectionIdentity`).
   */
  serializedResource: SerializedResourceDeclaration | undefined;
  adapterOptions?: PostgresExecutionAdapterOptions;
  capabilities: BackendCapabilities;
  /** Root materializer, rebound to this transaction's marker reads below. */
  contributionMaterializer: ContributionMaterializer;
  contributionMaterializationsTable: PostgresTables["contributionMaterializations"];
  /**
   * Whether the transaction handle this call builds should carry
   * `markFirstPartyFactory` — the caller's own resolved standing, never
   * re-derived here. `false` on the `adoptTransaction` path regardless of
   * the profile's own standing: an adopted transaction's lifetime is the
   * caller's, not one TypeGraph has audited.
   */
  isFirstParty: boolean;
  /**
   * Whether fulltext members assert the durable marker on this
   * transaction's session before running. Schema writes and adoption
   * provisioning run ungated.
   */
  gateFulltext: boolean;
}>;

/** One transaction-local GUC override applied around a vector SELECT. */
type SearchGucOverride = Readonly<{ name: string; value: string }>;

type VectorSearchRow = Readonly<{ node_id: string; score: number }>;

/** The members of {@link CreatePostgresOperationBackendOptions} one connection's operation backends share. */
type PostgresOperationConstants = Omit<
  CreatePostgresOperationBackendOptions,
  | "db"
  | "executionAdapter"
  | "atomicSqlProgramExecutor"
  | "capabilities"
  | "contributionMaterializer"
>;

/**
 * What one operation backend object's members execute on: the root
 * connection's, or one pinned transaction session's. Never read while a
 * group builds, only when a member runs.
 */
type PostgresOperationContext = Readonly<{
  db: AnyPgDatabase;
  executionAdapter: PostgresExecutionAdapter;
  /** Absent on a session whose pinned client exposes no compiled path. */
  atomicSqlProgramExecutor: AtomicSqlProgramExecutor | undefined;
  /** The connection's capabilities, scoped to this session's atomic batch. */
  capabilities: BackendCapabilities;
  /**
   * Durable-marker materializer. Root operations use the root instance;
   * transaction operations receive a read gate bound to their pinned session
   * and its own cache, so an earlier transaction snapshot cannot reuse a
   * marker witnessed by another session.
   */
  contributionMaterializer: ContributionMaterializer;
  observeEdgeInsertAbort: ((error: unknown) => void) | undefined;
  /**
   * The root Drizzle database that opened this transaction, when opened by a
   * first-party root PostgreSQL backend (never on a transaction-scoped backend
   * over a caller's transaction or an adopted transaction). Threaded into both
   * `transaction` (for root `store.clear()`) and `runSchemaWriteTransaction`
   * (for the provenance sidecar claim) so the shared zero-lock waiter can run
   * after a failed transaction has rolled back and released all locks.
   */
  rootDb: AnyPgDatabase | undefined;
  /** The fulltext point-of-use gate this binding applies; absent on an ungated path. */
  fulltextGate: FulltextGate | undefined;
  /** The object these members are built for. */
  self: () => InternalOperationBackend;
  /** Built once per object, by the first group or registration that needs it. */
  helpers: () => PostgresOperationHelpers;
}>;

type PostgresOperationBinding = Omit<PostgresOperationContext, "helpers">;

/** The statement primitives and fences one operation backend's members execute through. */
type PostgresOperationHelpers = Readonly<{
  batchConfig: ReturnType<typeof computePostgresBatchChunkSizes>;
  execAll: <T>(query: ExecutableSql) => Promise<readonly T[]>;
  execGet: <T>(query: ExecutableSql) => Promise<T | undefined>;
  execRun: (query: ExecutableSql) => Promise<void>;
  vectorSearchGucOverrides: (
    params: Pick<VectorSearchParams, "efSearch" | "indexType">,
  ) => Promise<readonly SearchGucOverride[]>;
  runVectorSearch: <Row = VectorSearchRow>(
    overrides: readonly SearchGucOverride[],
    query: ExecutableSql,
  ) => Promise<readonly Row[]>;
  lockActiveSchemaVersion: (graphId: string) => Promise<number | undefined>;
  lockSchemaVersionForClear: SchemaClearFence;
  drainTablesNowait: TableDrainRunner;
}>;

function createPostgresOperationContext(
  constants: PostgresOperationConstants,
  binding: PostgresOperationBinding,
): PostgresOperationContext {
  let helpers: PostgresOperationHelpers | undefined;
  return {
    ...binding,
    helpers: () =>
      (helpers ??= createPostgresOperationHelpers(constants, binding)),
  };
}

function createPostgresOperationHelpers(
  constants: PostgresOperationConstants,
  binding: PostgresOperationBinding,
): PostgresOperationHelpers {
  const {
    adapterOptions,
    allocationSchema,
    tableNames,
    vectorStrategy,
    iterativeScanProbe,
    schemaVersionsTable,
    fenceTarget,
    transactionScoped,
  } = constants;
  const { db, executionAdapter, capabilities, rootDb, self } = binding;
  // Route through the execution adapter so driver-specific result shapes
  // (`{rows}` for node-postgres / neon-serverless; bare array for
  // postgres-js) are normalized in one place.
  async function execAll<T>(query: ExecutableSql): Promise<readonly T[]> {
    return executionAdapter.execute<T>(query);
  }

  async function execGet<T>(query: ExecutableSql): Promise<T | undefined> {
    const rows = await executionAdapter.execute<T>(query);
    return rows[0];
  }

  async function execRun(query: ExecutableSql): Promise<void> {
    await executionAdapter.execute(query);
  }

  // `hnsw.iterative_scan` exists on pgvector >= 0.8. The probe + "warn once"
  // state lives on the top-level backend and is SHARED with every
  // transaction-scoped operation backend (see `iterativeScanProbe` in the
  // options), so a pre-0.8 server is probed and warned about once per backend
  // instance — not once per `store.transaction()`.
  function pgvectorIterativeScanSupported(): Promise<boolean> {
    return iterativeScanProbe.isSupported(execAll);
  }

  /**
   * The transaction-local GUC overrides for one vector search:
   *
   * - `hnsw.ef_search` when the caller supplied `efSearch` (validated
   *   upstream; whether it may be applied at all — and under which parameter
   *   name — is {@link resolveEfSearchOverride}, the predicate the SQLite
   *   backend reads too, which refuses a non-HNSW slot and a transactionless
   *   driver where `SET LOCAL` cannot be scoped).
   * - `hnsw.iterative_scan = strict_order` on HNSW slots (pgvector >= 0.8):
   *   the search SQL constrains results to live candidate nodes (and
   *   optionally `minScore`), and a plain HNSW scan yields only `ef_search`
   *   candidates BEFORE those filters — so a filter-heavy neighborhood can
   *   under-fill top-k. The iterative scan keeps yielding until `LIMIT`
   *   rows pass or it hits `hnsw.max_scan_tuples` — better recall, not a
   *   full-page guarantee. `strict_order` preserves the distance ordering the
   *   plan relies on (`relaxed_order` may emit slightly out of order beneath
   *   our LIMIT). On pgvector < 0.8 the search stays `ef_search`-bounded and
   *   the backend warns once (see `warnIterativeScanUnavailable`).
   * - `ivfflat.iterative_scan = relaxed_order` on IVFFlat slots (same
   *   pgvector floor): IVFFlat has no strict_order mode, so the strategy's
   *   IVFFlat search SQL re-sorts the relaxed candidate set inside a
   *   MATERIALIZED wrapper (see `buildSearch`) to restore exact ordering.
   */
  async function vectorSearchGucOverrides(
    params: Pick<VectorSearchParams, "efSearch" | "indexType">,
  ): Promise<readonly SearchGucOverride[]> {
    const overrides: SearchGucOverride[] = [];
    const efSearchParameter = resolveEfSearchOverride({
      efSearch: params.efSearch,
      indexType: params.indexType,
      tuning: vectorSearchFrontierTuning(vectorStrategy),
      interactiveTransactions: capabilities.execution.interactiveTransactions,
      dialect: "PostgreSQL",
      engine: vectorStrategy?.name ?? "this backend",
    });
    if (efSearchParameter !== undefined) {
      overrides.push({
        name: efSearchParameter,
        value: String(params.efSearch),
      });
    }
    if (
      params.indexType === "hnsw" &&
      capabilities.execution.interactiveTransactions &&
      (await pgvectorIterativeScanSupported())
    ) {
      overrides.push({ name: "hnsw.iterative_scan", value: "strict_order" });
    }
    if (
      params.indexType === "ivfflat" &&
      capabilities.execution.interactiveTransactions &&
      (await pgvectorIterativeScanSupported())
    ) {
      overrides.push({
        name: "ivfflat.iterative_scan",
        value: "relaxed_order",
      });
    }
    return overrides;
  }

  /**
   * Runs the vector SELECT, applying the given GUC overrides
   * transaction-locally. `SET LOCAL` semantics (via
   * `set_config(name, value, is_local => true)`, the parameterizable form)
   * only take effect inside an explicit transaction — issued in autocommit
   * they roll off with the statement and the next pooled query (notably
   * under transaction-mode pgbouncer) sees the session default again. So
   * with overrides present we bundle `BEGIN; SET …; SELECT …; COMMIT;`
   * onto one connection. With none we take the unchanged single-statement
   * fast path and open no transaction.
   */
  /**
   * The `SET LOCAL`-scoped vector SELECT, run as one exclusive group on the
   * transaction's connection. See {@link runVectorSearch}.
   */
  async function runVectorSearchGucGroup<Row>(
    overrides: readonly SearchGucOverride[],
    query: ExecutableSql,
  ): Promise<readonly Row[]> {
    const runExclusive = executionAdapter.runExclusive;
    if (runExclusive === undefined) {
      throw new CompilerInvariantError(
        "A transaction-scoped Postgres backend must expose runExclusive; " +
          "its execution adapter was not wrapped by createSerialExecutionAdapter.",
      );
    }
    return runExclusive((connection) =>
      // A failed SELECT takes no restore: it aborts the caller's
      // transaction, whose rollback discards the overrides anyway, and a
      // restore would only fail against it and mask the real error.
      withTransactionLocalSettings(
        { execute: (statement) => connection.execute(statement) },
        "unit",
        async (settings) => {
          for (const override of overrides) {
            // pgvector defines its parameters only when its library loads in
            // the backend process, and a session that has not used a vector
            // value yet has not loaded it: the read of the prior value then
            // reads NULL, and `set_config` plants a placeholder that the
            // library adopts when the SELECT loads it. A placeholder can also
            // read as the empty string, which a `SET LOCAL` that rolled back
            // before the library loaded leaves. The parameters overridden
            // here, an ANN frontier size and iterative-scan modes, never read
            // as empty once defined, so an empty prior is that placeholder,
            // reset to the default rather than assigned "" (which the SELECT's
            // freshly defined parameter rejects with 22023).
            await settings.set({ ...override, emptyMeansUnset: true });
          }
          return connection.execute<Row>(query);
        },
      ),
    );
  }

  async function runVectorSearch<Row = VectorSearchRow>(
    overrides: readonly SearchGucOverride[],
    query: ExecutableSql,
  ): Promise<readonly Row[]> {
    if (overrides.length === 0) {
      return execAll<Row>(query);
    }
    if (isPostgresTransactionHandle(db)) {
      // Already inside the caller's transaction (low-level
      // backend.transaction / adoptTransaction). `executionAdapter` is
      // bound to this tx client, but SET LOCAL persists to the end of the
      // caller's transaction — leaking the override into their later
      // vector searches and breaking the per-search contract. Snapshot
      // the current values, apply the overrides, then restore them once
      // the SELECT has materialized so the overrides stay scoped to this
      // one search.
      //
      // The four steps are ONE critical section, not four serialized
      // statements. A transaction has a single GUC namespace, so two searches
      // that merely take turns interleave as `A snapshot → B snapshot → A set
      // → B set → A select` and `A` runs under `B`'s efSearch. `runExclusive`
      // holds the connection for the whole group; it is always present on a
      // transaction-scoped adapter (see `createTransactionBackend`).
      return runVectorSearchGucGroup(overrides, query);
    }
    return openPostgresEngineTransaction(db, async (tx) => {
      // Bind an equivalently-configured adapter to the tx client so the
      // SELECT keeps the driver result-shape normalization rather than a
      // bespoke execute. A Drizzle transaction carries no `$client`, so this
      // adapter routes through Drizzle's session (no server-side prepared
      // statement) — correct either way, and the statements below are
      // sequential, so they need no serializing wrapper.
      const txAdapter = createTransactionHandleAdapter(tx, adapterOptions);
      // The search is this transaction's only statement, so its end ends the
      // overrides.
      return withTransactionLocalSettings(
        { execute: (statement) => txAdapter.execute(statement) },
        "transaction",
        async (settings) => {
          for (const override of overrides) await settings.set(override);
          return txAdapter.execute<Row>(query);
        },
      );
    });
  }

  /**
   * The managed writer's side of the schema fence: takes the
   * transaction-scoped share lock on the graph's active schema row,
   * returning the version it locked — or `undefined` when the statement found
   * no active row to lock, which at `read committed` does not by itself mean the
   * graph has no active version — see the fence that calls this.
   *
   * Resolves the SAME {@link resolveWriteFencePlan} the schema-commit fence
   * does, and refuses
   * with it: the two halves of one `FOR UPDATE`/`FOR SHARE` contract must
   * never disagree about whether the engine honors row locks.
   *
   * The `FOR SHARE` is not merely a WAIT. This transaction HOLDS it for its
   * remainder, which is what makes the version it just asserted binding
   * through to the writes that follow — a concurrent schema commit's
   * `FOR UPDATE` blocks on it and cannot deactivate the row underneath
   * an in-flight write. Reading the version without the lock would still
   * ASSERT it, and then let the very flip the assertion was checking for
   * land before the write. That is a check-then-write race, not a degraded
   * fence, so `unfenced` is refused here.
   *
   * `engine-serialized` skips the clause instead, and correctly: SQLite's
   * `lockSchemaVersionForWrite` already runs exactly this way, on the
   * strength of the writer slot no concurrent commit can hold.
   *
   * Under `mechanism: "row"` the schema-versions row itself carries no
   * clause — there is no portable `FOR SHARE` to embed — so this instead
   * takes the SAME fence row `acquireSchemaWriteFence` takes on the commit
   * side, as its own statement, before the plain read below. That gives a
   * concurrent commit and a concurrent write the row to contend on, which is
   * what makes the version this read observes binding through to the writes
   * that follow, exactly as holding `FOR SHARE` does under `lock`.
   */
  async function lockActiveSchemaVersion(
    graphId: string,
  ): Promise<number | undefined> {
    const plan = requireWriteFence(
      resolveWriteFencePlan(fenceTarget),
      "The PostgreSQL schema write fence",
      "keyed",
    );
    if (plan.kind === "row") {
      await execRun(
        toDrizzleSql(
          plan.sql.acquireKeyed(SCHEMA_COMMIT_FENCE_NAMESPACE, graphId),
          "postgres",
        ),
      );
    }
    const shareLock = plan.kind === "lock" ? sql`FOR SHARE` : sql``;
    const active = await execGet<{ version: number }>(sql`
      SELECT ${schemaVersionsTable.version} AS version
      FROM ${schemaVersionsTable}
      WHERE ${schemaVersionsTable.graphId} = ${graphId}
        AND ${schemaVersionsTable.isActive} = TRUE
      ${shareLock}
    `);
    return active?.version;
  }

  function resolveClearFencePlan(): WriteFencePlan {
    const resolvedPlan = resolveWriteFencePlan(fenceTarget);
    return resolvedPlan;
  }

  /**
   * Acquires one keyed portable fence row (`namespace:graphId`) under a `row`
   * write-fence plan — shared by Position 0 (`SCHEMA_COMMIT_FENCE_NAMESPACE`),
   * Position 1 (`RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE`), and Position 2
   * (`IDENTITY_ADVISORY_LOCK_NAMESPACE`).
   *
   * - `conflict: "commit-time"` or `mode: "acquire"` uses the portable fence
   *   upsert without PostgreSQL-only `FOR UPDATE NOWAIT` or `lock_timeout`.
   * - `conflict: "wait"` with `mode: "upgrade"` refuses upfront on derived
   *   profiles (`!isFirstPartyFactory(fenceTarget)`) with
   *   `ROW_FENCE_UPGRADE_UNSUPPORTED`, and on bundled PostgreSQL runs a
   *   savepoint-guarded `FOR UPDATE NOWAIT` (plus a 1ms `lock_timeout` bound
   *   for brand-new uncommitted fence rows) surfacing contention as retryable
   *   {@link TransactionConflictError}.
   */
  async function acquireKeyedRowFence(
    plan: Extract<WriteFencePlan, { kind: "row" }>,
    params: Readonly<{
      namespace: string;
      graphId: string;
      mode: SchemaClearFenceMode;
      operation: string;
      savepointName: string;
      unsupportedSuggestion: string;
      runSavepoint: AdmittedFenceSavepointRunner;
    }>,
  ): Promise<GraphWriteFenceAcquisition> {
    const acquireStatement = toDrizzleSql(
      plan.sql.acquireKeyedWithIsolation(params.namespace, params.graphId),
      "postgres",
    );
    if (plan.conflict === "commit-time" || params.mode === "acquire") {
      // Optimistic (`conflict: "commit-time"`) engines resolve conflicts at
      // commit without blocking row-lock waits, and fresh `"acquire"` calls
      // hold no lower-order lock; both use the portable fence upsert without
      // PostgreSQL-only `FOR UPDATE NOWAIT` or `lock_timeout`.
      const row = await execGet<Record<string, unknown>>(acquireStatement);
      return readGraphWriteFenceAcquisition(row);
    }
    // Wait-mode nonblocking row-fence upgrade requires PostgreSQL's
    // `FOR UPDATE NOWAIT` and `lock_timeout` primitives. The portable `row`
    // profile does not guarantee those primitives on derived PostgreSQL-wire
    // engines, so refuse before issuing unsupported SQL.
    if (!isFirstPartyFactory(fenceTarget)) {
      throw new UnsupportedBackendCapabilityError(
        params.operation,
        "nonblocking row-fence lock upgrade",
        {
          code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
          graphId: params.graphId,
          mechanism: "row",
          conflict: plan.conflict,
        },
        params.unsupportedSuggestion,
      );
    }
    const fenceKey = fenceRowKey(params.namespace, params.graphId);
    try {
      return await params.runSavepoint(params.savepointName, async () => {
        // Nonblocking lock on an already-committed fence row: fails
        // immediately with 55P03 if another transaction holds it.
        const fencesTable = sql.identifier(requireDefined(tableNames.fences));
        const locked = await execGet<{ generation: number }>(sql`
          SELECT generation
          FROM ${fencesTable}
          WHERE key = ${fenceKey}
          FOR UPDATE NOWAIT
        `);
        if (locked !== undefined) {
          const row = await execGet<Record<string, unknown>>(acquireStatement);
          return readGraphWriteFenceAcquisition(row);
        }
        // No committed fence row exists yet in our snapshot. A competing
        // transaction may have inserted it uncommitted; bound
        // XactLockTableWait with a 1ms local lock_timeout inside this
        // savepoint so contention surfaces as 55P03 instead of a 40P01
        // deadlock, and restore the caller's lock_timeout on success.
        const setting = await execGet<{ value: string }>(
          sql`SELECT current_setting('lock_timeout') AS value`,
        );
        const previousTimeout = setting?.value;
        await execRun(sql`SELECT set_config('lock_timeout', '1ms', true)`);
        const row = await execGet<Record<string, unknown>>(acquireStatement);
        if (previousTimeout !== undefined) {
          await execRun(
            sql`SELECT set_config('lock_timeout', ${previousTimeout}, true)`,
          );
        }
        return readGraphWriteFenceAcquisition(row);
      });
    } catch (error) {
      if (
        error instanceof SavepointRecoveryFailure ||
        !isPostgresLockTimeout(error)
      ) {
        throw error;
      }
      throw markRetryableConflictError(
        new TransactionConflictError(
          { operation: params.operation, attempts: 1 },
          { cause: error },
        ),
      );
    }
  }

  /**
   * Zero-lock waiter invoked by root retry loops (`store.clear()`,
   * `openProvenanceStore()`) AFTER a failed transaction has completely rolled
   * back and released every lock it held.
   *
   * Opens a fresh `read committed` transaction holding zero locks and probes
   * each relation one at a time behind a savepoint that is ALWAYS rolled back
   * (even on success) so no probe lock is ever retained across tables. On the
   * first contended table (`55P03`), the waiter transaction holds zero locks
   * in the entire database (in-degree 0 in the wait-for graph -> cannot
   * deadlock with any writer on any graph), so it safely blocks on that single
   * table in `mode` until the active writer commits or rolls back, then
   * immediately returns and releases the table lock so the caller can retry
   * cleanly.
   *
   * A table that another session drops meanwhile is no longer contended: the
   * wait is over, and the caller's next attempt reads what exists.
   */
  async function waitForContendedTableDrain(
    rootDatabase: AnyPgDatabase,
    drainTables: readonly string[],
    mode: PostgresTableDrainMode,
  ): Promise<void> {
    try {
      await waitForContendedTable(rootDatabase, drainTables, mode);
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
    }
  }

  async function waitForContendedTable(
    rootDatabase: AnyPgDatabase,
    drainTables: readonly string[],
    mode: PostgresTableDrainMode,
  ): Promise<void> {
    await openPostgresEngineTransaction(
      rootDatabase,
      async (waitTx) => {
        // The contended table is the allocation's, whatever path the pooled
        // connection carries: a schema write pins its session the same way.
        if (allocationSchema !== undefined) {
          await pinAllocationSearchPath(
            waitTx,
            allocationSchema,
            adapterOptions,
          );
        }
        const waitHandle = postgresNativeHandle(waitTx, undefined);
        const waitSession = createPostgresTransactionSession(
          waitTx,
          adapterOptions,
          waitHandle,
        );
        const waitNative = resolveNativeTransactionStateOfHandle(waitHandle);
        const waitDispatch = adoptedHandleDispatch(waitHandle);
        for (const table of drainTables) {
          const nowaitQuery = toDrizzleSql(
            postgresTableDrainSql([table], mode, { nowait: true }),
            "postgres",
          );
          let busy = false;
          // The probe savepoint is this transaction's own recoverable unit: a
          // refused NOWAIT is recorded on it rather than aborting the
          // transaction, and the unit's own `ROLLBACK TO` / `RELEASE` carry
          // its cleanup grant, so the restore is admitted after that failure.
          const recovery: EngineSavepointRecovery & { rolledBack: boolean } = {
            failure: undefined,
            rolledBack: false,
          };
          openEngineSavepointRecovery(waitNative, recovery);
          try {
            await runSessionSavepoint(
              {
                executeControl: (statement) =>
                  waitSession.operation.execute(sql.raw(statement)),
                executeCleanup: async (statement) => {
                  const query = sql.raw(statement);
                  markGateSavepointCleanup(
                    query,
                    statement.startsWith("ROLLBACK") ? "rollback" : "release",
                    waitNative,
                  );
                  try {
                    await waitDispatch.execute(query);
                  } finally {
                    clearGateSavepointCleanup(query);
                  }
                },
                enterDriverScope: waitSession.enterDriverScope,
              },
              "typegraph_clear_drain_probe",
              async () => {
                await waitSession.operation.execute(nowaitQuery);
                // Always roll back the probe savepoint so an uncontended
                // table lock is released immediately before probing the next
                // table (zero locks held across probes).
                return {
                  action: "rollback",
                  value: undefined,
                  cause: undefined,
                };
              },
              () => {
                recovery.rolledBack = true;
              },
            );
          } catch (error) {
            if (
              error instanceof SavepointRecoveryFailure ||
              !isPostgresLockTimeout(error)
            ) {
              throw error;
            }
            busy = true;
          } finally {
            closeEngineSavepointRecovery(waitNative, recovery);
            // A failure the probe's rollback did not restore stays the
            // transaction's: it is doomed, never silently live again.
            if (recovery.failure !== undefined && !recovery.rolledBack) {
              settleMember(
                waitNative,
                "postgres-savepoint",
                "effect",
                undefined,
                false,
                { status: "unrecoverable", error: recovery.failure.cause },
              );
            }
          }
          if (busy) {
            // Zero locks are held in this transaction (in-degree 0 in the
            // wait-for graph), so blocking on this single contended table
            // cannot deadlock with any writer on any graph.
            const waitQuery = toDrizzleSql(
              postgresTableDrainSql([table], mode, { nowait: false }),
              "postgres",
            );
            await waitSession.operation.execute(waitQuery);
            return;
          }
        }
      },
      { isolationLevel: "read committed" },
    );
  }

  function assertClearTableDrainSupported(
    plan: Extract<WriteFencePlan, { kind: "lock" | "row" }>,
    params: SchemaClearFenceParams,
  ): void {
    if (plan.drain !== "table-lock") return;
    const isOptimisticCommitTime =
      plan.kind === "row" && plan.conflict === "commit-time";
    if (isOptimisticCommitTime || isFirstPartyFactory(fenceTarget)) return;
    throw new UnsupportedBackendCapabilityError(
      params.operation,
      "nonblocking clear table-drain",
      {
        code: "CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED",
        graphId: params.graphId,
        mechanism: plan.kind === "lock" ? "advisory" : "row",
        drain: plan.drain,
        mode: params.mode,
      },
      CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED_SUGGESTION,
    );
  }

  /**
   * Shared nonblocking table-drain implementation for bundled PostgreSQL
   * operations (`clear()`, the provenance sidecar claim, identity enablement
   * and the drop of a search table).
   *
   * Callers uphold their own upfront capability contract before entering this
   * helper: `lockSchemaVersionForClear` runs {@link assertClearTableDrainSupported}
   * on `isFirstPartyFactory(fenceTarget)` before any SQL is issued, and
   * `drainTablesNowait` is registered only on bundled PostgreSQL backends
   * (`createPostgresBackend` and `createPostgresTransactionBackend`; derived
   * profiles keep the portable blocking `FenceSql.lockTables` claim path).
   *
   * Runs `LOCK TABLE <tables> IN <mode> NOWAIT` behind the caller's admitted
   * savepoint (or directly, when a refusal ends the caller's transaction: see
   * `drainStorageForDrop`) so a refusal (`55P03`) immediately rolls back any
   * earlier table lock acquired in the multi-table statement and surfaces a
   * retryable {@link TransactionConflictError} marked for the zero-lock waiter
   * retry loop. Optimistic `commit-time` profiles run the blocking table lock
   * without `NOWAIT` (using `postgresTableDrainSql` when `useBundledNowait` is
   * true, or `FenceSql.lockTables` with `optimisticFallbackMode` otherwise).
   */
  async function acquireTableDrain(
    plan: Extract<WriteFencePlan, { kind: "lock" | "row" }>,
    params: Readonly<{
      tables: readonly string[];
      mode: PostgresTableDrainMode;
      useBundledNowait: boolean;
      optimisticFallbackMode:
        "share" | "share-row-exclusive" | "access-exclusive";
      operation: string;
      siteName: string;
      savepointName: string;
      runSavepoint: AdmittedFenceSavepointRunner;
      executeStatement?:
        ((statement: CompiledStatementSql) => Promise<void>) | undefined;
      onDrainTables?: ((tables: readonly string[]) => void) | undefined;
      onDrainWaiter?: ((waiter: () => Promise<void>) => void) | undefined;
    }>,
  ): Promise<void> {
    if (plan.drain !== "table-lock") return;
    const isOptimisticCommitTime =
      plan.kind === "row" && plan.conflict === "commit-time";
    const runStatement =
      params.executeStatement === undefined ?
        (fragment: SqlFragment) => execRun(toDrizzleSql(fragment, "postgres"))
      : (fragment: SqlFragment) =>
          requireDefined(params.executeStatement)(
            asCompiledControlStatementSql(fragment),
          );
    if (isOptimisticCommitTime) {
      const statement =
        params.useBundledNowait ?
          postgresTableDrainSql(params.tables, params.mode, { nowait: false })
        : requireFenceLockTables(plan, params.siteName)(
            params.tables,
            params.optimisticFallbackMode,
          );
      await runStatement(statement);
      return;
    }
    params.onDrainTables?.(params.tables);
    if (params.onDrainWaiter !== undefined && rootDb !== undefined) {
      const waiterRootDb = rootDb;
      const waiterTables = params.tables;
      const waiterMode = params.mode;
      params.onDrainWaiter(() =>
        waitForContendedTableDrain(waiterRootDb, waiterTables, waiterMode),
      );
    }
    const nowaitFragment = postgresTableDrainSql(params.tables, params.mode, {
      nowait: true,
    });
    try {
      await params.runSavepoint(params.savepointName, async () => {
        await runStatement(nowaitFragment);
      });
    } catch (error) {
      if (
        error instanceof SavepointRecoveryFailure ||
        !isPostgresLockTimeout(error)
      ) {
        throw error;
      }
      throw markClearTableDrainConflictError(
        markRetryableConflictError(
          new TransactionConflictError(
            { operation: params.operation, attempts: 1 },
            { cause: error },
          ),
        ),
      );
    }
  }

  /**
   * Position 3: drains concurrent writers on the content relations (`nodes`,
   * `edges`, `uniques`, and `edgeClaims` when provisioned) strictly AFTER
   * Positions 0, 1, and 2 have been acquired — for both unversioned and
   * schema-managed `clear()` calls.
   *
   * Ordinary unversioned (`createStore`) writes take no per-write schema or
   * clear fence (preserving single-statement write fusion, zero-overhead
   * unmanaged `row`-fence concurrency, and the documented offline first-schema
   * installation behavior). Draining on the clear side under
   * `drain: "table-lock"` serializes every clear (managed or unversioned)
   * against concurrent unversioned writers with zero cost to ordinary writes:
   * - `drain: "quiescent"`: takes no table lock (`drain: "none"` is already
   *   refused upfront by `requireWriteFence(..., "drain")`).
   * - Optimistic `conflict: "commit-time"`: runs the portable table lock
   *   statement (`FenceSql.lockTables` has no `NOWAIT` option, and commit-time
   *   engines have no blocking lock waits).
   * - Derived wait-mode profiles (`advisory` or `row` `conflict: "wait"`) with
   *   `drain: "table-lock"`: refused upfront (for BOTH `mode: "acquire"` and
   *   `mode: "upgrade"`) by {@link assertClearTableDrainSupported} before any
   *   isolation or lock SQL is issued, because `FenceSql.lockTables` cannot
   *   guarantee `NOWAIT` and a blocking multi-table lock can deadlock with a
   *   writer that touches `edges` before `nodes`.
   * - Every bundled wait-mode PostgreSQL backend (both `advisory` and `row`
   *   `conflict: "wait"`), for BOTH `mode: "acquire"` AND `mode: "upgrade"`:
   *   runs `EXCLUSIVE MODE NOWAIT` behind the admitted savepoint. PostgreSQL
   *   acquires multi-table locks one at a time, and ordinary writers on any
   *   graph can touch `edges` before `nodes` (e.g. soft-deleting an edge then
   *   creating a node). Using `NOWAIT` behind a savepoint immediately rolls back
   *   and releases any earlier table lock acquired in the statement before
   *   surfacing contention as retryable {@link TransactionConflictError} — so
   *   `tx.clear()` fails fast / retries cleanly without deadlocking, and root
   *   `store.clear()` rolls back all locks, waits zero-lock via
   *   {@link waitForContendedTableDrain}, and retries.
   */
  async function acquireClearTableDrain(
    plan: Extract<WriteFencePlan, { kind: "lock" | "row" }>,
    params: SchemaClearFenceParams,
    onDrainTables: (tables: readonly string[]) => void,
  ): Promise<void> {
    if (plan.drain !== "table-lock") return;
    const edgeClaimsExists = await self().tableExists(tableNames.edgeClaims);
    const drainTables = [
      tableNames.nodes,
      tableNames.edges,
      tableNames.uniques,
      ...(edgeClaimsExists ? [tableNames.edgeClaims] : []),
    ];
    await acquireTableDrain(plan, {
      tables: drainTables,
      mode: "exclusive",
      useBundledNowait: isFirstPartyFactory(fenceTarget),
      optimisticFallbackMode: "access-exclusive",
      operation: params.operation,
      siteName: "lockSchemaVersionForClear",
      savepointName: "typegraph_clear_table_drain",
      runSavepoint: params.runSavepoint,
      onDrainTables,
    });
  }

  /**
   * Transaction-scoped nonblocking table-drain entry point exposed on the
   * clear-fence seam for bundled PostgreSQL backends (`createPostgresBackend`
   * and `createPostgresTransactionBackend`) so lifecycle drains (such as the
   * provenance sidecar claim) reuse {@link acquireTableDrain} and
   * {@link waitForContendedTableDrain} directly.
   */
  async function drainTablesNowait(params: TableDrainParams): Promise<void> {
    if (!transactionScoped) {
      throw new ConfigurationError(
        "Nonblocking table drain requires an explicit PostgreSQL transaction.",
        {
          code: "SCHEMA_WRITE_FENCE_TRANSACTION_REQUIRED",
          graphId: params.graphId,
        },
      );
    }
    const optimisticFallbackMode =
      params.mode === "exclusive" ? "access-exclusive" : params.mode;
    await acquireTableDrain(params.plan, {
      tables: params.tables,
      mode: params.mode,
      useBundledNowait: true,
      optimisticFallbackMode,
      operation: params.operation,
      siteName: params.siteName,
      savepointName: params.savepointName,
      runSavepoint: params.runSavepoint,
      executeStatement: params.executeStatement,
      onDrainWaiter: params.onDrainWaiter,
    });
  }

  /**
   * The exclusive schema fence for clearing a graph on PostgreSQL, returning a
   * staged {@link SchemaClearFenceSession} so Store clear follows the strict
   * global lock order `Position 0 -> Position 1 -> Position 2 -> Position 3`:
   *
   * - **Upfront capability refusal:** before issuing any isolation or lock SQL,
   *   refuses derived wait-mode `row` profiles on `mode: "upgrade"`
   *   (`ROW_FENCE_UPGRADE_UNSUPPORTED`) and derived wait-mode profiles
   *   (`advisory` or `row` `conflict: "wait"`) declaring `drain: "table-lock"`
   *   on BOTH `mode: "acquire"` and `mode: "upgrade"`
   *   (`CLEAR_TABLE_LOCK_NOWAIT_UNSUPPORTED`).
   * - **Position 0 (acquired here):** schema-commit fence (`advisory` +
   *   `schema_versions FOR UPDATE [NOWAIT]`, or `row` fence on
   *   `typegraph:schema-commit`), plus the `expectedVersion` check when
   *   schema-managed. Effective `read_committed` isolation is observed on the
   *   pinned session BEFORE taking any lock under BOTH `lock` and `row` plans
   *   so a stale `REPEATABLE READ` / `SERIALIZABLE` snapshot (or an unprovable
   *   `unknown` isolation) cannot miss concurrent unversioned commits.
   * - **Position 1 (`session.acquireGraphWriteLock`):** per-graph write lock
   *   (`typegraph:recorded-graph-write`), blocking on `"acquire"` or
   *   nonblocking on `"upgrade"`.
   * - **Position 2 (`session.acquireIdentityLock`):** per-graph identity lock
   *   (`typegraph:identity`), blocking on `"acquire"` or nonblocking on
   *   `"upgrade"`.
   * - **Position 3 (`session.drainWriters`):** relation-level writer drain
   *   (`LOCK TABLE ... IN EXCLUSIVE MODE NOWAIT` on bundled wait-mode
   *   PostgreSQL, or portable `lockTables` on optimistic `commit-time` engines)
   *   for BOTH unversioned and schema-managed clears under
   *   `drain: "table-lock"`, strictly after Positions 0, 1, and 2 so
   *   revision-tracked and identity writers never deadlock against the drain
   *   and unversioned commits never tear against a managed clear.
   */
  async function lockSchemaVersionForClear(
    params: SchemaClearFenceParams,
  ): Promise<SchemaClearFenceSession> {
    if (!transactionScoped) {
      throw new ConfigurationError(
        "The schema clear fence requires an explicit PostgreSQL transaction.",
        {
          code: "SCHEMA_WRITE_FENCE_TRANSACTION_REQUIRED",
          graphId: params.graphId,
        },
      );
    }
    const resolvedPlan = resolveClearFencePlan();
    if (
      resolvedPlan.kind === "unfenced" &&
      params.expectedVersion === undefined
    ) {
      return NOOP_SCHEMA_CLEAR_FENCE_SESSION;
    }
    const plan = requireWriteFence(
      resolvedPlan,
      "The PostgreSQL schema clear fence",
      "drain",
    );
    if (
      plan.kind === "engine-serialized" ||
      plan.kind === "caller-serialized"
    ) {
      if (params.expectedVersion !== undefined) {
        const active = await self().getActiveSchema(params.graphId);
        assertActiveSchemaVersion(
          params.graphId,
          params.expectedVersion,
          active?.version ?? 0,
        );
      }
      return NOOP_SCHEMA_CLEAR_FENCE_SESSION;
    }

    // Refuse unsupported fence primitives statically BEFORE observing
    // isolation or acquiring any lock so a refused clear issues zero SQL.
    if (
      plan.kind === "row" &&
      plan.conflict === "wait" &&
      params.mode === "upgrade" &&
      !isFirstPartyFactory(fenceTarget)
    ) {
      throw new UnsupportedBackendCapabilityError(
        params.operation,
        "nonblocking row-fence lock upgrade",
        {
          code: "ROW_FENCE_UPGRADE_UNSUPPORTED",
          graphId: params.graphId,
          mechanism: "row",
          conflict: plan.conflict,
        },
        ROW_FENCE_UPGRADE_UNSUPPORTED_SUGGESTION,
      );
    }
    assertClearTableDrainSupported(plan, params);

    // Observe effective transaction isolation on the pinned session BEFORE
    // acquiring any lock or deleting rows — for BOTH `lock` AND `row` plans.
    // Ordinary unversioned writers never advance `typegraph:schema-commit`,
    // and managed writers under `lock` hold `schema_versions` `FOR SHARE`
    // without modifying it; a snapshot isolation (`repeatable read` or
    // `serializable`) whose snapshot predates another writer's commit can
    // acquire the schema fence and table drain and then miss that writer's
    // newly committed rows during deletion.
    const isolationRow = await execGet<Record<string, unknown>>(
      toDrizzleSql(plan.sql.isolationFact(), "postgres"),
    );
    const observedAcquisition = readGraphWriteFenceAcquisition(isolationRow);
    assertSchemaWriteObservesEarlierWriters(
      params.graphId,
      observedAcquisition,
    );

    switch (plan.kind) {
      case "lock": {
        if (params.mode === "upgrade") {
          const lockResult = await execGet<{ acquired: boolean }>(
            toDrizzleSql(
              portableSql`SELECT ${tryAdvisoryLockSingleExpression(params.graphId)} AS acquired`,
              "postgres",
            ),
          );
          if (lockResult?.acquired !== true) {
            throw markRetryableConflictError(
              new TransactionConflictError({
                operation: params.operation,
                attempts: 1,
              }),
            );
          }
        } else {
          await execRun(
            toDrizzleSql(
              portableSql`SELECT ${advisoryLockSingleExpression(params.graphId)}`,
              "postgres",
            ),
          );
        }

        const lockRowsQuery =
          params.mode === "upgrade" ?
            sql`
              SELECT ${schemaVersionsTable.version} AS version,
                ${schemaVersionsTable.isActive} AS is_active
              FROM ${schemaVersionsTable}
              WHERE ${schemaVersionsTable.graphId} = ${params.graphId}
              ORDER BY ${schemaVersionsTable.version}
              FOR UPDATE NOWAIT
            `
          : sql`
            SELECT ${schemaVersionsTable.version} AS version,
              ${schemaVersionsTable.isActive} AS is_active
            FROM ${schemaVersionsTable}
            WHERE ${schemaVersionsTable.graphId} = ${params.graphId}
            ORDER BY ${schemaVersionsTable.version}
            FOR UPDATE
          `;

        type LockedSchemaRow = Readonly<{
          version: number;
          is_active: boolean;
        }>;
        let lockedRows: readonly LockedSchemaRow[];
        if (params.mode === "upgrade") {
          try {
            lockedRows = await params.runSavepoint(
              "typegraph_clear_schema_fence",
              () => execAll<LockedSchemaRow>(lockRowsQuery),
            );
          } catch (error) {
            if (
              error instanceof SavepointRecoveryFailure ||
              !isPostgresLockTimeout(error)
            ) {
              throw error;
            }
            throw markRetryableConflictError(
              new TransactionConflictError(
                { operation: params.operation, attempts: 1 },
                { cause: error },
              ),
            );
          }
        } else {
          lockedRows = await execAll<LockedSchemaRow>(lockRowsQuery);
        }

        if (params.expectedVersion !== undefined) {
          const activeRow = lockedRows.find((row) => row.is_active);
          if (activeRow === undefined) {
            const settled = await self().getActiveSchema(params.graphId);
            throw new StaleVersionError({
              graphId: params.graphId,
              expected: params.expectedVersion,
              actual: settled?.version ?? 0,
            });
          }
          assertActiveSchemaVersion(
            params.graphId,
            params.expectedVersion,
            activeRow.version,
          );
        }
        break;
      }
      case "row": {
        await acquireKeyedRowFence(plan, {
          namespace: SCHEMA_COMMIT_FENCE_NAMESPACE,
          graphId: params.graphId,
          mode: params.mode,
          operation: params.operation,
          savepointName: "typegraph_clear_schema_fence",
          unsupportedSuggestion: ROW_FENCE_UPGRADE_UNSUPPORTED_SUGGESTION,
          runSavepoint: params.runSavepoint,
        });
        if (params.expectedVersion !== undefined) {
          const active = await self().getActiveSchema(params.graphId);
          assertActiveSchemaVersion(
            params.graphId,
            params.expectedVersion,
            active?.version ?? 0,
          );
        }
        break;
      }
      default: {
        plan satisfies never;
      }
    }

    const keyedPlan = plan;
    async function acquireKeyedClearLock(
      namespace: string,
      savepointName: string,
    ): Promise<GraphWriteFenceAcquisition> {
      if (keyedPlan.kind === "row") {
        return acquireKeyedRowFence(keyedPlan, {
          namespace,
          graphId: params.graphId,
          mode: params.mode,
          operation: params.operation,
          savepointName,
          unsupportedSuggestion: ROW_FENCE_UPGRADE_UNSUPPORTED_SUGGESTION,
          runSavepoint: params.runSavepoint,
        });
      }
      if (params.mode === "upgrade") {
        const lockResult = await execGet<{ acquired: boolean }>(
          toDrizzleSql(
            portableSql`SELECT ${tryAdvisoryLockExpression(namespace, params.graphId)} AS acquired`,
            "postgres",
          ),
        );
        if (lockResult?.acquired !== true) {
          throw markRetryableConflictError(
            new TransactionConflictError({
              operation: params.operation,
              attempts: 1,
            }),
          );
        }
        return observedAcquisition;
      }
      await execRun(
        toDrizzleSql(
          keyedPlan.sql.acquireKeyed(namespace, params.graphId),
          "postgres",
        ),
      );
      return observedAcquisition;
    }

    let contendedDrainTables: readonly string[] | undefined;
    const usesWaitModeTableDrain =
      keyedPlan.drain === "table-lock" &&
      isFirstPartyFactory(fenceTarget) &&
      !(keyedPlan.kind === "row" && keyedPlan.conflict === "commit-time");
    const waiterRootDb = usesWaitModeTableDrain ? rootDb : undefined;

    return {
      acquireGraphWriteLock: () =>
        acquireKeyedClearLock(
          RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
          "typegraph_clear_graph_write_lock",
        ),
      acquireIdentityLock: async () => {
        await acquireKeyedClearLock(
          IDENTITY_ADVISORY_LOCK_NAMESPACE,
          "typegraph_clear_identity_lock",
        );
      },
      drainWriters: () =>
        acquireClearTableDrain(keyedPlan, params, (tables) => {
          contendedDrainTables = tables;
        }),
      ...(waiterRootDb === undefined ?
        {}
      : {
          waitForContendedDrain: async () => {
            if (contendedDrainTables === undefined) return;
            await waitForContendedTableDrain(
              waiterRootDb,
              contendedDrainTables,
              "exclusive",
            );
          },
        }),
    };
  }

  return {
    batchConfig: computePostgresBatchChunkSizes(
      capabilities.maxBindParameters ?? POSTGRES_MAX_BIND_PARAMETERS,
    ),
    execAll,
    execGet,
    execRun,
    vectorSearchGucOverrides,
    runVectorSearch,
    lockActiveSchemaVersion,
    lockSchemaVersionForClear,
    drainTablesNowait,
  };
}

/**
 * The operation backend's member groups over one connection's constants:
 * built eagerly into the root backend, and on first read into each
 * transaction backend (`createLazyBackendFactory`).
 */
function createPostgresOperationGroups(constants: PostgresOperationConstants) {
  const {
    operationStrategy,
    tableNames,
    fulltextStrategy,
    vectorStrategy,
    fenceTarget,
    transactionScoped,
    catalog,
    allocationSchema,
    lineage,
    recordedTime,
  } = constants;

  /**
   * The third consumer of the schema fence's `FOR SHARE`, and the
   * writer-side half that managed entity inserts carry INSIDE their own
   * statement rather than taking beforehand.
   *
   * `buildInsertNodeWithSchemaFence` (and its edge and projection siblings)
   * fold the fence into the INSERT as a subquery that both ASSERTS the
   * expected active version and locks the row it matched. Only the lock
   * needs the engine's cooperation: with an empty clause the subquery still
   * yields no row when the expected version is no longer active, so the
   * INSERT still writes nothing — which is exactly the posture SQLite has
   * always run in, where this clause is `sql.raw("")`.
   *
   * So it resolves the SAME {@link resolveWriteFencePlan} the two fences
   * above do — one `FOR UPDATE`/`FOR SHARE` contract, one decision, three
   * consumers — but it is the ONE that may degrade, and the reason is
   * structural: those two fence sequences that span statements, where
   * dropping the lock opens a check-then-write window, while this predicate
   * is evaluated INSIDE the INSERT that depends on it. One statement cannot
   * race itself. With an
   * empty clause the subquery still yields no row when the expected version
   * is no longer active, so the INSERT still writes nothing — which is why
   * SQLite has always run this path with `sql.raw("")`.
   *
   * It reads the plan directly rather than calling `requireWriteFence`
   * because it is a construction-time constant on a backend that may never
   * open a schema-managed store at all; the refusal an `unfenced` backend
   * earns is owed by the two fences above, at the moment such a store is
   * actually built.
   *
   * `sql.raw("")` and not `undefined`: `undefined` means "this backend has
   * no schema-fenced insert program at all", which sends the Store down the
   * unfused fallback path. The fused program is still correct here; it is
   * the lock inside it that is not available.
   *
   * The resolved plan is also what gates whether `fenceTarget.fenceSql` is
   * threaded into `fusion` below (which is what lets the fused
   * `lockSchemaVersionAndGraphWrite` command build at all): this factory
   * keeps carrying `fenceSql` regardless of what the declared write fence
   * resolves to, so gating fusion on `fenceSql`'s mere presence rather than
   * on this SAME plan would let a resolved `caller-serialized`/`unfenced`
   * backend still take the advisory lock the declaration says it does not
   * need — the one decision this module makes, read twice, must read the
   * same answer both times.
   */
  const schemaFenceFusionPlan = resolveWriteFencePlan(fenceTarget);
  const { writesInWith } = resolveStatementForms(fenceTarget);
  const schemaFenceInsertLockClause: SQL =
    schemaFenceFusionPlan.kind === "lock" ? sql.raw("FOR SHARE") : sql.raw("");

  const coreFamiliesOf = memoizeForContext(
    (context: PostgresOperationContext) => {
      const {
        executionAdapter,
        atomicSqlProgramExecutor,
        capabilities,
        contributionMaterializer,
      } = context;
      const { batchConfig, execAll, execGet, execRun } = context.helpers();

      return createCommonOperationFamilies(
        buildCommonOperationOptions({
          batchConfig,
          commandSession: transactionScoped ? "transaction" : "root",
          observeEdgeInsertAbort: context.observeEdgeInsertAbort,
          execution: {
            compile: executionAdapter.compile,
            execAll,
            execGet,
            execRun,
          },
          atomicSqlProgramExecutor,
          nowIso,
          maxBindParameters:
            capabilities.maxBindParameters ?? POSTGRES_MAX_BIND_PARAMETERS,
          operationStrategy,
          rowMappers: {
            toEdgeRow,
            toNodeRow,
            toSchemaVersionRow,
            toUniqueRow,
          },
          schemaFenceLockClause: schemaFenceInsertLockClause,
          nodeRowLocks: resolveNodeRowLockPlan(schemaFenceFusionPlan),
          getContributionMaterializer: () => contributionMaterializer,
          fusion: {
            atomicProgramsAtTransactionScope: true,
            nodeProjectionInsertFusion: true,
            ...(writesInWith ? { dynamicEdgeConvergence: true } : {}),
            ...((
              schemaFenceFusionPlan.kind === "lock" &&
              fenceTarget.fenceSql !== undefined
            ) ?
              { fenceSql: fenceTarget.fenceSql }
            : {}),
            async beforeNodeProjectionInsert(params, plan): Promise<void> {
              await contributionMaterializer.assertNodeInsertProjections(
                params.graphId,
                nodeProjectionRequirements(params, plan.projections),
              );
            },
            async refuseNodeProjectionError(
              params,
              plan,
              error,
            ): Promise<never> {
              const embeddingProjections = plan.projections.filter(
                (projection) => projection.kind === "embedding",
              );
              const dimensionProjection =
                embeddingProjections.find(
                  (projection) =>
                    projection.embedding.length !== projection.dimensions,
                ) ??
                (embeddingProjections.length === 1 ?
                  embeddingProjections[0]
                : undefined);
              if (dimensionProjection !== undefined) {
                const mapped = mapVectorWriteError(error, {
                  nodeKind: params.kind,
                  fieldPath: dimensionProjection.fieldPath,
                });
                if (mapped !== error) throw mapped;
              }
              return contributionMaterializer.refuseUnavailableNodeInsertProjections(
                params.graphId,
                nodeProjectionRequirements(params, plan.projections),
                error,
              );
            },
            ...(transactionScoped ?
              {
                schemaGraphWriteLockNamespace:
                  RECORDED_GRAPH_WRITE_ADVISORY_LOCK_NAMESPACE,
                edgeCardinalityInsertFusion: true,
                nodeClaimInsertFusion: true,
              }
            : {}),
            tableExistenceCache: { cacheExisting: false },
          },
        }),
      );
    },
  );

  return [
    // The atomic batch members exist only when this session's pinned client
    // exposes a compiled path, which each binding resolves for itself: the
    // family's key set varies by binding, so it is built for every object.
    ...createCoreFamilyGroups(coreFamiliesOf, new Set(["atomic"])),
    {
      // The fulltext gate wraps the fulltext members and the two hard deletes
      // that clear a node's fulltext rows: exactly the members it replaces.
      name: "fulltext",
      factoryOwned: true as const,
      build: (context: PostgresOperationContext) => {
        const { batchConfig, execAll, execRun } = context.helpers();
        const fulltextMembers =
          fulltextStrategy === undefined ?
            createFulltextMembers({ fulltextStrategy: undefined })
          : createFulltextMembers({
              fulltextStrategy,
              strategy: operationStrategy,
              execution: { execAll, execRun },
              batchConfig,
            });
        return applyFulltextGate(
          { ...coreFamiliesOf(context).hardDelete(), ...fulltextMembers },
          context.fulltextGate,
        );
      },
    },
    {
      name: "dialect",
      factoryOwned: true as const,
      build: (
        context: PostgresOperationContext,
      ): EngineInlineMembers &
        Pick<TransactionBackend, "execute"> &
        Pick<GraphBackend, "hybridSearch"> &
        Pick<InternalOperationBackend, "upsertHeterogeneousNodes"> => {
        const { executionAdapter, capabilities } = context;
        const {
          execAll,
          vectorSearchGucOverrides,
          runVectorSearch,
          lockActiveSchemaVersion,
        } = context.helpers();

        /**
         * The write-fence half of a managed write on PostgreSQL: locks the active
         * schema row (or refuses, per the resolved fence plan) and asserts the
         * version it holds. An empty locked read is not evidence of an absent
         * active version — see `lockActiveSchemaVersion`'s own comment — so the
         * settled-version read below is a fresh, unlocked read naming the version
         * honestly rather than a retry of the locked one.
         */
        async function lockSchemaVersionForWrite(
          params: LockSchemaVersionForWriteParams,
        ): Promise<void> {
          if (!transactionScoped) {
            throw new ConfigurationError(
              "The schema write fence requires an explicit PostgreSQL transaction.",
              {
                code: "SCHEMA_WRITE_FENCE_TRANSACTION_REQUIRED",
                graphId: params.graphId,
              },
            );
          }
          const locked = await lockActiveSchemaVersion(params.graphId);
          if (locked !== undefined) {
            assertActiveSchemaVersion(
              params.graphId,
              params.expectedVersion,
              locked,
            );
            return;
          }

          // An empty locked read is not evidence of an absent active version. At
          // `read committed`, a `FOR SHARE` read that blocks behind an in-flight
          // schema commit rechecks only the row versions its own statement snapshot
          // saw: once that commit lands, the row this statement waited on no longer
          // satisfies `is_active = TRUE`, and the winner's freshly inserted active
          // row was never in the snapshot to be substituted in.
          //
          // Either way this transaction holds no share lock on an active row, so the
          // write is rejected. That is why the version reported below needs no lock
          // of its own — and why the fence must NOT retry the locked read: the
          // dropped row keeps the share lock the first read took on it, so a second
          // `FOR SHARE` waits on the row the *next* schema commit has already taken
          // `FOR UPDATE` while that commit waits on the dropped row in its
          // deactivate-all. PostgreSQL breaks the cycle by killing one of the two,
          // and the schema commit — waiting first, so timing out first — is the one
          // that dies.
          //
          // A non-locking read names the version honestly: a schema commit's
          // deactivate-then-insert pair is atomic, so no committed state has zero
          // active rows for a graph that has one, and an ordinary read never waits
          // and so has no recheck to be fooled by. It yields `0` only for a graph
          // that genuinely has no active version. A rollback landing back on
          // `expectedVersion` reports `expected === actual`; the rejection stands,
          // because nothing is holding the fence.
          const settled = await context.self().getActiveSchema(params.graphId);
          throw new StaleVersionError({
            graphId: params.graphId,
            expected: params.expectedVersion,
            actual: settled?.version ?? 0,
          });
        }

        // `hybridSearch` is the one embedding-adjacent member NOT shared with
        // SQLite (it composes the vector leg with `operationStrategy`'s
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
              // Single-statement hybrid needs ROW_NUMBER(); a capability
              // profile that disables window functions keeps the store's
              // multi-statement fallback by simply not exposing the member.
              ...(capabilities.windowFunctions ?
                {
                  async hybridSearch(
                    params: HybridSearchParams,
                  ): Promise<readonly HybridSearchRow[]> {
                    assertVectorSearchLimit(params.limit);
                    // Source depths get the same boundary validation the fallback
                    // path applies (vectorSearch validates its limit; the fulltext
                    // depth is validated inside buildFulltextSearch).
                    assertVectorSearchLimit(params.vector.k);
                    assertPgvectorEfSearch(params.vector.efSearch);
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
                      toDrizzleSql(vectorSql, "postgres"),
                      params.vector.metric === "cosine",
                    );
                    const gucOverrides = await vectorSearchGucOverrides({
                      indexType: params.vector.indexType,
                      ...(params.vector.efSearch === undefined ?
                        {}
                      : { efSearch: params.vector.efSearch }),
                    });
                    let raw: readonly Record<string, unknown>[];
                    try {
                      raw = await runVectorSearch<Record<string, unknown>>(
                        gucOverrides,
                        statement,
                      );
                    } catch (error) {
                      throw mapVectorWriteError(error, vectorParams);
                    }
                    return raw.map((row) => mapHybridSearchRow(row, toNodeRow));
                  },
                }
              : {}),
            };

        return {
          ...createEngineInlineMembers({
            lockSchemaVersionForWrite,
            compile: executionAdapter.compile,
            capabilities,
            dialect: "postgres",
            tableNames,
            fulltextStrategy,
            ...(vectorStrategy === undefined ? {} : { vectorStrategy }),
            ...(fenceTarget.fenceSql === undefined ?
              {}
            : { fenceSql: fenceTarget.fenceSql }),
          }),
          async execute<T>(query: CompiledRowsSql): Promise<readonly T[]> {
            // Statements the compiler branded as containing an ANN index scan
            // (inline `approximate: true`) get the same pgvector GUC wrapping
            // the search facade applies — most importantly
            // `hnsw.iterative_scan = strict_order`, without which a filtered
            // approximate query starves at the default ef_search frontier.
            // On pgvector < 0.8 the override list is empty and this falls
            // through to the plain fast path.
            const annTypes =
              isSqlFragment(query) ? annIndexScanTypes(query) : undefined;
            if (annTypes !== undefined && vectorStrategy !== undefined) {
              const overrides: SearchGucOverride[] = [];
              for (const indexType of annTypes) {
                if (indexType !== "hnsw" && indexType !== "ivfflat") continue;
                overrides.push(
                  ...(await vectorSearchGucOverrides({ indexType })),
                );
              }
              return runVectorSearch<T>(overrides, query);
            }
            return executionAdapter.execute<T>(query);
          },
          ...(transactionScoped && writesInWith ?
            {
              async upsertHeterogeneousNodes(
                params: HeterogeneousNodeUpsertParams,
              ) {
                if (params.entries.length === 0) return [];
                const timestamp = nowIso();
                const storedLowerBound = resolveStampedValidityLowerBound(
                  undefined,
                  undefined,
                  timestamp,
                );
                const inputRows = sql.join(
                  params.entries.map(
                    (entry, index) =>
                      sql`(${params.schemaFence.graphId}, ${entry.kind}, ${entry.id}, ${JSON.stringify(entry.props)}, ${JSON.stringify(entry.updateProps)}, ${index})`,
                  ),
                  sql`, `,
                );
                const nodes = sql.identifier(tableNames.nodes);
                const schemaVersions = sql.identifier(
                  requireDefined(tableNames.schemaVersions),
                );
                const query = sql`
                  WITH "schema_fence" AS (
                    SELECT 1 FROM ${schemaVersions}
                    WHERE graph_id = ${params.schemaFence.graphId}
                      AND version = ${params.schemaFence.expectedVersion}
                      AND is_active = TRUE
                    ${schemaFenceInsertLockClause}
                  ), "input_rows" (graph_id, kind, id, create_props, update_props, ord) AS (
                    VALUES ${inputRows}
                  ), "upserted" AS (
                    INSERT INTO ${nodes} AS "target"
                      (graph_id, kind, id, props, version, valid_from, valid_to, created_at, updated_at)
                    SELECT graph_id, kind, id, create_props::jsonb, 1, ${storedLowerBound}, NULL, ${timestamp}, ${timestamp}
                    FROM "input_rows" CROSS JOIN "schema_fence"
                    ON CONFLICT (graph_id, kind, id) DO UPDATE SET
                      props = CASE
                        WHEN "target".deleted_at IS NULL THEN "target".props || (
                          SELECT update_props::jsonb FROM "input_rows"
                          WHERE graph_id = "target".graph_id
                            AND kind = "target".kind
                            AND id = "target".id
                        )
                        ELSE EXCLUDED.props
                      END,
                      version = "target".version + 1,
                      valid_from = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_from ELSE EXCLUDED.valid_from END,
                      valid_to = CASE WHEN "target".deleted_at IS NULL THEN "target".valid_to ELSE EXCLUDED.valid_to END,
                      deleted_at = NULL,
                      updated_at = EXCLUDED.updated_at
                    RETURNING *
                  )
                  SELECT "upserted".* FROM "upserted"
                  JOIN "input_rows" USING (graph_id, kind, id)
                  ORDER BY "input_rows".ord
                `;
                const rows = await execAll<Record<string, unknown>>(query);
                return rows.map((row) => toNodeRow(row));
              },
            }
          : {}),
          ...vectorEmbeddingMethods,
        };
      },
    },
    {
      // Present only on an execution adapter with a compiled path, which a
      // binding over a Drizzle transaction object does not have: its key set
      // varies by binding path, so it is built for every object.
      name: "executeRaw",
      eager: true,
      factoryOwned: true as const,
      build: ({
        executionAdapter,
      }: PostgresOperationContext): Pick<TransactionBackend, "executeRaw"> => {
        const executeCompiled =
          executionAdapter.executeCompiled?.bind(executionAdapter);
        const executeRawMethod: Pick<TransactionBackend, "executeRaw"> =
          executeCompiled === undefined ?
            {}
          : {
              async executeRaw<T>(
                sqlText: string,
                params: readonly unknown[],
              ): Promise<readonly T[]> {
                return executeCompiled<T>({ params, sql: sqlText });
              },
            };
        return executeRawMethod;
      },
    },
    {
      name: "vector",
      factoryOwned: true as const,
      build: (context: PostgresOperationContext): VectorMembers => {
        const { contributionMaterializer } = context;
        const {
          batchConfig,
          execRun,
          vectorSearchGucOverrides,
          runVectorSearch,
        } = context.helpers();
        // Embedding write/search/index methods are present only when a vector
        // strategy is wired. With `vector: false` (e.g. PGlite without pgvector)
        // they are omitted, so `capabilities.vector` is absent and the store never
        // routes embedding work here — mirroring a SQLite connection without
        // sqlite-vec. Shared verbatim with the SQLite backend via
        // `createVectorMembers`; the two genuine per-engine differences (the
        // GUC-wrapped, ceiling-validated search override and the serial-fallback
        // index build) are threaded through as `applySearchOverrides` and
        // `runIndexBuild`.
        const vectorMembers =
          vectorStrategy === undefined ?
            createVectorMembers({ vectorStrategy: undefined })
          : createVectorMembers({
              vectorStrategy,
              execution: { execRun },
              batchConfig,
              tableNames,
              contributionMaterializer,
              operationStrategy,
              async applySearchOverrides(query, params) {
                // Validate `efSearch` against pgvector's `hnsw.ef_search` ceiling
                // before `runVectorSearch` applies it via `set_config`.
                assertPgvectorEfSearch(params.efSearch);
                const gucOverrides = await vectorSearchGucOverrides(params);
                return runVectorSearch(gucOverrides, query);
              },
              async runIndexBuild({ slot, indexStatement }) {
                // Honor the `concurrent` flag materializeIndexes passes on Postgres
                // so the ANN build doesn't take a write-blocking lock on a live
                // table. execRun is autocommit, which CONCURRENTLY requires.
                // Built-in pgvector HNSW/IVFFlat builds stage the build graph in
                // dynamic shared memory, and resource-constrained hosts reject the
                // allocation (SQLSTATE class 53 — e.g. containers with the 64MB
                // /dev/shm default fail a 50k x 384-dim HNSW build with 53100
                // from dsm_impl_posix). Retry serially: drop the INVALID
                // leftover the failed CONCURRENTLY build leaves behind (its
                // IF NOT EXISTS would otherwise mask the retry), pin the
                // strategy table to parallel_workers = 0 (maintenance builds
                // take min(storage parameter, max_parallel_maintenance_workers)),
                // rebuild in local memory, and restore the setting.
                const strategyTableName = vectorStrategy.tableName(
                  slot.graphId,
                  slot.nodeKind,
                  slot.fieldPath,
                );
                await runPostgresVectorIndexBuild(
                  vectorStrategy,
                  execRun,
                  strategyTableName,
                  indexStatement,
                  vectorStrategy.buildDropIndex?.(slot),
                );
              },
            });
        return vectorMembers;
      },
    },
    {
      name: "contribution",
      factoryOwned: true as const,
      build: (context: PostgresOperationContext) => {
        const { execRun } = context.helpers();
        const contributionOperationMembers = createContributionOperationMembers(
          {
            execRun,
            operationStrategy,
          },
        );
        return contributionOperationMembers;
      },
    },
    // `hybridSearch` is not part of the shared assembly — see
    // `vectorEmbeddingMethods`'s own comment above. `catalog` is the root's
    // own bag when the caller supplied one (`options.catalog`, threaded
    // through from `EngineProvisioning.catalog` — the SAME object exposed as
    // `backend.catalog`, built once); when absent — the transaction-scoped
    // call, which shares no bag of its own — this builds a fresh one bound to
    // THIS call's own `db`/`executionAdapter` (the pinned transaction client),
    // so every catalog probe on a transaction-scoped backend runs on the
    // transaction's own session. `lineage` and `recordedTime`, unlike
    // `catalog`, have no transaction-scoped fallback to build: each is simply
    // carried through (`options.lineage`/`options.recordedTime`, the SAME
    // objects exposed as `backend.lineage`/`backend.recordedTime`) so a
    // profile-supplied capability reaches a `transaction()` handle exactly as
    // `catalog` does, and stays absent when the profile declares none.
    {
      name: "catalog",
      build: (context: PostgresOperationContext) => ({
        catalog:
          catalog ??
          createPostgresCatalogProbes(
            context.db,
            context.executionAdapter,
            operationStrategy,
            transactionScoped,
            allocationSchema,
          ),
      }),
    },
    {
      name: "lineage",
      build: (): Pick<InternalOperationBackend, "lineage"> =>
        lineage === undefined ? {} : { lineage },
    },
    {
      name: "recordedTime",
      build: (): Pick<InternalOperationBackend, "recordedTime"> =>
        recordedTime === undefined ? {} : { recordedTime },
    },
  ] as const;
}

/** A transaction-scoped backend's clear fence and optional bundled table-drain seam, run on that backend's own session. */
function registerTransactionScopedClearFence(
  backend: InternalOperationBackend,
  context: PostgresOperationContext,
  supportsBundledTableDrainNowait: boolean,
): void {
  function clearFence(
    params: SchemaClearFenceParams,
  ): Promise<SchemaClearFenceSession> {
    return context.helpers().lockSchemaVersionForClear(params);
  }
  if (supportsBundledTableDrainNowait) {
    clearFence.drainTables = (params: TableDrainParams): Promise<void> =>
      context.helpers().drainTablesNowait(params);
  }
  registerSchemaClearFence(backend, clearFence);
}

/** One connection's transaction backends, each built on first read of its members. */
type PostgresTransactionBackendFactory = (
  binding: PostgresOperationBinding,
) => InternalOperationBackend;

function createPostgresTransactionBackendFactory(
  constants: PostgresOperationConstants,
): PostgresTransactionBackendFactory {
  const build = createLazyBackendFactory<
    PostgresOperationContext,
    InternalOperationBackend
  >(createPostgresOperationGroups(constants));
  return (binding) => {
    const context = createPostgresOperationContext(constants, binding);
    const backend = build(context);
    if (constants.transactionScoped) {
      registerTransactionScopedClearFence(
        backend,
        context,
        constants.bundledTableDrainNowait === true ||
          isFirstPartyFactory(constants.fenceTarget),
      );
    }
    return backend;
  };
}

function createPostgresOperationBackend(
  options: CreatePostgresOperationBackendOptions,
): InternalOperationBackend {
  const {
    db,
    executionAdapter,
    atomicSqlProgramExecutor,
    capabilities,
    contributionMaterializer,
    ...constants
  } = options;
  const context = createPostgresOperationContext(constants, {
    db,
    executionAdapter,
    atomicSqlProgramExecutor,
    capabilities,
    contributionMaterializer,
    observeEdgeInsertAbort: undefined,
    rootDb: undefined,
    fulltextGate: undefined,
    self: () => backend,
  });
  const backend: InternalOperationBackend = buildBackendMembers(
    createPostgresOperationGroups(constants),
    context,
  );
  if (constants.transactionScoped) {
    registerTransactionScopedClearFence(
      backend,
      context,
      constants.bundledTableDrainNowait === true ||
        isFirstPartyFactory(constants.fenceTarget),
    );
  }
  return backend;
}

/**
 * A transaction-scoped backend plus the hook that shuts its statement queue
 * at the transaction boundary. See {@link SerialExecutionAdapter.drainAndClose}.
 */
type BoundTransactionBackend = Readonly<{
  backend: InternalOperationBackend;
  drainAndClose: () => Promise<void>;
}>;

function resolvedSetOnlyEdgeMutationProgram(
  executor: AtomicEdgeMutationProgramExecutor,
): AtomicEdgeMutationProgramExecutor {
  function execute(
    input: AtomicEdgeResolvedMutationSetInput,
  ): Promise<AtomicEdgeResolvedMutationSetResult>;
  function execute(
    input: AtomicEdgeConvergenceInput,
  ): Promise<readonly AtomicEdgeConvergenceResult[]>;
  function execute(
    input: AtomicEdgeResolvedMutationSetInput | AtomicEdgeConvergenceInput,
  ):
    | Promise<AtomicEdgeResolvedMutationSetResult>
    | Promise<readonly AtomicEdgeConvergenceResult[]> {
    if (input.kind === "resolved-set") return executor(input);
    return Promise.reject<readonly AtomicEdgeConvergenceResult[]>(
      new CompilerInvariantError(
        "A transaction-session edge mutation profile received durable convergence outside its declared envelope.",
      ),
    );
  }

  return Object.assign(execute, {
    maxEntries: Object.freeze({
      resolvedSet: executor.maxEntries.resolvedSet,
      durableConvergence: 0,
    }),
  });
}

function createTransactionBackend(
  options: CreatePostgresTransactionBackendOptions,
): BoundTransactionBackend {
  // Every statement this backend issues rides one pinned connection, which
  // can carry exactly one query at a time. Serialize them here rather than
  // relying on the driver's own queue: node-postgres deprecated
  // `client.query()` on a busy client in 8.22 and removes the queue in pg@9.
  // The wrap is unconditional because the overlap is created inside TypeGraph
  // (the node write pipeline syncs embeddings and fulltext concurrently), not
  // only by user code.
  const session = createPostgresTransactionSession(
    options.db,
    options.adapterOptions,
  );
  const executeCompiled = session.compiled.executeCompiled?.bind(
    session.compiled,
  );
  const { enterDriverScope } = session;
  // TypeGraph's own savepoints on a transaction this backend opened restore
  // the transaction's commit evidence when they roll back past it.
  const guardSavepoint: SavepointGuard = (savepointStatement) =>
    guardNativeTransactionSavepoint(options.db, savepointStatement);
  // Preserve the established Drizzle-routed execution surface for ordinary
  // transaction work. Only a closed atomic program needs the pinned client's
  // compiled-text seam; changing every statement to that seam would also
  // bypass driver logging and other Drizzle session behavior merely because
  // this transaction can execute programs.
  // Each statement is one of the native transaction's: refused while an
  // engine unit is open on the caller's handle this backend is bound over,
  // or an engine member other than a read is running there, and held as
  // running until it settles (`admitBindingStatement`,
  // `root-savepoint-units.ts`). `backend` is the object the
  // native-transaction record below is kept on.
  const txExecutionAdapter = createSerialExecutionAdapter(
    session.operation,
    options.connection ??
      getPinnedPostgresTransactionConnection(options.db) ??
      options.db,
    (submit, query) => admitBindingStatement(backend, submit, query),
    session.outerOperation,
  );
  const runExclusive = txExecutionAdapter.runExclusive;
  const sessionAtomicBatchAdapter =
    executeCompiled === undefined ? undefined : (
      createSessionAtomicBatchAdapter({
        executeCompiled,
        runExclusive,
        enterDriverScope,
        guardSavepoint,
        cleanupGrantTarget: session.outerCompiled,
        // The native transaction every session of it reads
        // (`native-transaction-state.ts`), resolved from this backend's
        // native-transaction record as a Store session over it resolves it.
        nativeState: () => resolveNativeTransactionState(backend),
      })
    );
  const sessionAtomicSqlProgramExecutor =
    sessionAtomicBatchAdapter === undefined ? undefined : (
      createAtomicSqlProgramExecutor(sessionAtomicBatchAdapter)
    );
  const sessionCapabilities = scopeAtomicBatchToSession(
    options.capabilities,
    sessionAtomicSqlProgramExecutor !== undefined,
  );

  // A marker confirmed by the root backend can be invisible to an older
  // transaction snapshot. Resolve assertions on this exact pinned session;
  // the bound materializer owns a cache that cannot leak across transactions.
  const txContributionMaterializer = bindContributionReadSession(
    options.contributionMaterializer,
    getTableName(options.contributionMaterializationsTable),
    (query) => txExecutionAdapter.execute(query),
    POSTGRES_CONTRIBUTION_MAT_TIMESTAMPS.decode,
  );
  const txOperationBackend: InternalOperationBackend = options.factory({
    observeEdgeInsertAbort(error) {
      const native = resolveNativeTransactionState(backend);
      // The Store savepoint owns its inner rollback. Otherwise quarantine a
      // failed engine scope until Drizzle proves its rollback completed.
      if (native.calls.unitDepth > 0) return;
      settleMember(native, "edge-insert", "effect", undefined, false, {
        status: "recovery-failure",
        error,
      });
    },
    db: options.db,
    executionAdapter: txExecutionAdapter,
    atomicSqlProgramExecutor: sessionAtomicSqlProgramExecutor,
    capabilities: sessionCapabilities,
    contributionMaterializer: txContributionMaterializer,
    rootDb: options.rootDb,
    fulltextGate:
      options.gateFulltext ?
        {
          assert: txContributionMaterializer.assertInitialized,
          refuseUnavailable:
            txContributionMaterializer.refuseUnavailableFulltext,
        }
      : undefined,
    self: () => txOperationBackend,
  });
  const backend =
    options.isFirstParty ?
      markFirstPartyFactory(txOperationBackend)
    : txOperationBackend;
  if (enterDriverScope !== undefined) {
    registerDriverSavepointScope(backend, enterDriverScope);
  }
  registerSavepointGuard(backend, guardSavepoint);
  // The session's driver adapters admit every physical statement through the
  // transaction's own execution (`transaction-execution.ts`), minted pending
  // with the session and bound here to this backend's lazy state for the gate.
  const pinnedOpen = recordNativeTransactionHandle(
    backend,
    postgresNativeHandle(options.db, options.serializedResource),
  );
  bindTransactionSession(session, txOperationBackend, pinnedOpen);
  registerBundledTransactionBackend(backend);

  if (sessionAtomicBatchAdapter !== undefined) {
    registerBundledAtomicSqlProgram(backend, sessionAtomicBatchAdapter);
    const mutateNodes = requireDefined(
      readRawLazyMember(backend, "executeAtomicNodeResolvedMutationSet"),
    ) as AtomicNodeResolvedMutationSetExecutor;
    const mutateEdges = resolvedSetOnlyEdgeMutationProgram(
      requireDefined(
        readRawLazyMember(backend, "executeAtomicEdgeMutationProgram"),
      ) as AtomicEdgeMutationProgramExecutor,
    );
    const replaceNodes = requireDefined(
      readRawLazyMember(backend, "executeAtomicNodeReplacementBatch"),
    ) as AtomicNodeReplacementBatchExecutor;
    registerBundledAtomicMutationPrograms(backend, {
      mutateNodes,
      mutateEdges,
      replaceNodes,
    });
  }

  return {
    backend,
    drainAndClose: txExecutionAdapter.drainAndClose,
  };
}

// Re-export schema utilities
export type { PostgresTableNames, PostgresTables } from "./schema/postgres";
export { createPostgresTables, tables } from "./schema/postgres";
