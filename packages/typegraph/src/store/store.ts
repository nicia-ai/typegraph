/**
 * Main Store implementation for TypeGraph.
 *
 * The Store is the primary interface for interacting with a TypeGraph.
 * It coordinates:
 * - Node and edge CRUD operations
 * - Constraint validation
 * - Schema management
 * - Transaction handling
 */
import {
  asGraphWriteBackend,
  asRawBackend,
  type GraphWriteBackend,
  type RawBackend,
} from "../backend/branded";
import {
  bindExtra,
  bindExtraIfReachable,
  statementExecutionMembers,
  statementExecutionMembersReachable,
} from "../backend/capabilities/bind";
import type {
  ENDPOINT_SET_READ,
  RECORDED_REVISION_ORIGINS,
  STATEMENT_EXECUTION,
  UNIQUE_SIDECAR_BATCH,
} from "../backend/capabilities/bundle-registry";
import {
  BATCH_POINT_READ,
  CONTRIBUTION_HEALTH,
} from "../backend/capabilities/bundle-registry";
import {
  type RecordedTimeSession,
  requireRecordedTime,
} from "../backend/capabilities/recorded-time";
import {
  capturesTypeGraphRecordedHistory,
  isEngineNativeRecordedReadBinding,
  type RecordedTimeOwnership,
  resolveRecordedTimeOwnership,
} from "../backend/capabilities/recorded-time-ownership";
import {
  batchPointReadVerdict,
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
  contributionHealthVerdict,
  createClaimsVerdictThunk,
  endpointSetReadVerdict,
  recordedRevisionOriginsVerdict,
  requireExtras,
  statementExecutionVerdict,
  uniqueSidecarBatchVerdict,
} from "../backend/capabilities/resolve";
import {
  type RetriedUnitAttempt,
  runRetriedUnit,
} from "../backend/capabilities/retried-unit";
import {
  refuseUnfencedClockAllocation,
  refuseUnfencedOperationalIdentity,
  resolveWriteFencePlan,
} from "../backend/capabilities/write-fence";
import { deriveBackend, projectGraphBackend } from "../backend/derive-backend";
import { GRAPH_ID_COLUMN } from "../backend/graph-relations";
import {
  heterogeneousNodeUpsertBatchBindParameterCount,
  heterogeneousNodeUpsertBatchFitsBindBudget,
} from "../backend/heterogeneous-node-upsert-batch";
import {
  deferNativeHandle,
  releaseNativeTransaction,
} from "../backend/native-transaction-release";
import { installRevisionChangesJournal } from "../backend/revision-journal";
import {
  createEdgeRowMapper,
  createNodeRowMapper,
  POSTGRES_ROW_MAPPER_CONFIG,
  SQLITE_ROW_MAPPER_CONFIG,
} from "../backend/row-mappers";
import {
  isClearTableDrainConflictError,
  resolveSchemaClearFence,
  type SchemaClearFenceMode,
  type SchemaClearFenceSession,
} from "../backend/schema-clear-fence";
import { schemaKindHasRows } from "../backend/schema-kind-emptiness";
import { dispatch, hasStatement, operationFacts } from "../backend/statements";
import { gatewaySessionBackend } from "../backend/transaction-gateway";
import {
  type AdapterBackend,
  type BackendCapabilities,
  type ContributionDiagnostic,
  type ContributionProbeResult,
  type ContributionRebuildResult,
  type ContributionRebuildScope,
  type ContributionRepairResult,
  createTransactionReadBackend,
  type EngineRevision,
  type FindEdgesByHeterogeneousEndpointSetParams,
  type GraphBackend,
  type LineageDelta,
  type OptionalTransactionExecution,
  runOptionallyInTransaction,
  type SchemaCommitPreflightBackend,
  type SchemaVersionRow,
  type TransactionOptions,
} from "../backend/types";
import { type GraphAllocationOwner } from "../core/allocation-owner";
import {
  type EdgeKinds,
  type GraphDef,
  type GraphIdentityConfig,
  isKnownKind,
  type NodeKinds,
} from "../core/define-graph";
import {
  resolveEmbeddingFields,
  resolveGraphVectorSlots,
} from "../core/embedding";
import { type KindSchema } from "../core/kind-schema";
import {
  createRuntimeKindToken,
  resolveRuntimeKindInput,
  resolveRuntimeKindToken,
  type RuntimeEdgeKind,
  type RuntimeKindInput,
  type RuntimeKindSchemaBinding,
  type RuntimeNodeKind,
} from "../core/runtime-kind";
import {
  asRecordedInstant,
  createEngineRecordedInstant,
  type ReadCoordinate,
  recordedDiagonalCoordinate,
  type RecordedInstant,
  resolveReadCoordinate,
  withRecordedCoordinate,
} from "../core/temporal";
import type {
  AnyEdgeType,
  AnyNodeType,
  EdgeId,
  KindEntity,
  NodeId,
} from "../core/types";
import {
  ConfigurationError,
  ContributionRebuildUnsupportedError,
  EagerMaterializationError,
  KindNotFoundError,
  MigrationError,
  RuntimeKindTokenError,
  TransactionConflictError,
  UnsupportedBackendCapabilityError,
  ValidationError,
} from "../errors";
import { validateStoredNodeProps } from "../errors/validation";
import {
  buildIncompatibleChangeError,
  classifyModifications,
} from "../graph-extension/classify";
import { IncompatibleChangeError } from "../graph-extension/errors";
import {
  type ExtensionEdgeDef,
  type ExtensionEdgeProperties,
  type ExtensionNodeDef,
  type ExtensionObjectSchema,
  type GraphExtension,
} from "../graph-extension/extension-types";
import { mergeGraphExtension } from "../graph-extension/merge";
import { planRemovals, stripGraphExtension } from "../graph-extension/remove";
import { refuseEngineNativeRecordedIdentityRead } from "../identity/historical-sql";
import {
  identityKindCascadeNeeded,
  identitySchemaCommitPreflight,
  inspectAdoptedIdentityStorage,
} from "../identity/schema-transition";
import {
  applyIdentityChangesForContext,
  applyIdentityFold,
  assertAffectedIdentityClassesConsistent,
  assertIdentityFoldable,
  createIdentityFacade,
  createIdentityReadFacade,
  detachIdentityForNode,
  foldIdentityForCreatedNodes,
  type IdentityCallContext,
  type IdentityFacadeSource,
  type IdentityFoldPlan,
  type IdentityImportSummary,
  type IdentityRebuildContext,
  type IdentityTransferAssertion,
  type IdentityTransitionCursor,
  type IdentityTransitionTransfer,
  importIdentityAssertionsIntoTarget,
  importIdentityTransitionsIntoTarget,
  isIdentityTransitionRestore,
  liveNodeKindsSharingIds,
  loadAssertionsByIds,
  loadCurrentStructuralClasses,
  lockIdentityGraph,
  readIdentityAssertionPageAtTarget,
  readIdentityAssertionsByIdsAtTarget,
  readIdentityAssertionsForInterchange,
  readIdentityAssertionsTouchingAtTarget,
  readIdentityTransitionPageForInterchange,
  readIdentityTransitionRetention,
  rebuildIdentityClosureForContext,
  refKey,
  removeIdentityKindsForContext,
  requireNodeValidityEndCompatible,
  toTransferAssertion,
  toTransitionTransfer,
  validateIdentityForContext,
} from "../identity/service";
import { type IdentityTarget } from "../identity/sql-target";
import {
  type IdentityDecisionProvenance,
  type IdentityTransitionCut,
  identityTransitionLogUnavailableError,
  type IdentityTransitionRetention,
} from "../identity/transition-log";
import type {
  IdentityFacade,
  IdentityNode,
  IdentityReadFacade,
} from "../identity/types";
import { type VectorIndexDeclaration } from "../indexes/types";
import { exportGraphStream } from "../interchange/export";
import { importGraph, importGraphStream } from "../interchange/import";
import { trustedImportGraphStream } from "../interchange/trusted-import";
import {
  META_EDGE_DISJOINT_WITH,
  META_EDGE_EQUIVALENT_TO,
  META_EDGE_SAME_AS,
  META_EDGE_SUB_CLASS_OF,
} from "../ontology/constants";
import type { TraversalExpansion } from "../query/ast";
import {
  type BatchableQuery,
  type BatchResults,
  type CompiledOneStatementRead,
  createInternalQueryBuilder,
  executeOneStatementBatch,
  type InitialQueryBuilder,
  type OneStatementBatchReads,
  type OneStatementBatchResults,
  type QueryCoordinateState,
} from "../query/builder";
import {
  bindCompileTimeAliasTyping,
  type DefaultAliasExpansionAxis,
  resolveDefaultAliasExpansion,
} from "../query/builder/alias-expansion";
import type { BatchOnceOptions } from "../query/builder/one-statement-batch";
import {
  type QueryOperationSource,
  withQueryOperationSource,
} from "../query/builder/query-operation";
import {
  createEngineRecordedReadBinding,
  createRecordedReadBinding,
  createSqlSchema,
  type RecordedReadBinding,
  recordedReadSchemaFor,
  requireExternalRecordedReadSource,
  requireSqlSchema,
  type SqlSchema,
} from "../query/compiler/schema";
import { withPinnedReadInstant } from "../query/compiler/temporal";
import { getDialect } from "../query/dialect";
import type { SqlDialect } from "../query/dialect/types";
import { type VectorSlot } from "../query/dialect/vector-strategy";
import { renderSql, sql } from "../query/sql-fragment";
import {
  asCompiledSelectSql,
  asCompiledStatementSql,
  type CompiledRowsSql,
} from "../query/sql-intent";
import { buildKindRegistry, type KindRegistry } from "../registry";
import { canonicalEqual } from "../schema/canonical";
import {
  type EvolutionPlan,
  type EvolutionPlanRequirements,
  getEvolutionPlanPayload,
  prepareEvolutionPlan,
} from "../schema/evolution-plan";
import {
  activeSchemaHash,
  applyDeprecatedKinds,
  commitNewSchemaVersion,
  commitNewSchemaVersionIfKindsEmpty,
  commitNewSchemaVersionWithPreflight,
  composeSchemaCommitPreflight,
  ensureIdentityStorageOnAdoptedBaseSchema,
  ensureSchemaInternal as ensureSchemaImpl,
  getSchemaChanges,
  loadActiveSchemaWithBootstrap,
  loadAndMergeGraphExtensionDocument,
  loadAndVerifyGraph,
  parseSerializedSchema,
  planSchemaCommitPreflight,
  requiresMigration as requiresMigrationImpl,
  type SchemaManagerOptions,
  type SchemaValidationResult,
} from "../schema/manager";
import { type SchemaDiff } from "../schema/migration";
import {
  serializeSchema,
  serializeSchemaPreservingUnknownFields,
} from "../schema/serializer";
import { prepareStoreVerbSchemaTighteningPreflight } from "../schema/tightening-preflight";
import { type SerializedSchema } from "../schema/types";
import { nowIso, validityWindowContainsInstant } from "../utils/date";
import { generateId } from "../utils/id";
import { createDataKeyedBag, hasOwnKey } from "../utils/object";
import { requireDefined } from "../utils/presence";
import { settleAll } from "../utils/settle-all";
import { markRetryableConflictError } from "../utils/sql-errors";
import {
  createGraphAlgorithms,
  type GraphAlgorithms,
  type InternalGraphAlgorithms,
  type ResolvedGraphAlgorithms,
} from "./algorithms";
import {
  type GraphAllocationOwnerRead,
  readGraphAllocationOwnerSession,
  rotateGraphAllocationOwner,
} from "./allocation-owner";
import {
  applyResolvedNodeClaims,
  type ResolvedNodeRelease,
  type ResolvedNodeUpsert,
} from "./claims/resolved-node-claims";
import {
  type ConstraintFenceViolation,
  verifyConstraintFences as verifyConstraintFencesImpl,
} from "./claims/verify";
import { resolveClearGraphCommand } from "./clear-graph-command";
import {
  createEdgeCollectionsProxy,
  createNodeCollectionsProxy,
  type EdgeOperations,
  type NodeOperations,
} from "./collection-factory";
import { resolveTemporalReadParams } from "./collections/temporal-read-params";
import { schemaHasEmbeddingFields } from "./embedding-sync";
import {
  assertEvolutionOptions,
  assertEvolutionPlanBaseline,
  type EvolvedTransactionOptions,
  type EvolvedTransactionOutcome,
  type PlanEvolutionOptions,
  type RefreshSchemaOptions,
  withAdoptedTransactionScope,
} from "./evolution";
import { scopeBackendExecution } from "./execution-lifetime";
import { assertFixedSchemaWorkingCopyAllows } from "./fixed-schema-working-copy";
import { repopulateFulltextInTransaction } from "./fulltext-rebuild";
import { getSearchableFields } from "./fulltext-sync";
import {
  createHistoryStoreBackendProjection,
  type HistoryStoreBackend,
} from "./history-store-backend";
import { introspectSchema, type SchemaIntrospection } from "./introspect";
import { withDirectSession } from "./kernel-binding";
import {
  backendSupportsIndexMaterialization,
  computeIndexSignature,
  materializeIndexes as materializeIndexesImpl,
  type MaterializeIndexesOptions,
  type MaterializeIndexesResult,
  materializeSystemIndexes as materializeSystemIndexesImpl,
  type MaterializeSystemIndexesOptions,
  preflightIndexMaterialization,
  vectorStatusKey,
} from "./materialize-indexes";
import {
  buildPendingKindRemoval,
  materializeRemovals as materializeRemovalsImpl,
  type MaterializeRemovalsOptions,
  type MaterializeRemovalsResult,
} from "./materialize-removals";
import { ensureFocusedStatusTable } from "./materialize-shared";
import {
  assertNativeTransactionLive,
  doomNativeTransaction,
  holdNativeTransactionEnd,
  holdReadOnlyTransaction,
  holdRecordedGraphCapture,
  markNativeTransactionExternalSqlExposed,
  markNativeTransactionLowerOrderLock,
  nativeReadOnlyGraphId,
  resolveTransactionClearFenceMode,
} from "./native-transaction-state";
import {
  countNeighbors as countNeighborsImpl,
  createNeighborCountRead,
  createNeighborRead,
  type NeighborReadOptions,
  type NeighborResult,
  readNeighbors,
} from "./neighbors";
import { readNodeByReference } from "./node-reference-read";
import {
  admitAdoptedSession,
  assertTransactionSessionAdmitting,
  assertTransactionSessionOpen,
  CALL_SUCCEEDED,
  callFailed,
  countReadCall,
  enterCall,
  enterOperation,
  enterTargetOperation,
  type EntryScope,
  exitCall,
  exitReadCall,
  installSessionCaptureOverrides,
  isRootBackend,
  markOwnSchemaWriteAdoption,
  narrowSessionSurface,
  openBoundTransactionSession,
  openRootTransaction,
  openTransactionSession,
  type Operation,
  type OperationBackend,
  type OperationEntry,
  operationEntryBackend,
  operationEntrySession,
  operationSession,
  portOperationEntry,
  resumeAdoptionForFlush,
  runSettledCall,
  sessionBackendForNarrowing,
  sessionSurface,
  settleCall,
  settleStoreTransactionCallback,
  type StatementBackend,
  storeAdoptSchemaWriteTransaction,
  type StoreTransactionBackend,
  transactionRuntimeHandle,
  transactionRuntimeSession,
  type TransactionSession,
  withOpenerExtent,
} from "./operation-scope";
import {
  applyIdentityWindowEnd,
  assertNodeKindUpdateSupported,
  type EdgeOperationContext,
  edgeUpsertDirtyCheck,
  executeEdgeBulkGetOrCreateByEndpoints,
  executeEdgeCreate,
  executeEdgeCreateBatch,
  executeEdgeCreateNoReturnBatch,
  executeEdgeDelete,
  executeEdgeDeleteBatch,
  executeEdgeFindByEndpoints,
  executeEdgeGetOrCreateByEndpoints,
  executeEdgeHardDelete,
  executeEdgeHardDeleteBatch,
  executeEdgeResolvedMutationSet,
  executeEdgeUpdate,
  executeEdgeUpsertUpdateBatch,
  executeNodeBulkFindByConstraint,
  executeNodeBulkFindByIndex,
  executeNodeBulkGetOrCreateByConstraint,
  executeNodeCreate,
  executeNodeCreateBatch,
  executeNodeCreateNoReturnBatch,
  executeNodeDelete,
  executeNodeDeleteBatch,
  executeNodeDeletePlan,
  executeNodeFindByConstraint,
  executeNodeGetOrCreateByConstraint,
  executeNodeHardDelete,
  executeNodeHardDeleteBatch,
  executeNodeReparent,
  executeNodeReparentBatch,
  executeNodeReplacementBatch,
  executeNodeResolvedMutationSet,
  executeNodeRevive,
  executeNodeSetUpdate,
  executeNodeUpdate,
  executeNodeUpsertUpdateBatch,
  type IdentityWindowEndContext,
  lockSchemaVersionForStoreWrite,
  type NodeOperationContext,
  nodeUpsertDirtyCheck,
  prepareNodeReplacement,
  runNodeReplacementPartitionFrame,
} from "./operations";
import { nodeKindOwesCompositionEdge } from "./operations/atomic-mutation-program";
import { readIdentityParticipants } from "./operations/identity-participation";
import {
  freshSnapshotUnprovableError,
  refuseWriterBetweenSnapshotAndGraphLock,
  supportReadWriterSlotRefusals,
} from "./operations/write-fence-prelude";
import {
  acquireManagedWriteFences,
  batchRefusalDetails,
  batchRefusalSuffix,
  diagnoseFusedSchemaFenceNoRow,
  refuseReadOnlyTransactionWrite,
  resetWriteTransactionAfterClear,
  resolveBatchWriteVerdict,
  resolveWriteUnitRefusal,
  runInWriteTransaction,
  withPreAcquiredTransactionSchemaFenceLease,
  withWriteTransactionSession,
  type WriteTransactionContext,
} from "./operations/write-transaction";
import { type ReadSetScope } from "./read-set";
import {
  assertReadSetUnchangedSince,
  type ReadSetFenceContext,
} from "./read-set-fence";
import {
  lookupRecordedAnchor,
  pruneRecordedAnchors,
  type PruneRecordedInstantsOptions,
  type PruneRecordedInstantsResult,
  type RecordedAnchorLogContext,
} from "./recorded-anchor-log";
import { recordedAnchorOwner } from "./recorded-anchor-origin";
import {
  advanceRevisionClock,
  assertCurrentRecordedSchema,
  assertRecordedCaptureTransactionIsolation,
  assertRevisionTrackableBackend,
  beginPreCommitHookAttempt,
  changesSinceIncludingIdentity,
  clearPendingRecordedGraphWrites,
  createMutationWitness,
  createRecordedBackend,
  createRecordedCaptureInstall,
  createRecordedTransactionScope,
  ensureRevisionOrigin,
  ensureRevisionOriginsRelation,
  forceRecordedGraphRevision,
  lockRecordedGraphWrite,
  mintsOriginNamespacedAnchor,
  readRecordedClock,
  recordedCaptureRequiresCallbackTransactionError,
  recordedCaptureSealedError,
  type RecordedFlushInstants,
  recordedGraphLockMemoOf,
  recordedGraphWriteLockWrites,
  recordedTransactionControlTarget,
  registerRecordedIdentityMutationWitness,
  resetRevisionOrigin,
  resolveLineage,
  runRecordedTransactionSavepoint,
  settleTransactionPreCommitHook,
  throwHistoryUnsafeSqlAccess,
  throwRevisionTrackingUnsafeSqlAccess,
  transactionOwnsSqliteWriteLock,
  withRecordedFlushObserver,
  withRecordedNodeMutationTarget,
  withRecordedRelationsPrecondition,
} from "./recorded-capture";
import {
  type GraphWriteLock,
  lockGraphWriteByCombinedFence,
} from "./recorded-capture/clock";
import { requireCaptureStatements } from "./recorded-capture/guards";
import { lineageSessionOf } from "./recorded-capture/lineage";
import { assertNoRecordedCoordinate } from "./recorded-coordinate-guard";
import {
  createRecordedReadService,
  type RecordedReadService,
} from "./recorded-read-service";
import {
  assertRegisteredEdgeKinds,
  assertRegisteredNodeKinds,
  requireNodeRegistration,
} from "./registered-kinds";
import { rowToEdge, rowToNode } from "./row-mappers";
import {
  bindEvolvedTransactionStore,
  bindScopedTransactionRuntime,
  bindTransactionStore,
  registerOwnStoreRuntime,
  runInTransactionContext,
  STORE_RUNTIME,
  type StoreRuntime,
  storeRuntime,
  type StoreRuntimeHandle,
  storeRuntimeHandle,
  transactionChildSurfaceCarrier,
} from "./runtime-port";
import {
  publishSavepointEffect,
  registerSavepointState,
  releaseSavepointState,
} from "./savepoint-state";
import { StoreSearch } from "./search-facade";
import { withRootRead, withRootWrite } from "./statements";
import {
  describeStore,
  type StoreDescription,
  type StoreValidationPage,
  validateStore as validateStoreImpl,
  type ValidateStoreOptions,
} from "./store-analysis";
import {
  RecordedStoreView,
  StoreView,
  type StoreViewCoordinate,
} from "./store-view";
import {
  createSubgraphRead,
  executeSessionSubgraph,
  executeSubgraph,
  type InternalSubgraphOptions,
  type SubgraphCompositionSelection,
  type SubgraphOptions,
  type SubgraphProject,
  type SubgraphProjectFor,
  type SubgraphRead,
  type SubgraphResult,
  type SubgraphResultEdgeKinds,
} from "./subgraph";
import {
  createTransactionReceiptRecorder,
  identityWriteRecorder,
  type TransactionReceiptRecorder,
  type TransactionWriteAccess,
  wrapTransactionCollections,
  wrapTransactionIdentity,
} from "./transaction-receipt";
import {
  type AdapterTransactionContext,
  AUTO_REFRESH_STATISTICS_ROW_THRESHOLD,
  type BulkFindEdgesFromParams,
  type BulkFindEdgesFromResult,
  type BulkFindEdgesToParams,
  type BulkFindEdgesToResult,
  type BulkFindRuntimeEdgesFromParams,
  type BulkFindRuntimeEdgesFromResult,
  type BulkOperationHookContext,
  type CompositionCascadedPart,
  type DynamicEdgeCollection,
  type DynamicNodeCollection,
  type Edge,
  type EdgeBulkFindEndpointOptions,
  type GraphEdgeCollections,
  type GraphEdgeForKinds,
  type GraphNodeCollections,
  type GraphNodeForKinds,
  type GraphNodeReferenceInput,
  type HeterogeneousNodeUpsertInput,
  type HeterogeneousNodeUpsertResult,
  type HistoryStoreOptions,
  type HistoryTransactionContext,
  type HookContext,
  type LiveStoreOptions,
  type MeasurableAdapterTransactionContext,
  type MeasurableHistoryTransactionContext,
  type MeasurableTransactionContext,
  type Node,
  type NodeReferenceLookup,
  type OperationHookContext,
  type OperationOutcomeFacts,
  type QueryHookContext,
  type QueryOptions,
  type RecordedHeterogeneousNodeWriteBatch,
  type RecordedReadStoreOptions,
  type RecordedRevisionRequest,
  type RecordedScanOptions,
  type RecordedScanPage,
  type RuntimeEdgeCollection,
  type RuntimeNodeCollection,
  type ScopedMeasure,
  type StoreHooks,
  type StoreOptions,
  type StoreRef,
  TRANSACTION_RUNTIME,
  type TransactionContext,
  type TransactionOutcome,
  type TransactionRuntime,
  type UnboundLiveStoreOptions,
  type WorkingCopyOptions,
} from "./types";

type StoreSchemaMetadata = Readonly<{
  schemaVersion: number | undefined;
  schemaHash: string | undefined;
}>;

const UNKNOWN_SCHEMA_METADATA: StoreSchemaMetadata = Object.freeze({
  schemaVersion: undefined,
  schemaHash: undefined,
});

type CaughtUpVerb =
  | "evolve"
  | "materialize"
  | "deprecate"
  | "undeprecate"
  | "remove"
  | "reembed"
  | "repair"
  | "rebuild";

/** Default page size for the {@link Store.reembedVectorField} re-embed loop. */
const DEFAULT_REEMBED_BATCH_SIZE = 200;

const CAUGHT_UP_VERB_DETAILS: Readonly<
  Record<CaughtUpVerb, Readonly<{ phrase: string; code: string }>>
> = {
  evolve: { phrase: "evolve", code: "EVOLVE_BEFORE_INITIALIZE" },
  materialize: {
    phrase: "materialize indexes on",
    code: "MATERIALIZE_BEFORE_INITIALIZE",
  },
  remove: { phrase: "remove kinds on", code: "REMOVE_BEFORE_INITIALIZE" },
  deprecate: {
    phrase: "deprecate kinds on",
    code: "DEPRECATE_BEFORE_INITIALIZE",
  },
  undeprecate: {
    phrase: "undeprecate kinds on",
    code: "DEPRECATE_BEFORE_INITIALIZE",
  },
  reembed: {
    phrase: "re-embed a vector field on",
    code: "REEMBED_BEFORE_INITIALIZE",
  },
  repair: {
    phrase: "repair contributions for",
    code: "REPAIR_CONTRIBUTIONS_BEFORE_INITIALIZE",
  },
  rebuild: {
    phrase: "rebuild a contribution for",
    code: "REBUILD_CONTRIBUTION_BEFORE_INITIALIZE",
  },
};

const ROW_MAPPER_CONFIGS = {
  postgres: POSTGRES_ROW_MAPPER_CONFIG,
  sqlite: SQLITE_ROW_MAPPER_CONFIG,
} satisfies Record<SqlDialect, typeof POSTGRES_ROW_MAPPER_CONFIG>;

function rowMapperConfigFor(backend: StatementBackend) {
  return ROW_MAPPER_CONFIGS[backend.dialect];
}

/** Runs a runtime port member in the entry its caller handed it: refused before any statement when another copy minted it (`portOperationEntry`). */
function withPortEntry<T>(
  entry: OperationEntry,
  run: (admitted: OperationEntry) => T,
): T {
  return run(portOperationEntry(entry));
}

// ============================================================
// Store Class
// ============================================================

/**
 * The Store provides typed access to a TypeGraph database.
 *
 * @example
 * ```typescript
 * const store = createStore(myGraph, backend);
 *
 * // Create nodes using collection API
 * const person = await store.nodes.Person.create({
 *   name: "Alice",
 *   email: "alice@example.com",
 * });
 *
 * const company = await store.nodes.Company.create({
 *   name: "Acme",
 *   industry: "Technology",
 * });
 *
 * // Create edges
 * await store.edges.worksAt.create(
 *   { kind: "Person", id: person.id },
 *   { kind: "Company", id: company.id },
 *   { role: "Engineer" }
 * );
 *
 * // Query with the fluent API
 * const results = await store.query()
 *   .from("Person", "p")
 *   .whereNode("p", (p) => p.name.eq("Alice"))
 *   .select((ctx) => ctx.p)
 *   .execute();
 * ```
 */

/**
 * Optional embedder for {@link Store.reembedVectorField}. Receives a batch of
 * the kind's nodes and returns a map of `nodeId → new embedding vector` (omit
 * an id to leave that node without an embedding). Called once per page; the
 * page size is `batchSize`.
 */
export type ReembedFunction = (
  nodes: readonly Node[],
) =>
  | Promise<ReadonlyMap<string, readonly number[]>>
  | ReadonlyMap<string, readonly number[]>;

/** Options for {@link Store.reembedVectorField}. */
export type ReembedVectorFieldOptions = Readonly<{
  /**
   * When supplied, drives a batched re-embed loop after recreating storage:
   * pages the kind's nodes, calls `embed(batch)`, and upserts the returned
   * vectors. When omitted, storage is recreated empty and the caller
   * re-embeds via normal `update()` / `upsertEmbedding` writes.
   */
  embed?: ReembedFunction;
  /** Re-embed page size. Default 200. */
  batchSize?: number;
}>;

/** Result of {@link Store.reembedVectorField}. */
export type ReembedVectorFieldResult = Readonly<{
  /** Whether the per-field storage was dropped and recreated. */
  recreated: boolean;
  /** Number of nodes whose embedding was re-written (0 without `embed`). */
  reembedded: number;
}>;

/** Options for {@link Store.rebuildContribution}. */
export type RebuildContributionOptions = Readonly<{
  /**
   * Page size for the content reconstruction pass. Default 500.
   *
   * Every page runs inside the rebuild's single transaction, so this
   * trades statement count against per-statement size rather than
   * bounding how long the transaction is held — that is set by the graph.
   */
  pageSize?: number;
}>;

/** One place for the hooks' error normalization. */
function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** The `(hook context, operation body)` wrapper shape operation contexts carry. */
type OperationHookRunner = <T>(
  ctx: OperationHookContext,
  fn: () => Promise<T>,
  didWrite?: (result: T) => boolean,
  operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
) => Promise<T>;

/**
 * THE one place a start context becomes an end context: the facts the
 * operation learned while it ran, folded on. `onOperationStart` always sees
 * the bare context — the facts do not exist yet — so the immediate and
 * buffered runners share this fold rather than each re-spelling the spread
 * and drifting on which hook gets the enriched object.
 */
function operationEndContext<T>(
  ctx: OperationHookContext,
  result: T,
  operationFacts:
    ((result: T) => OperationOutcomeFacts | undefined) | undefined,
): OperationHookContext {
  const facts = operationFacts?.(result);
  return facts === undefined ? ctx : { ...ctx, ...facts };
}

type BulkOperationHookRunner = <T extends Readonly<{ affectedCount: number }>>(
  ctx: BulkOperationHookContext,
  fn: () => Promise<T>,
) => Promise<T>;

/** A committed-inside-the-transaction operation awaiting the outer COMMIT. */
type PendingOperationOutcome =
  | Readonly<{
      type: "operation";
      ctx: OperationHookContext;
      durationMs: number;
      outcome: "written" | "unchanged" | "unknown";
    }>
  | Readonly<{
      type: "bulkOperation";
      ctx: BulkOperationHookContext;
      affectedCount: number;
      durationMs: number;
    }>;

/**
 * The session one `store.transaction` attempt runs in, with what it bound
 * over it: the operation the attempt's own statements go through, the
 * engine-native mutation witness when one observes the writes, and the
 * surface every later operation hands out.
 */
type AttemptSession = Readonly<{
  session: TransactionSession;
  txOperation: Operation;
  mutationWitness: ReturnType<typeof createMutationWitness> | undefined;
  writeTarget: OperationBackend;
}>;

type TransactionRunResult<T> = Readonly<{
  result: T;
  recordedByGraph: RecordedFlushInstants | undefined;
  /** The committed attempt's own receipt recorder, when one was requested. */
  recorder: TransactionReceiptRecorder | undefined;
  /** Whether `tx.clear()` ran on the committed attempt. */
  cleared: boolean;
  /**
   * The committed attempt's own buffered operation outcomes, awaiting the
   * `onOperationEnd`/`onBulkOperationEnd` flush. Returned rather than
   * flushed inside the attempt so that flush runs OUTSIDE `runRetriedUnit`:
   * a hook it calls is user code that can throw for reasons that have
   * nothing to do with the transaction, and by the time this value exists
   * the backend has already committed — a throwing hook must propagate once,
   * never be mistaken for a conflict and replay a transaction that already
   * durably succeeded.
   */
  pending: readonly PendingOperationOutcome[];
}>;

/**
 * The flush result for a `withRecordedTransaction` on a store without history
 * capture: no recorded rows were closed, so no graph maps to an instant. Shared
 * (rather than allocated per call) — a `ReadonlyMap` is never mutated.
 */
const EMPTY_RECORDED_FLUSH_INSTANTS: RecordedFlushInstants = new Map();

function transactionOutcome<T>(
  result: T,
  recorder: TransactionReceiptRecorder,
  recordedByGraph: RecordedFlushInstants | undefined,
  graphId: string,
): TransactionOutcome<T> {
  const flushed = recordedByGraph?.get(graphId);
  if (flushed !== undefined) {
    recorder.recordIdentityTransitions(flushed.identityTransitions);
  }
  return {
    result,
    receipt: recorder.snapshot(
      flushed === undefined ? undefined : asRecordedInstant(flushed.recordedAt),
    ),
  };
}

/** Clones an internal context without evaluating accessor properties. */
function overlayPropertyDescriptors<
  TBase extends object,
  TOverlay extends object,
>(base: TBase, overlay: TOverlay): TBase & TOverlay {
  return Object.defineProperties(Object.create(Reflect.getPrototypeOf(base)), {
    ...Object.getOwnPropertyDescriptors(base),
    ...Object.getOwnPropertyDescriptors(overlay),
  }) as TBase & TOverlay;
}

/** Keeps suppressed/JavaScript raw-SQL access fail-loud without advertising it. */
function defineUnavailableSqlGuard(context: object, guard: () => never): void {
  Object.defineProperty(context, "sql", {
    configurable: false,
    enumerable: true,
    get: guard,
  });
}

/**
 * The identity surface a store carries, present only when the graph declared
 * `identity: { ... }`. Conditional *presence* (not a `never`-typed property) is
 * the encoding used everywhere identity is exposed — `tx.identity` and the
 * read-only views included — so an identity-disabled graph simply has no
 * `identity` member to reach for.
 */
export type StoreIdentityAccess<G extends GraphDef> =
  G["identity"] extends GraphIdentityConfig ?
    Readonly<{ identity: IdentityFacade<G> }>
  : Readonly<Record<never, never>>;

/** The same conditional presence for the read-only pinned views. */
export type ViewIdentityAccess<G extends GraphDef> =
  G["identity"] extends GraphIdentityConfig ?
    Readonly<{ identity: IdentityReadFacade<G> }>
  : Readonly<Record<never, never>>;

export type NodeCollectionLookup = <const K extends string>(
  kind: K,
) => DynamicNodeCollection<K> | undefined;

export interface RequiredNodeCollectionLookup {
  <T extends RuntimeNodeKind>(token: T): RuntimeNodeCollection<T>;
  <const K extends string>(kind: K): DynamicNodeCollection<K>;
}

export interface EdgeCollectionLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]> | undefined;
  (kind: string): DynamicEdgeCollection | undefined;
}

export interface RequiredEdgeCollectionLookup<G extends GraphDef = GraphDef> {
  <T extends RuntimeEdgeKind>(token: T): RuntimeEdgeCollection<T>;
  <K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]>;
  (kind: string): DynamicEdgeCollection;
}

/**
 * Lookup for a node kind's Zod property schema.
 *
 * Known compile-time node kinds preserve their exact declared schema type
 * (for example `z.ZodObject<...>` with direct `.shape` access, or
 * `z.ZodReadonly<...>`). Dynamic `string` lookups widen to {@link KindSchema}
 * (`z.ZodObject | z.ZodReadonly<z.ZodObject>`); narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface NodePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends NodeKinds<G>>(
    kind: K,
  ): G["nodes"][K]["type"]["schema"] | undefined;
  (kind: string): KindSchema | undefined;
}

/**
 * Required lookup for a node kind's Zod property schema.
 *
 * Known compile-time node kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface RequiredNodePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends NodeKinds<G>>(kind: K): G["nodes"][K]["type"]["schema"];
  (kind: string): KindSchema;
}

/**
 * Lookup for an edge kind's Zod property schema.
 *
 * Known compile-time edge kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface EdgePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(
    kind: K,
  ): G["edges"][K]["type"]["schema"] | undefined;
  (kind: string): KindSchema | undefined;
}

/**
 * Required lookup for an edge kind's Zod property schema.
 *
 * Known compile-time edge kinds preserve their exact declared schema type.
 * Dynamic `string` lookups return {@link KindSchema}; narrow with
 * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
 * reading `.shape`.
 */
export interface RequiredEdgePropsSchemaLookup<G extends GraphDef = GraphDef> {
  <K extends EdgeKinds<G>>(kind: K): G["edges"][K]["type"]["schema"];
  (kind: string): KindSchema;
}

export type CheckedReadScopeBoundary<G extends GraphDef> = Readonly<{
  query?: () => InitialQueryBuilder<G, "open">;
}>;

/** Read scope whose fluent-query executions all verify one schema version. */
export type CheckedReadScope<G extends GraphDef> = CheckedReadScopeBoundary<G> &
  Required<Pick<CheckedReadScopeBoundary<G>, "query">>;

export type StoreCore<
  G extends GraphDef,
  Algorithms extends GraphAlgorithms<G> = GraphAlgorithms<G>,
> = Readonly<{
  [STORE_RUNTIME]: StoreRuntimeHandle<G>;
  graph: G;
  graphId: string;
  capabilities: BackendCapabilities;
  registry: KindRegistry;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  revisionJournalEnabled?: boolean;
  revisionSchema: SqlSchema;
  recordedReadBound: boolean;
  recordedTimeOwnership: RecordedTimeOwnership;
  workingCopyOptions: WorkingCopyOptions;
  nodes: GraphNodeCollections<G>;
  edges: GraphEdgeCollections<G>;
  algorithms: Algorithms;
  search: StoreSearch<G>;
  runtimeNodeKind: <const K extends string, const D extends ExtensionNodeDef>(
    kind: K,
    definition: D,
  ) => RuntimeNodeKind<K, ExtensionObjectSchema<D["properties"]>>;
  runtimeEdgeKind: <const K extends string, const D extends ExtensionEdgeDef>(
    kind: K,
    definition: D,
  ) => RuntimeEdgeKind<K, ExtensionObjectSchema<ExtensionEdgeProperties<D>>>;
  getNodeCollection: NodeCollectionLookup;
  getNodeCollectionOrThrow: RequiredNodeCollectionLookup;
  getNodeByRef: NodeReferenceLookup<G>;
  getEdgeCollection: EdgeCollectionLookup<G>;
  getEdgeCollectionOrThrow: RequiredEdgeCollectionLookup<G>;
  getNodePropsSchema: NodePropsSchemaLookup<G>;
  getNodePropsSchemaOrThrow: RequiredNodePropsSchemaLookup<G>;
  getEdgePropsSchema: EdgePropsSchemaLookup<G>;
  getEdgePropsSchemaOrThrow: RequiredEdgePropsSchemaLookup<G>;
  introspect: () => SchemaIntrospection;
  /** Describe the schema and current population with bounded aggregate statements. */
  describe: () => Promise<StoreDescription>;
  /** Page declared-schema violations without treating undeclared fields as invalid. */
  validateStore: (
    options: ValidateStoreOptions,
  ) => Promise<StoreValidationPage>;
  schemaChanges: () => Promise<SchemaDiff | undefined>;
  requiresMigration: () => Promise<boolean>;
  query: () => InitialQueryBuilder<G, "open">;
  withCheckedReads?: <T>(
    expectedSchemaVersion: number | undefined,
    fn: (reads: CheckedReadScope<G>) => Promise<T>,
  ) => Promise<T>;
  asOf: (asOf: string) => StoreView<G>;
  asOfRecorded: (recordedAsOf: RecordedInstant) => RecordedStoreView<G>;
  recordedNow: () => Promise<RecordedInstant | undefined>;
  /** Native write allocation, independent of external historical reads. */
  allocationOwner?: () => Promise<GraphAllocationOwner>;
  recordedReadOwner?: () => Promise<GraphAllocationOwner>;
  rotateAllocationOwner?: (
    expectedOwner: GraphAllocationOwner,
  ) => Promise<GraphAllocationOwner>;
  resolveRecordedInstant?: (
    wallTime: string,
  ) => Promise<RecordedInstant | undefined>;
  revisionNow: () => Promise<RecordedInstant | undefined>;
  view: (coordinate: StoreViewCoordinate) => StoreView<G>;
  snapshot: () => StoreView<G>;
  batch: <
    const Queries extends readonly [
      BatchableQuery<unknown>,
      BatchableQuery<unknown>,
      ...BatchableQuery<unknown>[],
    ],
  >(
    ...queries: Queries
  ) => Promise<BatchResults<Queries>>;
  batchOnce?: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  bulkFindEdgesFrom: <const K extends EdgeKinds<G>>(
    params: BulkFindEdgesFromParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindEdgesFromResult<G, K>[]>;
  bulkFindEdgesTo: <const K extends EdgeKinds<G>>(
    params: BulkFindEdgesToParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindEdgesToResult<G, K>[]>;
  bulkFindRuntimeEdgesFrom: <
    NT extends RuntimeNodeKind,
    ET extends RuntimeEdgeKind,
  >(
    params: BulkFindRuntimeEdgesFromParams<NT, ET>,
    options?: EdgeBulkFindEndpointOptions,
  ) => Promise<readonly BulkFindRuntimeEdgesFromResult<NT, ET>[]>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
  ) => Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>>;
  /** Explicit allocation-log retention; concrete Stores always provide it. */
  pruneRecordedInstants?: (
    before: string,
    options?: PruneRecordedInstantsOptions,
  ) => Promise<PruneRecordedInstantsResult>;
  clear: (
    options?: Readonly<{ preserveContributionMaterializations?: boolean }>,
  ) => Promise<void>;
  refreshStatistics: () => Promise<void>;
  materializeIndexes: (
    options?: MaterializeIndexesOptions,
  ) => Promise<MaterializeIndexesResult>;
  materializeSystemIndexes: (
    options?: MaterializeSystemIndexesOptions,
  ) => Promise<MaterializeIndexesResult>;
  reembedVectorField: (
    kind: string,
    fieldPath: string,
    options?: ReembedVectorFieldOptions,
  ) => Promise<ReembedVectorFieldResult>;
  verifyContributions: () => Promise<readonly ContributionDiagnostic[]>;
  verifyConstraintFences: () => Promise<readonly ConstraintFenceViolation[]>;
  repairContributions: () => Promise<ContributionRepairResult>;
  probeContributions: () => Promise<ContributionProbeResult>;
  rebuildContribution: (
    scope: ContributionRebuildScope,
    options?: RebuildContributionOptions,
  ) => Promise<ContributionRebuildResult>;
  materializeRemovals: (
    options?: MaterializeRemovalsOptions,
  ) => Promise<MaterializeRemovalsResult>;
  close: () => Promise<void>;
}> &
  StoreIdentityAccess<G>;

/**
 * Options for {@link Store.transaction} and {@link Store.transactionWithReceipt}.
 * `retry` is TypeGraph's own option: it is read here and never forwarded to
 * the backend, which only ever sees the {@link TransactionOptions} fields.
 *
 * Without `retry`, the callback runs once; a transaction conflict the backend
 * reports (a serialization failure or deadlock) surfaces as
 * `TransactionConflictError` with `attempts: 1` instead of the raw driver
 * error. With `retry`, such a conflict re-runs the WHOLE callback from the
 * top — up to `attempts` times total — so the callback must tolerate being
 * invoked more than once: await all of its own work before returning, read
 * and write only values it creates fresh on each call (never something a
 * previous, rolled-back try left in memory), and perform no effect outside
 * its own transaction. Every hook the callback's operations fire carries the
 * 1-based attempt number that produced it; a rolled-back attempt's completed
 * operations report no `onOperationEnd` and no `onError` of their own —
 * only the attempt that actually commits (or the last one, once `attempts`
 * is exhausted) is reported.
 */
export type StoreTransactionOptions = TransactionOptions &
  Readonly<{
    /**
     * Opts the callback into replay on a transaction conflict. The total
     * number of tries, including the first. Exhausting it throws
     * `TransactionConflictError`.
     */
    retry?: Readonly<{ attempts: number }>;
  }>;

export type StoreTransactions<G extends GraphDef> = Readonly<{
  transaction: <T>(
    fn: (tx: TransactionContext<G>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<T>;
  transactionWithReceipt: <T>(
    fn: (tx: MeasurableTransactionContext<G>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<TransactionOutcome<T>>;
}>;

/** Builds cold reads that {@link Store.batchOnce} can compose in one statement. */
export type BatchReadBuilder<G extends GraphDef> = Readonly<{
  neighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => CompiledOneStatementRead<readonly NeighborResult<G, K>[]>;
  countNeighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => CompiledOneStatementRead<number>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProject<G, NK, EK> | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P>,
  ) => CompiledOneStatementRead<SubgraphResult<G, NK, EK, P>>;
}>;

type TransactionReadMethods<G extends GraphDef> = Readonly<{
  query: () => InitialQueryBuilder<G, "open">;
  describe: () => Promise<StoreDescription>;
  validateStore: (
    options: ValidateStoreOptions,
  ) => Promise<StoreValidationPage>;
  batchOnce: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  subgraph: <
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
  ) => Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>>;
}>;

export type AddedStoreReadsBoundary<G extends GraphDef> = Readonly<{
  allocationOwner?: () => Promise<GraphAllocationOwner>;
  recordedReadOwner?: () => Promise<GraphAllocationOwner>;
  resolveRecordedInstant?: (
    wallTime: string,
  ) => Promise<RecordedInstant | undefined>;
  withCheckedReads?: <T>(
    expectedSchemaVersion: number | undefined,
    fn: (reads: CheckedReadScope<G>) => Promise<T>,
  ) => Promise<T>;
  batchOnce?: <const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ) => Promise<OneStatementBatchResults<Queries>>;
  neighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ) => Promise<readonly NeighborResult<G, K>[]>;
  countNeighbors?: <const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ) => Promise<number>;
  lineageRevisionNow?: () => Promise<EngineRevision | undefined>;
  /** Return changed node and edge keys since a lineage revision, or `unbounded` when complete keys are unavailable. */
  changesSince?: (revision: EngineRevision) => Promise<LineageDelta>;
}>;

export type AddedStoreReadKey = keyof AddedStoreReadsBoundary<GraphDef>;

export type AddedStoreReads<G extends GraphDef> = AddedStoreReadsBoundary<G> &
  Required<Pick<AddedStoreReadsBoundary<G>, AddedStoreReadKey>>;

/** Lifecycle writes are required on concrete Stores, independently of the read boundary. */
export type ResolvedStoreCore<G extends GraphDef> = StoreCore<
  G,
  ResolvedGraphAlgorithms<G>
> &
  AddedStoreReads<G> &
  Required<Pick<StoreCore<GraphDef>, "pruneRecordedInstants">> &
  Readonly<{
    rotateAllocationOwner: (
      expectedOwner: GraphAllocationOwner,
    ) => Promise<GraphAllocationOwner>;
  }>;

/** Schema planning, reconciliation, and lifecycle operations shared by Stores. */
export interface StoreEvolution<
  G extends GraphDef,
  TStore extends StoreCore<G>,
> {
  /**
   * Prepares an immutable plan without acquiring a schema write fence.
   * The default source reads the active schema; cached planning reuses this Store's snapshot.
   * Apply the module-issued token through a compatible AdapterStore's withEvolvedTransaction().
   */
  readonly planEvolution: (
    extension: GraphExtension,
    options?: PlanEvolutionOptions,
  ) => Promise<EvolutionPlan>;
  /**
   * Reconciles this Store with committed schema metadata without writes or provisioning.
   * Call after outer commit. A cache matching minVersion skips SQL; otherwise a read
   * accepts that version or newer. Updates ref when supplied and returns the reconciled Store.
   */
  readonly refreshSchema: <TRefStore extends StoreCore<G> = TStore>(
    options?: RefreshSchemaOptions<
      TStore extends TRefStore ? TRefStore : never
    >,
  ) => Promise<TStore>;

  /** Commits an extension in a TypeGraph-owned transaction and returns the evolved Store. */
  readonly evolve: <TRefStore extends StoreCore<G> = TStore>(
    extension: GraphExtension,
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
      eager?: MaterializeIndexesOptions;
    }>,
  ) => Promise<TStore>;
  /** Marks kinds deprecated for introspection without restricting reads or writes; returns the updated Store. */
  readonly deprecateKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
    }>,
  ) => Promise<TStore>;
  /** Clears kind deprecation markers and returns the updated Store. */
  readonly undeprecateKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
    }>,
  ) => Promise<TStore>;
  /** Removes runtime kinds from the schema, queues physical cleanup, and returns the updated Store. */
  readonly removeKinds: <TRefStore extends StoreCore<G> = TStore>(
    names: readonly string[],
    options?: Readonly<{
      ref?: TStore extends TRefStore ? StoreRef<TRefStore> : never;
      eager?: MaterializeRemovalsOptions;
    }>,
  ) => Promise<TStore>;
}

function syncStoreReplacementRef<
  G extends GraphDef,
  TRefStore extends StoreCore<G>,
>(ref: StoreRef<TRefStore> | undefined, replacement: StoreCore<G>): void {
  if (ref === undefined) return;
  // StoreEvolution admits only refs whose value is a supertype of the returned
  // Store flavor. Runtime implementations use one broader class for every
  // overload, so the compiler cannot recover that public conditional here.
  ref.current = replacement as unknown as TRefStore;
}

/**
 * The default TypeGraph Store contract. It contains the complete graph API and
 * graph-owned transactions while keeping adapter-native handles, backend
 * internals, and caller-owned transaction adoption out of the public surface.
 */
export type Store<G extends GraphDef> = ResolvedStoreCore<G> &
  StoreTransactions<G> &
  StoreEvolution<G, Store<G>>;

/**
 * An opaque, in-memory snapshot of a store's reconciled schema: the merged
 * compile-time + runtime-committed graph plus the committed schema version and
 * hash it reflects. Produced by {@link AdapterStore.reconciledSchema} after a
 * verified open, cached once per isolate/process, and handed to
 * {@link createAdapterStore} via `{ reconciled }` (or used implicitly by
 * {@link AdapterStore.withBackend}) to build request-scoped stores against
 * fresh connections with **zero** database round-trips. Reads and writes are
 * validated against the reconciled graph, so runtime-committed kinds seen at
 * the reconcile are honored without re-querying.
 *
 * Treat it as opaque and immutable — do not construct or mutate it. Its
 * `version` is the value to compare against {@link getCommittedSchemaVersion}
 * to detect a schema commit from another process and refresh the snapshot.
 */
export type ReconciledSchema<G extends GraphDef> = Readonly<{
  graph: G;
  version: number | undefined;
  hash: string | undefined;
}>;

/** Construction option carrying a cached {@link ReconciledSchema}. */
export type ReconciledOption<G extends GraphDef> = Readonly<{
  reconciled?: ReconciledSchema<G>;
}>;

/**
 * The reconciliation surface shared by every adapter store flavor: read the
 * cached {@link ReconciledSchema} and rebind to a fresh connection with no
 * verify round-trip. `Self` is the receiver's own surface so `withBackend`
 * preserves the store flavor (live / history / recorded-read).
 *
 * Declared as an `interface` (not a `type`): the surface aliases intersect it
 * with `Self` bound to themselves, which a `type` alias rejects as a circular
 * self-reference (TS2456) but an interface resolves lazily — the same idiom as
 * {@link StoreEvolution}.
 */
export interface AdapterStoreReconciliation<
  G extends GraphDef,
  TNativeTransaction,
  Self,
> {
  /**
   * An opaque snapshot of this store's reconciled schema. Cache it after a
   * verified open and pass it to {@link createAdapterStore} `{ reconciled }`
   * to build per-request stores with zero database round-trips.
   */
  readonly reconciledSchema: ReconciledSchema<G>;
  /**
   * Build an equivalent store bound to a fresh backend/connection, reusing
   * this store's already-reconciled schema — no verify round-trip. The
   * per-request primitive for serverless deployments that open a new
   * connection per request; the returned store validates writes against the
   * same reconciled graph as the receiver.
   */
  readonly withBackend: (backend: AdapterBackend<TNativeTransaction>) => Self;
}

/**
 * A Store with explicit adapter interoperability. Adapter entrypoints return
 * this surface so native transaction handles remain precisely typed without
 * leaking into the default Store contract.
 */
export type AdapterStore<
  G extends GraphDef,
  TNativeTransaction,
> = ResolvedStoreCore<G> &
  StoreEvolution<G, AdapterStore<G, TNativeTransaction>> &
  AdapterStoreTransactions<G, TNativeTransaction> &
  AdapterStoreReconciliation<
    G,
    TNativeTransaction,
    AdapterStore<G, TNativeTransaction>
  > &
  Readonly<{ backend: GraphBackend }>;

export type AdapterStoreTransactions<
  G extends GraphDef,
  TNativeTransaction,
> = Readonly<{
  transaction: <T>(
    fn: (tx: AdapterTransactionContext<G, TNativeTransaction>) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<T>;
  transactionWithReceipt: <T>(
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<TransactionOutcome<T>>;
  withTransaction: (
    externalTransaction: TNativeTransaction,
  ) => AdapterTransactionContext<G, TNativeTransaction>;
  withEvolvedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    plan: EvolutionPlan,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: EvolvedTransactionOptions,
  ) => Promise<EvolvedTransactionOutcome<T>>;
  withRecordedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
  ) => Promise<TransactionOutcome<T>>;
}>;

async function commitEvolvedSchemaWhenRequiredKindsAreEmpty<G extends GraphDef>(
  backend: GraphBackend,
  graph: G,
  currentVersion: number,
  classification: ReturnType<typeof classifyModifications>,
  storedSchema: SerializedSchema,
): Promise<SchemaVersionRow> {
  const result = await commitNewSchemaVersionIfKindsEmpty(
    backend,
    graph,
    currentVersion,
    classification.requireEmpty.map((entry) => ({
      entity: entry.entity,
      kind: entry.kindName,
      rows: "nonDeleted" as const,
    })),
    storedSchema,
  );
  if (result.status === "committed") return result.row;

  const populatedKeys = new Set(
    result.kinds.map((entry) => `${entry.entity}:${entry.kind}`),
  );
  const nonEmpty = new Set(
    classification.requireEmpty.filter((entry) =>
      populatedKeys.has(`${entry.entity}:${entry.kindName}`),
    ),
  );
  const error = buildIncompatibleChangeError(
    classification,
    nonEmpty,
    graph.id,
  );
  if (error !== undefined) throw error;

  throw new ConfigurationError(
    "Schema emptiness guard reported populated kinds that were not part of " +
      "the compatibility classification.",
    {
      graphId: graph.id,
      populatedKinds: result.kinds.map((entry) => entry.kind),
    },
  );
}

async function assertEvolvedSchemaRequiredKindsEmpty(
  backend: StatementBackend,
  graphId: string,
  classification: ReturnType<typeof classifyModifications>,
): Promise<void> {
  const populated = await settleAll(
    classification.requireEmpty.map((entry) => async () => ({
      entry,
      hasRows: await schemaKindHasRows(backend, graphId, {
        entity: entry.entity,
        kind: entry.kindName,
        rows: "nonDeleted",
      }),
    })),
  );
  const nonEmpty = new Set(
    populated.filter(({ hasRows }) => hasRows).map(({ entry }) => entry),
  );
  const error = buildIncompatibleChangeError(classification, nonEmpty, graphId);
  if (error !== undefined) throw error;
}

const IDENTITY_FACADES = new WeakMap<object, unknown>();

const CLEAR_GRAPH_SAVEPOINT = "typegraph_clear_graph";
const CLEAR_PREFLIGHT_SAVEPOINT = "typegraph_clear_preflight";
const MAX_ROOT_CLEAR_DRAIN_ATTEMPTS = 16;

/**
 * Whether `tx.clear()` ran in a transaction TypeGraph opened and commits
 * itself: only such a transaction has one, and the Store resets its schema
 * metadata from `cleared` once that commit succeeds. An adopted transaction
 * (`withTransaction` / `withRecordedTransaction`) has none, because TypeGraph
 * never observes the caller's commit or rollback.
 */
interface TransactionClearState {
  cleared: boolean;
  /**
   * True once raw SQL outside TypeGraph's savepoint tracker may run on this
   * transaction (`tx.sql` was read). While false, only TypeGraph-owned
   * savepoints can roll back `tx.clear()`, and `registerSavepointState`
   * already restores `cleared` for those.
   */
  externalSqlExposed: boolean;
  /** Savepoint checkpoint registered on `session.native` and released at scope end. */
  readonly checkpoint: () => () => void;
}

function createTransactionClearState(): TransactionClearState {
  const state: TransactionClearState = {
    cleared: false,
    externalSqlExposed: false,
    checkpoint: () => {
      const wasCleared = state.cleared;
      return () => {
        state.cleared = wasCleared;
      };
    },
  };
  return state;
}

/**
 * The refusal of `tx.clear()` on an adopted transaction of a schema-managed
 * Store. Clearing deletes the graph's committed schema version, and only a
 * commit TypeGraph observes can move the Store to the unversioned lifecycle
 * that leaves; after an unobserved commit, every later write would fail
 * against a version that no longer exists.
 */
function adoptedTransactionClearUnsupportedError(
  graphId: string,
  schemaVersion: number,
): ConfigurationError {
  return new ConfigurationError(
    "tx.clear() is not allowed on an adopted transaction (withTransaction() or withRecordedTransaction()) of a schema-managed Store: clearing deletes the graph's schema version, and TypeGraph cannot observe whether the caller commits it, so the Store could not follow the clear.",
    {
      code: "ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED",
      graphId,
      schemaVersion,
    },
    {
      suggestion:
        "Clear and repopulate inside store.transaction(async (tx) => { await tx.clear(); ... }), which opens the transaction through the adapter (backend.transactionWithNative) and commits it itself, and write any relational rows in the same transaction through tx.sql.",
    },
  );
}

/**
 * Reconciles `clearState.cleared` against the pinned transaction session when
 * raw SQL outside TypeGraph could have rolled back a native savepoint
 * containing `tx.clear()`.
 *
 * Single owner shared by pre-write schema-fence resolution and pre-commit
 * Store metadata reset so neither path can bypass fencing or reset schema
 * metadata after an undone clear.
 */
async function reconcileTransactionClearState(
  clearState: TransactionClearState,
  target: Pick<StatementBackend, "getActiveSchema">,
  graphId: string,
  schemaVersion: number | undefined,
): Promise<boolean> {
  if (!clearState.cleared) return false;
  if (!clearState.externalSqlExposed || schemaVersion === undefined) {
    return true;
  }
  const active = await target.getActiveSchema(graphId);
  if (active !== undefined) {
    clearState.cleared = false;
    return false;
  }
  return true;
}

type TransactionWriteHook = Readonly<{
  before: (entry: OperationEntry) => Promise<void>;
  after: (entry: OperationEntry) => void;
}>;

async function runBeforeWrite<T>(
  writeHook: TransactionWriteHook | undefined,
  entry: OperationEntry,
  run: () => Promise<T>,
): Promise<T> {
  if (writeHook === undefined) return run();
  await writeHook.before(entry);
  try {
    return await run();
  } finally {
    writeHook.after(entry);
  }
}

/**
 * Keeps a live upsert patch to exactly the keys the caller supplied, while
 * retaining field-level Zod normalization from the complete create parse.
 * Defaults only exist in `parsedCreateProps` because a caller omitted a key,
 * so they cannot leak into the live-row merge.
 */
function callerSuppliedParsedNodeProps(
  inputProps: Readonly<Record<string, unknown>>,
  parsedCreateProps: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const updateProps = createDataKeyedBag<unknown>();
  for (const property of Object.keys(inputProps)) {
    if (hasOwnKey(parsedCreateProps, property)) {
      updateProps[property] = parsedCreateProps[property];
    }
  }
  return updateProps;
}

class StoreImplementation<G extends GraphDef, TNativeTransaction = unknown> {
  readonly [STORE_RUNTIME]: StoreRuntimeHandle<G>;
  readonly #runtime: StoreRuntime<G>;
  readonly #graph: G;
  #evolutionPlanningSnapshot:
    | Readonly<{
        activeRow: SchemaVersionRow;
        storedSchema: SerializedSchema;
        baseline: G;
      }>
    | undefined;
  /**
   * Bare backend for DDL, vector-storage, and bulk-materialization work that must
   * bypass recorded capture. Graph-entity writes use `#backend` instead.
   */
  readonly #baseBackend: RawBackend;
  readonly #backend: GraphWriteBackend;
  readonly #captureInstall:
    ReturnType<typeof createRecordedCaptureInstall> | undefined;
  /**
   * The `claims` bundle's memoized, at-most-once verdict thunk (ruling B7
   * refinement 2), minted from `#backend` — the same object every claimed
   * write actually executes through — once, here, and threaded into every
   * node/edge operation context this Store builds. Never resolved eagerly:
   * only the thunk's own first call may reach the bidirectional cross-check's
   * throw.
   */
  readonly #claimsVerdict: ClaimsVerdictThunk;
  /**
   * Resolved EAGERLY, once, immediately after `#claimsVerdict` — unlike
   * `claims`, no pilot bundle below has a `crossCheck`, so `resolveBundle`
   * cannot throw on construction and the thunk's lazy-resolution rationale
   * does not apply (ruling B8 spec item 2). `batchPointRead` and
   * `uniqueSidecarBatch` resolve against `#backend`, the object every graph
   * write and read actually executes through.
   */
  readonly #batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  readonly #endpointSetRead: BundleVerdictOf<typeof ENDPOINT_SET_READ>;
  readonly #uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  /** Root verdict minted once; transaction targets bind its member separately. */
  readonly #statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
  /**
   * The contribution-health methods and `ensureRevisionOrigin` read
   * `#baseBackend`, not `#backend` (recorded capture never wraps them), so
   * their verdicts are resolved against `#baseBackend` too.
   */
  readonly #contributionHealth: BundleVerdictOf<typeof CONTRIBUTION_HEALTH>;
  readonly #recordedRevisionOrigins: BundleVerdictOf<
    typeof RECORDED_REVISION_ORIGINS
  >;
  readonly #adapterBackend: AdapterBackend<TNativeTransaction> | undefined;
  readonly #recordedTimeOwnership: RecordedTimeOwnership;
  readonly #requestedHistory: boolean;
  readonly #captureEnabled: boolean;
  readonly #engineNativeHistory: boolean;
  readonly #revisionTrackingEnabled: boolean;
  readonly #recordedReadBinding: RecordedReadBinding | undefined;
  readonly #registry: KindRegistry;
  readonly #hooks: StoreHooks;
  readonly #schema: StoreOptions["schema"];
  readonly #recordedReads: RecordedReadService;
  #schemaMetadata: StoreSchemaMetadata;
  readonly #runtimeKindOwner = Object.freeze({});
  readonly #defaultTraversalExpansion: TraversalExpansion;
  readonly #defaultExpansion: DefaultAliasExpansionAxis;
  // Stored verbatim so `evolve()` can construct the next Store with
  // identical options. Reconstructing from the individual private
  // fields would silently drop any future StoreOptions field a
  // maintainer adds without also threading it through evolve.
  readonly #options: StoreOptions | undefined;
  #nodeCollections: GraphNodeCollections<G> | undefined;
  #edgeCollections: GraphEdgeCollections<G> | undefined;
  #algorithms: ResolvedGraphAlgorithms<G> | undefined;
  #search: StoreSearch<G> | undefined;
  constructor(
    graph: G,
    backend: GraphBackend,
    options?: StoreOptions,
    schemaMetadata?: StoreSchemaMetadata,
    adapterBackend?: AdapterBackend<TNativeTransaction>,
  ) {
    this.#graph = graph;
    const statementExecution = statementExecutionVerdict(backend);
    if (
      graph.identity !== undefined &&
      (!backend.capabilities.execution.interactiveTransactions ||
        !statementExecution.supported)
    ) {
      const identityVerdict = resolveBatchWriteVerdict(backend, {
        needs: "identity",
      });
      throw new ConfigurationError(
        "Operational Identity requires an atomic transactional backend with statement execution support." +
          batchRefusalSuffix(identityVerdict),
        {
          code: "IDENTITY_REQUIRES_ATOMIC_BACKEND",
          interactiveTransactions:
            backend.capabilities.execution.interactiveTransactions,
          statementExecution: statementExecution.supported,
          ...batchRefusalDetails(identityVerdict),
        },
        {
          suggestion:
            "Use a transactional SQLite or PostgreSQL driver; Cloudflare D1 and neon-http cannot host identity closure maintenance.",
        },
      );
    }
    // A separate throw, not a widened condition on the gate above, so the
    // message can be the migration guide (OQ-B) rather than a generic
    // "atomic backend" refusal.
    if (graph.identity !== undefined) {
      const identityFencePlan = resolveWriteFencePlan(backend);
      if (identityFencePlan.kind === "unfenced") {
        refuseUnfencedOperationalIdentity(backend.dialect);
      }
    }
    this.#baseBackend = asRawBackend(backend);
    this.#adapterBackend = adapterBackend;
    this.#recordedTimeOwnership = resolveRecordedTimeOwnership(backend);
    const requestedHistory = options?.history === true;
    const requestedRevisionTracking = options?.revisionTracking === true;
    if (
      this.#recordedTimeOwnership === "engine-native" &&
      requestedRevisionTracking
    ) {
      // Engine-native has no TypeGraph clock for `revisionTracking: true` to
      // advance — the engine's own revision IS the tracking, and it only
      // ever surfaces through `history: true`, whether or not `history` was
      // also requested. Refusing only the without-history combination once
      // let `{ history: true, revisionTracking: true }` construct
      // successfully while silently forcing `revisionTrackingEnabled` back
      // to false — an accepted option this backend cannot honor at all, not
      // one it can honor only some of the time.
      throw new ConfigurationError(
        "revisionTracking: true is not supported under engine-native recorded time.",
        { code: "ENGINE_NATIVE_REVISION_TRACKING_UNSUPPORTED" },
        {
          suggestion:
            "Pass { history: true } instead — the engine's own recordedTime.revisionNow is the only revision this backend can track, and it is available under history: true whether or not revisionTracking is also requested.",
        },
      );
    }
    if (
      this.#recordedTimeOwnership === "engine-native" &&
      options?.recordedRead !== undefined
    ) {
      // An externally bound recorded relation is a TypeGraph-relations
      // concept: engine-native has no recorded relation of its own for a
      // caller to populate, and its own recorded reads are sourced from
      // `recordedTime.source` instead.
      throw new ConfigurationError(
        "recordedRead is not supported under engine-native recorded time.",
        { code: "ENGINE_NATIVE_RECORDED_READ_UNSUPPORTED" },
        {
          suggestion:
            "Use { history: true } to read this backend's own engine-native recorded time, or omit recordedRead.",
        },
      );
    }
    // `#requestedHistory` is the caller's own request — `options.history ===
    // true` — regardless of which ownership form honors it; the public
    // `historyEnabled` getter answers this, matching `HistoryStore<G>`'s
    // static `historyEnabled: true` for either ownership. `#captureEnabled`
    // means TypeGraph itself performs capture — recorded relations, a
    // TypeGraph clock, the write-fence/schema-lock machinery capture needs —
    // and stays scoped to `typegraph-relations` ownership: it is the flag a
    // reader of a recorded relation's own columns must consult instead
    // (`storeCaptureEnabled`, `src/store/runtime-port.ts`), never the public
    // getter, or an engine-native store fools it into reading relations the
    // engine never populates. Engine-native `history: true` gets NONE of
    // TypeGraph's capture: the engine tracks history on its own, so
    // `#engineNativeHistory` is a parallel, much narrower flag consulted only
    // where the receipt/read wiring genuinely differs from TypeGraph-owned
    // capture (construction below, recordedNow/revisionNow, and the two
    // transaction-commit sites).
    this.#requestedHistory = requestedHistory;
    this.#captureEnabled = capturesTypeGraphRecordedHistory(
      requestedHistory,
      backend,
    );
    this.#engineNativeHistory =
      requestedHistory && this.#recordedTimeOwnership === "engine-native";
    this.#revisionTrackingEnabled =
      this.#recordedTimeOwnership === "engine-native" ?
        false
      : this.#captureEnabled || requestedRevisionTracking;
    if (this.#revisionTrackingEnabled) {
      // Keyed on the resource `lockRecordedClock` fences: the
      // TypeGraph-owned clock row, which `history` and `revisionTracking`
      // both reach here — unreachable under engine-native, whose
      // `#revisionTrackingEnabled` is forced false above.
      const clockFencePlan = resolveWriteFencePlan(backend);
      if (clockFencePlan.kind === "unfenced") {
        refuseUnfencedClockAllocation(backend.dialect);
      }
      assertRevisionTrackableBackend(backend);
    }
    // Resolve the schema before wrapping so recorded-time capture targets the
    // same relations recorded reads do (the explicit `schema` option, not just
    // `backend.tableNames`).
    const explicitSchema =
      options?.schema === undefined ?
        undefined
      : requireSqlSchema(options.schema, "store schema");
    const resolvedSchema =
      explicitSchema ??
      (backend.tableNames ? createSqlSchema(backend.tableNames) : undefined);
    const readSchema = resolvedSchema ?? createSqlSchema(backend.tableNames);
    if (this.#captureEnabled && options?.recordedRead !== undefined) {
      throw new ConfigurationError(
        "recordedRead cannot be combined with history: true.",
        { code: "RECORDED_READ_CONFLICTS_WITH_HISTORY" },
        {
          suggestion:
            "Use { history: true } for TypeGraph-managed capture, or omit history and pass { recordedRead: recordedRelation({ schema }) } for an externally populated recorded relation.",
        },
      );
    }
    const externalRecordedRead = requireExternalRecordedReadSource(
      options?.recordedRead,
    );
    this.#recordedReadBinding =
      this.#captureEnabled ? createRecordedReadBinding(readSchema)
      : this.#engineNativeHistory ?
        createEngineRecordedReadBinding(
          requireRecordedTime(backend, "store construction"),
          readSchema,
        )
      : externalRecordedRead;
    this.#captureInstall =
      this.#captureEnabled ? createRecordedCaptureInstall() : undefined;
    this.#backend =
      this.#captureEnabled ?
        asGraphWriteBackend(
          createRecordedBackend(
            backend,
            resolvedSchema,
            graph.id,
            this.#captureInstall,
          ),
        )
      : asGraphWriteBackend(backend);
    this.#claimsVerdict = createClaimsVerdictThunk(this.#backend);
    this.#batchPointRead = batchPointReadVerdict(this.#backend);
    this.#endpointSetRead = endpointSetReadVerdict(this.#backend);
    this.#uniqueSidecarBatch = uniqueSidecarBatchVerdict(this.#backend);
    this.#statementExecution = statementExecution;
    this.#contributionHealth = contributionHealthVerdict(this.#baseBackend);
    this.#recordedRevisionOrigins = recordedRevisionOriginsVerdict(
      this.#baseBackend,
    );
    this.#schema = resolvedSchema;
    const rowMapperConfig = rowMapperConfigFor(this.#backend);
    this.#recordedReads = createRecordedReadService({
      graphId: graph.id,
      backend: this.#backend,
      recordedReadBinding: this.#recordedReadBinding,
      revisionOriginSession: (target, execution) =>
        this.#readRecordedReadOwner(target, execution),
      mapRecordedNodeRow: createNodeRowMapper(rowMapperConfig),
      mapRecordedEdgeRow: createEdgeRowMapper(rowMapperConfig),
    });
    this.#registry = buildKindRegistry(graph);
    bindCompileTimeAliasTyping(this.#registry, stripGraphExtension(graph));
    this.#hooks = options?.hooks ?? {};
    this.#defaultTraversalExpansion =
      options?.queryDefaults?.traversalExpansion ?? "inverse";
    this.#defaultExpansion = resolveDefaultAliasExpansion(
      options?.queryDefaults?.expansion,
      "queryDefaults",
    );
    this.#options = options;
    this.#schemaMetadata = schemaMetadata ?? UNKNOWN_SCHEMA_METADATA;
    this.#runtime = {
      backend: this.#backend,
      evolutionPlanningTarget: (plan) => this.#evolutionPlanningTarget(plan),
      captureEnabled: this.#captureEnabled,
      recordedReadBinding: this.#recordedReadBinding,
      uniqueSidecarBatch: this.#uniqueSidecarBatch,
      batchPointRead: this.#batchPointRead,
      endpointSetRead: this.#endpointSetRead,
      // The query path's own construction, not a second spelling of it: a
      // caller that could only rebuild this object could not observe the one
      // the queries actually run on.
      queryBackend: () => this.#createHookedQueryBackend(this.#runtime.backend),
      sealedQuery: (coordinate) => this.sealedQuery(coordinate),
      recordedNodeGetById: (kind, id, coordinate) =>
        this.recordedNodeGetById(kind, id, coordinate),
      recordedNodeGetByIds: (kind, ids, coordinate) =>
        this.recordedNodeGetByIds(kind, ids, coordinate),
      recordedNodeScan: (kind, coordinate, options) =>
        this.recordedNodeScan(kind, coordinate, options),
      recordedEdgeGetById: (kind, id, coordinate) =>
        this.recordedEdgeGetById(kind, id, coordinate),
      recordedEdgeGetByIds: (kind, ids, coordinate) =>
        this.recordedEdgeGetByIds(kind, ids, coordinate),
      recordedAdjacency: (root, coordinate, edgeKinds, options) =>
        this.#recordedReads.adjacency(root, coordinate, edgeKinds, options),
      recordedEdgeScan: (kind, coordinate, options) =>
        this.recordedEdgeScan(kind, coordinate, options),
      subgraphAtCoordinate: (root, subgraphOptions) =>
        this.subgraphAtCoordinate(root, subgraphOptions),
      algorithmsAtCoordinate: (coordinate) =>
        this.algorithmsAtCoordinate(coordinate),
      identityAtCoordinate: (coordinate) =>
        this.identityAtCoordinate(coordinate),
      identityContext: () => {
        this.#requireIdentityEnabled();
        return this.#identityContext(this.#backend);
      },
      rebuildIdentityClosure: () => this.rebuildIdentityClosure(),
      validateIdentity: () => this.validateIdentity(),
      deleteNodeWithPolicy: async (target: OperationEntry, work, policy) =>
        withPortEntry(target, (admitted) =>
          executeNodeDelete(
            this.#createNodeOperationContext(),
            work.kind,
            work.id,
            admitted,
            { policy },
          ),
        ),
      applyResolvedNodeUniqueness: async (
        operation: Operation,
        writes,
        apply,
      ) => {
        const { upserts, releases } = this.#resolvedNodeClaimWrites(writes);
        if (
          upserts.every((upsert) => upsert.constraints.length === 0) &&
          releases.length === 0
        ) {
          // Nothing is cleared, so nothing needs rebuilding, so the write set
          // owes no set-wide preflight either. A kind with no uniqueness
          // declaration may still owe DISJOINTNESS claims, and those are taken
          // and released by the individual writes inside `apply()` exactly as
          // they are outside a merge — this branch is what keeps that true.
          return apply();
        }
        return withPortEntry(operation, async (claimOperation) => {
          // The caller's own operation: the claim work runs in its session.
          const target = operationEntryBackend(claimOperation);
          // The per-graph write lock, before any claim or sidecar work: the
          // rebuild below writes claim rows, and the lock is what the claim
          // discipline requires ahead of them. It is reentrant and memoized per
          // transaction, so a merge that already took it pays no round trip.
          const lock = await lockRecordedGraphWrite(
            target,
            this.graphId,
            recordedGraphLockMemoOf(claimOperation),
          );
          return applyResolvedNodeClaims(
            {
              graph: this.#graph,
              graphId: this.graphId,
              registry: this.#registry,
              lock,
              operation: claimOperation,
              claimsVerdict: this.#claimsVerdict,
              uniqueSidecarBatch: this.#uniqueSidecarBatch,
            },
            target,
            upserts,
            releases,
            apply,
          );
        });
      },
      liveNodesSharingIds: async (ids, target?: OperationEntry) => {
        const read = async (admitted?: OperationEntry) => {
          const backend =
            admitted === undefined ?
              this.#baseBackend
            : operationEntryBackend(admitted);
          const liveKindsById = await liveNodeKindsSharingIds(
            this.#identityContext(backend),
            backend,
            ids,
          );
          const peers: Readonly<{ kind: string; id: string }>[] = [];
          for (const [id, kinds] of liveKindsById) {
            for (const kind of kinds) peers.push({ kind, id });
          }
          return peers;
        };
        return target === undefined ? read() : (
            withPortEntry(target, (admitted) => read(admitted))
          );
      },
      identityAssertionRowsByIds: async (ids, target?: OperationEntry) => {
        // An identity-disabled graph has no assertions table to read from.
        if (this.#graph.identity === undefined) return new Map();
        const read = async (admitted?: OperationEntry) => {
          const backend =
            admitted === undefined ?
              this.#baseBackend
            : operationEntryBackend(admitted);
          const ctx = this.#identityContext(backend);
          const rows = await loadAssertionsByIds(
            backend,
            ctx.schema,
            this.graphId,
            ids,
          );
          return new Map(
            [...rows].map(([id, row]) => [id, toTransferAssertion(row)]),
          );
        };
        return target === undefined ? read() : (
            withPortEntry(target, (admitted) => read(admitted))
          );
      },
      structuralIdentityClasses: async (
        references,
        target?: OperationEntry,
      ) => {
        // An identity-disabled graph has no closure table to read from.
        if (this.#graph.identity === undefined) return new Map();
        const read = (admitted?: OperationEntry) => {
          const backend =
            admitted === undefined ?
              this.#baseBackend
            : operationEntryBackend(admitted);
          const ctx = this.#identityContext(backend);
          return loadCurrentStructuralClasses(
            backend,
            ctx.schema,
            this.graphId,
            references,
          );
        };
        return target === undefined ? read() : (
            withPortEntry(target, (admitted) => read(admitted))
          );
      },
      readCurrentIdentityAssertions: (mode, options) =>
        this.readCurrentIdentityAssertions(mode, options),
      identityAssertionsAtTarget: async (target: OperationEntry, mode) =>
        withPortEntry(target, (admitted) =>
          this.identityAssertionsAtTarget(admitted, mode),
        ),
      identityAssertionsTouchingAtTarget: async (
        target: OperationEntry,
        references,
        mode,
        options,
      ) =>
        withPortEntry(target, (admitted) =>
          this.identityAssertionsTouchingAtTarget(
            admitted,
            references,
            mode,
            options,
          ),
        ),
      interchangeIdentityAssertionsByIdsAtTarget: async (
        transaction: OperationEntry,
        ids,
        mode,
        options,
      ) => {
        if (this.#graph.identity === undefined || ids.length === 0) return [];
        return withPortEntry(transaction, (admitted) => {
          const target = operationEntryBackend(admitted);
          return readIdentityAssertionsByIdsAtTarget(
            this.#identityContext(target),
            target,
            ids,
            mode,
            options,
          );
        });
      },
      readIdentityAssertionPageAtTarget: async (
        target: OperationEntry,
        mode,
        options,
      ) =>
        withPortEntry(target, (admitted) =>
          this.readIdentityAssertionPageAtTarget(admitted, mode, options),
        ),
      lockIdentityImportTarget: (target) =>
        this.lockIdentityImportTarget(target),
      foldImportedIdentityNodes: async (entry, references) =>
        withPortEntry(entry, (admitted) =>
          this.foldImportedIdentityNodes(admitted, references),
        ),
      applyImportedNodeWindowEnd: async (entry, input) =>
        withPortEntry(entry, (operation) =>
          applyIdentityWindowEnd(
            this.#identityWindowEndContext(),
            operation,
            operationEntryBackend(operation),
            input,
          ),
        ),
      detachDeletedImportedIdentityNode: async (entry, reference) =>
        withPortEntry(entry, (admitted) =>
          this.detachDeletedImportedIdentityNode(admitted, reference),
        ),
      importIdentityAssertionsAtTarget: async (target, assertions, mode) =>
        withPortEntry(target, (admitted) =>
          this.importIdentityAssertionsAtTarget(admitted, assertions, mode),
        ),
      readIdentityTransitionPageAtTarget: async (
        target: OperationEntry,
        options,
      ) =>
        withPortEntry(target, (admitted) =>
          this.readIdentityTransitionPageAtTarget(admitted, options),
        ),
      identityTransitionRetentionAtTarget: async (target: OperationEntry) =>
        withPortEntry(target, (admitted) =>
          this.identityTransitionRetentionAtTarget(admitted),
        ),
      importIdentityTransitionsAtTarget: async (
        target,
        transitions,
        carriedCut,
      ) =>
        withPortEntry(target, (admitted) =>
          this.importIdentityTransitionsAtTarget(
            admitted,
            transitions,
            carriedCut,
          ),
        ),
      applyIdentityMergeAtTarget: async (
        target: OperationEntry,
        retractions,
        assertions,
        decision,
      ) =>
        withPortEntry(target, (admitted) =>
          this.applyIdentityMergeAtTarget(
            admitted,
            retractions,
            assertions,
            decision,
          ),
        ),
      assertIdentityClassesConsistentAtTarget: async (
        target: OperationEntry,
        seeds,
      ) =>
        withPortEntry(target, (admitted) =>
          this.assertIdentityClassesConsistentAtTarget(admitted, seeds),
        ),
    };
    this[STORE_RUNTIME] = storeRuntimeHandle(this.#runtime);
    Object.defineProperty(this, STORE_RUNTIME, {
      configurable: false,
      enumerable: false,
      writable: false,
    });
    // This copy's own interchange functions on this Store: another copy of
    // TypeGraph hands an interchange call on this Store to them
    // (`anotherCopyInterchange`), so it runs where its state lives.
    registerOwnStoreRuntime(this.#runtime, {
      exportGraphStream: (options) => exportGraphStream(this, options),
      importGraph: (data, options) => importGraph(this, data, options),
      importGraphStream: (chunks, options) =>
        importGraphStream(this, chunks, options),
      trustedImportGraphStream: (chunks) =>
        trustedImportGraphStream(this, chunks),
    });
  }

  // === Accessors ===

  /** The graph definition */
  get graph(): G {
    return this.#graph;
  }

  /** The graph ID */
  get graphId(): string {
    return this.#graph.id;
  }

  /** Runtime features available through this store's configured backend. */
  get capabilities(): BackendCapabilities {
    return this.#baseBackend.capabilities;
  }

  /** The kind registry for ontology lookups */
  get registry(): KindRegistry {
    return this.#registry;
  }

  /**
   * The TypeGraph Identity Profile facade. Reachable through the public
   * {@link Store} surface only on graphs that declared `identity: { ... }`;
   * the runtime guard below catches widened or JavaScript callers.
   *
   * The facade is memoized per store, so it must not close over any state a
   * lifecycle operation can move — see `#identityContext`.
   */
  get identity(): IdentityFacade<G> {
    this.#requireIdentityEnabled(
      'Add identity: { sameIdAcrossKinds: "fold" } to defineGraph(...).',
    );
    const existing = IDENTITY_FACADES.get(this);
    if (existing !== undefined) return existing as IdentityFacade<G>;
    const facade = createIdentityFacade(
      this.#identityFacadeSource(this.#backend, this.#backend),
    );
    IDENTITY_FACADES.set(this, facade);
    return facade;
  }

  /**
   * Refuses an identity operation on a graph that never declared
   * `identity: { ... }`, where none of the identity tables exist.
   */
  #requireIdentityEnabled(suggestion?: string): void {
    if (this.#graph.identity !== undefined) return;
    throw new ConfigurationError(
      "Identity is not enabled for this graph.",
      { code: "IDENTITY_NOT_ENABLED", graphId: this.graphId },
      suggestion === undefined ? undefined : { suggestion },
    );
  }

  /**
   * The resolved write set as the claim layer reads it: every upsert carrying
   * its kind's registered unique constraints, and the releases narrowed to the
   * kinds whose declarations produce a key another node could take.
   */
  #resolvedNodeClaimWrites(
    writes: Readonly<{
      upserts: readonly Readonly<{
        kind: string;
        id: string;
        props: Readonly<Record<string, unknown>>;
      }>[];
      releases: readonly Readonly<{ kind: string; id: string }>[];
    }>,
  ): Readonly<{
    upserts: readonly ResolvedNodeUpsert[];
    releases: readonly ResolvedNodeRelease[];
  }> {
    const upserts = writes.upserts.map((upsert) => ({
      ...upsert,
      constraints:
        requireNodeRegistration(this.#graph, upsert.kind).unique ?? [],
    }));
    // Which kinds a release is worth CLEARING for: the clear exists so the
    // set's upserts can take keys the set is giving back, and only a
    // uniqueness declaration produces a key another node could take.
    const constrainedKinds = new Set(
      Object.entries(this.#graph.nodes)
        .filter(([, registration]) => (registration.unique ?? []).length > 0)
        .map(([kind]) => kind),
    );
    const releases = writes.releases.filter((release) => {
      assertRegisteredNodeKinds(this.#graph, [release.kind]);
      return constrainedKinds.has(release.kind);
    });
    return { upserts, releases };
  }

  /** @internal Builds the identity read facade for a pinned StoreView. */
  identityAtCoordinate(coordinate: ReadCoordinate): IdentityReadFacade<G> {
    this.#requireIdentityEnabled();
    // A recorded-time identity read must reconstruct from the SAME recorded
    // relation the coordinate's node/edge reads use — binding-aware, so an
    // externally bound recorded relation with divergent table names resolves
    // its recorded identity assertions instead of TypeGraph's default-named
    // (empty) tables. Mirror the node recorded-read routing: the
    // relations-precondition backend overlay plus the recorded schema view.
    const recordedAsOf = coordinate.recorded?.asOf;
    if (
      recordedAsOf !== undefined &&
      isEngineNativeRecordedReadBinding(this.#recordedReadBinding)
    ) {
      refuseEngineNativeRecordedIdentityRead("identityAtCoordinate");
    }
    const backend =
      recordedAsOf === undefined ?
        this.#backend
      : this.#recordedReads.backendForCoordinate(
          coordinate,
          "recorded-identity",
        );
    const schema = recordedReadSchemaFor(
      this.#sqlSchema(),
      recordedAsOf,
      this.#recordedReadBinding,
      "recorded-identity",
    );
    return createIdentityReadFacade(
      this.#identityFacadeSource(backend, backend, { schema, coordinate }),
    );
  }

  /** Rebuilds derived current identity closure without advancing revision. */
  async rebuildIdentityClosure(): Promise<void> {
    this.#requireIdentityEnabled();
    await rebuildIdentityClosureWithSchemaFence(
      this.#identityContext(this.#baseBackend),
      {
        graphId: this.graphId,
        schemaVersion: this.#schemaMetadata.schemaVersion,
        historyEnabled: this.#captureEnabled,
        revisionTrackingEnabled: this.#revisionTrackingEnabled,
        revisionSchema: this.#sqlSchema(),
        statementExecution: this.#statementExecution,
      },
      this.#baseBackend,
    );
  }

  /**
   * @internal Validates/rebuilds identity under schema-transition locks.
   *
   * `provisionDerivedRelations` carries the DDL `ensureIdentitySchemaStorage`
   * deliberately did not run outside this transaction, so an evolution that
   * fails leaves no half-published derived relation behind.
   *
   * A step of a composed schema-commit preflight: `target` is the handle of
   * the operation the commit's preflight runs under, and this step runs under
   * that same operation.
   */
  async identitySchemaPreflight(
    operation: Operation<SchemaCommitPreflightBackend>,
    provisionDerivedRelations: readonly string[],
  ): Promise<void> {
    await identitySchemaCommitPreflight(this.#identityContext(this.#backend), {
      enablement: false,
      provisionDerivedRelations,
      // The schema-commit target is a raw transaction no capture session is
      // bound to yet, so a history store binds one for the preflight's own
      // ledger touches and transition notes.
      ...(this.#captureEnabled ?
        { capture: { source: "store", batchPointRead: this.#batchPointRead } }
      : {}),
    })(operation);
  }

  /** @internal Read-only startup integrity verification. */
  async validateIdentity(): Promise<void> {
    if (this.#graph.identity === undefined) return;
    // Assertion/disjointness integrity AND closure-vs-components agreement are
    // both enforced here: validateIdentityForContext now also asserts the
    // materialized closure matches the computed components (throws
    // IDENTITY_SCHEMA_CONTRADICTION with a rebuildIdentityClosure suggestion).
    await validateIdentityForContext(
      this.#identityContext(this.#baseBackend),
      this.#baseBackend,
    );
  }

  /**
   * @internal Cascades removed kinds in the schema-commit transaction, as a
   * step of its preflight: `operation` is the operation the preflight runs
   * under, and the cascade's write frames enter the write executor from it.
   */
  async removeIdentityKindsInSchemaPreflight(
    operation: Operation<SchemaCommitPreflightBackend>,
    kinds: readonly string[],
    options?: Readonly<{ repairClosure?: boolean }>,
  ): Promise<void> {
    const target = operation.backend;
    const scope =
      this.#captureEnabled ?
        createRecordedTransactionScope(
          operation,
          target,
          this.#batchPointRead,
          this.#sqlSchema(),
          transactionOwnsSqliteWriteLock(target),
          this.#captureInstall,
        )
      : undefined;
    // A cascade or flush that fails leaves the scope unflushed: its
    // checkpoint is withdrawn here, since the native transaction's state can
    // outlive this transaction (`native-transaction-state.ts`).
    try {
      await removeIdentityKindsForContext(
        this.#identityContext(operation.backend),
        operation,
        kinds,
        options,
      );
      await scope?.flush();
    } finally {
      scope?.release();
    }
  }

  /**
   * @internal Reads the graph's identity assertions in transfer shape, honoring
   * this store's SQL binding. Used by interchange export, base-version
   * fingerprinting, and merge staging/diff.
   */
  readCurrentIdentityAssertions(
    mode: "state" | "archival",
    options?: Readonly<{
      nodeKinds?: readonly string[];
      includeDeleted?: boolean;
    }>,
  ): Promise<readonly IdentityTransferAssertion[]> {
    if (this.#graph.identity === undefined) return Promise.resolve([]);
    return readIdentityAssertionsForInterchange(
      this.#identityContext(this.#baseBackend),
      this.#baseBackend,
      mode,
      options,
    );
  }

  /** @internal Reads identity truth through an already-bound transaction. */
  identityAssertionsAtTarget(
    transaction: OperationEntry,
    mode: "state" | "archival" = "state",
  ): Promise<readonly IdentityTransferAssertion[]> {
    if (this.#graph.identity === undefined) return Promise.resolve([]);
    const target = operationEntryBackend(transaction);
    return readIdentityAssertionsForInterchange(
      this.#identityContext(target),
      target,
      mode,
    );
  }

  /** @internal Reads current or archival identity truth incident to endpoints. */
  identityAssertionsTouchingAtTarget(
    transaction: OperationEntry,
    references: readonly Readonly<{ kind: string; id: string }>[],
    mode: "state" | "archival" = "state",
    options?: Readonly<{ includeDeleted?: boolean }>,
  ): Promise<readonly IdentityTransferAssertion[]> {
    if (this.#graph.identity === undefined || references.length === 0) {
      return Promise.resolve([]);
    }
    const target = operationEntryBackend(transaction);
    return readIdentityAssertionsTouchingAtTarget(
      this.#identityContext(target),
      target,
      references,
      mode,
      options,
    );
  }

  /** @internal Reads one bounded identity-assertion page at a bound target. */
  readIdentityAssertionPageAtTarget(
    transaction: OperationEntry,
    mode: "state" | "archival",
    options: Readonly<{
      nodeKinds?: readonly string[];
      includeDeleted?: boolean;
      after?: string;
      limit: number;
    }>,
  ): ReturnType<typeof readIdentityAssertionPageAtTarget> {
    if (this.#graph.identity === undefined) {
      return Promise.resolve({ assertions: [], done: true });
    }
    const target = operationEntryBackend(transaction);
    return readIdentityAssertionPageAtTarget(
      this.#identityContext(target),
      target,
      mode,
      options,
    );
  }

  /** @internal Acquires the enabled graph's identity lock for an import. */
  lockIdentityImportTarget(target: IdentityTarget): Promise<void> {
    return this.#graph.identity === undefined ?
        Promise.resolve()
      : lockIdentityGraph(target, this.graphId);
  }

  /**
   * @internal Restores same-id folding after the ops-layer import bypass.
   *
   * Always `"fold"`: import never resurrects a tombstone (a soft-deleted node
   * is not updatable through it — see `src/interchange/import.ts`), so every
   * reference this reaches is a genuine first materialization, never a
   * restore.
   */
  foldImportedIdentityNodes(
    entry: OperationEntry,
    references: readonly Readonly<{ kind: string; id: string }>[],
  ): Promise<void> {
    if (this.#graph.identity === undefined || references.length === 0) {
      return Promise.resolve();
    }
    return foldIdentityForCreatedNodes(
      {
        graphId: this.graphId,
        registry: this.#registry,
        sameIdAcrossKinds: this.#graph.identity.sameIdAcrossKinds,
        schema: this.#sqlSchema(),
      },
      entry,
      operationEntryBackend(entry),
      references,
      "fold",
    );
  }

  /**
   * @internal Detaches a node import purges after folding it into
   * identity — a required composition part `assertImportedRequiredPartsAttached`
   * (`src/interchange/import.ts`) refuses AFTER `foldImportedIdentityNodes`
   * already ran for this attempt's batch. Always `"hard"`: the row this
   * reaches was created and purged within the SAME import, exactly the
   * `executeNodeHardDelete` shape (`src/store/operations/node-operations.ts`)
   * `identity.detachDeleted` already serves for the ordinary write path.
   */
  detachDeletedImportedIdentityNode(
    entry: OperationEntry,
    reference: Readonly<{ kind: string; id: string }>,
  ): Promise<void> {
    if (this.#graph.identity === undefined) return Promise.resolve();
    return detachIdentityForNode(
      {
        graphId: this.graphId,
        sameIdAcrossKinds: this.#graph.identity.sameIdAcrossKinds,
        schema: this.#sqlSchema(),
      },
      entry,
      operationEntryBackend(entry),
      reference,
      "hard",
    );
  }

  /** @internal Applies identity interchange rows inside an import transaction. */
  importIdentityAssertionsAtTarget(
    transaction: OperationEntry,
    assertions: readonly IdentityTransferAssertion[],
    mode: "state" | "archival",
  ): Promise<IdentityImportSummary> {
    if (assertions.length === 0) {
      return Promise.resolve({ created: 0, skipped: 0 });
    }
    const operation = transaction;
    if (this.#graph.identity === undefined) {
      throw new ConfigurationError(
        "Cannot import identity assertions into an identity-disabled graph.",
        { code: "IDENTITY_IMPORT_REQUIRES_PROFILE", graphId: this.graphId },
      );
    }
    return importIdentityAssertionsIntoTarget(
      // The slice the coordinator reads — graph, registry, schema, folding
      // mode — none of which depend on the target. The target it writes
      // through is the parameter beside it, which is why this method can take
      // the narrow statement projection an import frame is able to offer.
      this.#identityContext(this.#baseBackend),
      operation,
      operationEntryBackend(operation),
      assertions,
      mode,
    );
  }

  /** @internal Reads one bounded page of a graph's ARCHIVAL identity transitions, oldest first. */
  async readIdentityTransitionPageAtTarget(
    transaction: OperationEntry,
    options: Readonly<{ after?: IdentityTransitionCursor; limit: number }>,
  ): Promise<
    Readonly<{
      transitions: readonly IdentityTransitionTransfer[];
      nextAfter?: IdentityTransitionCursor;
      done: boolean;
    }>
  > {
    if (this.#graph.identity === undefined) {
      return { transitions: [], done: true };
    }
    const page = await readIdentityTransitionPageForInterchange(
      operationEntryBackend(transaction),
      this.#sqlSchema(),
      this.graphId,
      options,
    );
    return {
      transitions: page.transitions.map((row) => toTransitionTransfer(row)),
      ...(page.nextAfter === undefined ? {} : { nextAfter: page.nextAfter }),
      done: page.done,
    };
  }

  /** @internal Reads a graph's identity transition retention for archival export. */
  identityTransitionRetentionAtTarget(
    transaction: OperationEntry,
  ): Promise<IdentityTransitionRetention> {
    if (this.#graph.identity === undefined) return Promise.resolve({});
    return readIdentityTransitionRetention(
      operationEntryBackend(transaction),
      this.#sqlSchema(),
      this.graphId,
    );
  }

  /**
   * Refuses an archival transition restore this graph cannot hold: an
   * identity-disabled graph has no transition log, and a history-off graph
   * has nowhere for `transitionsOf` / `replay` to read restored rows back
   * from, so restoring them would write data the store's own API can never
   * surface. `importGraph` / `importGraphStream` (`interchange/import.ts`)
   * already refuse this UPFRONT, before any node or edge write; this is the
   * BACKSTOP every port method of the restore passes through.
   */
  #requireIdentityTransitionRestore(): void {
    if (this.#graph.identity === undefined) {
      throw new ConfigurationError(
        "Cannot import identity transitions into an identity-disabled graph.",
        {
          code: "IDENTITY_IMPORT_REQUIRES_PROFILE",
          graphId: this.graphId,
        },
      );
    }
    if (!this.#captureEnabled) {
      throw identityTransitionLogUnavailableError(
        this.graphId,
        this.#recordedTimeOwnership,
        "archival transition restore",
      );
    }
  }

  /** @internal Restores archival identity transitions inside an import transaction. */
  importIdentityTransitionsAtTarget(
    transaction: OperationEntry,
    transitions: readonly IdentityTransitionTransfer[],
    carriedCut: IdentityTransitionCut | undefined,
  ): ReturnType<typeof importIdentityTransitionsIntoTarget> {
    if (
      !isIdentityTransitionRestore(transitions.length > 0, carriedCut?.revision)
    ) {
      return Promise.resolve({ created: 0 });
    }
    this.#requireIdentityTransitionRestore();
    const operation = transaction;
    return importIdentityTransitionsIntoTarget(
      { graphId: this.graphId, schema: this.#sqlSchema() },
      operation,
      operationEntryBackend(operation),
      transitions,
      carriedCut,
    );
  }

  /**
   * @internal Post-write identity validation for a graph-merge commit: proves
   * the identity classes the merge touched carry no contradiction in the state
   * the merge just wrote, inside the merge's own transaction.
   */
  assertIdentityClassesConsistentAtTarget(
    transaction: OperationEntry,
    seeds: readonly Readonly<{ kind: string; id: string }>[],
  ): Promise<void> {
    if (this.#graph.identity === undefined || seeds.length === 0) {
      return Promise.resolve();
    }
    const operation = transaction;
    const target = operationEntryBackend(operation);
    return assertAffectedIdentityClassesConsistent(
      this.#identityContext(target),
      operation,
      target,
      seeds,
    );
  }

  /** @internal Mechanical graph-merge apply through the mutation coordinator. */
  applyIdentityMergeAtTarget(
    transaction: OperationEntry,
    retractions: readonly IdentityTransferAssertion[],
    assertions: readonly IdentityTransferAssertion[],
    decision?: IdentityDecisionProvenance,
  ): Promise<Readonly<{ created: number; retracted: number }>> {
    if (retractions.length === 0 && assertions.length === 0) {
      return Promise.resolve({ created: 0, retracted: 0 });
    }
    if (this.#graph.identity === undefined) {
      throw new ConfigurationError(
        "Cannot apply identity merge changes to an identity-disabled graph.",
        { code: "IDENTITY_MERGE_REQUIRES_PROFILE", graphId: this.graphId },
      );
    }
    // The caller's own operation: the identity writes run in its session.
    const entry = transaction;
    return applyIdentityChangesForContext(
      this.#identityContext(operationEntryBackend(entry)),
      entry,
      retractions,
      assertions,
      decision,
    );
  }

  /**
   * An opaque, in-memory snapshot of this store's reconciled schema — the
   * merged compile-time + runtime-committed graph plus the committed version
   * it reflects. Cache it after a verified open and hand it to
   * {@link createAdapterStore} via `{ reconciled }` (or call
   * {@link AdapterStoreImplementation.withBackend}) to build request-scoped
   * stores against fresh connections with zero database round-trips. Refresh
   * it when {@link getCommittedSchemaVersion} reports a moved version.
   */
  get reconciledSchema(): ReconciledSchema<G> {
    return Object.freeze({
      graph: this.#graph,
      version: this.#schemaMetadata.schemaVersion,
      hash: this.#schemaMetadata.schemaHash,
    });
  }

  /**
   * Reconstruction inputs for a connection rebind: the merged graph, the
   * verbatim construction options, and the reconciled schema metadata. Lets an
   * adapter subclass rebuild an equivalent store against a fresh backend
   * without a verify round-trip.
   *
   * @internal
   */
  protected reconstructionState(): Readonly<{
    graph: G;
    options: StoreOptions | undefined;
    schemaMetadata: StoreSchemaMetadata;
  }> {
    return {
      graph: this.#graph,
      options: this.#options,
      schemaMetadata: this.#schemaMetadata,
    };
  }

  /**
   * Whether this store was constructed with `history: true` — under EITHER
   * recorded-time ownership form. Matches `HistoryStore<G>`'s static
   * `historyEnabled: true`: a store this is true for always answers
   * `asOfRecorded` and stamps recorded receipts, whether TypeGraph's own
   * capture runs underneath (`typegraph-relations` ownership) or the
   * engine tracks history on its own (`engine-native` ownership, where
   * TypeGraph's recorded relations are never populated). A decision that
   * specifically needs "does TypeGraph's own capture run" — a reader of a
   * recorded relation's own columns — must consult `storeCaptureEnabled`
   * (`src/store/runtime-port.ts`) instead; this getter would answer `true`
   * for an engine-native store too and lead it to read relations the engine
   * never populates.
   *
   * @internal
   */
  get historyEnabled(): boolean {
    return this.#requestedHistory;
  }

  /**
   * Whether this Store advances a durable revision anchor for graph writes.
   *
   * @internal
   */
  get revisionTrackingEnabled(): boolean {
    return this.#revisionTrackingEnabled;
  }

  /** Whether this store may use journal-backed changed-key lineage. */
  get revisionJournalEnabled(): boolean {
    return this.#options?.revisionJournal !== false;
  }

  /**
   * SQL schema that owns the durable revision clock relation.
   *
   * @internal
   */
  get revisionSchema(): SqlSchema {
    return this.#sqlSchema();
  }

  /**
   * Whether this store has a recorded read relation bound for reconstruction.
   *
   * @internal
   */
  get recordedReadBound(): boolean {
    return this.#recordedReadBinding !== undefined;
  }

  /**
   * Who allocates recorded-time revisions for this store: TypeGraph's own
   * capture relations and clock, or this backend's engine through
   * `recordedTime`. See {@link resolveRecordedTimeOwnership}.
   *
   * @internal
   */
  get recordedTimeOwnership(): RecordedTimeOwnership {
    return this.#recordedTimeOwnership;
  }

  /**
   * The behavioral subset of this store's construction options a
   * working-copy strategy inherits: hooks, upsert coalescing, the SQL
   * schema, the auto-refresh-statistics threshold, query defaults, and an
   * externally-bound recorded-read relation. Read off the verbatim options
   * this store was constructed with (the same field `evolve()` reconstructs
   * from), never re-derived from private state, so this is the one place a
   * strategy reaches for them.
   *
   * Excludes `history`/`revisionTracking` — those are the working-copy
   * strategy's own decision, not something to inherit blindly.
   *
   * Public: this is the getter a custom `WorkingCopyStrategy` author is meant
   * to call (see `forkedWorkingCopyStrategy` in `graph-merge`), not an
   * internal implementation detail like its `historyEnabled`/
   * `revisionTrackingEnabled`/`revisionSchema` siblings.
   */
  get workingCopyOptions(): WorkingCopyOptions {
    const {
      history: _history,
      revisionTracking: _revisionTracking,
      ...rest
    } = this.#options ?? {};
    return Object.freeze(rest);
  }

  // === Collections ===

  /**
   * Node collections for ergonomic CRUD operations.
   *
   * @example
   * ```typescript
   * // Create a node
   * const person = await store.nodes.Person.create({ name: "Alice" });
   *
   * // Get by ID
   * const fetched = await store.nodes.Person.getById(person.id);
   *
   * // Find all
   * const people = await store.nodes.Person.find({ limit: 10 });
   * ```
   */
  get nodes(): GraphNodeCollections<G> {
    if (this.#nodeCollections === undefined) {
      this.#nodeCollections = createNodeCollectionsProxy(
        this.#graph,
        this.graphId,
        this.#registry,
        this.#backend,
        this.#backend,
        this.#batchPointRead,
        this.#nodeOperations,
      );
    }

    return this.#nodeCollections;
  }

  /**
   * Edge collections for ergonomic CRUD operations.
   *
   * @example
   * ```typescript
   * // Create an edge
   * const edge = await store.edges.worksAt.create(
   *   { kind: "Person", id: person.id },
   *   { kind: "Company", id: company.id },
   *   { role: "Engineer" }
   * );
   *
   * // Find edges from a node
   * const edges = await store.edges.worksAt.findFrom({ kind: "Person", id: person.id });
   * ```
   */
  get edges(): GraphEdgeCollections<G> {
    if (this.#edgeCollections === undefined) {
      this.#edgeCollections = createEdgeCollectionsProxy(
        this.#graph,
        this.graphId,
        this.#registry,
        this.#backend,
        this.#backend,
        this.#batchPointRead,
        this.#endpointSetRead,
        this.#edgeOperations,
      );
    }

    return this.#edgeCollections;
  }

  // === Graph Algorithms ===

  /**
   * Tier 1 graph algorithms: shortest path, reachability, neighborhoods, and
   * degree centrality.
   *
   * Traversal calls use the iterative graph-operation substrate: a set-based
   * breadth-first frontier backed by a temporary working table, or a chunked
   * inline relation when the backend cannot pin a transactional connection.
   * `degree` uses a single count query. The facade is built lazily on first
   * access and cached for the lifetime of the store.
   *
   * @example
   * ```typescript
   * const path = await store.algorithms.shortestPath(alice, bob, {
   *   edges: ["knows"],
   * });
   *
   * const friends = await store.algorithms.neighbors(alice, {
   *   edges: ["knows"],
   *   depth: 2,
   * });
   * ```
   */
  get algorithms(): ResolvedGraphAlgorithms<G> {
    if (this.#algorithms === undefined) {
      this.#algorithms = createGraphAlgorithms<G>({
        graphId: this.graphId,
        graph: this.#graph,
        registry: this.#registry,
        backend: this.#backend,
        schema: this.#schema,
        recordedReadBinding: this.#recordedReadBinding,
        defaultTemporalMode: this.#graph.defaults.temporalMode,
      });
    }
    return this.#algorithms;
  }

  // === Dynamic Collection Access ===

  #runtimeKindBinding(): RuntimeKindSchemaBinding {
    return {
      graphId: this.graphId,
      schemaVersion: this.#schemaMetadata.schemaVersion,
      schemaHash: this.#schemaMetadata.schemaHash,
    };
  }

  #assertRuntimeKindDefinition(
    entity: KindEntity,
    kind: string,
    evidence: ExtensionNodeDef | ExtensionEdgeDef,
  ): void {
    if (
      this.#schemaMetadata.schemaVersion === undefined ||
      this.#schemaMetadata.schemaHash === undefined
    ) {
      throw new RuntimeKindTokenError("unreconciled", entity, {
        graphId: this.graphId,
        kind,
      });
    }
    const registered =
      entity === "node" ?
        this.#graph.extension?.nodes?.[kind]
      : this.#graph.extension?.edges?.[kind];
    if (registered === undefined || !canonicalEqual(registered, evidence)) {
      throw new RuntimeKindTokenError("schema-mismatch", entity, {
        graphId: this.graphId,
        kind,
      });
    }
  }

  runtimeNodeKind<const K extends string, const D extends ExtensionNodeDef>(
    kind: K,
    definition: D,
  ): RuntimeNodeKind<K, ExtensionObjectSchema<D["properties"]>> {
    this.#assertRuntimeKindDefinition("node", kind, definition);
    return createRuntimeKindToken<K, ExtensionObjectSchema<D["properties"]>>(
      this.#runtimeKindOwner,
      this.#runtimeKindBinding(),
      "node",
      kind,
    );
  }

  runtimeEdgeKind<const K extends string, const D extends ExtensionEdgeDef>(
    kind: K,
    definition: D,
  ): RuntimeEdgeKind<K, ExtensionObjectSchema<ExtensionEdgeProperties<D>>> {
    this.#assertRuntimeKindDefinition("edge", kind, definition);
    return createRuntimeKindToken<
      K,
      ExtensionObjectSchema<ExtensionEdgeProperties<D>>
    >(this.#runtimeKindOwner, this.#runtimeKindBinding(), "edge", kind);
  }

  #resolveRuntimeKind(input: RuntimeKindInput, entity: KindEntity): string {
    return resolveRuntimeKindInput(input, entity, (token, expectedEntity) =>
      this.#resolveRuntimeKindToken(token, expectedEntity),
    );
  }

  #resolveRuntimeKindToken(token: unknown, entity: KindEntity): string {
    return resolveRuntimeKindToken(
      token,
      entity,
      this.#runtimeKindOwner,
      this.#runtimeKindBinding(),
    );
  }

  /**
   * Resolves `kind` against `collections` (either `this.nodes` or a
   * transaction-scoped — and possibly receipt-wrapped — node collection map),
   * or `undefined` when the kind is not registered in this graph. Shared by
   * `getNodeCollection` and both transaction contexts' `getNodeCollection` so
   * a receipt-wrapped transaction counts writes made through the dynamic
   * lookup exactly like `this.#graph.nodes` membership is checked everywhere
   * else.
   */
  #resolveDynamicNodeCollection<const K extends string>(
    collections: GraphNodeCollections<G>,
    kind: K,
  ): DynamicNodeCollection<K> | undefined {
    if (!Object.hasOwn(this.#graph.nodes, kind)) return undefined;
    return collections[
      kind as keyof G["nodes"] & string
    ] as unknown as DynamicNodeCollection<K>;
  }

  /** Resolve node lookups through the supplied context's collections, as {@link #edgeCollectionAccess} does for edges. */
  #nodeCollectionAccess(collections: GraphNodeCollections<G>): Readonly<{
    getNodeCollection: NodeCollectionLookup;
    getNodeByRef: NodeReferenceLookup<G>;
  }> {
    const getNodeCollection = <const K extends string>(
      kind: K,
    ): DynamicNodeCollection<K> | undefined =>
      this.#resolveDynamicNodeCollection(collections, kind);
    const getNodeByRef = (
      reference: Readonly<{ kind: string; id: string }>,
    ): Promise<unknown> =>
      readNodeByReference(
        this.#graph,
        (kind) => getNodeCollection(kind),
        reference,
      );
    return {
      getNodeCollection,
      getNodeByRef: getNodeByRef as NodeReferenceLookup<G>,
    };
  }

  /**
   * Returns the node collection for the given kind, or undefined if the kind
   * is not registered in this graph.
   *
   * Use this for runtime string-keyed access when the kind is not known at
   * compile time (e.g., iterating all kinds, resolving from edge metadata,
   * dynamic admin UIs). For the post-evolve "I just added this kind, give
   * me the collection" pattern, prefer `getNodeCollectionOrThrow` — it
   * throws `KindNotFoundError` instead of forcing a null-check.
   */
  getNodeCollection<const K extends string>(
    kind: K,
  ): DynamicNodeCollection<K> | undefined {
    return this.#resolveDynamicNodeCollection(this.nodes, kind);
  }

  /**
   * Returns the node collection for the given kind. Throws
   * `KindNotFoundError` when the kind is not registered.
   *
   * The dominant graph-extension-kind access pattern: `await store.evolve(...)`
   * returns the Store for the resulting schema, the caller immediately
   * operates on the new kind, and the null-check the optional variant requires
   * is busywork.
   */
  getNodeCollectionOrThrow<T extends RuntimeNodeKind>(
    token: T,
  ): RuntimeNodeCollection<T>;
  getNodeCollectionOrThrow<const K extends string>(
    kind: K,
  ): DynamicNodeCollection<K>;
  getNodeCollectionOrThrow(kindOrToken: string | RuntimeNodeKind): unknown {
    const kind = this.#resolveRuntimeKind(kindOrToken, "node");
    assertRegisteredNodeKinds(this.#graph, [kind]);
    return this.#resolveDynamicNodeCollection(this.nodes, kind);
  }

  /**
   * Reads the node a `{ kind, id }` reference names, such as an edge's
   * `{ kind: edge.fromKind, id: edge.fromId }`; see {@link NodeReferenceLookup}
   * for the result typing. Returns `undefined` when the node does not exist
   * under that kind and throws `KindNotFoundError` for an unregistered kind.
   */
  getNodeByRef<const K extends NodeKinds<G>>(
    reference: Readonly<{ kind: K; id: string }>,
  ): Promise<GraphNodeForKinds<G, K> | undefined>;
  getNodeByRef(
    reference: Readonly<{ kind: string; id: string }>,
  ): Promise<GraphNodeForKinds<G, NodeKinds<G>> | Node | undefined>;
  getNodeByRef(
    reference: Readonly<{ kind: string; id: string }>,
  ): Promise<unknown> {
    return this.#nodeCollectionAccess(this.nodes).getNodeByRef(reference);
  }

  /**
   * Returns the edge collection for the given kind, or undefined if the kind
   * is not registered in this graph.
   *
   * Use this for runtime string-keyed access when the kind is not known at
   * compile time. For post-evolve access, prefer `getEdgeCollectionOrThrow`.
   */
  getEdgeCollection<K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]> | undefined;
  getEdgeCollection(kind: string): DynamicEdgeCollection | undefined;
  getEdgeCollection(kind: string): unknown {
    return this.#resolveDynamicEdgeCollection(this.edges, kind);
  }

  /** Returns a runtime-validated collection; throws when the kind is absent. */
  getEdgeCollectionOrThrow<T extends RuntimeEdgeKind>(
    token: T,
  ): RuntimeEdgeCollection<T>;
  getEdgeCollectionOrThrow<K extends EdgeKinds<G>>(
    kind: K,
  ): DynamicEdgeCollection<G["edges"][K]["type"]>;
  getEdgeCollectionOrThrow(kind: string): DynamicEdgeCollection;
  getEdgeCollectionOrThrow(kindOrToken: string | RuntimeEdgeKind): unknown {
    return this.#requireDynamicEdgeCollection(this.edges, kindOrToken);
  }

  #requireDynamicEdgeCollection(
    collections: GraphEdgeCollections<G>,
    kindOrToken: string | RuntimeEdgeKind,
  ): DynamicEdgeCollection {
    const kind = this.#resolveRuntimeKind(kindOrToken, "edge");
    const collection = this.#resolveDynamicEdgeCollection(collections, kind);
    if (collection === undefined) {
      throw new KindNotFoundError(kind, "edge", { graphId: this.graphId });
    }
    return collection;
  }

  #resolveDynamicEdgeCollection(
    collections: GraphEdgeCollections<G>,
    kind: string,
  ): DynamicEdgeCollection | undefined {
    if (!Object.hasOwn(this.#graph.edges, kind)) return undefined;
    return collections[
      kind as EdgeKinds<G>
    ] as unknown as DynamicEdgeCollection;
  }

  /** Resolve through the supplied context's wrappers, preserving transaction and receipt ownership. */
  #edgeCollectionAccess(collections: GraphEdgeCollections<G>): Readonly<{
    getEdgeCollection: EdgeCollectionLookup<G>;
    getEdgeCollectionOrThrow: RequiredEdgeCollectionLookup<G>;
  }> {
    const getEdgeCollection = (
      kind: string,
    ): DynamicEdgeCollection | undefined =>
      this.#resolveDynamicEdgeCollection(collections, kind);
    const getEdgeCollectionOrThrow = (
      kindOrToken: string | RuntimeEdgeKind,
    ): DynamicEdgeCollection =>
      this.#requireDynamicEdgeCollection(collections, kindOrToken);
    // Lookup erases endpoint evidence, not the selected edge's property schema.
    return {
      getEdgeCollection: getEdgeCollection as EdgeCollectionLookup<G>,
      getEdgeCollectionOrThrow:
        getEdgeCollectionOrThrow as RequiredEdgeCollectionLookup<G>,
    };
  }

  // === Dynamic Props Schema Access ===

  /**
   * Returns the Zod props schema for the given node kind, or `undefined`
   * if the kind is not registered. Identity-preserving: returns the
   * exact instance used by `.create()` / `.update()`, so a `parse()`
   * surfaces the same underlying Zod issues that `ValidationError`
   * wraps (operation-level checks like uniqueness and endpoints stay
   * in `collection.create`).
   *
   * Known compile-time kinds preserve their declared schema type; dynamic
   * `string` lookups return `KindSchema`, which may be a `z.ZodReadonly`
   * wrapper — narrow with `schema instanceof z.ZodReadonly ? schema.unwrap() : schema`
   * before accessing `.shape`.
   */
  getNodePropsSchema<K extends NodeKinds<G>>(
    kind: K,
  ): G["nodes"][K]["type"]["schema"] | undefined;
  getNodePropsSchema(kind: string): KindSchema | undefined;
  getNodePropsSchema(kind: string): KindSchema | undefined {
    if (!Object.hasOwn(this.#graph.nodes, kind)) return undefined;
    return requireDefined(this.#graph.nodes[kind]).type.schema;
  }

  /**
   * Returns the Zod props schema for the given node kind. Throws
   * `KindNotFoundError` when the kind is not registered.
   *
   * Known compile-time kinds preserve their declared schema type; dynamic
   * `string` lookups return `KindSchema` — narrow with
   * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
   * accessing `.shape`.
   */
  getNodePropsSchemaOrThrow<K extends NodeKinds<G>>(
    kind: K,
  ): G["nodes"][K]["type"]["schema"];
  getNodePropsSchemaOrThrow(kind: string): KindSchema;
  getNodePropsSchemaOrThrow(kind: string): KindSchema {
    const schema = this.getNodePropsSchema(kind);
    if (schema === undefined) {
      throw new KindNotFoundError(kind, "node", {
        graphId: this.graphId,
      });
    }
    return schema;
  }

  /**
   * Returns the Zod props schema for the given edge kind, or `undefined`
   * if the kind is not registered. Symmetric with `getNodePropsSchema`.
   *
   * Known compile-time kinds preserve their declared schema type; dynamic
   * `string` lookups return `KindSchema` — narrow with
   * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
   * accessing `.shape`.
   */
  getEdgePropsSchema<K extends EdgeKinds<G>>(
    kind: K,
  ): G["edges"][K]["type"]["schema"] | undefined;
  getEdgePropsSchema(kind: string): KindSchema | undefined;
  getEdgePropsSchema(kind: string): KindSchema | undefined {
    if (!Object.hasOwn(this.#graph.edges, kind)) return undefined;
    return requireDefined(this.#graph.edges[kind]).type.schema;
  }

  /**
   * Returns the Zod props schema for the given edge kind. Throws
   * `KindNotFoundError` when the kind is not registered.
   *
   * Known compile-time kinds preserve their declared schema type; dynamic
   * `string` lookups return `KindSchema` — narrow with
   * `schema instanceof z.ZodReadonly ? schema.unwrap() : schema` before
   * accessing `.shape`.
   */
  getEdgePropsSchemaOrThrow<K extends EdgeKinds<G>>(
    kind: K,
  ): G["edges"][K]["type"]["schema"];
  getEdgePropsSchemaOrThrow(kind: string): KindSchema;
  getEdgePropsSchemaOrThrow(kind: string): KindSchema {
    const schema = this.getEdgePropsSchema(kind);
    if (schema === undefined) {
      throw new KindNotFoundError(kind, "edge", {
        graphId: this.graphId,
      });
    }
    return schema;
  }

  /**
   * Returns a unified read of the merged schema — every compile-time
   * and graph-extension kind, every edge, every ontology relation,
   * with explicit `origin: "compile-time" | "runtime"` markers — plus
   * the persisted `extension` for round-tripping.
   *
   * Pure synchronous read built from the in-memory graph and the
   * already-merged graph-extension document. `schemaVersion` and `schemaHash`
   * are populated when the loader cached them at construction or after
   * `evolve` returns; consumers needing a fresh read should call
   * `backend.getActiveSchema(graphId)`.
   *
   * The return shape is the canonical schema-introspection surface:
   * the prior standalone `store.deprecatedKinds` accessor is replaced
   * by `introspect().deprecatedKinds`.
   */
  introspect(): SchemaIntrospection {
    return introspectSchema(this.#graph, {
      graphId: this.graphId,
      registry: this.#registry,
      schemaVersion: this.#schemaMetadata.schemaVersion,
      schemaHash: this.#schemaMetadata.schemaHash,
    });
  }

  /**
   * Describes the merged schema and current population statistics. Bounded SQL
   * aggregates compute the data observation, bracketed by active-schema reads.
   */
  async describe(): Promise<StoreDescription> {
    return describeStore(this.#analysisContext(this.#baseBackend, undefined));
  }

  /**
   * Keyset-pages current records and reports rules they violate under the
   * current kind schema. Undeclared properties remain valid semi-structured
   * state. Cursors are schema-fenced; data changes remain live between pages.
   */
  async validateStore(
    options: ValidateStoreOptions,
  ): Promise<StoreValidationPage> {
    return validateStoreImpl(
      this.#analysisContext(this.#baseBackend, undefined),
      options,
    );
  }

  /**
   * What `describe` and `validateStore` read through. Inside a transaction
   * (`session` given) each call enters one operation of the session, after
   * its refusals, and every statement of the call goes through it.
   */
  #analysisContext(
    backend: StatementBackend,
    session: TransactionSession | undefined,
  ) {
    return withQueryOperationSource(
      {
        graph: this.#graph,
        graphId: this.graphId,
        backend,
        schema: this.#sqlSchema(),
        introspect: () => this.introspect(),
      },
      session === undefined ? undefined : (
        this.#readOperationSource(session, backend, backend, (handle) => handle)
      ),
    );
  }

  /**
   * Pre-flights this store's graph against the committed schema — one SELECT,
   * no DDL, no writes. Returns the structured diff, or `undefined` when no
   * schema has been committed for this graph yet.
   *
   * Pass the diff to `classifySchemaChanges` for the
   * `identical | additive | incompatible` decision, so a caller can choose
   * between "proceed" and "ask the user" *before* attempting a commit.
   */
  async schemaChanges(): Promise<SchemaDiff | undefined> {
    return getSchemaChanges(this.#backend, this.#graph);
  }

  /**
   * Whether committing this store's graph would require a schema migration —
   * a SELECT-only pre-flight. Also `true` when no schema has been committed
   * yet, since that needs the privileged bootstrap too.
   *
   * Lets a least-privilege runtime detect "this needs the privileged path"
   * and route accordingly, instead of discovering the migration wall partway
   * through a user's request.
   */
  async requiresMigration(): Promise<boolean> {
    return requiresMigrationImpl(this.#backend, this.#graph);
  }

  /**
   * Node operations bound to this store instance.
   */
  get #nodeOperations(): NodeOperations {
    return this.#buildNodeOperations(this.#createNodeOperationContext());
  }

  /**
   * Refreshes planner statistics after an autocommit bulk write that
   * reached the configured row threshold. A refresh failure must never
   * fail the (already committed) write — it degrades to a warning.
   */
  async #maybeRefreshStatisticsAfterBulk(rowCount: number): Promise<void> {
    const configured = this.#options?.autoRefreshStatistics;
    if (configured === false) return;
    const threshold = configured ?? AUTO_REFRESH_STATISTICS_ROW_THRESHOLD;
    if (rowCount < threshold) return;
    try {
      await this.refreshStatistics();
    } catch (error) {
      console.warn(
        "typegraph: statistics refresh after bulk write failed; run " +
          "store.refreshStatistics() to avoid stale planner statistics.",
        error,
      );
    }
  }

  #buildNodeOperations(
    ctx: NodeOperationContext<G>,
    beforeWrite?: TransactionWriteHook,
  ): NodeOperations {
    return {
      defaultTemporalMode: this.#graph.defaults.temporalMode,
      rowToNode: (row) => rowToNode(row),
      maybeRefreshStatisticsAfterBulk: (rowCount) =>
        this.#maybeRefreshStatisticsAfterBulk(rowCount),
      executeCreate: (input, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeCreate(ctx, input, entry),
        ),
      executeCreateBatch: (inputs, entry, options) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeCreateBatch(ctx, inputs, entry, options),
        ),
      executeCreateNoReturnBatch: (inputs, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeCreateNoReturnBatch(ctx, inputs, entry),
        ),
      executeUpdate: (input, entry, options) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeUpdate(ctx, { ...input, id: input.id }, entry, options),
        ),
      executeNodeSetUpdate: (
        kind,
        patch,
        candidateIds,
        candidateIdColumn,
        entry,
        options,
      ) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeSetUpdate(
            ctx,
            kind,
            patch,
            candidateIds,
            candidateIdColumn,
            entry,
            options,
          ),
        ),
      executeUpsertUpdateBatch: (entries, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeUpsertUpdateBatch(ctx, entries, entry),
        ),
      executeResolvedMutationSet: (creates, updates, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeResolvedMutationSet(ctx, creates, updates, entry),
        ),
      assertUpdateSupported: (kind, backend) => {
        assertNodeKindUpdateSupported(ctx, kind, backend);
      },
      prepareReplacement: (kind, props) =>
        prepareNodeReplacement(ctx, kind, props),
      executeReplacementBatch: (kind, items, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeReplacementBatch(ctx, kind, items, entry),
        ),
      runReplacementPartition: (kind, entry, rowWork) =>
        runNodeReplacementPartitionFrame(ctx, kind, entry, rowWork),
      // Present only when opted in; its absence is the coalesce off switch.
      ...(ctx.coalesceUnchangedUpsertsEnabled && {
        upsertDirtyCheck: (kind, id, existingProps, inputProps) =>
          nodeUpsertDirtyCheck(ctx, kind, id, existingProps, inputProps),
      }),
      // `nodes.<Kind>.reparent(...)` is THE surface that moves a part, so it
      // is the one that states `onIncumbent: "replace"`; every get-or-create
      // path reaches the same write plan with `"refuse"`.
      executeReparent: (kind, id, options, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeReparent(ctx, kind, id, options, entry, {
            onIncumbent: "replace",
          }),
        ),
      executeReparentBatch: (kind, items, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeReparentBatch(ctx, kind, items, entry, {
            onIncumbent: "replace",
          }),
        ),
      executeDelete: (kind, id, entry, expect) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeDelete(ctx, kind, id, entry, { expect }),
        ),
      executeDeleteBatch: (kind, ids, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeDeleteBatch(ctx, kind, ids, entry),
        ),
      executeHardDelete: (kind, id, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeHardDelete(ctx, kind, id, entry),
        ),
      executeHardDeleteBatch: (kind, ids, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeHardDeleteBatch(ctx, kind, ids, entry),
        ),
      executeDeletePlan: (kind, id, entry) =>
        executeNodeDeletePlan(ctx, kind, id, entry),
      temporalRowMatcher: (options) => this.#temporalRowMatcher(options),
      createQuery: () => this.query(),
      executeGetOrCreateByConstraint: (
        kind,
        constraintName,
        props,
        entry,
        options,
      ) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeGetOrCreateByConstraint(
            ctx,
            kind,
            constraintName,
            props,
            entry,
            options,
          ),
        ),
      executeBulkGetOrCreateByConstraint: (
        kind,
        constraintName,
        items,
        entry,
        options,
      ) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeNodeBulkGetOrCreateByConstraint(
            ctx,
            kind,
            constraintName,
            items,
            entry,
            options,
          ),
        ),
      executeFindByConstraint: (kind, constraintName, props, backend) =>
        executeNodeFindByConstraint(ctx, kind, constraintName, props, backend),
      executeBulkFindByConstraint: (kind, constraintName, items, backend) =>
        executeNodeBulkFindByConstraint(
          ctx,
          kind,
          constraintName,
          items,
          backend,
        ),
      executeBulkFindByIndex: (kind, indexName, items, backend, options) =>
        executeNodeBulkFindByIndex(
          ctx,
          kind,
          indexName,
          items,
          backend,
          options,
        ),
    };
  }

  /**
   * Edge operations bound to this store instance.
   */
  get #edgeOperations(): EdgeOperations {
    return this.#buildEdgeOperations(this.#createEdgeOperationContext());
  }

  #buildEdgeOperations(
    ctx: EdgeOperationContext<G>,
    beforeWrite?: TransactionWriteHook,
  ): EdgeOperations {
    return {
      defaultTemporalMode: this.#graph.defaults.temporalMode,
      rowToEdge: (row) => rowToEdge(row),
      maybeRefreshStatisticsAfterBulk: (rowCount) =>
        this.#maybeRefreshStatisticsAfterBulk(rowCount),
      executeCreate: (input, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeCreate(ctx, input, entry),
        ),
      executeCreateBatch: (inputs, entry, options) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeCreateBatch(ctx, inputs, entry, options),
        ),
      executeCreateNoReturnBatch: (inputs, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeCreateNoReturnBatch(ctx, inputs, entry),
        ),
      executeUpdate: (input, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeUpdate(ctx, input, entry),
        ),
      executeUpsertUpdateBatch: (entries, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeUpsertUpdateBatch(ctx, entries, entry),
        ),
      executeResolvedMutationSet: (creates, updates, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeResolvedMutationSet(ctx, creates, updates, entry),
        ),
      // Present only when opted in; its absence is the coalesce off switch.
      ...(ctx.coalesceUnchangedUpsertsEnabled && {
        upsertDirtyCheck: (kind, id, existingProps, inputProps) =>
          edgeUpsertDirtyCheck(ctx, kind, id, existingProps, inputProps),
      }),
      executeDelete: (kind, id, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeDelete(ctx, kind, id, entry),
        ),
      executeDeleteBatch: (kind, ids, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeDeleteBatch(ctx, kind, ids, entry),
        ),
      executeHardDelete: (kind, id, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeHardDelete(ctx, kind, id, entry),
        ),
      executeHardDeleteBatch: (kind, ids, entry) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeHardDeleteBatch(ctx, kind, ids, entry),
        ),
      temporalRowMatcher: (options) => this.#temporalRowMatcher(options),
      createQuery: () => this.query(),
      executeGetOrCreateByEndpoints: (
        kind,
        fromKind,
        fromId,
        toKind,
        toId,
        props,
        entry,
        options,
      ) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeGetOrCreateByEndpoints(
            ctx,
            kind,
            fromKind,
            fromId,
            toKind,
            toId,
            props,
            entry,
            options,
          ),
        ),
      executeBulkGetOrCreateByEndpoints: (kind, items, entry, options) =>
        runBeforeWrite(beforeWrite, entry, () =>
          executeEdgeBulkGetOrCreateByEndpoints(
            ctx,
            kind,
            items,
            entry,
            options,
          ),
        ),
      executeFindByEndpoints: (
        kind,
        fromKind,
        fromId,
        toKind,
        toId,
        backend,
        options,
      ) =>
        executeEdgeFindByEndpoints(
          ctx,
          kind,
          fromKind,
          fromId,
          toKind,
          toId,
          backend,
          options,
        ),
    };
  }

  // === Query Builder ===

  /**
   * Creates a query builder for this store.
   *
   * @example
   * ```typescript
   * const results = await store.query()
   *   .from("Person", "p")
   *   .whereNode("p", (p) => p.name.eq("Alice"))
   *   .select((ctx) => ctx.p)
   *   .execute();
   * ```
   */
  query(): InitialQueryBuilder<G, "open"> {
    return this.#createQueryForBackend(
      this.#backend,
      undefined,
      1,
      undefined,
      undefined,
    );
  }

  /**
   * Runs a read block whose fluent queries automatically use
   * `executeChecked(expectedSchemaVersion)` when `.execute()` is called.
   * A schema mismatch aborts the block with `SchemaChangedError`, so callers
   * can put one reload-and-retry boundary around the whole block.
   */
  withCheckedReads<T>(
    expectedSchemaVersion: number | undefined,
    fn: (reads: CheckedReadScope<G>) => Promise<T>,
  ): Promise<T> {
    const reads: CheckedReadScope<G> = {
      query: () =>
        this.#createQueryForBackend(
          this.#backend,
          undefined,
          1,
          { value: expectedSchemaVersion },
          undefined,
        ),
    };
    return fn(reads);
  }

  /**
   * Internal seam for {@link StoreView.query}: a query builder pinned to a
   * view's {@link ReadCoordinate} with its temporal axis sealed
   * (`.temporal()` throws). Not part of the stable public API — construct a
   * view via {@link Store.view} / {@link Store.asOf} and call `.query()`.
   */
  sealedQuery(coordinate: ReadCoordinate): InitialQueryBuilder<G, "sealed"> {
    return this.#createQueryForBackend(
      this.#recordedReads.backendForCoordinate(coordinate, "recorded-query"),
      coordinate,
      1,
      undefined,
      undefined,
    );
  }

  #sqlSchema(): SqlSchema {
    return this.#schema ?? createSqlSchema(this.#backend.tableNames);
  }

  /**
   * Internal seam for {@link RecordedStoreView}: reconstruct a node point read
   * from the recorded-time relation while preserving live getById ordering and
   * duplicate-input behavior.
   *
   * @internal
   */
  async recordedNodeGetById<N extends AnyNodeType>(
    kind: string,
    id: NodeId<N>,
    coordinate: ReadCoordinate,
  ): Promise<Node<N> | undefined> {
    return this.#recordedReads.nodeGetById(kind, id, coordinate);
  }

  /**
   * Internal seam for {@link RecordedStoreView}: reconstruct node point reads
   * from the recorded-time relation while preserving input order.
   *
   * @internal
   */
  async recordedNodeGetByIds<N extends AnyNodeType>(
    kind: string,
    ids: readonly NodeId<N>[],
    coordinate: ReadCoordinate,
  ): Promise<readonly (Node<N> | undefined)[]> {
    return this.#recordedReads.nodeGetByIds(kind, ids, coordinate);
  }

  /** @internal Bounded recorded-time node enumeration for RecordedStoreView. */
  async recordedNodeScan<N extends AnyNodeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ): Promise<RecordedScanPage<Node<N>>> {
    return this.#recordedReads.nodeScan(kind, coordinate, options);
  }

  /**
   * Internal seam for {@link RecordedStoreView}: reconstruct an edge point read
   * from the recorded-time relation while preserving live getById behavior.
   *
   * @internal
   */
  async recordedEdgeGetById<E extends AnyEdgeType>(
    kind: string,
    id: EdgeId<E>,
    coordinate: ReadCoordinate,
  ): Promise<Edge<E> | undefined> {
    return this.#recordedReads.edgeGetById(kind, id, coordinate);
  }

  /**
   * Internal seam for {@link RecordedStoreView}: reconstruct edge point reads
   * from the recorded-time relation while preserving input order.
   *
   * @internal
   */
  async recordedEdgeGetByIds<E extends AnyEdgeType>(
    kind: string,
    ids: readonly EdgeId<E>[],
    coordinate: ReadCoordinate,
  ): Promise<readonly (Edge<E> | undefined)[]> {
    return this.#recordedReads.edgeGetByIds(kind, ids, coordinate);
  }

  /** @internal Bounded recorded-time edge enumeration for RecordedStoreView. */
  async recordedEdgeScan<E extends AnyEdgeType>(
    kind: string,
    coordinate: ReadCoordinate,
    options?: RecordedScanOptions,
  ): Promise<RecordedScanPage<Edge<E>>> {
    return this.#recordedReads.edgeScan(kind, coordinate, options);
  }

  // === Temporal Views ===

  /**
   * Returns a read-only {@link StoreView} pinned to a valid-time instant.
   *
   * The view routes every supported read — `nodes` / `edges` collections,
   * `query()`, `subgraph()`, and the graph algorithms — through the
   * `asOf` coordinate, so they observe the graph as it was valid at `T`.
   * Writes stay on the live `Store`. Mirrors Datomic's `(d/as-of db t)`.
   *
   * @example
   * ```typescript
   * const past = store.asOf("2026-01-01T00:00:00.000Z");
   * const alice = await past.nodes.Person.getById(aliceId);
   * const names = await past
   *   .query()
   *   .from("Person", "p")
   *   .whereNode("p", (p) => p.name.eq("Alice"))
   *   .select((ctx) => ctx.p.name)
   *   .execute();
   * ```
   *
   * @param asOf - ISO-8601 timestamp to pin the valid-time coordinate to.
   */
  asOf(asOf: string): StoreView<G> {
    return new StoreView(this, { mode: "asOf", asOf });
  }

  /**
   * Returns a narrow read-only view pinned to a recorded/system-time instant.
   *
   * Direct `store.asOfRecorded(T)` is diagonal bitemporal sugar: it reads the
   * recorded-time relation at the anchor's logical revision and uses the
   * anchor's wall-time component for the valid-time axis. Use
   * `store.asOf(validT).asOfRecorded(recordedT)` when the valid and recorded
   * axes should differ.
   *
   * The returned view exposes only reconstructing-safe reads: query,
   * subgraph, graph algorithms, and collection point reads.
   *
   * Prefer `await store.recordedNow()` over a wall-clock timestamp. The anchor
   * carries both the graph's strict logical revision and a non-decreasing
   * physical wall-time high-water mark, so several commits in one millisecond
   * remain independently addressable without manufacturing timestamp
   * increments.
   */
  asOfRecorded(recordedAsOf: RecordedInstant): RecordedStoreView<G> {
    return new RecordedStoreView(
      this,
      recordedDiagonalCoordinate(
        recordedAsOf,
        "Use await store.recordedNow() as the anchor, or asRecordedInstant(value) only for an instant previously read from recordedNow().",
      ),
    );
  }

  /**
   * Resolves recorded allocation time with one indexed lookup. Equal timestamps
   * choose the highest revision. A future time returns the latest retained cut;
   * a cut before the first allocation returns undefined only when complete coverage is known.
   * Earlier unlogged or pruned cuts refuse rather than implying an empty graph.
   */
  async resolveRecordedInstant(
    wallTime: string,
  ): Promise<RecordedInstant | undefined> {
    return lookupRecordedAnchor(this.#recordedAnchorLogContext(), wallTime);
  }

  /** Retire allocation coverage and delete at most one bounded batch per call. */
  async pruneRecordedInstants(
    before: string,
    options?: PruneRecordedInstantsOptions,
  ): Promise<PruneRecordedInstantsResult> {
    return pruneRecordedAnchors(
      this.#recordedAnchorLogContext(),
      before,
      options,
    );
  }

  #recordedAnchorLogContext(): RecordedAnchorLogContext {
    return {
      backend: this.#baseBackend,
      schema: this.#sqlSchema(),
      graphId: this.graphId,
      captureEnabled: this.#captureEnabled,
    };
  }

  /**
   * Returns the latest recorded-time instant captured for this graph — the
   * recorded high-water mark. After guarding the `undefined` case,
   * `store.asOfRecorded(checkpoint)` reconstructs everything committed so far, a
   * deterministic anchor that avoids guessing with the wall clock. Its logical
   * revision is strictly monotonic per graph while its timestamp is a
   * non-decreasing physical wall-time high-water mark. Capture each anchor right
   * after the writes it should cover.
   *
   * Returns `undefined` until the first write has been captured, so on a
   * brand-new graph guard the composition — `asOfRecorded(undefined)` rejects
   * (an instant is required) rather than reconstructing an empty view. Read the
   * value first and only pass it to `asOfRecorded` once it is defined.
   *
   * **Graph-global, not caller-scoped.** This is the single high-water mark for
   * the whole graph, advanced by every committed capture from any writer — not
   * a per-write or per-caller value. An advance between two reads means
   * "something committed to this graph in between," *not* "the write this caller
   * just made landed." Do not use a `recordedNow()` advance as a "did my write
   * succeed?" signal: under any concurrent writer to the same graph it both
   * misses dropped writes and misfires on no-op writes. Confirm a specific write
   * by observing the write itself (its return value, or `store.transaction(...)`
   * success), not the global clock.
   */
  async recordedNow(): Promise<RecordedInstant | undefined> {
    if (this.#engineNativeHistory) {
      return this.#engineRecordedInstant(this.#backend);
    }
    if (!this.#captureEnabled) {
      throw new ConfigurationError(
        "recordedNow() requires a store created with { history: true }.",
        { code: "RECORDED_NOW_REQUIRES_HISTORY" },
        {
          suggestion:
            "Create the store with createStore(graph, backend, { history: true }) to enable recorded-time capture.",
        },
      );
    }
    await this.#ensureAllocationOrigin();
    const recordedAt = await withRecordedRelationsPrecondition(
      readRecordedClock(this.#backend, this.#sqlSchema(), this.graphId),
      { dialect: this.#backend.dialect, surface: "recorded-now" },
    );
    // The clock high-water mark is already a canonical recorded instant; brand
    // it so `asOfRecorded` accepts it without the caller re-wrapping.
    return recordedAt === undefined ? undefined : asRecordedInstant(recordedAt);
  }

  /**
   * Reads `session`'s own recorded-time revision and mints the `e1:`
   * {@link RecordedInstant} for it — the ONE place that calls
   * `recordedTime.revisionNow`, consulted by {@link recordedNow} and
   * {@link revisionNow} (both on the root backend, so they read the current
   * COMMITTED revision) and by the two transaction-commit sites that stamp
   * `TransactionReceipt.recorded` (on the still-open committing transaction
   * handle, so they read that transaction's PENDING revision — see
   * `EngineRecordedTimeMembers.revisionNow`'s own doc comment for why that
   * is the correct value to stamp into a receipt). One owner for "what
   * instant does this transaction get," beside `flush()`'s own
   * TypeGraph-capture answer.
   */
  async #engineRecordedInstant(
    session: RecordedTimeSession,
  ): Promise<RecordedInstant> {
    const recordedTime = requireRecordedTime(
      this.#baseBackend,
      "engine-native recorded time",
    );
    // The engine answers for the session object it is handed: the session
    // backend itself, never a write-gateway layer over it.
    const revision = await recordedTime.revisionNow(
      gatewaySessionBackend(session),
    );
    return createEngineRecordedInstant(revision.revision, revision.recordedAt);
  }

  /**
   * The engine-native counterpart to a capture flush's
   * {@link RecordedFlushInstants}: one entry, for this store's one graph.
   * The ONE owner of that shape on this path, called by both transaction
   * sites that stamp `TransactionReceipt.recorded` under engine-native
   * ownership, so neither can spell the map differently from the other.
   * `identityTransitions` is a measured `0`: the identity transition log is
   * written only by a TypeGraph capture session's flush, and engine-native
   * ownership runs none.
   */
  async #engineRecordedFlushInstants(
    session: RecordedTimeSession,
  ): Promise<RecordedFlushInstants> {
    return new Map([
      [
        this.graphId,
        {
          recordedAt: await this.#engineRecordedInstant(session),
          identityTransitions: 0,
        },
      ],
    ]);
  }

  /**
   * Returns the durable graph revision used by graph branching. It is undefined
   * until the first successful tracked write, which is itself a stable initial
   * anchor. Unlike {@link recordedNow}, this is also available on a live Store
   * created with `{ revisionTracking: true }`.
   *
   * Under engine-native ownership, `revisionTrackingEnabled` is always
   * false (graph-merge uses a content fingerprint instead), but a `history: true` store
   * still answers from `recordedTime.revisionNow` on the root backend —
   * the same source `recordedNow()` uses — so this and `recordedNow()`
   * report the same value there, unlike under TypeGraph-owned tracking
   * where `revisionTracking: true` without `history` gives this a value
   * `recordedNow()` refuses to give.
   *
   * @internal
   */
  async revisionNow(): Promise<RecordedInstant | undefined> {
    if (this.#engineNativeHistory) {
      return this.#engineRecordedInstant(this.#backend);
    }
    if (!this.#revisionTrackingEnabled) return undefined;
    return readRecordedClock(this.#backend, this.#sqlSchema(), this.graphId);
  }

  /**
   * Returns the durable random namespace for this graph's revision clock. A
   * tracked base token combines it with {@link revisionNow}, preventing a
   * branch from one independent store from matching a coincident timestamp in
   * another store.
   *
   * Reads the origin row fresh on every call rather than caching it on this
   * `Store` instance: two `Store` objects can legitimately observe the same
   * graph (a second live `Store` opened over the same backend/graphId), and
   * only one of them runs `clear()`'s origin rotation at a time. A cached
   * copy on the OTHER instance would keep answering with the pre-rotation
   * nonce until that instance happened to be recreated — `computeBaseVersion`
   * would then mint a stale anchor from it, and every merge into that
   * instance would fail at commit for no reason visible to the caller.
   * `ensureRevisionOrigin`'s own `INSERT … ON CONFLICT DO NOTHING` already
   * makes concurrent first-time minting safe without a per-Store memo.
   *
   * @internal
   */
  async #ensureAllocationOrigin(): Promise<string> {
    if (!this.#revisionTrackingEnabled) {
      throw new ConfigurationError(
        "allocationOwner() requires revisionTracking: true or history: true.",
        { code: "ALLOCATION_OWNER_REQUIRES_TRACKING", graphId: this.graphId },
      );
    }
    return ensureRevisionOrigin(
      this.#baseBackend,
      this.#recordedRevisionOrigins,
      this.#sqlSchema(),
      this.graphId,
    );
  }

  async #readRecordedReadOwner(
    target: StatementBackend,
    execution?: OptionalTransactionExecution,
  ): Promise<GraphAllocationOwnerRead> {
    const binding = this.#recordedReadBinding;
    if (binding?.kind === "external" && binding.owner !== undefined)
      return { owner: await binding.owner(target), sharesSnapshot: false };
    return withRecordedRelationsPrecondition(
      readGraphAllocationOwnerSession(
        target,
        binding?.schema ?? this.#sqlSchema(),
        this.graphId,
        execution ?? { mode: "sequential" },
      ),
      { dialect: this.#backend.dialect, surface: "allocation-owner" },
    );
  }

  /** Captures the owner of recorded reads, including externally managed relations. */
  async recordedReadOwner(): Promise<GraphAllocationOwner> {
    if (this.#recordedReadBinding?.kind === "external") {
      const { owner } = await this.#readRecordedReadOwner(this.#backend);
      if (owner === undefined)
        throw new ConfigurationError(
          "External recorded relations have no allocation owner.",
          { code: "EXTERNAL_RECORDED_OWNER_REQUIRED", graphId: this.graphId },
        );
      return owner;
    }
    return this.allocationOwner();
  }

  /** Captures the native write allocation, including on an empty tracked graph. */
  async allocationOwner(): Promise<GraphAllocationOwner> {
    return recordedAnchorOwner(
      this.#sqlSchema(),
      await this.#ensureAllocationOrigin(),
    );
  }

  /** Rotate an unpublished physical fork before independent writes; restored backups retain their owner. */
  async rotateAllocationOwner(
    expectedOwner: GraphAllocationOwner,
  ): Promise<GraphAllocationOwner> {
    if (
      !this.revisionTrackingEnabled ||
      this.#recordedTimeOwnership === "engine-native"
    )
      throw new ConfigurationError(
        "rotateAllocationOwner() requires native revisionTracking: true or history: true.",
        { code: "ALLOCATION_OWNER_REQUIRES_TRACKING", graphId: this.graphId },
      );
    return rotateGraphAllocationOwner(
      this.#baseBackend,
      this.#sqlSchema(),
      this.graphId,
      this.introspect().schemaVersion,
      expectedOwner,
    );
  }

  /** Mint a token usable with {@link Store.changesSince}, when lineage is available. */
  async lineageRevisionNow(): Promise<EngineRevision | undefined> {
    const lineage = resolveLineage(this);
    if (lineage === undefined) return undefined;
    return lineage.revision(lineageSessionOf(this.#backend));
  }

  /**
   * Lists entity keys changed since a lineage revision. History-enabled
   * stores use recorded relations; bundled SQLite and PostgreSQL live stores
   * with revision tracking use the entity-key journal. Unknown backends, a
   * span in which an identity assertion changed, and revisions with
   * incomplete evidence return `unbounded`: the keys name nodes and edges
   * only, so an identity write is never reported as an exact delta.
   */
  async changesSince(revision: EngineRevision): Promise<LineageDelta> {
    return changesSinceIncludingIdentity(this, this.#backend, revision);
  }

  /**
   * Returns a read-only {@link StoreView} pinned to an arbitrary public
   * temporal mode. Use {@link Store.asOf} for the common valid-time case;
   * reach for `view` to pin `"current"`, `"includeEnded"`, or
   * `"includeTombstones"`.
   *
   * @example
   * ```typescript
   * const withTombstones = store.view({ mode: "includeTombstones" });
   * const everyEverVersion = await withTombstones.nodes.Person.find();
   * ```
   *
   * @param coordinate - The `(mode, asOf)` coordinate to pin. `asOf` is
   *   required when `mode` is `"asOf"` and rejected for every other mode.
   */
  view(coordinate: StoreViewCoordinate): StoreView<G> {
    return new StoreView(this, coordinate);
  }

  /**
   * Returns a read-only {@link StoreView} pinned to the current instant,
   * captured once at construction — a stable point-in-time snapshot. Unlike
   * `store.view({ mode: "current" })` (which tracks "now" live and can read
   * different surfaces against slightly different clocks), a snapshot pins one
   * `asOf` timestamp, so every surface observes the same instant. Sugar for
   * `store.asOf(new Date().toISOString())`; mirrors Datomic's `(d/db conn)`.
   *
   * @example
   * ```typescript
   * const snap = store.snapshot();
   * // Every read on `snap` sees the graph as of one fixed instant.
   * const a = await snap.nodes.Person.find();
   * const r = await snap.reachable(rootId, { edges: ["knows"] });
   * ```
   */
  snapshot(): StoreView<G> {
    return this.asOf(nowIso());
  }

  // === Search ===

  /**
   * Search-related operations (fulltext, hybrid, and rebuild).
   *
   * All search methods live under this facade to keep the top-level
   * Store API focused on CRUD + graph traversal. The facade is
   * lazy-initialized and cached for the lifetime of the store.
   *
   * @example
   * ```typescript
   * // Fulltext
   * const hits = await store.search.fulltext("Document", {
   *   query: "climate warming",
   *   limit: 10,
   *   includeSnippets: true,
   * });
   *
   * // Hybrid (vector + fulltext fused with RRF)
   * const ranked = await store.search.hybrid("Document", {
   *   limit: 10,
   *   vector: { fieldPath: "embedding", queryEmbedding: vec },
   *   fulltext: { query: "climate warming" },
   * });
   *
   * // Rebuild index after schema change
   * const stats = await store.search.rebuildFulltext();
   * ```
   */
  get search(): StoreSearch<G> {
    if (this.#search === undefined) {
      this.#search = new StoreSearch<G>({
        graphId: this.graphId,
        backend: this.#backend,
        registry: this.#registry,
        createQuery: () => this.query(),
        batchPointRead: this.#batchPointRead,
      });
    }
    return this.#search;
  }

  // === Batch Query Execution ===

  /**
   * Runs several queries in sequence, returning a typed tuple. The portable
   * guarantee is N serialized query executions — never one round trip.
   *
   * **Cost.** At least one statement per query, sometimes two: a query whose
   * selective-field mapping falls back re-runs as a full fetch, and that
   * fallback is detected *after* the selective statement has already
   * executed. It clears the fast path, so a reused query instance pays the
   * double only once — but the builder is immutable, so a query rebuilt per
   * request pays it every request.
   *
   * With `backend.capabilities.execution.interactiveTransactions` the queries share one
   * transaction; how that reaches the wire is the adapter's business. A SQL
   * backend frames them with `begin`/`commit`, putting a networked one at
   * N+2 round trips *at best*, while Durable Objects use an ambient storage
   * transaction with no framing statements. Without transactions there is no
   * framing. Connection reuse is a separate question from transaction
   * support: the no-transaction path passes the same backend object, so an
   * adapter may reuse one client there too. The portable guarantee is only
   * that at most one query is in flight at a time.
   *
   * **Not a snapshot by default.** PostgreSQL defaults to read-committed
   * isolation, so a later query can observe a commit the earlier ones did not.
   * When multiple reads need one stable snapshot, use `tx.query()` or the
   * transaction's set-oriented reads inside `store.transaction(fn, {
   * isolationLevel: "repeatable_read" })`. `tx.batchOnce()` is one statement
   * regardless of isolation level. Transaction reads require a backend with
   * interactive transactions, and a history-enabled store on PostgreSQL
   * additionally requires `accessMode: "read_only"` for a read-only transaction.
   *
   * **Will not fix an N+1.** Serializing N queries does not reduce their
   * number. The alternatives are set-oriented or chunked rather than
   * fixed-cost: `.traverse()` compiles a whole chain to one statement;
   * `store.subgraph()` costs 2 statements on SQLite and 3 on PostgreSQL
   * however large the result; `getByIds()` issues one statement per
   * bind-limit chunk, falling back to one per distinct id where the backend
   * exposes no batch read; `bulkFindByIndex()` costs one probe plus that same
   * chunked hydration.
   *
   * **Versus `Promise.all`.** Workload- and adapter-dependent in both
   * directions. `Promise.all` overlaps its queries against a pool with idle
   * capacity, but it does not necessarily hold N connections, and against a
   * single client or a saturated pool it queues. `batch()` keeps at most one
   * query in flight, so it pays the sum of their latencies — but it can still
   * come out ahead where connection acquisition dominates. Measure rather
   * than assume.
   *
   * Read-only — use `bulkCreate`, `bulkInsert`, etc. for write batching.
   *
   * @example
   * ```typescript
   * const [people, companies] = await store.batch(
   *   store.query()
   *     .from("Person", "p")
   *     .select((ctx) => ({ id: ctx.p.id, name: ctx.p.name })),
   *   store.query()
   *     .from("Company", "c")
   *     .select((ctx) => ({ id: ctx.c.id, name: ctx.c.name }))
   *     .orderBy("c", "name", "asc")
   *     .limit(5),
   * );
   * // people:    readonly { id: string; name: string }[]
   * // companies: readonly { id: string; name: string }[]
   * ```
   *
   * Each query runs through its `executeOn()` in the transaction this batch
   * opens. The target is not checked against the database a query was built
   * on.
   *
   * @param queries - Two or more executable queries (from `.select()`,
   *   `.project()`, `.aggregate()`, relations, or set operations)
   * @returns A tuple with per-query typed results, preserving input order
   */
  async batch<
    const Queries extends readonly [
      BatchableQuery<unknown>,
      BatchableQuery<unknown>,
      ...BatchableQuery<unknown>[],
    ],
  >(...queries: Queries): Promise<BatchResults<Queries>> {
    // Every item's generated SQL names are checked before the first statement,
    // so a refused item leaves no earlier item's statement sent.
    for (const query of queries) query.checkSqlNamesBeforeExecution?.();
    // batch() is read-only, so it routes through the uncaptured backend. Going
    // through the capture wrapper would open a recorded-capture transaction
    // scope — which demands executeStatement on the transaction target — for a
    // path that performs no writes and needs no capture.
    //
    // The transaction batch() opens is where its session is opened: the batch
    // is one operation of it. Each item receives that operation's handle
    // through the public `executeOn`, whose type carries no session, so an
    // item joins as a binding of its own (`enterTargetOperation`).
    return runOptionallyInTransaction(
      this.#baseBackend,
      async (
        target: GraphBackend | StoreTransactionBackend,
        _execution,
        origin,
      ) => {
        const runBatch = async (entry: OperationEntry) => {
          const queryBackend = this.#createHookedQueryBackend(
            operationEntryBackend(entry),
          );
          const results: unknown[] = [];
          for (const query of queries) {
            const result = await query.executeOn(queryBackend);
            results.push(result);
          }
          return results as BatchResults<Queries>;
        };
        if (origin === "begin" && !isRootBackend(target))
          return withDirectSession(target, runBatch);
        return runBatch(enterTargetOperation(target, origin));
      },
    );
  }

  /**
   * Executes independent relational queries as exactly one SQL statement and
   * returns their typed results in input order. An empty input executes zero
   * statements.
   *
   * Each read is embedded as a CTE and its rows are returned through a JSON
   * envelope. Unlike {@link batch}, this method opens no transaction and has
   * no sequential fallback: one call means one statement on every supported
   * backend. Fluent queries and the reads built by the callback are composable
   * here.
   */
  async batchOnce<const Queries extends OneStatementBatchReads>(
    build: (read: BatchReadBuilder<G>) => Queries,
    options?: BatchOnceOptions,
  ): Promise<OneStatementBatchResults<Queries>> {
    return this.#batchOnceForBackend(
      this.#baseBackend,
      1,
      build,
      options,
      undefined,
    );
  }

  /**
   * The read builder a `batchOnce` callback receives. Each read it builds is
   * composed into the batch's one statement, and also carries a runtime
   * `execute()`: built inside a transaction (`session` given), that
   * execution is a read call of the session, admitted like any other.
   */
  #createBatchReadBuilder(
    backend: StatementBackend,
    attempt: number,
    session: TransactionSession | undefined,
  ): BatchReadBuilder<G> {
    return {
      neighbors: (source, options) => {
        this.#assertNeighborKinds(source, options.edges);
        return createNeighborRead(
          this.#neighborContext(backend, attempt, session),
          source,
          options,
        );
      },
      countNeighbors: (source, options) => {
        this.#assertNeighborKinds(source, options.edges);
        return createNeighborCountRead(
          this.#neighborContext(backend, attempt, session),
          source,
          options,
        );
      },
      subgraph: (root, options) =>
        this.#createSubgraphRead(root, options, backend, attempt, session),
    };
  }

  /**
   * One `batchOnce` call: one statement. Inside a transaction (`session`
   * given) the call enters one operation of the session for that statement,
   * after the batch's refusals; the reads it combines are compiled into it,
   * so they enter nothing of their own there. A builder read the callback
   * executes on its own is a read call of `session` (see
   * {@link #createBatchReadBuilder}).
   */
  async #batchOnceForBackend<const Queries extends OneStatementBatchReads>(
    backend: StatementBackend,
    attempt: number,
    build: (read: BatchReadBuilder<G>) => Queries,
    options: BatchOnceOptions | undefined,
    session: TransactionSession | undefined,
  ): Promise<OneStatementBatchResults<Queries>> {
    const queryBackend = this.#createHookedQueryBackend(backend, attempt);
    return withPinnedReadInstant(() =>
      executeOneStatementBatch(
        withQueryOperationSource(
          { backend: queryBackend },
          session === undefined ? undefined : (
            this.#hookedReadOperationSource(
              session,
              backend,
              queryBackend,
              attempt,
            )
          ),
        ),
        this.graphId,
        build(this.#createBatchReadBuilder(backend, attempt, session)),
        options,
      ),
    );
  }

  /** Reads hydrated adjacent nodes and their connecting edges in one statement. */
  async neighbors<const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: NeighborReadOptions<G, K>,
  ): Promise<readonly NeighborResult<G, K>[]> {
    this.#assertNeighborKinds(source, options.edges);
    return readNeighbors(
      this.#neighborContext(this.#backend, 1, undefined),
      source,
      options,
    );
  }

  /** Counts visible relationships to adjacent nodes without hydrating them. */
  async countNeighbors<const K extends EdgeKinds<G>>(
    source: GraphNodeReferenceInput<G>,
    options: Omit<NeighborReadOptions<G, K>, "limit" | "orderBy">,
  ): Promise<number> {
    this.#assertNeighborKinds(source, options.edges);
    return countNeighborsImpl(
      this.#neighborContext(this.#backend, 1, undefined),
      source,
      options,
    );
  }

  /**
   * What a neighbor read reads through. Inside a transaction (`session`
   * given) each execution enters one operation of the session.
   */
  #neighborContext(
    backend: StatementBackend,
    attempt: number,
    session: TransactionSession | undefined,
  ): Parameters<typeof readNeighbors<G, EdgeKinds<G>>>[0] {
    const queryBackend = this.#createHookedQueryBackend(backend, attempt);
    return withQueryOperationSource(
      {
        graphId: this.graphId,
        backend: queryBackend,
        schema: this.#sqlSchema(),
        defaultTemporalMode: this.#graph.defaults.temporalMode,
        registry: this.#registry,
      },
      session === undefined ? undefined : (
        this.#hookedReadOperationSource(session, backend, queryBackend, attempt)
      ),
    );
  }

  #assertNeighborKinds(
    source: GraphNodeReferenceInput<G>,
    edgeKinds: readonly EdgeKinds<G>[],
  ): void {
    assertRegisteredNodeKinds(this.#graph, [source.kind]);
    assertRegisteredEdgeKinds(this.#graph, edgeKinds);
  }

  /**
   * Reads several edge kinds from heterogeneous source nodes with round trips
   * independent of the number of licensed edge/source-kind combinations.
   *
   * Results are flattened in source-group/id order. Repeated sources receive
   * independent edge arrays, and sources with no matching edges remain present
   * with an empty array. Inputs that exceed the backend bind budget are split
   * into source chunks without splitting one source across statements.
   */
  async bulkFindEdgesFrom<const K extends EdgeKinds<G>>(
    params: BulkFindEdgesFromParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ): Promise<readonly BulkFindEdgesFromResult<G, K>[]> {
    return this.#bulkFindEdgesByEndpoint("from", params, options);
  }

  /** Reverse-direction mirror of bulkFindEdgesFrom, grouped by target. */
  async bulkFindEdgesTo<const K extends EdgeKinds<G>>(
    params: BulkFindEdgesToParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ): Promise<readonly BulkFindEdgesToResult<G, K>[]> {
    const results = await this.#bulkFindEdgesByEndpoint(
      "to",
      { sources: params.targets, edgeKinds: params.edgeKinds },
      options,
    );
    return results.map(({ source, edges }) => ({ target: source, edges }));
  }

  async #bulkFindEdgesByEndpoint<const K extends EdgeKinds<G>>(
    side: "from" | "to",
    params: BulkFindEdgesFromParams<G, K>,
    options?: EdgeBulkFindEndpointOptions,
  ): Promise<readonly BulkFindEdgesFromResult<G, K>[]> {
    const operation = side === "from" ? "bulkFindEdgesFrom" : "bulkFindEdgesTo";
    assertRegisteredNodeKinds(
      this.#graph,
      params.sources.map((group) => group.kind),
    );
    assertRegisteredEdgeKinds(this.#graph, params.edgeKinds);
    // The kinds are registered (asserted above); each id is the caller's own
    // pairing, echoed back as the result's reference.
    const sources = params.sources.flatMap((group) =>
      group.ids.map((id) => ({ kind: group.kind, id })),
    ) as readonly GraphNodeReferenceInput<G>[];

    if (sources.length === 0 || params.edgeKinds.length === 0) {
      return sources.map((source) => ({ source, edges: [] }));
    }

    return withRootRead(this, async (source) => {
      if (!hasStatement(source, "findEdgesByHeterogeneousEndpointSet")) {
        throw new ConfigurationError(
          `store.${operation}() requires a backend that can read heterogeneous endpoint and edge-kind sets in set-oriented statements.`,
          {
            backend: operationFacts(source).dialect,
            capability: "findEdgesByHeterogeneousEndpointSet",
            operation,
          },
          {
            suggestion: `Use per-edge-kind ${side === "from" ? "bulkFindFrom" : "bulkFindTo"} calls explicitly if that round-trip tradeoff is acceptable.`,
          },
        );
      }

      const limitPerInput = options?.limitPerInput;
      if (
        limitPerInput !== undefined &&
        (!Number.isInteger(limitPerInput) || limitPerInput <= 0)
      ) {
        throw new ValidationError(
          "bulk endpoint reads require limitPerInput to be a positive integer",
          {
            entityType: "edge",
            kind: params.edgeKinds.join(","),
            issues: [
              {
                path: "limitPerInput",
                message: `Expected a positive integer, received ${String(limitPerInput)}`,
                code: "invalid_value",
              },
            ],
          },
        );
      }

      const temporal = resolveTemporalReadParams(
        options,
        this.#graph.defaults.temporalMode,
      );
      const endpoints: FindEdgesByHeterogeneousEndpointSetParams["endpoints"] =
        sources;
      const rows = await dispatch(
        source,
        "findEdgesByHeterogeneousEndpointSet",
        {
          graphId: this.graphId,
          side,
          endpoints,
          edgeKinds: params.edgeKinds,
          ...(limitPerInput !== undefined &&
            operationFacts(source).capabilities.windowFunctions && {
              limitPerEndpoint: limitPerInput,
            }),
          ...temporal,
        },
      );

      const edgesBySource = new Map<string, GraphEdgeForKinds<G, K>[]>();
      for (const row of rows) {
        const edge = rowToEdge(row) as GraphEdgeForKinds<G, K>;
        const key =
          side === "from" ?
            `${edge.fromKind}\0${edge.fromId}`
          : `${edge.toKind}\0${edge.toId}`;
        const bucket = edgesBySource.get(key);
        if (bucket === undefined) edgesBySource.set(key, [edge]);
        else bucket.push(edge);
      }

      return sources.map((source) => {
        const bucket = edgesBySource.get(`${source.kind}\0${source.id}`) ?? [];
        const edges =
          limitPerInput === undefined ?
            [...bucket]
          : bucket.slice(0, limitPerInput);
        return { source, edges };
      });
    });
  }

  /**
   * Token-validated sibling of `bulkFindEdgesFrom` for persisted runtime kinds.
   * Validation and type recovery happen here; execution delegates to the same
   * set-oriented backend path as the compile-time API.
   */
  async bulkFindRuntimeEdgesFrom<
    NT extends RuntimeNodeKind,
    ET extends RuntimeEdgeKind,
  >(
    params: BulkFindRuntimeEdgesFromParams<NT, ET>,
    options?: EdgeBulkFindEndpointOptions,
  ): Promise<readonly BulkFindRuntimeEdgesFromResult<NT, ET>[]> {
    const sources = params.sources.map((group) => ({
      kind: this.#resolveRuntimeKind(group.kind, "node"),
      ids: group.ids,
    }));
    const edgeKinds = params.edgeKinds.map((token) =>
      this.#resolveRuntimeKind(token, "edge"),
    );
    const result = await this.bulkFindEdgesFrom(
      {
        sources,
        edgeKinds,
      } as unknown as BulkFindEdgesFromParams<G, EdgeKinds<G>>,
      options,
    );
    return result as unknown as readonly BulkFindRuntimeEdgesFromResult<
      NT,
      ET
    >[];
  }

  // === Subgraph Extraction ===

  /**
   * Extracts a typed subgraph by traversing from a root node.
   *
   * Performs a BFS traversal from `root` following the specified edge kinds,
   * returning the reached nodes and edges as plain data; `indexSubgraph`
   * builds (kind, id) lookups over them.
   *
   * `root` is a `{ kind, id }` reference. Node rows are keyed by (kind, id),
   * so two nodes of different kinds may share an id; every lookup takes both,
   * and a walk that reaches both returns both.
   *
   * @example
   * ```typescript
   * const sg = await store.subgraph(run, {
   *   edges: ["has_task", "runs_agent", "uses_skill"],
   *   maxDepth: 4,
   * });
   * const { node, outgoing, incoming } = indexSubgraph(sg);
   *
   * // Root node (the traversal starting point)
   * console.log(sg.root?.kind);
   *
   * // Lookup by kind and id
   * const task = node({ kind: "Task", id: taskId });
   *
   * // Outgoing edges of a kind from a node, and the nodes they reach
   * const taskEdges = outgoing(run, "has_task");
   * const tasks = taskEdges.map((edge) =>
   *   node({ kind: edge.toKind, id: edge.toId }),
   * );
   *
   * // Incoming edges of a kind pointing to a node
   * const parentEdges = incoming({ kind: "Task", id: taskId }, "has_task");
   * ```
   */
  async subgraph<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
  ): Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>> {
    // The public surface is valid-time only (`recordedAsOf` is typed `never`).
    // Guard JS callers who bypass the type so a leaked recorded pin can't
    // silently switch this read onto the recorded relation; recorded subgraph
    // reads come through subgraphAtCoordinate (store.asOfRecorded(...).subgraph).
    this.#assertPublicSubgraphOptions(options);
    // After the guard, the public read is just the coordinate path with no
    // recorded pin — delegate so the executeSubgraph wiring lives in one place.
    return this.subgraphAtCoordinate(root, options);
  }

  #createSubgraphRead<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProject<G, NK, EK> | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P>,
    backend: StatementBackend,
    attempt: number,
    session: TransactionSession | undefined,
  ): SubgraphRead<G, NK, EK, P> {
    this.#assertPublicSubgraphOptions(options);
    return createSubgraphRead(
      this.#sessionSubgraphParams(root, options, backend, attempt, session),
    );
  }

  #executeSessionSubgraph<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: SubgraphOptions<G, EK, NK, P, C>,
    txBackend: OperationBackend,
    attempt: number,
    session: TransactionSession,
  ): Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>> {
    this.#assertPublicSubgraphOptions(options);
    return executeSessionSubgraph(
      this.#sessionSubgraphParams(root, options, txBackend, attempt, session),
    );
  }

  #sessionSubgraphParams<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined,
    const C extends SubgraphCompositionSelection | undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: InternalSubgraphOptions<G, EK, NK, P, C>,
    backend: StatementBackend,
    attempt: number | undefined,
    session: TransactionSession | undefined,
  ) {
    const queryBackend = this.#createHookedQueryBackend(backend, attempt);
    // Inside a transaction (`session` given) each execution enters one
    // operation of the session, after the subgraph's refusals.
    return withQueryOperationSource(
      {
        graph: this.#graph,
        graphId: this.graphId,
        root,
        backend: queryBackend,
        dialect: getDialect(backend.dialect),
        schema: this.#schema,
        recordedReadBinding: this.#recordedReadBinding,
        registry: this.#registry,
        options,
      },
      session === undefined ? undefined : (
        this.#hookedReadOperationSource(
          session,
          backend,
          queryBackend,
          attempt ?? 1,
        )
      ),
    );
  }

  #assertPublicSubgraphOptions(options: unknown): void {
    assertNoRecordedCoordinate(options, {
      code: "SUBGRAPH_RECORDED_ASOF_INTERNAL_ONLY",
      message:
        "recordedAsOf is only available through store.asOfRecorded(...).subgraph(...).",
      suggestion:
        "Use store.asOfRecorded(recordedAt).subgraph(root, options) instead of passing recordedAsOf directly.",
    });
  }

  /**
   * Internal seam for {@link StoreView} / {@link RecordedStoreView}: runs a
   * subgraph with a coordinate already flattened into the options (including a
   * recorded/system-time pin). Trusted caller — the public {@link Store.subgraph}
   * is the guarded entry point.
   *
   * @internal
   */
  subgraphAtCoordinate<
    const EK extends EdgeKinds<G>,
    const NK extends NodeKinds<G> = NodeKinds<G>,
    const P extends SubgraphProjectFor<G, NK, EK, C> | undefined = undefined,
    const C extends SubgraphCompositionSelection | undefined = undefined,
  >(
    root: GraphNodeReferenceInput<G>,
    options: InternalSubgraphOptions<G, EK, NK, P, C>,
  ): Promise<SubgraphResult<G, NK, SubgraphResultEdgeKinds<G, EK, C>, P>> {
    const coordinate = resolveReadCoordinate(
      options.temporalMode ?? this.#graph.defaults.temporalMode,
      options.asOf,
    );
    const readCoordinate =
      options.recordedAsOf === undefined ?
        coordinate
      : withRecordedCoordinate(coordinate, options.recordedAsOf);
    return executeSubgraph(
      this.#sessionSubgraphParams(
        root,
        options,
        this.#recordedReads.backendForCoordinate(
          readCoordinate,
          "recorded-subgraph",
        ),
        undefined,
        undefined,
      ),
    );
  }

  /**
   * Internal seam for StoreView graph algorithms at a pinned coordinate.
   *
   * @internal
   */
  algorithmsAtCoordinate(
    coordinate: ReadCoordinate,
  ): InternalGraphAlgorithms<G> {
    return createGraphAlgorithms<G>({
      graphId: this.graphId,
      graph: this.#graph,
      registry: this.#registry,
      backend: this.#recordedReads.backendForCoordinate(
        coordinate,
        "recorded-graph-algorithm",
      ),
      schema: this.#schema,
      recordedReadBinding: this.#recordedReadBinding,
      defaultTemporalMode: this.#graph.defaults.temporalMode,
      allowRecordedAsOf: coordinate.recorded !== undefined,
    });
  }

  // === Transactions ===

  /**
   * Executes a function within a transaction.
   *
   * The transaction context provides the same collection API as the Store:
   * - `tx.nodes.Person.create(...)` - Create a node
   * - `tx.edges.worksAt.create(...)` - Create an edge
   * - `tx.backend` - a read-only backend projection bound to this transaction
   *
   * {@link AdapterStore} transaction callbacks additionally expose `tx.sql`,
   * the adapter-native handle bound to the same atomic boundary. Branch on
   * `tx.sqlAvailability`: `"available"` carries the handle and `"unavailable"`
   * carries `undefined`. History and revision-tracking contexts make `tx.sql`
   * unusable in their public types; reflective or type-suppressed runtime
   * access throws because raw SQL would bypass capture or the revision anchor.
   * Use typed collections or {@link AdapterStore.withRecordedTransaction} in
   * those modes.
   *
   * @example
   * ```typescript
   * await store.transaction(async (tx) => {
   *   const person = await tx.nodes.Person.create({ name: "Alice" });
   *   const company = await tx.nodes.Company.create({ name: "Acme" });
   *   await tx.edges.worksAt.create(
   *     { kind: "Person", id: person.id },
   *     { kind: "Company", id: company.id },
   *     { role: "Engineer" }
   *   );
   * });
   * ```
   *
   * @example Cross-store write via `tx.sql` (graph-owned boundary):
   * ```typescript
   * await store.transaction(async (tx) => {
   *   await tx.nodes.Document.update(documentId, props);
   *   if (tx.sqlAvailability !== "available") {
   *     throw new Error("This operation requires a SQL-backed transaction");
   *   }
   *   // Narrowing makes the precisely typed native handle available.
   *   const sqlTx = tx.sql as NodePgDatabase;
   *   await sqlTx.insert(documentVersions).values(versionRow);
   * });
   * ```
   *
   * **`tx.sql` shares the one pinned connection — await it, don't overlap it.**
   * TypeGraph serializes the statements *its own* collections issue, so a
   * `Promise.all` of graph writes is safe. A statement you issue through
   * `tx.sql` bypasses that queue: run it concurrently with a graph write (or
   * with another `tx.sql` statement) and two queries race on the one
   * transaction connection — the exact overlap Postgres removes in `pg@9`.
   * Await each `tx.sql` statement before starting the next write. TypeGraph
   * cannot police this: it never sees the raw handle's traffic, so it also
   * cannot drain a raw statement still in flight when the transaction commits.
   *
   * **Backends without transactions.** When `backend.capabilities.execution.interactiveTransactions`
   * is `false` (Cloudflare D1, `drizzle-orm/neon-http`), this method refuses
   * before invoking the callback. A callback-shaped API that silently applies
   * writes one by one is not a transaction and would make the atomicity
   * contract depend on backend selection. Use the Store's ordinary write
   * methods for deliberately non-atomic work, or provide a backend with real
   * transaction support:
   *
   * ```typescript
   * if (backend.capabilities.execution.interactiveTransactions) {
   *   await store.transaction(async (tx) => { ... });
   * }
   * ```
   *
   * @param fn The callback run inside the transaction boundary. See
   *   {@link StoreTransactionOptions} for what `options.retry` requires of it.
   * @param options Optional {@link StoreTransactionOptions}. Every field but
   *   `retry` is forwarded to the backend verbatim (e.g.
   *   `isolationLevel: "serializable"` on Postgres — backends without
   *   isolation-level support ignore it). On non-transactional backends, the
   *   method refuses before invoking `fn`. A concurrent schema commit can make
   *   a snapshot-isolated PostgreSQL write fail with the database's normal
   *   serialization error; without `retry` that surfaces as
   *   `TransactionConflictError` after one try. Stores created with
   *   `{ history: true }` require read-committed semantics for recorded-clock
   *   capture.
   */
  transaction<T>(
    this: AdapterHistoryStore<G, TNativeTransaction>,
    fn: (
      tx: AdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ): Promise<T>;

  transaction<T>(
    fn: (tx: AdapterTransactionContext<G, TNativeTransaction>) => Promise<T>,
    options?: StoreTransactionOptions,
  ): Promise<T>;

  async transaction<T>(
    fn:
      | ((tx: AdapterTransactionContext<G, TNativeTransaction>) => Promise<T>)
      | ((
          tx: AdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
    options?: StoreTransactionOptions,
  ): Promise<T> {
    const invoke = fn as (
      tx: AdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>;
    const { result } = await this.#runTransaction(
      invoke,
      options,
      undefined,
      "store.transaction()",
    );
    return result;
  }

  /**
   * Runs a transaction exactly like {@link transaction} and additionally
   * returns a {@link TransactionOutcome} whose receipt summarizes the
   * completed write intents on the transaction-scoped collection surface.
   *
   * A dedicated method (rather than an option on `transaction()`) keeps the
   * return type tied to static dispatch: forwarding options through wrappers
   * can never change what a call returns. See {@link TransactionReceipt} for
   * exact count semantics.
   *
   * The receipt does not count writes that bypass the `tx.nodes.*` /
   * `tx.edges.*` collections, such as direct backend writes, raw SQL, or
   * import helpers. It does count the node deletions and revivals TypeGraph
   * makes on the transaction outside those collections, each as one write of
   * its node kind: a node graph-merge apply deletes, including the delete half
   * of a recreation, through `applyMergePlan` (whose report carries the
   * receipt) or `applyMergePlanInTransaction` (counted in the caller's
   * receipt), and a fact a provenance retraction verb closes or reopens on
   * the transaction. The adopted-commit sibling
   * {@link AdapterStore.withRecordedTransaction} also returns a
   * {@link TransactionOutcome}; only `withTransaction` (whose commit belongs
   * entirely to the caller with no flush point) produces no receipt. On
   * non-transactional backends, this method refuses before invoking the
   * callback, so it cannot produce a receipt. Use ordinary Store writes when
   * deliberately performing non-atomic work.
   *
   * For stores created with `{ history: true }`, `receipt.recorded` is the
   * recorded commit instant this transaction allocated for the store's
   * graph, or `undefined` when nothing was captured or requested.
   *
   * The callback receives a {@link MeasurableTransactionContext}: call
   * `tx.measure((scoped) => ...)` to scope a sub-receipt to the writes made
   * through the `scoped` context (e.g. to attribute writes to user code the
   * caller invokes, excluding its own bookkeeping written through `tx`). See
   * {@link MeasurableTransactionContext} for semantics.
   *
   * @example
   * ```typescript
   * const outcome = await store.transactionWithReceipt(async (tx) => {
   *   const alice = await tx.nodes.Person.create({ name: "Alice" });
   *   return alice.id;
   * });
   * outcome.result; // Alice's id
   * outcome.receipt.writes; // { nodes: { Person: 1 }, edges: {}, total: 1 }
   * ```
   */
  transactionWithReceipt<T>(
    this: AdapterHistoryStore<G, TNativeTransaction>,
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ): Promise<TransactionOutcome<T>>;

  transactionWithReceipt<T>(
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ): Promise<TransactionOutcome<T>>;

  async transactionWithReceipt<T>(
    fn:
      | ((
          tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>)
      | ((
          tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
    options?: StoreTransactionOptions,
  ): Promise<TransactionOutcome<T>> {
    const invoke = fn as (
      tx: AdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>;
    // The receipt recorder is attempt-scoped (a rolled-back attempt's counts
    // must never survive into the one that commits), so `#runTransaction`
    // builds a fresh one per attempt from this factory and hands back the
    // committed attempt's own recorder.
    const { result, recordedByGraph, recorder } = await this.#runTransaction(
      invoke,
      options,
      createTransactionReceiptRecorder,
      "store.transactionWithReceipt()",
    );
    return transactionOutcome(
      result,
      requireDefined(
        recorder,
        "store.transactionWithReceipt(): the committed attempt produced no receipt recorder",
      ),
      recordedByGraph,
      this.graphId,
    );
  }

  async #runTransaction<T>(
    invoke: (
      tx: AdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options: StoreTransactionOptions | undefined,
    createReceiptRecorder:
      | ((access: TransactionWriteAccess) => TransactionReceiptRecorder)
      | undefined,
    operation: "store.transaction()" | "store.transactionWithReceipt()",
  ): Promise<TransactionRunResult<T>> {
    if (!this.#backend.capabilities.execution.interactiveTransactions) {
      const transactionVerdict = resolveBatchWriteVerdict(this.#backend, {
        needs: "interactive-callback",
      });
      throw new UnsupportedBackendCapabilityError(
        operation,
        "execution.interactiveTransactions",
        {
          graphId: this.graphId,
          dialect: this.#backend.dialect,
          ...batchRefusalDetails(transactionVerdict),
        },
        "Use a backend with transaction support, or call ordinary Store " +
          "write methods when non-atomic work is intentional.",
        batchRefusalSuffix(transactionVerdict),
      );
    }

    // `retry` is TypeGraph's own option and is never part of what the
    // backend sees; every other field forwards verbatim. This is the one
    // place that strips it.
    const { retry, ...backendOptions } = options ?? {};
    // The requested mode is published on the generation when the driver
    // admits this attempt. The owning receipt also retains the restriction.
    const writeAccess: TransactionWriteAccess =
      backendOptions.accessMode === "read_only" ?
        { readOnly: true, graphId: this.graphId }
      : { readOnly: false };
    const attempts = retry?.attempts ?? 1;

    // #134/#135: no gate here. The backend's transaction() wraps the
    // tx-scoped fulltext methods so the durable-marker assert fires at
    // point of use (a cached SELECT, never DDL). A transaction that
    // never touches fulltext requires no fulltext initialization.
    //
    // A schema-version fence is acquired and validated at every managed write
    // when this Store came from schema reconciliation. A TypeGraph-owned Store
    // transaction on a bundled backend whose callback receives no `tx.sql` is
    // the narrow exception: its first managed write acquires the fence and
    // leases that success to later managed writes. Such a callback has
    // neither a nested transaction runner nor a raw SQL handle, so no
    // savepoint can predate that acquisition; a callback holding `tx.sql`, and
    // a caller-adopted transaction, retain the per-write check because their
    // raw SQL can roll back a savepoint and release a PostgreSQL row lock
    // acquired after it.
    // Snapshot-isolated transactions retain their normal serialization-failure
    // semantics rather than validating a stale version after a concurrent
    // commit. The separate recorded graph lock is still taken at each write
    // boundary; callers that need read-before-write serialization for graph
    // data acquire that lock explicitly.
    //
    // Operation hooks inside the callback run BUFFERED: an operation nested
    // in this transaction completes only when the transaction commits, so its
    // onOperationEnd is held back until after COMMIT — and converted into
    // onError when the transaction fails — keeping "success" synonymous with
    // "durable" even for tx-scoped collection operations.
    //
    // Everything below is the ATTEMPT: `runRetriedUnit` may invoke it more
    // than once, and every value it touches — the pending buffer, the hook
    // runners, the receipt recorder, the flush observer — is built fresh on
    // each call, so a rolled-back attempt leaves nothing for the next one to
    // read. A retryable failure with attempts left discards this attempt's
    // buffer without reporting it; a final failure (exhausted budget, or a
    // failure the retry owner does not recognize) reports it through
    // `onError` exactly as a non-retried transaction always has, using the
    // same object `runRetriedUnit` itself will raise. The committed attempt's
    // buffer is returned rather than flushed here — the flush runs once the
    // backend transaction has already committed, so it belongs to the caller
    // of `runRetriedUnit`, past any point a hook's own failure could be
    // mistaken for a conflict on the transaction that just succeeded.
    const runAttempt: RetriedUnitAttempt<TransactionRunResult<T>> = async (
      frame,
    ) => {
      const pending: PendingOperationOutcome[] = [];
      const clearState = createTransactionClearState();
      // Every attempt owns a recorder so the handle's write lifetime ends
      // when the callback settles, receipt requested or not; only a requested
      // receipt is reported, counted by the mutation witness, and measurable.
      const receiptRequested = createReceiptRecorder !== undefined;
      const receiptRecorder = (
        createReceiptRecorder ?? createTransactionReceiptRecorder
      )(writeAccess);
      let releaseReadOnly: (() => void) | undefined;
      let recordedByGraph: RecordedFlushInstants | undefined;
      const transactionOptions = beginPreCommitHookAttempt(
        receiptRequested && this.#captureEnabled ?
          withRecordedFlushObserver(backendOptions, (instants) => {
            recordedByGraph = instants;
          })
        : backendOptions,
      );
      try {
        // This attempt opened the transaction, so its session opens here,
        // once. The statements the attempt issues itself (the pre-commit
        // hook, the engine instant read) go through one operation of it;
        // every later operation hands out `writeTarget`, built over the
        // transaction the session holds.
        //
        // A receipt was requested AND this store is engine-native: wrap the
        // committing session so every write member this transaction body
        // calls is observed at the point it either changed a row or did
        // not (`write-touch.ts`'s per-member decision — the same one
        // TypeGraph-owned capture reads, not a second guess at it), rather
        // than inferring "did this transaction write" from a
        // collection-level write-INTENT count — that counts a call, not
        // its effect, so a delete of a missing row or a coalesced no-op
        // upsert would otherwise still stamp `recorded`. No receipt
        // requested, or not engine-native: nothing to observe, so no
        // wrapping. `writeTarget` is the single object
        // every write in this attempt runs through — capture's decorator
        // installs the same way. The write session and schema-fence lease
        // below are this session's, so every operation of it (each hands
        // out `writeTarget`) reads them, whichever object it holds.
        //
        // Under TypeGraph-owned capture the capture overlay opens the
        // transaction AND its session (`openRootTransaction`): the session
        // has its capture table installed before `writeTarget` is handed out, and the
        // attempt opens no second session over it. No mutation witness is
        // built there: an engine-native store captures nothing itself.
        const openAttemptSession = (
          transaction: StoreTransactionBackend,
        ): Promise<AttemptSession> =>
          openBoundTransactionSession(transaction, "begin", (opened) => {
            const txOperation = enterOperation(opened);
            const mutationWitness =
              this.#engineNativeHistory && receiptRequested ?
                createMutationWitness()
              : undefined;
            mutationWitness?.install(opened);
            const writeTarget = sessionSurface(opened);
            if (mutationWitness !== undefined) {
              // Identity assertions run through a wholly separate seam
              // (`withRecordedIdentityMutationTarget`) that the witness table
              // does not cover — bind the witness's sink to this session, the
              // same binding capture uses for its own session-backed sink.
              registerRecordedIdentityMutationWitness(
                opened,
                mutationWitness.sink,
              );
            }
            return { txOperation, mutationWitness, writeTarget };
          }).then(({ session, binding }) => ({ session, ...binding }));
        const run = async (
          {
            session,
            txOperation,
            mutationWitness,
            writeTarget,
          }: AttemptSession,
          nativeTransaction: TNativeTransaction | undefined,
        ): Promise<T> => {
          releaseReadOnly =
            writeAccess.readOnly ?
              holdReadOnlyTransaction(session.native, this.graphId)
            : undefined;
          const runHooks = this.#createBufferedHookRunner(pending, session);
          const runBulkHooks = this.#createBufferedBulkHookRunner(
            pending,
            session,
          );
          const invokeTransaction = (): Promise<T> =>
            runInTransactionContext(
              this.#buildTransactionContext(
                session,
                nativeTransaction,
                runHooks,
                receiptRecorder,
                runBulkHooks,
                frame.attempt,
                writeAccess.readOnly,
                receiptRequested,
                clearState,
                true,
              ),
              async (activeContext) => {
                try {
                  return await settleStoreTransactionCallback(
                    session,
                    () => invoke(activeContext),
                    { closesNativeTransaction: true },
                  );
                } finally {
                  receiptRecorder.seal();
                }
              },
            );
          // What this attempt registers on the native transaction's savepoint
          // state (its receipt's and its mutation witness's checkpoints) is
          // released when the attempt ends: the state of a transaction object
          // a hand-written backend hands to transaction after transaction
          // outlives each of them (`native-transaction-state.ts`).
          try {
            const output = await withWriteTransactionSession(
              session,
              writeTarget,
              txOperation.backend,
              {
                graphId: this.graphId,
                schemaVersion: this.#schemaMetadata.schemaVersion,
                historyEnabled: this.#captureEnabled,
                revisionTrackingEnabled: this.#revisionTrackingEnabled,
                revisionSchema: this.#sqlSchema(),
              },
              this.#exposedTransactionSql(nativeTransaction) === undefined ?
                "reusable"
              : "per-write",
              invokeTransaction,
            );
            // Fires the pre-commit hook here, once the write session has advanced
            // the revision clock, unless the recorded-capture backend claimed it
            // to fire after its own flush.
            await withOpenerExtent(txOperation, async () => {
              await settleTransactionPreCommitHook(
                transactionOptions,
                txOperation,
              );
              // The engine-native counterpart to capture's flush observer: read
              // inside the transaction (before its outer COMMIT), on the SAME
              // committing session `txOperation` is, so `recordedTime.revisionNow`
              // answers with the PENDING revision this transaction's writes will
              // land at once it commits, not the last one already committed
              // before it opened. Exactly once — never once per graph, since an
              // engine-native store answers for exactly one. Only when the
              // mutation witness actually saw a write — `TransactionReceipt.recorded`
              // is undefined for a read-only or no-op engine-native transaction.
              // TypeGraph-owned capture can instead stamp an explicitly requested
              // revision without an entity mutation, so a plain `store.transaction()`
              // or an empty-body `transactionWithReceipt()` neither takes the
              // extra round trip nor stamps an instant nothing earned.
              if (mutationWitness?.mutated === true) {
                recordedByGraph = await this.#engineRecordedFlushInstants(
                  txOperation.backend,
                );
              }
              // Reconcile on the pinned session before COMMIT: if a native
              // savepoint on `tx.sql` rolled back `tx.clear()`, the committed
              // schema row survived and Store schema metadata must not be reset.
              await reconcileTransactionClearState(
                clearState,
                txOperation.backend,
                this.graphId,
                this.#schemaMetadata.schemaVersion,
              );
            });
            return output;
          } finally {
            releaseSavepointState(session.native, receiptRecorder.checkpoint);
            releaseSavepointState(session.native, clearState.checkpoint);
            mutationWitness?.release(session);
          }
        };
        const result =
          this.#captureEnabled ?
            await openRootTransaction(
              this.#backend,
              (session) => {
                const txOperation = enterOperation(session);
                return run(
                  {
                    session,
                    txOperation,
                    mutationWitness: undefined,
                    writeTarget: txOperation.backend,
                  },
                  undefined,
                );
              },
              transactionOptions,
            )
          : this.#adapterBackend === undefined ?
            await this.#backend.transaction(
              async (txBackend: StoreTransactionBackend) =>
                run(await openAttemptSession(txBackend), undefined),
              transactionOptions,
            )
          : await this.#adapterBackend.transactionWithNative(
              async (txBackend: StoreTransactionBackend, nativeTransaction) =>
                run(await openAttemptSession(txBackend), nativeTransaction),
              deferNativeHandle(transactionOptions),
            );
        // The COMMIT above already succeeded: flushing `onOperationEnd` is
        // done by the caller of `runRetriedUnit`, not here, so a hook that
        // throws can never be mistaken for a conflict on an attempt that
        // already durably committed. See `TransactionRunResult.pending`.
        return {
          result,
          recordedByGraph,
          recorder: receiptRequested ? receiptRecorder : undefined,
          cleared: clearState.cleared,
          pending,
        };
      } catch (error) {
        // `frame.willRetry`/`frame.reportedFailure` are the same decision
        // `runRetriedUnit` itself will apply to this very error — never a
        // second, independently computed verdict — so the object reported to
        // `onError` here is always the one the eventual caller also sees.
        if (!frame.willRetry(error)) {
          const failure = asError(frame.reportedFailure(error));
          for (const outcome of pending) {
            this.#reportError(outcome.ctx, failure);
          }
        }
        throw error;
      } finally {
        releaseReadOnly?.();
      }
    };

    const runResult = await runRetriedUnit(
      { operation, attempts, target: this.#backend },
      runAttempt,
    );
    if (runResult.cleared) {
      this.#resetAfterClear();
    }
    for (const outcome of runResult.pending) {
      if (outcome.type === "bulkOperation") {
        this.#hooks.onBulkOperationEnd?.(outcome.ctx, {
          affectedCount: outcome.affectedCount,
          durationMs: outcome.durationMs,
        });
      } else {
        this.#hooks.onOperationEnd?.(outcome.ctx, {
          durationMs: outcome.durationMs,
          outcome: outcome.outcome,
        });
      }
    }
    return runResult;
  }

  /**
   * Adopts a caller-owned, already-open Drizzle transaction so the graph
   * store and the caller's relational writes commit or roll back as one
   * Postgres/SQLite transaction (#134).
   *
   * Use this when the **relational layer owns the transaction**: the
   * caller has opened a transaction and needs TypeGraph writes enlisted
   * on the *same* connection. Unlike {@link transaction}, this opens no
   * transaction — the caller's transaction is the single commit/rollback
   * boundary.
   *
   * Do not call a managed write on this root Store from inside the caller's
   * `db.transaction(...)` callback. On a single-connection PostgreSQL handle,
   * a root-store write opens its own `BEGIN` / `COMMIT`; PostgreSQL accepts the
   * nested `BEGIN` with a warning, then that `COMMIT` closes the caller's
   * transaction. Build this adopted context from the callback's `externalTx`
   * and use its collections for every graph write instead. History-enabled
   * stores use {@link withRecordedTransaction}, which adopts the same handle
   * and flushes capture before the caller commits.
   *
   * On node-postgres and postgres-js the adapter must witness the outer
   * transaction. Use `backend.transactionWithNative`, or open a plain
   * Store transaction and use its `tx.sql` for application rows.
   * A live libSQL handle may come from `db.transaction(async …)`.
   * **Synchronous `better-sqlite3`** cannot — its driver rejects an
   * `async` transaction callback (`Transaction function cannot return a
   * promise`) and the async continuation would run outside the
   * rolled-back transaction — so the caller opens the transaction with
   * explicit `BEGIN`/`COMMIT`/`ROLLBACK` on the single connection
   * instead. See the "Cross-Store Transactions" recipe for both shapes.
   *
   * The returned context reuses this store's already-resolved
   * schema/registry: it runs **no** schema bootstrap, `evolve`, or
   * migration, and emits **no DDL** inside the caller's transaction.
   * Fulltext operations assert the durable materialization marker (a
   * cached SELECT) and throw {@link StoreNotInitializedError} on a
   * missing/stale/failed marker rather than migrating mid-transaction —
   * so boot the parent store via `createAdapterStoreWithSchema` once at
   * startup.
   *
   * @example
   * ```typescript
   * // Use the adapter backend that opened the transaction.
   * await backend.transactionWithNative(async (_target, sqlTx) => {
   *   const connector = await createConnectorRow(sqlTx, input); // Drizzle
   *   const txStore = store.withTransaction(sqlTx);
   *   await txStore.nodes.ArtifactSource.create({              // TypeGraph
   *     connectorId: connector.id,
   *   });
   * }); // one COMMIT / ROLLBACK across both layers
   * ```
   *
   * **The caller owns the connection — don't overlap writes on it.** The graph
   * store and your Drizzle writes share the one connection the caller's
   * transaction pinned. TypeGraph serializes the statements *its* collections
   * issue, but your raw Drizzle statements (and any graph write run alongside
   * them) are yours to sequence: a `Promise.all` mixing the two races two
   * queries on that connection — the overlap Postgres removes in `pg@9`. Await
   * each write before starting the next.
   *
   * On a schema-managed store the returned context's `tx.clear()` is refused
   * with `ConfigurationError` (`ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED`) before
   * it issues any statement. Clearing deletes the graph's schema version, and
   * this store cannot observe your commit, so it could not follow the clear.
   * Clear and repopulate inside {@link transaction} instead, writing
   * relational rows through `tx.sql`. An unversioned store's adopted context
   * clears normally.
   *
   * Not available when the store was created with `{ history: true }`: a
   * caller-owned transaction context would let writes happen after capture has
   * lost its flush point. {@link AdapterHistoryStore} omits this method, while
   * the runtime guard still throws `ConfigurationError` if the public contract
   * is bypassed
   * (`RECORDED_CAPTURE_REQUIRES_CALLBACK_TRANSACTION`) if the check is
   * suppressed. Use {@link AdapterStore.withRecordedTransaction} on a history-enabled
   * store, which adopts the same external transaction but flushes recorded-time
   * capture before the caller commits.
   *
   * @throws {ConfigurationError} when the store has history capture enabled
   *   (use {@link AdapterStore.withRecordedTransaction} instead), or when the backend
   *   cannot adopt an external transaction — either it is not a Drizzle
   *   Postgres/SQLite backend, or `backend.capabilities.execution.interactiveTransactions` is `false`
   *   (`drizzle-orm/neon-http`, Cloudflare D1, SQLite
   *   `transactionMode: "none"`). A non-atomic fallback is deliberately
   *   not offered here: the caller's relational write *would* still
   *   commit, defeating the purpose of cross-store atomicity.
   * @throws {StoreNotInitializedError} at point of use, when a fulltext
   *   operation on the returned context observes a missing/stale/failed
   *   durable materialization marker (parent store not booted via
   *   `createAdapterStoreWithSchema`). Rolls back the caller's transaction
   *   without emitting any DDL.
   */
  withTransaction(
    externalTx: TNativeTransaction,
  ): AdapterTransactionContext<G, TNativeTransaction> {
    if (this.#captureEnabled) {
      throw recordedCaptureRequiresCallbackTransactionError();
    }
    const adopt = this.#adapterBackend?.adoptTransaction;
    if (adopt === undefined) {
      throw new ConfigurationError(
        "This backend cannot adopt an external transaction for cross-store " +
          "atomicity. adoptTransaction is provided only by the Drizzle " +
          "Postgres/SQLite backends with transaction support. Check " +
          "backend.capabilities.execution.interactiveTransactions, or run the relational and " +
          "graph writes as separate transactions with manual compensation.",
        { capability: "adoptTransaction" },
      );
    }
    // The caller already owns the boundary, so `externalTx` *is* the
    // bound handle — surface it as `tx.sql` for symmetry with the
    // graph-owned `transaction()` path.
    // The Store joins the caller's transaction here: its session opens here,
    // refused while another call holds a savepoint unit open on it.
    return this.#buildTransactionContext(
      admitAdoptedSession(
        openTransactionSession(adopt(externalTx), "adopted"),
        this.#baseBackend,
        externalTx,
      ),
      externalTx,
      undefined,
      undefined,
      undefined,
      1,
      false,
      false,
      undefined,
      false,
      false,
    );
  }

  /**
   * Adopts a caller-owned transaction while giving recorded-time capture a
   * flush point before the caller commits. Required when `history: true` is
   * enabled because returning a long-lived transaction context would let writes
   * happen after TypeGraph has lost the chance to close/open recorded rows.
   *
   * Capture flushes once, when `fn` resolves. The flush seals the capture
   * session, so a graph write made through the transaction context *after* `fn`
   * returns (e.g. retaining `tx` and writing once more before the caller's
   * COMMIT) throws rather than committing uncaptured — the post-flush write
   * cannot silently diverge history from live state. This sealing behavior is
   * unchanged by the receipt return.
   *
   * **When `fn` rejects, roll back the native transaction.** The rejection
   * reaches the caller, who owns the commit. If the caller catches it and
   * commits instead, the graph writes `fn` made before failing commit to the
   * live rows. Under TypeGraph-owned history capture the rejection also skips
   * the flush, so those writes are not captured: recorded-time reads such as
   * `asOfRecorded()` keep showing the state before them, and no recorded
   * revision is allocated for them (issue #930). A backend with engine-native
   * recorded time records committed writes itself, independently of that
   * flush, so there they are recorded. Either way only the native rollback
   * discards the partial writes of the failed callback.
   *
   * Operation hooks run as each write completes, not at the native commit:
   * `onOperationEnd` can report a write the native transaction then rolls
   * back, so treat it as provisional until that commit succeeds.
   *
   * On a schema-managed store `tx.clear()` is refused with
   * `ConfigurationError` (`ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED`) before it
   * issues any statement: clearing deletes the graph's schema version, and
   * this store cannot observe your commit, so it could not follow the clear.
   * Clear and repopulate inside {@link transaction} instead. An unversioned
   * store's adopted context clears normally.
   *
   * Returns a {@link TransactionOutcome} — the adopted path is the only way to
   * get exactly-once cursors and graph writes atomically on a history store, so
   * it surfaces the same receipt `transactionWithReceipt` does: `receipt.writes`
   * for drop detection (a non-delete change that wrote nothing) and
   * `receipt.recorded` as the per-transaction replay anchor. Destructure
   * `{ result, receipt }`:
   *
   * ```typescript
   * const { result, receipt } = await store.withRecordedTransaction(
   *   externalTx,
   *   async (tx) => tx.nodes.Document.update(documentId, props),
   * );
   * ```
   *
   * `receipt.recorded` is the recorded commit instant this transaction allocated
   * for the store's graph at the flush point (when `fn` resolved), and is
   * `undefined` when nothing was captured or requested — a read-only `fn`, or a
   * non-history store (where the receipt still counts write intents but there is
   * no recorded time). To attribute writes when `fn` invokes user code that also
   * bookkeeps, use `tx.measure((scoped) => ...)` and have that code write
   * through the `scoped` context (see {@link MeasurableTransactionContext}).
   *
   * Write your own relational tables through the **external transaction handle
   * you passed in** (`externalTx`) — it *is* the pinned connection. `tx.sql` is
   * unavailable here (it is a fail-loud guard under history capture, since raw
   * SQL bypasses recorded-time capture, and `AdapterHistoryTransactionContext` types it
   * `sql?: never`). Writing through `externalTx` is the sanctioned way to get
   * cross-store atomicity on a history-enabled store:
   *
   * ```typescript
   * // Use the adapter backend that opened the transaction.
   * await backend.transactionWithNative(async (_target, pgTx) => {
   *   const { receipt } = await store.withRecordedTransaction(pgTx, async (tx) => {
   *     await tx.nodes.Document.update(documentId, props); // graph write
   *   });
   *   await pgTx.insert(streamCursors).values(cursorRow);  // your own table
   * }); // one COMMIT / ROLLBACK across both layers
   * ```
   *
   * The graph writes and your `externalTx` statements share the caller's one
   * pinned connection. TypeGraph serializes the statements its collections
   * issue; sequence your own raw statements (and don't `Promise.all` them with
   * graph writes) so two queries never race on that connection.
   */
  withRecordedTransaction<T>(
    this: AdapterHistoryStore<G, TNativeTransaction>,
    externalTx: TNativeTransaction,
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
  ): Promise<TransactionOutcome<T>>;

  withRecordedTransaction<T>(
    externalTx: TNativeTransaction,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
  ): Promise<TransactionOutcome<T>>;

  async withRecordedTransaction<T>(
    externalTx: TNativeTransaction,
    fn:
      | ((
          tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>)
      | ((
          tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
  ): Promise<TransactionOutcome<T>> {
    const adopt = this.#adapterBackend?.adoptTransaction;
    if (adopt === undefined) {
      throw new ConfigurationError(
        "This backend cannot adopt an external transaction for recorded-time capture.",
        { capability: "adoptTransaction" },
        {
          suggestion:
            "Use a Drizzle PostgreSQL/SQLite backend that can adopt this transaction, use store.transaction(...) on a backend with transaction support, or call ordinary Store writes when non-atomic work is intentional.",
        },
      );
    }
    return withAdoptedTransactionScope(this.#baseBackend, externalTx, () =>
      this.#runAdoptedRecordedTransaction(adopt(externalTx), externalTx, fn),
    );
  }

  /**
   * The transaction runtime's write fences for a caller that reads and then
   * decides under them — provenance's retraction transitions, its commit-time
   * assert and a writable `holding(tx)`: on an adopted SQLite transaction the
   * writer slot first (a snapshot another connection overtook is refused with
   * a `TransactionConflictError` naming `operation`), then the managed write
   * frame's schema-version fence and per-graph write lock, then
   * `refuseWriterBetweenSnapshotAndGraphLock`: a write fence that serializes
   * writers passes on its declaration alone, and a keyed one must show, from
   * the lock acquisition's own evidence, that every read after it observes
   * every earlier holder. A keyed session at a snapshot or unknown isolation
   * is refused there, naming `operation`, before the caller's first read and
   * with the transaction still usable.
   *
   * `entry` is the one operation of the context's session the fences are
   * taken under: the lock statement and the judgment of its evidence go
   * through the same handle.
   */
  async #acquireFreshSnapshotWriteFences(
    nodeOperationContext: NodeOperationContext<G>,
    entry: Operation,
    operation: string,
  ): Promise<void> {
    const lock = await acquireManagedWriteFences(
      nodeOperationContext,
      entry,
      supportReadWriterSlotRefusals(operation, this.graphId),
    );
    refuseWriterBetweenSnapshotAndGraphLock(
      entry,
      this.graphId,
      lock,
      (isolation) =>
        freshSnapshotUnprovableError(
          operation,
          this.graphId,
          isolation,
          "serialized-or-evidence",
        ),
    );
  }

  async #runAdoptedRecordedTransaction<T>(
    transaction: StoreTransactionBackend,
    externalTx: TNativeTransaction,
    fn:
      | ((
          tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>)
      | ((
          tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
    originalStore?: StoreImplementation<G, TNativeTransaction>,
    admission?: Operation,
  ): Promise<TransactionOutcome<T>> {
    // The Store joins the caller's transaction here, so its session opens
    // here, once. The statements this method issues itself (the isolation
    // check and schema lock before capture, the flush or engine instant
    // read after the callback) go through one
    // operation of it; the surface every later operation hands out is the
    // capture, witness and execution-lifetime decoration built over the
    // transaction the session holds. The recorded graph lock is taken
    // through the same operation, into the capture surface's graph-lock memo.
    // The capture scope's release, once the binder has built it: a binder
    // that fails after that withdraws its checkpoint here.
    let releaseCapture: (() => void) | undefined;
    let releaseGraphCapture: (() => void) | undefined;
    const {
      session,
      binding: {
        txOperation,
        txBackend,
        scope,
        mutationWitness,
        executionScope,
      },
    } = await openBoundTransactionSession(
      transaction,
      "adopted",
      async (opened, held) => {
        // An adoption is admitted once, before its first statement. Called
        // directly, this is that admission: refused before the isolation
        // check, the first statement, while another call holds a savepoint
        // unit open on the native transaction. Called by an evolution, which
        // has sent statements already, `admission` is the call its own
        // admission counted: it is handed over to the binder's call here and
        // released only once that call is counted, so at no moment between
        // the evolution's first statement and the end of this binder is no
        // call of the adoption running, and no unit can have opened since.
        // The binder's statements are the adoption's own call, and so is
        // everything up to the callback (the context is built under it): it
        // runs until the callback starts, so no unit opens beside them and none
        // is open when the context's admission reads the transaction.
        const txOperation = enterCall(
          enterOperation(
            admission === undefined ?
              admitAdoptedSession(opened, this.#baseBackend, externalTx)
            : opened,
          ),
        );
        if (admission !== undefined) exitCall(admission);
        try {
          const txBackend = txOperation.backend;
          if (this.#captureEnabled) {
            refuseNativeReadOnlyWrite(
              opened,
              "store.withRecordedTransaction()",
            );
            // An evolved adoption already held the capture before its preflight.
            if (admission === undefined) {
              releaseGraphCapture = this.#holdRecordedGraphCapture(opened);
            }
            await assertRecordedCaptureTransactionIsolation(txBackend);
            await lockSchemaVersionForStoreWrite(
              {
                graphId: this.graphId,
                schemaVersion: this.#schemaMetadata.schemaVersion,
              },
              txOperation,
            );
          }
          // A uniform `flush → RecordedFlushInstants` shape on both branches
          // keeps the outcome-building path identical; the non-history branch has
          // no recorded rows to close, so it flushes to an empty instant map.
          // The capture surface decorates the session's holding; its flush is
          // bound here to this operation.
          const scope =
            this.#captureEnabled ?
              createRecordedTransactionScope(
                txOperation,
                held,
                this.#batchPointRead,
                this.#sqlSchema(),
                false,
                this.#captureInstall,
              )
            : undefined;
          if (scope !== undefined) {
            installSessionCaptureOverrides(opened, scope.captureOverrides);
          }
          releaseCapture = scope?.release;
          if (this.#captureEnabled) {
            // Through this operation, into the capture scope's lock memo, so
            // the surface's writes find the graph lock already held.
            markNativeTransactionLowerOrderLock(opened.native, this.graphId);
            await lockRecordedGraphWrite(
              txBackend,
              this.graphId,
              recordedGraphLockMemoOf(txOperation),
            );
          }
          // See the matching comment at the other engine-native receipt site
          // (`runAttempt` above): the witness observes real per-member mutations
          // on the adopted session, not write intents, so a delete of a missing
          // row or a coalesced no-op upsert through this context leaves
          // `receipt.recorded` undefined.
          const mutationWitness =
            this.#engineNativeHistory ? createMutationWitness() : undefined;
          mutationWitness?.install(opened);
          if (mutationWitness !== undefined) {
            // Same registration as the other engine-native receipt site: identity
            // assertions bypass the witness table entirely, so its sink
            // needs its own binding to see one.
            registerRecordedIdentityMutationWitness(
              opened,
              mutationWitness.sink,
            );
          }
          const executionScope =
            originalStore === undefined ? undefined : (
              scopeBackendExecution(sessionBackendForNarrowing(opened), opened)
            );
          if (executionScope !== undefined) {
            // Inside this `try`: a refused narrowing settles this binder's call
            // and releases its capture, so the adoption rejects.
            narrowSessionSurface(opened, executionScope.backend);
          }
          return {
            txOperation,
            txBackend,
            scope,
            mutationWitness,
            executionScope,
          };
        } catch (error) {
          settleCall(txOperation, callFailed(error));
          releaseCapture?.();
          releaseGraphCapture?.();
          throw error;
        }
      },
    );
    // Until the callback starts, `txOperation` is counted; released on every
    // path out of this method, however it settles, with what this adoption
    // registered on the native transaction's savepoint state (its receipt's
    // and its mutation witness's checkpoints): that state can outlive the
    // adoption (the state of a connection-level handle,
    // `native-transaction-state.ts`), so nothing of an ended adoption stays
    // on it.
    const receiptRecorder = createTransactionReceiptRecorder();
    const releaseNativeEnd = holdNativeTransactionEnd(session.native);
    try {
      const invoke = fn as (
        tx: AdapterTransactionContext<G, TNativeTransaction>,
      ) => Promise<T>;
      const context = this.#buildTransactionContext(
        session,
        externalTx,
        undefined,
        receiptRecorder,
        undefined,
        1,
        false,
        true,
        undefined,
        false,
        originalStore !== undefined,
      );
      if (originalStore !== undefined) {
        bindEvolvedTransactionStore(context, originalStore, this);
      }
      const finish = async (): Promise<TransactionOutcome<T>> => {
        const result = await runInTransactionContext(
          context,
          async (activeContext) => {
            // The adoption's own call ends as its callback starts: each call
            // the callback makes is a call of its own.
            exitCall(txOperation);
            try {
              return await settleStoreTransactionCallback(
                session,
                () => invoke(activeContext),
                {
                  refusal:
                    this.#captureEnabled ?
                      () =>
                        recordedCaptureSealedError({ graphId: this.graphId })
                    : undefined,
                },
              );
            } catch (error) {
              // An adopted callback may have changed data or schema on the
              // native transaction. Reject it intact and leave rollback to
              // the owner. The successful-callback flush has its own failure
              // handling below.
              doomNativeTransaction(session.native, error);
              throw error;
            } finally {
              executionScope?.seal();
              // History adoption retains the capture scope's sealed diagnostic.
              if (!this.#captureEnabled) {
                receiptRecorder.seal();
              }
            }
          },
        );
        // Flush allocates the recorded commit instant for this transaction's graph
        // under TypeGraph-owned capture; under engine-native it is
        // `recordedTime.revisionNow` read on this SAME adopted session, still
        // inside the caller's transaction — so it answers with the PENDING
        // revision this transaction's writes will land at once it commits, not
        // the last one already committed before it opened. The engine-native
        // counterpart to `flush()`, called once for this store's one graph, and
        // only when the mutation witness actually saw a write (TypeGraph-owned
        // capture may also answer an explicit revision request without a touched
        // entity. Either way
        // `transactionOutcome` reads this store's instant out of the returned map
        // (undefined when nothing was captured or requested) into `receipt.recorded`.
        //
        // The flush is this adoption's own call on the native transaction:
        // refused before its first statement while another call holds a
        // savepoint unit open (its statements would be lost to that unit's
        // rollback after the receipt reported them), and running until it has
        // settled, so no unit opens beside it. The caller owns this
        // transaction, so TypeGraph cannot roll it back: once a unit whose
        // savepoint could not be rolled back doomed it, the flush's admission
        // refuses it with `TransactionDoomedError`, so the adoption issues no
        // flush or instant read on it and rejects, even when the callback
        // caught that failure and returned. The caller must roll back.
        //
        // A refused flush leaves the callback's captured writes live with
        // nothing recording them: the scope dooms the transaction for them
        // (`abandon`), as it does when the flush itself fails.
        let flushCall: Operation;
        try {
          flushCall = resumeAdoptionForFlush(txOperation);
        } catch (error) {
          scope?.abandon(error);
          throw error;
        }
        const recordedByGraph: RecordedFlushInstants = await runSettledCall(
          flushCall,
          () =>
            mutationWitness?.mutated === true ?
              this.#engineRecordedFlushInstants(txBackend)
            : (scope?.flush() ??
              Promise.resolve(EMPTY_RECORDED_FLUSH_INSTANTS)),
        );
        return transactionOutcome(
          result,
          receiptRecorder,
          recordedByGraph,
          this.graphId,
        );
      };
      // The schema fence above was acquired before the caller callback. That
      // makes reuse safe for this history-capture scope: a callback-created
      // savepoint is necessarily later than the lock, so rolling back to it
      // cannot release the lock. The lease is this adoption's session's, so
      // every operation of it reads it: the capture, witness and
      // execution-lifetime surface collection writes receive, and the raw
      // transaction this method's own operation holds. A savepoint created
      // before entering this method through the raw external handle is outside
      // the recorded-capture callback contract and is not covered by this
      // lease. Adapter/native and non-history adopted paths retain their
      // per-write fence behavior.
      return await (this.#captureEnabled ?
        withPreAcquiredTransactionSchemaFenceLease(
          {
            graphId: this.graphId,
            schemaVersion: this.#schemaMetadata.schemaVersion,
          },
          session,
          finish,
        )
      : finish());
    } finally {
      exitCall(txOperation);
      scope?.release();
      releaseSavepointState(session.native, receiptRecorder.checkpoint);
      mutationWitness?.release(session);
      releaseGraphCapture?.();
      releaseNativeEnd();
    }
  }

  #holdRecordedGraphCapture(
    session: TransactionSession,
  ): (() => void) | undefined {
    if (!this.#captureEnabled) return undefined;
    return holdRecordedGraphCapture(session.native, this.graphId);
  }

  /**
   * Decorates a receipt-enabled transaction `context` with `measure`.
   *
   * Attribution is structural: a scope is one more RECORDER, and the scoped
   * context's write surface is rebuilt against the whole recorder CHAIN (every
   * recorder already covering `context`, plus the scope's), then uses the
   * write gate for the resulting surface. A write through the scoped context
   * counts in that scope and in every enclosing receipt, while a write through the
   * outer `context` never reaches the scope recorder. Overlapping and
   * concurrent measures are safe by construction — each holds its own
   * recorder, and no dynamic "currently measuring" state exists to leak
   * between them — and scopes nest: the scoped context is itself decorated, so
   * `scoped.measure(...)` extends the chain by one. The scoped context's
   * dynamic collection lookups resolve against the scope's own map too, so
   * dynamic-kind writes are attributed like `scoped.nodes.<Kind>`. The scope
   * receipt's `recorded` is always undefined — the recorded instant is a
   * whole-transaction flush concern.
   *
   * Rebuilding the surface rather than wrapping the outer collections a second
   * time is what carries the chain to facts a collection wrapper cannot see
   * from outside: a node delete's composition `cascadedParts` exist only
   * inside the operation, and reach their receipts through the OPERATION
   * CONTEXT the collection's operations were bound to
   * (`NodeOperationContext.recordCascadedParts`). Wrapping alone would count a
   * measured delete in the scope's write counters while leaving the parts it
   * cascaded out of that scope's receipt. `TRANSACTION_RUNTIME`'s internal
   * delete port is rebound to the scope's context for the same reason — it
   * reaches `executeNodeDelete` directly, so inheriting the outer port would
   * reopen exactly that hole for the one caller that uses it.
   */
  #attachMeasure(
    session: TransactionSession,
    context: AdapterTransactionContext<G, TNativeTransaction>,
    buildSurface: (
      recorders: readonly TransactionReceiptRecorder[],
    ) => TransactionWriteSurface<G>,
    recorders: readonly TransactionReceiptRecorder[],
  ): MeasurableAdapterTransactionContext<G, TNativeTransaction> {
    const measure: ScopedMeasure<
      MeasurableAdapterTransactionContext<G, TNativeTransaction>
    > = async (fn) => {
      assertTransactionSessionAdmitting(session);
      const scopeRecorder = createTransactionReceiptRecorder();
      const chain = [...recorders, scopeRecorder];
      const surface = buildSurface(chain);
      const {
        nodes: scopedNodes,
        edges: scopedEdges,
        identity,
      } = wrapTransactionWriteSurface(surface);
      // The internal delete and revive ports travel with the surface too.
      // They run `executeNodeDelete` / `executeNodeRevive` against a node
      // operation context directly and never touch `surface.nodes`, so the
      // collection wrappers just above cannot count them; each port counts
      // its own node write in its surface's recorders instead
      // (`recordPortNodeWrite`). A scope that inherited the OUTER context's
      // ports would run them against the OUTER surface, counting the write
      // and attributing a delete's `cascadedParts` to the outer chain's
      // recorders only, and leaving THIS scope's own (freshly created)
      // receipt without either. Taken from the scope's own surface, so the
      // write and its `cascadedParts` reach this scope's receipt and every
      // enclosing one — the same attribution-follows-the-context reasoning
      // as the collections above, for writes those collections cannot see.
      const scopedContext = overlayPropertyDescriptors(context, {
        nodes: scopedNodes,
        edges: scopedEdges,
        writeNodeUpsertBatch: surface.writeNodeUpsertBatch,
        ...(identity === undefined ? {} : { identity }),
        ...this.#edgeCollectionAccess(scopedEdges),
        ...this.#nodeCollectionAccess(scopedNodes),
        // The enclosing context's clear counts it in every enclosing receipt.
        clear: async (
          options?: Parameters<TransactionContext<G>["clear"]>[0],
        ): Promise<void> => {
          await context.clear(options);
          scopeRecorder.recordClear();
        },
        [TRANSACTION_RUNTIME]: transactionRuntimeHandle(surface.runtime),
      });
      // Non-enumerable, matching the outer context's own definition, so the
      // symbol port never leaks into a caller's spread of `tx`.
      Object.defineProperty(scopedContext, TRANSACTION_RUNTIME, {
        configurable: false,
        enumerable: false,
        writable: false,
      });
      bindScopedTransactionRuntime(scopedContext, context);
      const scoped = this.#attachMeasure(
        session,
        scopedContext,
        buildSurface,
        chain,
      );
      const unregister = registerSavepointState(
        session.native,
        scopeRecorder.checkpoint,
      );
      try {
        const result = await fn(scoped);
        return { result, receipt: scopeRecorder.snapshot() };
      } finally {
        unregister();
      }
    };
    return overlayPropertyDescriptors(context, { measure });
  }

  /** What `tx.assertUnchangedSince()` needs to know about this store. */
  #readSetFenceContext(
    readOnly: boolean,
    resolveSchemaVersion?: (
      target: OperationBackend,
    ) => Promise<number | undefined>,
  ): ReadSetFenceContext<G> {
    return {
      graph: this.#graph,
      lineageStore: this,
      writers: {
        historyEnabled: this.#captureEnabled,
        revisionTrackingEnabled: this.#revisionTrackingEnabled,
      },
      schemaVersion: this.#schemaMetadata.schemaVersion,
      ...(resolveSchemaVersion === undefined ? {} : { resolveSchemaVersion }),
      readOnly,
    };
  }

  /** Builds graph reads that execute through one already-open transaction. */
  #createTransactionReadSurface(
    txBackend: OperationBackend,
    session: TransactionSession,
    attempt: number,
  ): TransactionReadMethods<G> {
    return {
      query: () =>
        this.#createQueryForBackend(
          txBackend,
          undefined,
          attempt,
          undefined,
          session,
        ),
      // Each read below is one public call: it enters one operation of the
      // session when it executes, after its refusals.
      describe: () => describeStore(this.#analysisContext(txBackend, session)),
      validateStore: (options) =>
        validateStoreImpl(this.#analysisContext(txBackend, session), options),
      batchOnce: (build, options) =>
        this.#batchOnceForBackend(txBackend, attempt, build, options, session),
      neighbors: (source, options) => {
        this.#assertNeighborKinds(source, options.edges);
        return readNeighbors(
          this.#neighborContext(txBackend, attempt, session),
          source,
          options,
        );
      },
      countNeighbors: (source, options) => {
        this.#assertNeighborKinds(source, options.edges);
        return countNeighborsImpl(
          this.#neighborContext(txBackend, attempt, session),
          source,
          options,
        );
      },
      subgraph: (root, options) =>
        this.#executeSessionSubgraph(
          root,
          options,
          txBackend,
          attempt,
          session,
        ),
    };
  }

  /**
   * `tx.writeNodeUpsertBatch` as a call of `session` (a child of `parent`,
   * when the surface offering it composes writes inside that call): one
   * operation, counted as running on the session until the envelope
   * settles, its rows recorded into every receipt of `receiptRecorders`
   * (the offering surface's chain) before then.
   */
  async #writeNodeUpsertBatchCall<
    const Entries extends readonly HeterogeneousNodeUpsertInput<G>[],
  >(
    session: TransactionSession,
    entries: Entries,
    receiptRecorders: readonly TransactionReceiptRecorder[],
    parent: Operation | undefined,
    reconcileSchemaVersion?: (
      target: Pick<StatementBackend, "getActiveSchema">,
    ) => Promise<number | undefined>,
  ): Promise<HeterogeneousNodeUpsertResult<G, Entries>> {
    const call = enterCall(enterOperation(session, parent));
    let outcome = CALL_SUCCEEDED;
    try {
      const schemaVersion =
        reconcileSchemaVersion === undefined ?
          this.#schemaMetadata.schemaVersion
        : await reconcileSchemaVersion(call.backend);
      return await this.#writeNodeUpsertBatch(
        call,
        entries,
        receiptRecorders,
        schemaVersion,
      );
    } catch (error) {
      outcome = callFailed(error);
      throw error;
    } finally {
      markNativeTransactionLowerOrderLock(session.native, this.graphId);
      settleCall(call, outcome);
    }
  }

  /** One CTE-backed upsert envelope for plain history-store node kinds. */
  async #writeNodeUpsertBatch<
    const Entries extends readonly HeterogeneousNodeUpsertInput<G>[],
  >(
    operation: Operation,
    entries: Entries,
    receiptRecorders: readonly TransactionReceiptRecorder[],
    schemaVersion: number | undefined = this.#schemaMetadata.schemaVersion,
  ): Promise<HeterogeneousNodeUpsertResult<G, Entries>> {
    const txBackend = operation.backend;
    if (entries.length === 0)
      return [] as HeterogeneousNodeUpsertResult<G, Entries>;
    if (!this.#captureEnabled) {
      throw new UnsupportedBackendCapabilityError(
        "tx.writeNodeUpsertBatch()",
        "recorded heterogeneous node upserts",
        { history: this.#captureEnabled },
      );
    }
    if (this.#coalescesUnchangedUpserts()) {
      throw new ConfigurationError(
        "writeNodeUpsertBatch does not support coalesceUnchangedUpserts.",
        { code: "HETEROGENEOUS_NODE_BATCH_UNSUPPORTED_COALESCING" },
      );
    }
    if (this.#graph.identity !== undefined) {
      throw new ConfigurationError(
        "writeNodeUpsertBatch does not support graphs with operational identity.",
        { code: "HETEROGENEOUS_NODE_BATCH_UNSUPPORTED_IDENTITY" },
      );
    }
    if (schemaVersion === undefined) {
      throw new ConfigurationError(
        "writeNodeUpsertBatch requires an initialized schema-fenced Store.",
        { code: "HETEROGENEOUS_NODE_BATCH_SCHEMA_UNAVAILABLE" },
      );
    }
    const seen = new Set<string>();
    const validated = entries.map((entry) => {
      if (
        "validFrom" in entry ||
        "validTo" in entry ||
        "clearValidTo" in entry ||
        "onImmutableLowerBound" in entry
      ) {
        throw new ConfigurationError(
          "writeNodeUpsertBatch does not support temporal write options.",
          { code: "HETEROGENEOUS_NODE_BATCH_UNSUPPORTED_TEMPORAL_OPTIONS" },
        );
      }
      const registration = requireNodeRegistration(this.#graph, entry.kind);
      if (
        (registration.unique?.length ?? 0) > 0 ||
        this.#registry.getDisjointKinds(entry.kind).length > 0 ||
        nodeKindOwesCompositionEdge(this.#registry, entry.kind) ||
        schemaHasEmbeddingFields(registration.type.schema) ||
        getSearchableFields(registration.type.schema).length > 0
      ) {
        throw new ConfigurationError(
          "writeNodeUpsertBatch only supports plain node kinds without identity claims, required composition, or projections.",
          {
            code: "HETEROGENEOUS_NODE_BATCH_UNSUPPORTED_KIND",
            kind: entry.kind,
          },
        );
      }
      const key = `${entry.kind}\u0000${entry.id}`;
      if (seen.has(key)) {
        throw new ValidationError(
          `writeNodeUpsertBatch received duplicate node id "${entry.id}" for kind "${entry.kind}".`,
          { entityType: "node", kind: entry.kind, id: entry.id, issues: [] },
        );
      }
      seen.add(key);
      const props = validateStoredNodeProps(
        registration.type.schema,
        entry.props,
        {
          kind: entry.kind,
          id: entry.id,
          operation: "create",
        },
      );
      return {
        kind: entry.kind,
        id: entry.id,
        props,
        updateProps: callerSuppliedParsedNodeProps(entry.props, props),
      };
    });
    if (
      !heterogeneousNodeUpsertBatchFitsBindBudget(
        validated.length,
        txBackend.capabilities.maxBindParameters,
      )
    ) {
      const maxBindParameters = txBackend.capabilities.maxBindParameters;
      const parameterCount = heterogeneousNodeUpsertBatchBindParameterCount(
        validated.length,
      );
      throw new ConfigurationError(
        `writeNodeUpsertBatch uses ${parameterCount} bound parameters, exceeding this backend's limit of ${maxBindParameters}.`,
        {
          capability: "maxBindParameters",
          maxBindParameters,
          parameterCount,
        },
        {
          suggestion:
            "Split the operation into smaller batches before retrying.",
        },
      );
    }
    if (!hasStatement(txBackend, "upsertHeterogeneousNodes")) {
      throw new UnsupportedBackendCapabilityError(
        "tx.writeNodeUpsertBatch()",
        "exact-session heterogeneous node upsert program",
        { dialect: txBackend.dialect },
      );
    }
    const rows = await withRecordedNodeMutationTarget(
      operation,
      this.graphId,
      (target) => {
        if (!hasStatement(target, "upsertHeterogeneousNodes")) {
          throw new UnsupportedBackendCapabilityError(
            "tx.writeNodeUpsertBatch()",
            "exact-session heterogeneous node upsert program",
            { dialect: operationFacts(target).dialect },
          );
        }
        return dispatch(target, "upsertHeterogeneousNodes", {
          entries: validated,
          schemaFence: {
            graphId: this.graphId,
            expectedVersion: schemaVersion,
          },
        });
      },
    );
    if (rows.length !== validated.length) {
      await diagnoseFusedSchemaFenceNoRow(
        { graphId: this.graphId, schemaVersion },
        txBackend,
      );
      throw new ConfigurationError(
        "writeNodeUpsertBatch did not observe its active schema fence.",
        { code: "HETEROGENEOUS_NODE_BATCH_STALE_SCHEMA" },
      );
    }
    for (const row of rows) {
      for (const recorder of receiptRecorders) recorder.recordNode(row.kind, 1);
    }
    return rows.map((row) =>
      rowToNode(row),
    ) as unknown as HeterogeneousNodeUpsertResult<G, Entries>;
  }

  /**
   * The raw SQL handle a transaction callback receives as `tx.sql`, or
   * `undefined` when it receives none: history capture and revision tracking
   * withhold the handle, and a backend without a native transaction has none
   * to give. THE one owner of that decision — the context builder exposes
   * exactly this handle, and the write session reuses fence evidence across
   * writes (the per-graph write fence and the schema-fence lease) only when
   * it is absent. A history store always withholds it, which is what lets its
   * capture overlay's graph-lock memo reuse the same evidence. It is the only
   * raw SQL a transaction context carries:
   * `tx.backend` is a projection with no statement execution
   * (`createTransactionReadBackend`), so no other handle can issue the
   * `ROLLBACK TO SAVEPOINT` that would release evidence a later write reuses.
   */
  #exposedTransactionSql(
    sql: TNativeTransaction | undefined,
  ): TNativeTransaction | undefined {
    return this.#captureEnabled || this.#revisionTrackingEnabled ?
        undefined
      : sql;
  }

  /**
   * Builds the transaction context bound to a transaction-scoped backend.
   * Collections, fluent queries, and set-oriented reads all use that same
   * backend. Shared verbatim by {@link transaction}
   * (TypeGraph opens the tx) and {@link withTransaction} (#134 — the
   * caller opened it) so both surfaces resolve collections, query
   * factories, and the reused graph/registry identically. When history capture
   * is disabled, `sql` is the raw Drizzle handle bound to the same transaction
   * (#140); when history capture is enabled it is replaced with a fail-loud
   * guard because raw graph writes would bypass recorded-time capture.
   *
   * `session` is the one the caller opened where it opened or joined the
   * native transaction (store-owned, adopted, recorded, evolved): the session
   * every public write and read this context offers enters its operation
   * from, `tx.measure` scopes and hooks re-entering through a captured `tx`
   * included.
   */
  #buildTransactionContext(
    session: TransactionSession,
    sql?: TNativeTransaction,
    bufferedHooks?: OperationHookRunner,
    receiptRecorder?: TransactionReceiptRecorder,
    bufferedBulkHooks?: BulkOperationHookRunner,
    // 1 outside a retried `store.transaction`; the retry owner's attempt
    // factory is the only caller that supplies anything else.
    attempt = 1,
    // The transaction was opened with `accessMode: "read_only"`.
    openedReadOnly = false,
    measurable = receiptRecorder !== undefined,
    // `undefined` for an adopted transaction, whose commit TypeGraph never
    // observes (see `TransactionClearState`).
    clearState?: TransactionClearState,
    ownsWriteLock = false,
    evolvedTransaction = false,
  ): AdapterTransactionContext<G, TNativeTransaction> {
    // The session's statement handle, as an operation of the session holds
    // it: what the context's surfaces compile against and what an admitted
    // call's statements go through. It admits nothing: every public member
    // the context offers enters its own call of `session` (an operation, or a
    // read call) when it runs. `txBackend` is that handle for the parts that
    // hold it for the life of the transaction (the transaction runtime port,
    // the identity facade's context, the read fences, the immediate hook
    // runners): refused once the native transaction is doomed, before they
    // issue any statement, as a call that enters an operation is.
    const readOnly = (): boolean =>
      openedReadOnly || nativeReadOnlyGraphId(session.native) !== undefined;
    const sessionHandle = enterOperation(session).backend;
    const txBackend = sessionHandle;
    const runHooks = bufferedHooks ?? this.#immediateHookRunner(session);
    const runBulkHooks =
      bufferedBulkHooks ?? this.#immediateBulkHookRunner(session);
    if (receiptRecorder !== undefined) {
      registerSavepointState(session.native, receiptRecorder.checkpoint);
    }
    // Reads the Store's active schema version until `tx.clear()` wipes the
    // committed schema rows inside this transaction; subsequent writes on this
    // same `tx` then run unversioned instead of failing against version 0,
    // while a rollback leaves `this.#schemaMetadata` untouched.
    const currentSchemaVersion = (): number | undefined =>
      clearState?.cleared === true ?
        undefined
      : this.#schemaMetadata.schemaVersion;
    const reconcileSchemaVersion = async (
      target: Pick<StatementBackend, "getActiveSchema">,
    ): Promise<number | undefined> => {
      const cleared =
        clearState !== undefined &&
        (await reconcileTransactionClearState(
          clearState,
          target,
          this.graphId,
          this.#schemaMetadata.schemaVersion,
        ));
      return cleared ? undefined : this.#schemaMetadata.schemaVersion;
    };
    const transactionWriteHook: TransactionWriteHook = {
      before: async (entry: OperationEntry): Promise<void> => {
        await reconcileSchemaVersion(operationEntryBackend(entry));
      },
      after: (entry: OperationEntry): void => {
        markNativeTransactionLowerOrderLock(
          operationEntrySession(entry)?.native,
          this.graphId,
        );
      },
    };
    // No statistics auto-refresh inside a caller-provided transaction:
    // ANALYZE from another connection cannot see the uncommitted rows,
    // so it would only reset the counter without fixing the estimates.
    // THE one builder of this transaction's write surface, parameterized by
    // the receipt chain the surface's writes belong to: the transaction itself
    // builds one with its own recorder (or none, untracked), and every
    // `tx.measure(...)` scope builds another with the scope's recorder added
    // (`#attachMeasure`). One builder is why a scoped write reaches the same
    // operations — and therefore the same composition cascade reporting — as
    // an unscoped one.
    //
    // `parent`, when given, is the operation of a call that composes writes
    // through this surface inside its own savepoint unit (an adopted merge
    // apply): every write the surface offers enters as that call's child.
    // THE refusal of the write fences in a read-only transaction, before any
    // statement: `acquireWriteFences` passes it first, and a caller that must
    // be refused before it enters a call of its own asks it directly.
    const refuseReadOnlyWriteFences = (
      refusal: Readonly<{ operation: string; suggestion: string }>,
    ): void => {
      if (readOnly()) {
        refuseReadOnlyTransactionWrite(
          refusal.operation,
          this.graphId,
          refusal.suggestion,
        );
      }
    };
    const buildSurface = (
      receiptRecorders: readonly TransactionReceiptRecorder[],
      parent?: Operation,
    ): TransactionWriteSurface<G> => {
      const nodeOperationContext = this.#createNodeOperationContext(
        runHooks,
        runBulkHooks,
        attempt,
        receiptRecorders,
        readOnly,
        currentSchemaVersion,
      );
      const nodeOperations: NodeOperations = {
        ...this.#buildNodeOperations(
          nodeOperationContext,
          transactionWriteHook,
        ),
        createQuery: () =>
          this.#createQueryForBackend(
            txBackend,
            undefined,
            attempt,
            undefined,
            session,
          ),
        maybeRefreshStatisticsAfterBulk: undefined,
      };
      const edgeOperations: EdgeOperations = {
        ...this.#buildEdgeOperations(
          this.#createEdgeOperationContext(
            runHooks,
            attempt,
            currentSchemaVersion,
          ),
          transactionWriteHook,
        ),
        createQuery: () =>
          this.#createQueryForBackend(
            txBackend,
            undefined,
            attempt,
            undefined,
            session,
          ),
        maybeRefreshStatisticsAfterBulk: undefined,
      };
      const assertWritable = (operation: string): void => {
        for (const recorder of receiptRecorders) {
          recorder.assertWritable(operation);
        }
        refuseNativeReadOnlyWrite(session, operation);
      };
      return {
        // The session travels with the runtime, so a privileged internal handed
        // this context (provenance, a working copy's durable operation) enters
        // its own statements' operation from it.
        runtime: {
          ...transactionRuntimeSession(session),
          backend: txBackend,
          deleteNodeWithPolicy: async (work, policy) => {
            assertWritable("tx.deleteNodeWithPolicy()");
            const call = enterCall(enterOperation(session, parent));
            await runSettledCall(call, async () => {
              await runBeforeWrite(transactionWriteHook, call, () =>
                executeNodeDelete(
                  nodeOperationContext,
                  work.kind,
                  work.id,
                  call,
                  { policy },
                ),
              );
              recordPortNodeWrite(receiptRecorders, work.kind);
            });
          },
          reviveNode: async (work) => {
            assertWritable("tx.reviveNode()");
            const call = enterCall(enterOperation(session, parent));
            await runSettledCall(call, async () => {
              await runBeforeWrite(transactionWriteHook, call, () =>
                executeNodeRevive(
                  nodeOperationContext,
                  work.kind,
                  work.id,
                  call,
                ),
              );
              recordPortNodeWrite(receiptRecorders, work.kind);
            });
          },
          refuseReadOnlyWriteFences,
          acquireWriteFences: async (refusal) => {
            refuseReadOnlyWriteFences(refusal);
            const call = enterCall(enterOperation(session, parent));
            await runSettledCall(call, () =>
              runBeforeWrite(transactionWriteHook, call, () =>
                this.#acquireFreshSnapshotWriteFences(
                  nodeOperationContext,
                  call,
                  refusal.operation,
                ),
              ),
            );
          },
          acquireReadFences: async (operation) => {
            const entered = enterOperation(session, parent);
            if (readOnly()) {
              if (recordedGraphWriteLockWrites(entered)) {
                refuseReadOnlyTransactionWrite(
                  operation,
                  this.graphId,
                  "The graph fence writes a row. Use a writable transaction or call holding() without a transaction.",
                );
              }
              // A call of its own: admitted on the session, as the writable
              // branch below is.
              const call = enterCall(entered);
              await runSettledCall(call, async () => {
                markNativeTransactionLowerOrderLock(
                  session.native,
                  this.graphId,
                );
                await lockRecordedGraphWrite(
                  operationEntryBackend(call),
                  this.graphId,
                  recordedGraphLockMemoOf(call),
                );
              });
              return;
            }
            const call = enterCall(entered);
            await runSettledCall(call, () =>
              runBeforeWrite(transactionWriteHook, call, () =>
                this.#acquireFreshSnapshotWriteFences(
                  nodeOperationContext,
                  call,
                  operation,
                ),
              ),
            );
          },
          assertWritable,
          ...transactionChildSurfaceCarrier((child) => {
            const surface = buildSurface(receiptRecorders, child);
            const wrapped = wrapTransactionWriteSurface(surface);
            return {
              nodes: wrapped.nodes,
              edges: wrapped.edges,
              getNodeCollection: this.#nodeCollectionAccess(wrapped.nodes)
                .getNodeCollection,
              deleteNodeWithPolicy: surface.runtime.deleteNodeWithPolicy,
              reviveNode: surface.runtime.reviveNode,
              acquireWriteFences: surface.runtime.acquireWriteFences,
              acquireReadFences: surface.runtime.acquireReadFences,
            };
          }),
        },
        nodes: createNodeCollectionsProxy(
          this.#graph,
          this.graphId,
          this.#registry,
          txBackend,
          session,
          this.#batchPointRead,
          nodeOperations,
          parent,
          receiptRecorders,
        ),
        edges: createEdgeCollectionsProxy(
          this.#graph,
          this.graphId,
          this.#registry,
          txBackend,
          session,
          this.#batchPointRead,
          this.#endpointSetRead,
          edgeOperations,
          parent,
          receiptRecorders,
        ),
        ...(this.#graph.identity === undefined ?
          {}
        : {
            identity: createIdentityFacade(
              this.#identityFacadeSource(
                session,
                txBackend,
                undefined,
                currentSchemaVersion,
                async (target) => {
                  await reconcileSchemaVersion(target);
                },
              ),
              identityWriteRecorder(receiptRecorders),
            ),
          }),
        // Built with the surface, so a measure scope's batch records into the
        // scope's own receipt chain rather than the transaction's alone.
        writeNodeUpsertBatch: async (entries) => {
          assertWritable("tx.writeNodeUpsertBatch()");
          return this.#writeNodeUpsertBatchCall(
            session,
            entries,
            receiptRecorders,
            parent,
            reconcileSchemaVersion,
          );
        },
      };
    };

    const outerRecorders =
      receiptRecorder === undefined ? [] : [receiptRecorder];
    const outerSurface = buildSurface(outerRecorders);
    const {
      nodes,
      edges,
      identity: receiptIdentity,
    } = wrapTransactionWriteSurface(outerSurface);

    // Honest capability discriminant for `tx.sql`. Capture/revision tracking
    // take precedence because they replace `tx.sql` with a fail-loud guard even
    // though the transaction itself is real; only a genuinely absent handle is
    // "unavailable" (this method runs on transactional backends — the
    // non-transactional fallback context is built in #runTransaction).
    const base = {
      nodes,
      edges,
      writeNodeUpsertBatch: outerSurface.writeNodeUpsertBatch,
      // The read surface admits each read as a call of `session`, which
      // refuses a doomed transaction there, so it is built over the session's
      // own handle: a read's operation then holds that same handle, and the
      // read reuses the decoration built for it once here.
      ...this.#createTransactionReadSurface(sessionHandle, session, attempt),
      // Runs on the context's own operation, so it checks the native
      // transaction itself: refused once it is doomed, before any statement.
      assertUnchangedSince: async (
        anchor: EngineRevision,
        scopes: readonly ReadSetScope<G>[],
      ) => {
        assertTransactionSessionAdmitting(session);
        assertTransactionSessionOpen(session);
        assertNativeTransactionLive(session.native);
        return assertReadSetUnchangedSince(
          this.#readSetFenceContext(readOnly(), reconcileSchemaVersion),
          session,
          anchor,
          scopes,
        );
      },
      clear: async (
        options: Readonly<{
          preserveContributionMaterializations?: boolean;
        }> = {},
      ): Promise<void> => {
        receiptRecorder?.assertWritable("tx.clear()");
        refuseNativeReadOnlyWrite(session, "tx.clear()");
        if (evolvedTransaction) {
          throw new ConfigurationError(
            "tx.clear() is not allowed inside withEvolvedTransaction() because clearing deletes the schema version that the evolved transaction receipt reports.",
            {
              code: "EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED",
              graphId: this.graphId,
            },
            {
              suggestion:
                "Run store.clear() or tx.clear() outside withEvolvedTransaction(), then initialize or evolve the schema as needed.",
            },
          );
        }
        if (
          clearState === undefined &&
          this.#schemaMetadata.schemaVersion !== undefined
        ) {
          throw adoptedTransactionClearUnsupportedError(
            this.graphId,
            this.#schemaMetadata.schemaVersion,
          );
        }
        const call = enterCall(enterOperation(session));
        await runSettledCall(call, async () => {
          const schemaVersion = await reconcileSchemaVersion(call.backend);
          const { graphLock } = await this.#executeClearGraph(call, options, {
            mode: "existing",
            ownsWriteLock,
            schemaVersion,
            // An adopted transaction is the caller's: raw SQL may already
            // have run on it.
            externalSqlExposed: clearState?.externalSqlExposed ?? true,
          });
          clearPendingRecordedGraphWrites(call, this.graphId);
          resetWriteTransactionAfterClear(call, graphLock);
          receiptRecorder?.recordClear();
          if (clearState !== undefined) {
            registerSavepointState(session.native, clearState.checkpoint);
            clearState.cleared = true;
          }
        });
      },
      ...(receiptIdentity === undefined ? {} : { identity: receiptIdentity }),
      // Each read member is a read call of its own: one operation of the
      // session, counted as running until the member's promise settles.
      backend: createTransactionReadBackend(txBackend, {
        enter: () => {
          const operation = enterOperation(session);
          return countReadCall(operation);
        },
        exit: (read) => {
          exitReadCall(read);
        },
      }),
      [TRANSACTION_RUNTIME]: transactionRuntimeHandle(outerSurface.runtime),
      ...this.#nodeCollectionAccess(nodes),
      ...this.#edgeCollectionAccess(edges),
      ...(this.#captureEnabled || this.#engineNativeHistory ?
        {
          requestRecordedRevision: (): void => {
            assertTransactionSessionAdmitting(session);
            assertTransactionSessionOpen(session);
            assertNativeTransactionLive(session.native);
            if (readOnly()) {
              refuseReadOnlyTransactionWrite(
                "tx.requestRecordedRevision()",
                this.graphId,
                'Remove accessMode: "read_only" when the transaction must allocate a recorded revision.',
              );
            }
            if (this.#engineNativeHistory) {
              throw new UnsupportedBackendCapabilityError(
                "tx.requestRecordedRevision()",
                "TypeGraph-owned recorded-time capture",
                { graphId: this.graphId, dialect: this.#backend.dialect },
                "Use a backend with TypeGraph-owned history capture; engine-native revision allocation is controlled by the database engine.",
              );
            }
            // A call of its own: refused while another call's savepoint unit
            // is open, whose rollback would drop the request.
            if (
              !forceRecordedGraphRevision(enterOperation(session), this.graphId)
            ) {
              throw new ConfigurationError(
                "The history transaction is not bound to a recorded-time capture session.",
                { graphId: this.graphId },
              );
            }
          },
        }
      : {}),
    };

    let withSql: AdapterTransactionContext<G, TNativeTransaction>;
    if (this.#captureEnabled) {
      withSql = {
        ...base,
        sqlAvailability: "history",
      };
      defineUnavailableSqlGuard(withSql, () => throwHistoryUnsafeSqlAccess());
    } else if (this.#revisionTrackingEnabled) {
      withSql = {
        ...base,
        sqlAvailability: "revisionTracking",
      };
      defineUnavailableSqlGuard(withSql, () =>
        throwRevisionTrackingUnsafeSqlAccess(),
      );
    } else {
      const exposedSql = this.#exposedTransactionSql(sql);
      withSql =
        exposedSql === undefined ?
          { ...base, sqlAvailability: "unavailable" }
        : {
            ...base,
            // A getter, not a value: reading `tx.sql` is the moment the
            // native handle leaves TypeGraph's hands, and the backend that
            // opened the transaction is told so before the caller can send
            // anything through it.
            get sql(): TNativeTransaction {
              if (clearState !== undefined) {
                clearState.externalSqlExposed = true;
              }
              markNativeTransactionExternalSqlExposed(session.native);
              return releaseNativeTransaction(exposedSql);
            },
            sqlAvailability: "available",
          };
    }
    Object.defineProperty(withSql, TRANSACTION_RUNTIME, {
      configurable: false,
      enumerable: false,
      writable: false,
    });

    bindTransactionStore(withSql, this);

    // Scoped write measurement (`tx.measure`) is only meaningful with a recorder
    // to scope; the plain `transaction()` path stays free of a `measure` the
    // caller has no receiver for.
    return measurable && receiptRecorder !== undefined ?
        this.#attachMeasure(
          session,
          withSql,
          (recorders) => buildSurface(recorders),
          [receiptRecorder],
        )
      : withSql;
  }

  /**
   * The source of an identity facade whose calls enter from `scope` (the
   * root backend, or the session of the transaction the facade belongs to):
   * `backend` supplies what a call reads before it enters (refusals,
   * capabilities, compilation), and each call's context is built over the
   * handle of the operation it entered. A pinned view's facade carries its
   * `view` schema and coordinate on both.
   */
  #identityFacadeSource(
    scope: EntryScope,
    backend: StatementBackend,
    view?: Readonly<{ schema: SqlSchema; coordinate: ReadCoordinate }>,
    getSchemaVersion?: () => number | undefined,
    beforeMutation?: (target: StatementBackend) => Promise<void>,
  ): IdentityFacadeSource<G> {
    const contextAt = (target: StatementBackend): IdentityCallContext<G> =>
      view === undefined ?
        this.#identityContext(target, getSchemaVersion)
      : { ...this.#identityContext(target, getSchemaVersion), ...view };
    return {
      context: contextAt(backend),
      scope,
      callContext: contextAt,
      ...(beforeMutation === undefined ? {} : { beforeMutation }),
    };
  }

  #identityContext(
    backend: StatementBackend,
    getSchemaVersion?: () => number | undefined,
  ): IdentityCallContext<G> {
    // `store.identity` memoizes its facade for the life of the store, so the
    // context it captures must resolve the schema version at mutation time
    // rather than snapshotting it here: `clear()` resets this store to the
    // unversioned lifecycle, and a captured version would make every later
    // identity write fail as stale against active version 0.
    const currentSchemaVersion =
      getSchemaVersion ??
      ((): number | undefined => this.#schemaMetadata.schemaVersion);
    return {
      graph: this.#graph,
      graphId: this.graphId,
      get schemaVersion(): number | undefined {
        return currentSchemaVersion();
      },
      registry: this.#registry,
      backend,
      schema: this.#sqlSchema(),
      historyEnabled: this.#captureEnabled,
      recordedTimeOwnership: this.#recordedTimeOwnership,
      revisionTrackingEnabled: this.#revisionTrackingEnabled,
      sameIdAcrossKinds: this.#graph.identity?.sameIdAcrossKinds ?? "ignore",
      loadNodes: async (references, coordinate) => {
        const idsByKind = new Map<string, Set<string>>();
        for (const reference of references) {
          const ids = idsByKind.get(reference.kind) ?? new Set<string>();
          ids.add(reference.id);
          idsByKind.set(reference.kind, ids);
        }
        const loadedByReference = new Map<string, IdentityNode<G>>();
        await settleAll(
          [...idsByKind].map(([kind, idSet]) => async () => {
            const ids = [...idSet];
            // Only a recorded pin needs the recorded relation. Valid-time
            // views also carry a coordinate, but their members were already
            // selected as coordinate-visible, and valid time is a lens over
            // the live rows — hydrating through the recorded reader would
            // throw RECORDED_POINT_READ_MISSING_COORDINATE.
            if (coordinate?.recorded !== undefined) {
              const nodes = await this.recordedNodeGetByIds(
                kind,
                ids.map((id) => id as NodeId<AnyNodeType>),
                coordinate,
              );
              for (const [index, node] of nodes.entries()) {
                if (node !== undefined) {
                  loadedByReference.set(
                    refKey({ kind, id: requireDefined(ids[index]) }),
                    node as IdentityNode<G>,
                  );
                }
              }
              return;
            }
            const boundGetNodes = bindExtraIfReachable(
              backend,
              this.#batchPointRead.extras.getNodes,
              BATCH_POINT_READ.id,
            );
            const rows =
              boundGetNodes === undefined ?
                await settleAll(
                  ids.map(
                    (id) => () =>
                      dispatch(backend, "getNode", this.graphId, kind, id),
                  ),
                )
              : await boundGetNodes.getNodes(this.graphId, kind, ids);
            // Identity visibility treats every row as visible under
            // includeTombstones, so a soft-deleted member the coordinate
            // surfaced must hydrate rather than silently vanish between
            // membersOf and nodesOf.
            const includeTombstoned =
              coordinate?.valid.mode === "includeTombstones";
            for (const row of rows) {
              if (row === undefined) continue;
              if (!includeTombstoned && row.deleted_at !== undefined) continue;
              loadedByReference.set(
                refKey({ kind, id: row.id }),
                rowToNode(row) as IdentityNode<G>,
              );
            }
          }),
        );
        return references.map((reference) =>
          loadedByReference.get(refKey(reference)),
        );
      },
    };
  }

  // === Graph Lifecycle ===

  /**
   * Hard-deletes all data for this graph from the database.
   *
   * Removes nodes, edges, uniqueness entries, embeddings, and schema versions
   * for this graph's ID. Contribution materialization markers remain by default;
   * pass `preserveContributionMaterializations: false` to remove those too.
   * No hooks or per-row logic. Wrapped in a transaction when the backend
   * supports it.
   *
   * Preserving the markers needs the backend's optional
   * `clearGraphPreservingContributionMaterializations` member, which every
   * bundled backend provides. On a custom backend without it, an omitted
   * option clears through `clearGraph` and so follows whatever that backend's
   * `clearGraph` does with the markers, while a stated
   * `preserveContributionMaterializations: true` is refused with
   * `UnsupportedBackendCapabilityError` before anything is deleted.
   *
   * The store is usable after clearing — new data can be created immediately.
   *
   * On PostgreSQL (bundled backends, `writeFence.drain: "table-lock"`), the
   * clear drains concurrent writers with `LOCK TABLE ... IN EXCLUSIVE MODE
   * NOWAIT` on the content tables every graph in the database shares, because
   * ordinary unversioned writes take no per-graph lock. While another open
   * transaction, on any graph, holds a write or row lock on one of them, the
   * clear rolls its attempt back, waits for that transaction while holding no
   * lock, and retries, up to 16 attempts before it throws a retryable
   * `TransactionConflictError`. While the clear holds the locks, writers and
   * locking readers of those tables on every graph wait for it to commit;
   * plain `SELECT` reads do not.
   */
  async clear(
    options: Readonly<{ preserveContributionMaterializations?: boolean }> = {},
  ): Promise<void> {
    // Tracked tokens and content fingerprints from lineage-capable stores
    // can carry the graph's durable origin; clear rotates that namespace.
    const mintsAnchorOrigin = mintsOriginNamespacedAnchor(
      this,
      this.#recordedRevisionOrigins.supported,
    );
    if (mintsAnchorOrigin) {
      // `ensureRevisionOriginsTable` is schema DDL, never projected onto an
      // open `transaction()` handle (unlike ordinary row writes) — it must
      // run on the ROOT backend, before `#executeClearGraph` opens its
      // transaction, so the row-only `resetRevisionOrigin` below can rely on
      // the table already existing inside it. Idempotent (`CREATE TABLE IF NOT
      // EXISTS`, issued once per backend object). On every bundled backend
      // the table is already part of the full base-schema DDL a fresh
      // backend installs at construction, so the statement is idempotent and
      // never provisions anything new there; it exists for a backend whose
      // `ensureRevisionOriginsTable` provisions the relation lazily instead.
      await ensureRevisionOriginsRelation(
        this.#baseBackend,
        this.#recordedRevisionOrigins,
      );
    }

    const ownsWriteLock =
      this.#baseBackend.capabilities.execution.interactiveTransactions;
    let clearedVectorsInTransaction: boolean;
    if (ownsWriteLock) {
      // `clear` opened this transaction: its session opens here, and the
      // clear runs as one operation of it. Requesting `read_committed`
      // mirrors `runSchemaWriteTransaction` so deployments whose default
      // isolation is `repeatable read` or `serializable` still observe every
      // earlier writer once the clear fence is held.
      //
      // On bundled wait-mode PostgreSQL, Position 3's multi-table drain uses
      // `NOWAIT` behind an admitted savepoint so contention releases any
      // earlier table lock instead of deadlocking with writers that touch
      // content tables in the opposite order (e.g. `edges` before `nodes`).
      // When that drain contends, this transaction rolls back completely
      // (releasing Positions 0, 1, 2, and 3), waits zero-lock on the first
      // contended table, and retries cleanly.
      for (let attempt = 1; ; attempt += 1) {
        let waitForContendedDrain: (() => Promise<void>) | undefined;
        try {
          ({ clearedVectorsInTransaction } =
            await this.#baseBackend.transaction(
              async (tx: StoreTransactionBackend) =>
                withDirectSession(tx, (operation) =>
                  this.#executeClearGraph(operation, options, {
                    mode: "root",
                    ownsWriteLock: true,
                    schemaVersion: undefined,
                    externalSqlExposed: false,
                    onDrainWaiter: (waiter) => {
                      waitForContendedDrain = waiter;
                    },
                  }),
                ),
              { isolationLevel: "read_committed" },
            ));
          break;
        } catch (error) {
          if (
            !isClearTableDrainConflictError(error) ||
            waitForContendedDrain === undefined
          ) {
            throw error;
          }
          if (attempt >= MAX_ROOT_CLEAR_DRAIN_ATTEMPTS) {
            throw markRetryableConflictError(
              new TransactionConflictError(
                { operation: "store.clear()", attempts: attempt },
                {
                  cause:
                    error instanceof TransactionConflictError ?
                      error.cause
                    : error,
                },
              ),
            );
          }
          await waitForContendedDrain();
        }
      }
    } else {
      ({ clearedVectorsInTransaction } = await this.#executeClearGraph(
        this.#baseBackend,
        options,
        {
          mode: "root",
          ownsWriteLock: false,
          schemaVersion: undefined,
          externalSqlExposed: false,
        },
      ));
    }

    // `allocationOwner()` and `computeBaseVersion` both read the origin
    // row fresh on every call (no per-Store memo survives this method), so
    // there is nothing here to invalidate.

    // On bundled backends, per-`(kind, field)` vector rows were already
    // deleted transactionally inside `#executeClearGraph`. Fall back to the
    // DDL reset only for custom backends that expose `vectorStrategy` +
    // `executeDdl` without transaction-scoped DML/catalog probes.
    if (!clearedVectorsInTransaction) {
      await this.#clearVectorStorage();
    }

    this.#resetAfterClear();
  }

  /**
   * Shared graph-clear execution owned once by `store.clear()` and `tx.clear()`.
   *
   * Resolves clear-command options and checks preconditions before acquiring
   * any lock so a refusal never mutates graph state. Deletes graph relations,
   * clears per-field vector rows via DML when supported, rotates the durable
   * revision origin, and reseeds the live revision clock inside the same
   * transaction boundary.
   */
  async #executeClearGraph(
    entry: OperationEntry,
    options: Readonly<{ preserveContributionMaterializations?: boolean }>,
    execution: Readonly<{
      mode: "root" | "existing";
      ownsWriteLock: boolean;
      schemaVersion: number | undefined;
      externalSqlExposed: boolean;
      onDrainWaiter?: ((waiter: () => Promise<void>) => void) | undefined;
    }>,
  ): Promise<
    Readonly<{
      graphLock: GraphWriteLock | undefined;
      clearedVectorsInTransaction: boolean;
    }>
  > {
    const rawTarget = operationEntryBackend(entry);
    const controlTarget = recordedTransactionControlTarget(entry);
    const operationLabel =
      execution.mode === "existing" ?
        "tx.clear({ preserveContributionMaterializations: true })"
      : "store.clear({ preserveContributionMaterializations: true })";
    const surface = execution.mode === "existing" ? "tx.clear" : "store.clear";

    // Resolved before the first lock so a refusal has touched nothing.
    const clearGraphData = resolveClearGraphCommand(
      controlTarget,
      options.preserveContributionMaterializations,
      operationLabel,
    );

    // Resolve rollback-unit support on the ACTUAL transaction target before
    // taking locks, probing catalog/origins, or issuing SAVEPOINT: a backend
    // may omit executeStatement on its transaction handle, or expose
    // executeStatement on a savepointless session (such as Durable Objects
    // SQLite). Inside an already-open transaction, clearing runs multi-step
    // deletions whose earlier deletes would commit if the callback caught a
    // later failure, so require a savepoint-capable rollback unit up front.
    const unitRefusal =
      execution.mode === "existing" ?
        resolveWriteUnitRefusal(
          { statementExecution: this.#statementExecution },
          controlTarget,
        )
      : undefined;
    if (unitRefusal !== undefined) {
      if (unitRefusal === "transaction-without-savepoints") {
        throw new UnsupportedBackendCapabilityError(
          "tx.clear()",
          "transaction rollback control",
          {
            graphId: this.graphId,
            dialect: controlTarget.dialect,
            state: unitRefusal,
          },
          "Run store.clear() outside store.transaction() on this backend: a clear that opens its own transaction needs no savepoint.",
        );
      }
      throw new UnsupportedBackendCapabilityError(
        "tx.clear()",
        "executeStatement",
        {
          graphId: this.graphId,
          dialect: controlTarget.dialect,
          state: unitRefusal,
        },
        "Use a backend whose transaction handle supports executeStatement so tx.clear() can isolate its deletions behind a savepoint.",
      );
    }
    const targetStatementExecution =
      (
        this.#statementExecution.supported &&
        statementExecutionMembersReachable(
          controlTarget,
          this.#statementExecution,
        )
      ) ?
        this.#statementExecution
      : undefined;
    const catalogTablesExist = hasStatement(
      controlTarget,
      "catalog.tablesExist",
    );
    const vectorTables = this.#vectorStorageTableNames();
    const canClearVectorsInTransaction =
      vectorTables.length === 0 ||
      (targetStatementExecution !== undefined && catalogTablesExist);
    if (execution.mode === "existing" && !canClearVectorsInTransaction) {
      throw new UnsupportedBackendCapabilityError(
        "tx.clear()",
        "catalog",
        { graphId: this.graphId, dialect: controlTarget.dialect },
        "Use a backend that supports catalog probes to clear vector storage inside a transaction.",
      );
    }

    const mintsAnchorOrigin = mintsOriginNamespacedAnchor(
      this,
      this.#recordedRevisionOrigins.supported,
    );
    const advancesLiveRevisionClock =
      this.#revisionTrackingEnabled && !this.#captureEnabled;
    if (
      (mintsAnchorOrigin || advancesLiveRevisionClock) &&
      targetStatementExecution === undefined
    ) {
      requireCaptureStatements(controlTarget);
    }

    const schema = this.#sqlSchema();
    if (mintsAnchorOrigin && execution.mode === "existing") {
      // Inside an already-open transaction we cannot emit DDL to lazily
      // provision `revision_origins`. Verify presence before acquiring locks
      // or deleting any rows so a missing relation refuses cleanly without
      // aborting a PostgreSQL transaction or leaving a partial clear.
      const catalogAbsent = !catalogTablesExist;
      if (catalogAbsent) {
        // Custom backends may support revision origins while omitting the
        // optional catalog. Probe the relation directly on the actual
        // transaction handle behind a savepoint before deleting anything so a
        // missing table refuses cleanly and keeps PostgreSQL sessions usable.
        const probeOriginRelation = async (): Promise<void> => {
          await dispatch(
            controlTarget,
            "execute",
            asCompiledSelectSql(
              sql`SELECT 1 FROM ${schema.revisionOriginsTable} WHERE graph_id = ${this.graphId} LIMIT 0`,
            ),
          );
        };
        await withRecordedRelationsPrecondition(
          runRecordedTransactionSavepoint(
            entry,
            rawTarget,
            requireDefined(targetStatementExecution),
            CLEAR_PREFLIGHT_SAVEPOINT,
            async () => {
              await probeOriginRelation();
              return { action: "release", value: undefined };
            },
          ),
          {
            dialect: controlTarget.dialect,
            surface,
            graphId: this.graphId,
          },
        );
      } else {
        const [originTableState] = await dispatch(
          controlTarget,
          "catalog.tablesExist",
          [schema.tables.revisionOrigins],
        );
        if (originTableState?.exists !== true) {
          throw new ConfigurationError(
            `tx.clear() requires the revision-origins relation (${schema.tables.revisionOrigins}) to rotate the graph's revision origin, but it does not exist.`,
            {
              code: "RECORDED_RELATIONS_MISSING",
              surface,
              graphId: this.graphId,
              dialect: controlTarget.dialect,
              relation: schema.tables.revisionOrigins,
            },
            {
              suggestion:
                "Bootstrap the revision-origins table on the root backend (for example via backend.ensureRevisionOriginsTable() or store.clear()) before clearing inside an open transaction.",
            },
          );
        }
      }
    }

    // Canonical global lock order:
    //   Position 0: exclusive schema-clear fence
    //   Position 1: per-graph recorded write lock
    //   Position 2: per-graph identity lock
    //   Position 3: content-relation writer drain
    //   Row work:   DELETEs + vector DML + origin rotation + clock reseed
    const schemaClearFence = resolveSchemaClearFence(controlTarget);
    let clearFenceSession: SchemaClearFenceSession | undefined;
    let clearFenceMode: SchemaClearFenceMode | undefined;
    if (
      schemaClearFence !== undefined &&
      (execution.mode === "existing" || execution.ownsWriteLock)
    ) {
      // Blocking acquisition (`"acquire"`) is only deadlock-free when this
      // transaction is known to hold no lower-order lock (such as `FOR SHARE`
      // on `schema_versions`). Whenever an earlier TypeGraph write ran, raw
      // SQL was exposed (`tx.sql` or transaction adoption), or TypeGraph did
      // not open this transaction itself (e.g. a transaction-scoped backend),
      // prior lock ownership is unknown — use nonblocking `"upgrade"` instead.
      clearFenceMode = resolveTransactionClearFenceMode(
        controlTarget,
        operationEntrySession(entry)?.native,
        this.graphId,
        { externalSqlExposed: execution.externalSqlExposed },
      );
      const clearOperation =
        execution.mode === "existing" ? "tx.clear()" : "store.clear()";
      clearFenceSession = await schemaClearFence({
        graphId: this.graphId,
        expectedVersion: execution.schemaVersion,
        mode: clearFenceMode,
        operation: clearOperation,
        runSavepoint: (savepoint, scope) => {
          if (targetStatementExecution === undefined) {
            throw new UnsupportedBackendCapabilityError(
              clearOperation,
              "executeStatement",
              { graphId: this.graphId, dialect: controlTarget.dialect },
              "Use a backend whose transaction handle supports executeStatement.",
            );
          }
          return runRecordedTransactionSavepoint(
            entry,
            rawTarget,
            targetStatementExecution,
            savepoint,
            async () => ({ action: "release", value: await scope() }),
          );
        },
      });
      if (clearFenceSession.waitForContendedDrain !== undefined) {
        execution.onDrainWaiter?.(clearFenceSession.waitForContendedDrain);
      }
    } else if (
      execution.mode === "existing" &&
      execution.schemaVersion !== undefined
    ) {
      await lockSchemaVersionForStoreWrite(
        { graphId: this.graphId, schemaVersion: execution.schemaVersion },
        entry,
      );
    }

    // Position 1: per-graph recorded write lock (`typegraph:recorded-graph-write`).
    // Acquired unconditionally under a clear fence session (blocking on
    // `"acquire"`, nonblocking on `"upgrade"`) even when this store does not
    // enable revision tracking so Position 3's table drain can never deadlock
    // with a concurrent revision-tracked writer holding Position 1.
    let graphLock: GraphWriteLock | undefined;
    const graphLockMemo = recordedGraphLockMemoOf(entry);
    if (clearFenceSession !== undefined) {
      if (
        this.#revisionTrackingEnabled &&
        (clearFenceMode === "acquire" ||
          graphLockMemo?.has(this.graphId) === true)
      ) {
        graphLock = await lockRecordedGraphWrite(
          controlTarget,
          this.graphId,
          graphLockMemo,
        );
      } else {
        if (this.#revisionTrackingEnabled) {
          graphLock = await lockGraphWriteByCombinedFence(
            controlTarget,
            this.graphId,
            () => clearFenceSession.acquireGraphWriteLock(),
            graphLockMemo,
          );
        } else {
          await clearFenceSession.acquireGraphWriteLock();
        }
      }
    } else if (this.#revisionTrackingEnabled) {
      graphLock = await lockRecordedGraphWrite(
        controlTarget,
        this.graphId,
        graphLockMemo,
      );
    }

    // Position 2: per-graph identity lock (`typegraph:identity`).
    // Acquired unconditionally under a clear fence session so Position 3's
    // table drain can never deadlock with a concurrent identity writer.
    if (clearFenceSession !== undefined) {
      await clearFenceSession.acquireIdentityLock();
    } else if (this.#graph.identity !== undefined) {
      await lockIdentityGraph(controlTarget, this.graphId);
    }

    // Position 3: drain concurrent writers on content relations strictly AFTER
    // Positions 0, 1, and 2 — for both unversioned and schema-managed clears.
    await clearFenceSession?.drainWriters();

    const previousRevision =
      advancesLiveRevisionClock ?
        await readRecordedClock(controlTarget, schema, this.graphId)
      : undefined;

    const executeMutations = async (): Promise<boolean> => {
      if (clearGraphData === "clearGraph") {
        await dispatch(controlTarget, "clearGraph", this.graphId);
      } else {
        await dispatch(
          controlTarget,
          "clearGraphPreservingContributionMaterializations",
          this.graphId,
        );
      }

      // `clearGraph` is graph-agnostic and can't reach the strategy-owned
      // per-`(kind, field)` vector tables, so delete this graph's rows from
      // each existing vector table inside the same transaction.
      let clearedVectorsInTransaction = vectorTables.length === 0;
      if (
        vectorTables.length > 0 &&
        targetStatementExecution !== undefined &&
        catalogTablesExist
      ) {
        const { executeStatement } = statementExecutionMembers(
          controlTarget,
          targetStatementExecution,
        );
        const states = await dispatch(
          controlTarget,
          "catalog.tablesExist",
          vectorTables,
        );
        for (const state of states) {
          if (!state.exists) continue;
          await executeStatement(
            asCompiledStatementSql(
              sql`DELETE FROM ${sql.identifier(state.name)} WHERE ${sql.identifier(GRAPH_ID_COLUMN)} = ${this.graphId}`,
            ),
          );
        }
        clearedVectorsInTransaction = true;
      }

      if (mintsAnchorOrigin) {
        // Rotate the durable per-graph revision-origin nonce in the SAME
        // transaction as `clearGraph` for revision-tracked tokens and
        // origin-namespaced content fingerprints. The bundled `clearGraph`
        // already deletes the origin row with the rest of the graph's
        // relations; this delete owns the guarantee for a backend whose own
        // `clearGraph` does not, since without it a graph repopulated after
        // clear() could restore the old token and pass the base-version
        // precondition again. See `resetRevisionOrigin`'s own doc for why
        // this must be the origin row, not the revision, that fences the
        // epoch.
        await withRecordedRelationsPrecondition(
          resetRevisionOrigin(controlTarget, schema, this.graphId),
          {
            dialect: controlTarget.dialect,
            surface,
            graphId: this.graphId,
          },
        );
      }
      // Live (non-capturing) revision tracking immediately reseeds the
      // clock so a pre-clear branch cannot match a now-empty graph purely
      // by revision number, ahead of the origin rotation above ever being
      // exercised for a token minted from this exact clock value. History
      // capture intentionally preserves its long-standing
      // `recordedNow() === undefined` clear contract and leaves the clock
      // unseeded; the rotated origin above is what fences a pre-clear
      // history branch once the graph is repopulated, not the clock value.
      if (advancesLiveRevisionClock) {
        await advanceRevisionClock(
          controlTarget,
          schema,
          this.graphId,
          execution.ownsWriteLock,
          previousRevision,
        );
      }
      return clearedVectorsInTransaction;
    };

    // Inside an open multi-operation transaction (`mode: "existing"`), isolate
    // the multi-step deletion body behind a savepoint so a failure in a later
    // step rolls back the entire clear even if the callback catches the error.
    // `targetStatementExecution` was already verified present above for
    // `mode: "existing"`.
    const clearedVectorsInTransaction =
      execution.mode === "existing" ?
        await runRecordedTransactionSavepoint(
          entry,
          rawTarget,
          requireDefined(targetStatementExecution),
          CLEAR_GRAPH_SAVEPOINT,
          async () => ({
            action: "release",
            value: await executeMutations(),
          }),
        )
      : await executeMutations();

    return { graphLock, clearedVectorsInTransaction };
  }

  /**
   * Resets Store-level schema metadata and lazy collection caches once a clear
   * has durably committed. Never called ahead of commit on a transactional
   * `tx.clear()` so a rollback preserves the Store's committed schema fence.
   */
  #resetAfterClear(): void {
    // The committed schema rows were deleted with the graph. This Store now
    // has the same raw, unversioned lifecycle semantics as `createStore(...)`;
    // retaining the old version would make its documented post-clear writes
    // fail as stale against active version 0.
    this.#schemaMetadata = UNKNOWN_SCHEMA_METADATA;

    // Reset lazy-initialized collection caches
    this.#nodeCollections = undefined;
    this.#edgeCollections = undefined;
    this.#algorithms = undefined;
    this.#search = undefined;
  }

  #vectorStrategy(): GraphBackend["vectorStrategy"] {
    return this.#baseBackend.vectorStrategy;
  }

  /** Deduplicated physical table names for this graph's declared embedding slots. */
  #vectorStorageTableNames(): readonly string[] {
    const strategy = this.#vectorStrategy();
    if (strategy === undefined) return [];
    const tables = new Set<string>();
    for (const slot of resolveGraphVectorSlots(this.#graph)) {
      for (const contribution of strategy.ownedTables(slot)) {
        tables.add(contribution.tableName);
      }
    }
    return [...tables];
  }

  /**
   * Resets every declared embedding field's per-field storage for this graph by
   * dropping and recreating it empty. Drop+recreate (rather than DELETE) mirrors
   * `reembedVectorField` and keeps the backend's storage-ensure latch valid: the
   * table still exists after clear, so a later write finds it. Enumerated from
   * the in-memory registry (not the DB schema, which `clearGraph` just wiped).
   */
  async #clearVectorStorage(): Promise<void> {
    const strategy = this.#vectorStrategy();
    if (strategy === undefined) return;

    await withRootWrite(this, async (source) => {
      if (!hasStatement(source, "executeDdl")) return;
      for (const [nodeKind, nodeType] of this.#registry.nodeKinds) {
        for (const field of resolveEmbeddingFields(nodeType.schema)) {
          const slot: VectorSlot = {
            graphId: this.graphId,
            nodeKind,
            fieldPath: field.fieldPath,
            dimensions: field.dimensions,
            metric: field.metric,
            indexType: field.indexType,
          };
          for (const ddl of strategy.buildDropStorage(slot)) {
            await dispatch(source, "executeDdl", ddl);
          }
          for (const contribution of strategy.ownedTables(slot)) {
            for (const ddl of contribution.createDdl) {
              await dispatch(source, "executeDdl", ddl);
            }
          }
        }
      }
    });
  }

  // === Lifecycle ===

  /**
   * Refreshes the backend's query-planner statistics.
   *
   * Call this once after a large initial import or bulk backfill. The
   * planner uses table statistics to choose between TypeGraph's
   * multi-column indexes; without fresh stats a forward traversal can
   * pick a reverse index and run an order of magnitude slower than
   * needed. Autovacuum / background statistics will catch up
   * eventually, but calling this explicitly after a bulk load gives
   * you correct latencies immediately.
   *
   * Implementations:
   * - SQLite runs `ANALYZE`, populating `sqlite_stat1`
   * - PostgreSQL runs `ANALYZE` on the TypeGraph-managed tables
   *
   * Costs a few tens of milliseconds at the sizes this library is
   * designed for. Safe to call at any time.
   *
   * @example
   * ```typescript
   * // After a bulk import
   * for (const batch of batches) {
   *   await store.nodes.Document.bulkCreate(batch);
   * }
   * await store.refreshStatistics();
   * ```
   */
  async refreshStatistics(): Promise<void> {
    await withRootWrite(this, (operation) =>
      dispatch(operation, "refreshStatistics"),
    );
  }

  #evolutionPlanningTarget(
    plan: EvolutionPlan,
  ): StoreImplementation<G, TNativeTransaction> {
    const payload = getEvolutionPlanPayload<G>(plan);
    if (payload === undefined || plan.graphId !== this.graphId) {
      throw new ConfigurationError(
        "Evolution plans must be created by this module for the same graph.",
        {
          code: "EVOLUTION_PLAN_OWNER_MISMATCH",
          graphId: this.graphId,
        },
      );
    }
    return this.#cloneWithGraph(payload.mergedGraph, undefined, {
      schemaVersion: plan.result.version,
      schemaHash: plan.result.hash,
    });
  }

  /**
   * Applies an evolution plan inside a caller-owned native transaction and
   * runs `fn` against the evolved graph on that same transaction, so the
   * schema change, the graph writes and the caller's own SQL share the
   * caller's one commit. See the graph-extensions guide for the full contract.
   *
   * **When `fn` rejects, roll back the native transaction.** The rejection
   * reaches the caller, who owns the commit. If the caller catches it and
   * commits instead, the schema change commits, and the graph writes `fn`
   * made before failing commit to the live rows. Under TypeGraph-owned
   * history capture those writes are not captured, because capture flushes
   * only when `fn` resolves: recorded-time reads such as `asOfRecorded()`
   * keep showing the state before them, and no recorded revision is allocated
   * for them (issue #930). A backend with engine-native recorded time records
   * committed writes itself, independently of that flush, so there they are
   * recorded. Either way only the native rollback discards the schema change
   * and the partial writes of the failed callback.
   *
   * Operation hooks run as each write completes, not at the native commit:
   * `onOperationEnd` can report a write the native transaction then rolls
   * back, so treat it as provisional until that commit succeeds.
   */
  async withEvolvedTransaction<T>(
    this: AdapterHistoryStore<G, TNativeTransaction>,
    externalTx: TNativeTransaction,
    plan: EvolutionPlan,
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: EvolvedTransactionOptions,
  ): Promise<EvolvedTransactionOutcome<T>>;
  async withEvolvedTransaction<T>(
    externalTx: TNativeTransaction,
    plan: EvolutionPlan,
    fn: (
      tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: EvolvedTransactionOptions,
  ): Promise<EvolvedTransactionOutcome<T>>;
  async withEvolvedTransaction<T>(
    externalTx: TNativeTransaction,
    plan: EvolutionPlan,
    fn:
      | ((
          tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>)
      | ((
          tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
    options?: EvolvedTransactionOptions,
  ): Promise<EvolvedTransactionOutcome<T>> {
    assertFixedSchemaWorkingCopyAllows(
      this.#baseBackend,
      "withEvolvedTransaction",
    );
    return withAdoptedTransactionScope(
      this.#baseBackend,
      externalTx,
      () => this.#applyEvolvedTransaction(externalTx, plan, fn, options),
      true,
    );
  }

  async #applyEvolvedTransaction<T>(
    externalTx: TNativeTransaction,
    plan: EvolutionPlan,
    fn:
      | ((
          tx: MeasurableAdapterTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>)
      | ((
          tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
        ) => Promise<T>),
    options?: EvolvedTransactionOptions,
  ): Promise<EvolvedTransactionOutcome<T>> {
    const candidate = this.#evolutionPlanningTarget(plan);
    const payload = requireDefined(getEvolutionPlanPayload<G>(plan));
    assertEvolutionOptions(options, ["waitBudgetMs"]);
    const waitBudgetMs = options?.waitBudgetMs ?? 5000;
    if (!Number.isSafeInteger(waitBudgetMs) || waitBudgetMs <= 0) {
      throw new ConfigurationError(
        "waitBudgetMs must be a positive safe integer.",
        {
          code: "INVALID_SCHEMA_FENCE_BUDGET",
          waitBudgetMs,
        },
      );
    }
    if (plan.status === "noop") {
      if (options?.waitBudgetMs !== undefined) {
        throw new ConfigurationError(
          "No-op plans use ordinary adoption and do not acquire an exclusive schema fence.",
          { code: "EVOLUTION_NOOP_FENCE_BUDGET_UNSUPPORTED" },
        );
      }
      const adopt = this.#adapterBackend?.adoptTransaction;
      if (adopt === undefined)
        throw new UnsupportedBackendCapabilityError(
          "store.withEvolvedTransaction()",
          "adoptTransaction",
          { graphId: this.graphId },
        );
      // The Store joins the caller's transaction here: the session for this
      // adoption, and the one operation the baseline check runs under. The
      // recorded transaction below receives that operation's handle.
      // The fence and the baseline check are one call of the native
      // transaction, running until they settle, so no unit opens beside them.
      const baselineOperation = enterCall(
        enterOperation(
          admitAdoptedSession(
            openTransactionSession(adopt(externalTx), "adopted"),
            this.#baseBackend,
            externalTx,
          ),
        ),
      );
      const target = baselineOperation.backend;
      let releaseGraphCapture: (() => void) | undefined;
      let outcome: TransactionOutcome<T>;
      try {
        outcome = await runSettledCall(baselineOperation, async () => {
          refuseNativeReadOnlyWrite(
            operationSession(baselineOperation),
            "store.withEvolvedTransaction()",
          );
          releaseGraphCapture = this.#holdRecordedGraphCapture(
            operationSession(baselineOperation),
          );
          await lockSchemaVersionForStoreWrite(
            {
              graphId: this.graphId,
              schemaVersion: plan.baseline.version,
            },
            baselineOperation,
          );
          await assertEvolutionPlanBaseline(
            plan,
            await dispatch(baselineOperation, "getActiveSchema", this.graphId),
          );
          // The admission is handed over to the recorded transaction's own
          // call, never released before it (`#runAdoptedRecordedTransaction`).
          return candidate.#runAdoptedRecordedTransaction(
            target,
            externalTx,
            fn,
            this,
            baselineOperation,
          );
        });
      } finally {
        releaseGraphCapture?.();
      }
      return {
        ...outcome,
        receipt: {
          ...outcome.receipt,
          schema: {
            version: plan.baseline.version,
            hash: plan.baseline.hash,
          },
        },
      };
    }
    const requirements: EvolutionPlanRequirements = requireDefined(
      payload.requirements,
    );
    // Permission policy is explicit and checked before the mutating fence.
    // Database permissions remain authoritative on opted-in connections.
    if (
      (requirements.vectorSlots.length > 0 ||
        requirements.identityAffectedKinds.length > 0) &&
      this.#adapterBackend?.schemaProvisioning !== "transactional"
    ) {
      throw new UnsupportedBackendCapabilityError(
        "store.withEvolvedTransaction()",
        "transactional schema provisioning",
        { graphId: this.graphId, requirements: plan.requirements },
        "Use an adapter configured with schemaProvisioning: 'transactional' on a privileged connection, or apply the extension through bootstrap and replan.",
      );
    }
    if (
      requirements.vectorSlots.length > 0 &&
      (this.#backend.capabilities.vector?.supported !== true ||
        !hasStatement(this.#backend, "ensureVectorSlotContributions"))
    ) {
      throw new UnsupportedBackendCapabilityError(
        "store.withEvolvedTransaction()",
        "transactional vector provisioning",
        {
          graphId: this.graphId,
          slots: requirements.vectorSlots,
        },
      );
    }
    const adopt = storeAdoptSchemaWriteTransaction(
      this.#adapterBackend?.adoptSchemaWriteTransaction,
    );
    if (adopt === undefined)
      throw new UnsupportedBackendCapabilityError(
        "store.withEvolvedTransaction()",
        "adoptSchemaWriteTransaction",
        { graphId: this.graphId },
      );
    // Live evolution needs the same session-observed isolation as recorded
    // capture: its emptiness and freshness decisions cannot use an old snapshot.
    const ordinaryAdopt = requireDefined(
      this.#adapterBackend?.adoptTransaction,
    );
    // The probe runs before the schema-write adoption takes the fence, on an
    // ordinary adoption of its own: a binding of its own, with one operation.
    //
    // Everything the adoption sends before its callback (the probe, the
    // fence, the preflight, provisioning and the schema commit) is one call of
    // the native transaction, admitted here, before the first statement, and
    // running until the recorded transaction below counts its own call: a
    // unit another binding tries to open meanwhile is refused, so none can
    // roll the schema write back after this adoption reported it, and none is
    // open when the recorded transaction takes this admission over.
    const preflight = enterCall(
      enterOperation(
        admitAdoptedSession(
          openTransactionSession(ordinaryAdopt(externalTx), "adopted"),
          this.#baseBackend,
          externalTx,
        ),
      ),
    );
    let releaseGraphCapture: (() => void) | undefined;
    // The schema writes run under an operation of the schema-write adoption's
    // own session, so a failure is judged against its marks as well as the
    // preflight call's.
    let adoptedOperation: OperationEntry | undefined;
    const { adoptedBackend, committed } = await (async () => {
      try {
        refuseNativeReadOnlyWrite(
          operationSession(preflight),
          "store.withEvolvedTransaction()",
        );
        releaseGraphCapture = this.#holdRecordedGraphCapture(
          operationSession(preflight),
        );
        await assertRecordedCaptureTransactionIsolation(preflight.backend);
        // The adoption is `preflight`'s own work: it is refused beside any
        // other call running on the handle, not beside this one.
        const releaseOwnAdoption = markOwnSchemaWriteAdoption(preflight);
        const adoption = (() => {
          try {
            return adopt(externalTx, this.graphId, { waitBudgetMs });
          } catch (error) {
            // An adapter that throws synchronously never returns the promise
            // that would release the mark.
            releaseOwnAdoption();
            throw error;
          }
        })();
        const adopted = await adoption.finally(releaseOwnAdoption);
        // The Store joins the caller's transaction as a schema writer here: the
        // session for this adoption, and the one operation the baseline check,
        // the preflight, provisioning and the commit run under. The recorded
        // transaction below receives that operation's handle. The session is
        // not admitted again: the adoption was admitted, before its first
        // statement, by the call `preflight` counts, which is running on this
        // native transaction, so no unit of another call can have opened on
        // it since (`openOperationUnit` refuses one beside a running call).
        const schemaWriteOperation = enterOperation(
          openTransactionSession(adopted.backend, "adopted"),
        );
        adoptedOperation = schemaWriteOperation;
        const adoptedBackend = schemaWriteOperation.backend;
        const active = adopted.activeSchema;
        await assertEvolutionPlanBaseline(plan, active);
        await this.#assertNoPendingRemovalFor(
          payload.mergedGraph,
          payload.baselineGraph,
          adoptedBackend,
        );
        // Ordering — and the "ontology before identity" reasoning — is spelled
        // once, at `composeSchemaCommitPreflight` in `../schema/manager`.
        await composeSchemaCommitPreflight({
          structural: (target) =>
            assertEvolvedSchemaRequiredKindsEmpty(
              target,
              this.graphId,
              requireDefined(payload.classification),
            ),
          edgeMatchIdentity: undefined,
          tightening: requirements.schemaTightening,
          identity:
            requirements.identityAffectedKinds.length === 0 ?
              undefined
            : async (operation: Operation<SchemaCommitPreflightBackend>) => {
                const storage = await inspectAdoptedIdentityStorage(
                  schemaWriteOperation,
                  this.#sqlSchema(),
                  {
                    graphId: this.graphId,
                    identityTableDdl: this.#baseBackend.identityTableDdl,
                  },
                );
                await candidate.identitySchemaPreflight(
                  operation,
                  storage.provisionInCommit,
                );
              },
        })(schemaWriteOperation);
        if (requirements.vectorSlots.length > 0) {
          const provision = adoptedBackend.ensureVectorSlotContributions;
          if (provision === undefined) {
            throw new UnsupportedBackendCapabilityError(
              "store.withEvolvedTransaction()",
              "transactional vector provisioning",
              { graphId: this.graphId },
            );
          }
          await provision(requireDefined(payload.vectorSlots), {
            onDrift: "throw",
          });
        }
        const committed = await adoptedBackend.commitSchemaVersion({
          graphId: this.graphId,
          expected: { kind: "active", version: plan.baseline.version },
          version: plan.result.version,
          schemaHash: plan.result.hash,
          schemaDoc: requireDefined(payload.schemaDocument),
        });
        return { adoptedBackend, committed };
      } catch (error) {
        if (adoptedOperation !== undefined) {
          settleCall(adoptedOperation, callFailed(error));
        }
        settleCall(preflight, callFailed(error));
        releaseGraphCapture?.();
        throw error;
      }
    })();
    let outcome: TransactionOutcome<T>;
    try {
      // The admission is handed over to the recorded transaction's own
      // call, never released before it (`#runAdoptedRecordedTransaction`).
      outcome = await runSettledCall(preflight, () =>
        candidate.#runAdoptedRecordedTransaction(
          adoptedBackend,
          externalTx,
          fn,
          this,
          preflight,
        ),
      );
    } finally {
      releaseGraphCapture?.();
    }
    return {
      ...outcome,
      receipt: {
        ...outcome.receipt,
        schema: {
          version: committed.version,
          hash: await activeSchemaHash(committed),
        },
      },
    };
  }

  /**
   * Prepares immutable schema instructions without acquiring a write fence.
   *
   * @throws {MigrationError} (`reason: "custom-relation-removal"`) when the
   *   plan would drop a stored custom-meta-edge relation, as `evolve()` does.
   */
  async planEvolution(
    extension: GraphExtension,
    options?: PlanEvolutionOptions,
  ): Promise<EvolutionPlan> {
    assertEvolutionOptions(options, ["source"]);
    if (
      options?.source !== undefined &&
      !["database", "cached"].includes(options.source)
    ) {
      throw new ConfigurationError("Unknown evolution planning source.", {
        code: "INVALID_EVOLUTION_PLANNING_SOURCE",
        source: options.source,
      });
    }
    if (options?.source !== "cached") {
      const activeRow = await withRootRead(this, (operation) =>
        dispatch(operation, "getActiveSchema", this.graphId),
      );
      if (activeRow === undefined) {
        throw new ConfigurationError(
          "Planning requires an initialized schema.",
          {
            code: "EVOLUTION_SCHEMA_REQUIRED",
            graphId: this.graphId,
          },
        );
      }
      const storedSchema = parseSerializedSchema(activeRow.schema_doc);
      this.#evolutionPlanningSnapshot = {
        activeRow,
        storedSchema,
        baseline: this.#catchUpToStored(storedSchema),
      };
    }
    const snapshot = this.#evolutionPlanningSnapshot;
    if (snapshot === undefined) {
      throw new ConfigurationError(
        "No schema planning snapshot is cached. Plan from the database first.",
        {
          code: "EVOLUTION_SNAPSHOT_REQUIRED",
          graphId: this.graphId,
        },
      );
    }
    const plan = await prepareEvolutionPlan({
      baselineGraph: snapshot.baseline,
      baselineVersion: snapshot.activeRow.version,
      baselineHash: await activeSchemaHash(snapshot.activeRow),
      storedSchema: snapshot.storedSchema,
      extension,
    });
    return plan;
  }

  /** Reloads schema metadata after outer commit without applying or provisioning it. */
  async refreshSchema<TRefStore extends StoreCore<G>>(
    options?: RefreshSchemaOptions<TRefStore>,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    assertEvolutionOptions(options, ["ref", "minVersion"]);
    const minVersion = options?.minVersion;
    if (
      minVersion !== undefined &&
      (!Number.isSafeInteger(minVersion) || minVersion < 1)
    ) {
      throw new ConfigurationError(
        "minVersion must be a positive safe integer.",
        {
          code: "INVALID_MIN_SCHEMA_VERSION",
          minVersion,
        },
      );
    }
    if (
      minVersion !== undefined &&
      this.#schemaMetadata.schemaVersion === minVersion
    ) {
      syncStoreReplacementRef(options?.ref, this);
      return this;
    }
    // Reconciliation is read-only: missing bootstrap storage must never cause DDL.
    const active = await withRootRead(this, (operation) =>
      dispatch(operation, "getActiveSchema", this.graphId),
    );
    if (
      active === undefined ||
      (minVersion !== undefined && active.version < minVersion)
    ) {
      throw new ConfigurationError(
        "The minimum committed schema version is not visible.",
        {
          code: "SCHEMA_REFRESH_VERSION_UNAVAILABLE",
          graphId: this.graphId,
          minVersion,
          actualVersion: active?.version,
        },
      );
    }
    if (
      active.version === this.#schemaMetadata.schemaVersion &&
      (await activeSchemaHash(active)) === this.#schemaMetadata.schemaHash
    ) {
      syncStoreReplacementRef(options?.ref, this);
      return this;
    }
    assertFixedSchemaWorkingCopyAllows(this.#baseBackend, "refreshSchema");
    return this.#cloneWithGraph(
      this.#catchUpToStored(parseSerializedSchema(active.schema_doc)),
      options?.ref,
      await schemaMetadataFromRow(active),
    );
  }

  /**
   * Evolves the graph at runtime by merging a graph extension into the
   * current schema, atomically committing a new schema version, and
   * returning the `Store` for the merged graph.
   *
   * The `Store` is immutable — its registry, collections, and operation
   * contexts close over the graph at construction time. After `evolve()`
   * resolves, callers must use the returned Store (or the re-pointed
   * `ref.current`) for every subsequent operation in the same request. A
   * Store captured before the schema commit remains pinned to the old version,
   * and its next managed write is rejected by the schema fence.
   *
   * **Cost for purely additive extensions is proportional to schema
   * document size, not row count.** The commit is a single CAS write.
   * Tightening changes against existing graph-extension-declared kinds run
   * row-count probes for those affected kinds so populated kinds can
   * be rejected without a backfill.
   *
   * **Concurrent evolve recovery.** On `StaleVersionError`, refetch the
   * current active schema (or dereference your `StoreRef`),
   * reconstruct your `Store`, and re-call `evolve(extension)` against
   * the new store. Re-validation may now surface deterministic errors
   * (e.g., another caller just added a kind that collides with yours,
   * or redeclared one of yours with a different shape). Don't loop
   * blindly — surface the error.
   *
   * @param extension - Graph extension produced by
   *   `defineGraphExtension(...)`.
   * @param options.ref - Optional handle whose `current` is overwritten with
   *   the replacement before a successful call resolves. Code awaiting this
   *   call can use the returned Store or `ref.current` immediately. A
   *   previously captured Store is not mutated.
   *
   * @throws {GraphExtensionValidationError} when the extension is
   *   structurally invalid.
   * @throws {KindCollisionError} when an extension kind shadows a
   *   compile-time kind (code `KIND_COLLISION`).
   * @throws {IncompatibleChangeError} when a redeclared kind narrows
   *   in a way the existing rows can't satisfy
   *   (code `INCOMPATIBLE_CHANGE`).
   * @throws {MigrationError} (`reason: "custom-relation-removal"`) when
   *   the stored schema holds a relation whose meta-edge is not built in:
   *   the evolved schema would drop its last copy, which only an explicit
   *   `migrateSchema()` may do.
   * @throws {GraphExtensionUnresolvedEndpointError} when an edge
   *   endpoint references a kind that exists in neither the extension
   *   nor the host graph
   *   (code `GRAPH_EXTENSION_UNRESOLVED_ENDPOINT`).
   * @throws {StaleVersionError} when another writer has advanced the
   *   schema since this store was constructed; recovery as above.
   * @throws {SchemaContentConflictError} when a row already exists at
   *   the target version with a different content hash.
   */
  async evolve<TRefStore extends StoreCore<G>>(
    extension: GraphExtension,
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
      /**
       * When set, automatically run `materializeIndexes()` on the new
       * Store after the schema commit succeeds. Pass `{}` for default
       * behavior (all declared indexes, best-effort) or a populated
       * options object for finer control. Omit to defer materialization
       * to a later `materializeIndexes()` call.
       *
       * The schema-version write is NOT rolled back if materialization
       * produces failed entries — failure surfaces as
       * `EagerMaterializationError` thrown AFTER the new Store is
       * constructed and `ref.current` is updated, so the caller can
       * recover via the ref handle.
       *
       * What materialization refuses before its first statement — a
       * backend without the materialization primitives, a `kinds` entry
       * the evolved graph does not declare, or a declaration the backend's
       * `dateIndexExpressions` capability cannot build — is refused before
       * the schema commit instead, so no version is written. Eager
       * materialization then builds the indexes of the schema this call
       * committed (or, for a no-op evolve, the schema it caught up to), not
       * a schema another writer committed afterwards.
       */
      eager?: MaterializeIndexesOptions;
    }>,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    assertFixedSchemaWorkingCopyAllows(this.#baseBackend, "evolve");
    // Catch up to the persisted state first (extension AND deprecated
    // set). Without this, a stale store applying an extension on top
    // of an out-of-date baseline would make ensureSchema diff against
    // the persisted schema and either treat missing-locally kinds as
    // removed (breaking MigrationError) or silently drop another
    // writer's deprecation flags. The CAS guard inside
    // commitSchemaVersion still serializes the actual commit. If the
    // stored extension redefines a local extension kind with a
    // different shape, classifyModifications throws
    // IncompatibleChangeError here — surfacing the divergence rather
    // than overwriting.
    const { activeRow, storedSchema, baseline } =
      await this.#loadCaughtUp("evolve");

    // Merge first so the "I evolved with the same extension again"
    // hot path short-circuits before we walk every property in
    // `classifyModifications`. The merge itself canonicalEqual-checks
    // and returns the input graph unchanged for no-op re-evolves.
    const merged = mergeGraphExtension(baseline, extension);

    // An eager materialization refuses some calls before its first
    // statement (missing primitives, an unknown kind, a date index the
    // backend cannot build). Refuse them here, before the schema commit,
    // rather than after it has changed the schema and the caller can no
    // longer tell it did. `#runEagerOrThrow` then materializes this same
    // `merged` graph, so the verdict cannot be invalidated by a schema
    // another writer commits in between.
    if (options?.eager !== undefined) {
      preflightIndexMaterialization(
        { graph: merged, graphId: this.graphId, backend: this.#baseBackend },
        options.eager,
      );
    }

    // No-op evolve (extension already applied to the persisted state):
    // skip the schema commit. We compare against `baseline` (the
    // caught-up graph), not `this.#graph` (the local one). When
    // another writer has just committed the same extension, the local
    // store is stale — `baseline !== this.#graph` — but the merge is
    // still a structural no-op, so re-committing would only churn the
    // schema version. When the local store is also fresh
    // (`baseline === this.#graph`) we return `this` so repeated
    // `evolve(sameExt)` calls keep warm registry,
    // collection, and query caches; otherwise we return a clone
    // wrapping the caught-up baseline so `introspect()` reflects the
    // persisted version. Eager still runs in either case because the
    // contract is "schema committed AND indexes materialized" — the
    // local DB may have unmaterialized indexes even when the local
    // graph hasn't changed (restart-parity flow, prior failed
    // materialize).
    if (merged === baseline) {
      if (baseline === this.#graph) {
        syncStoreReplacementRef(options?.ref, this);
        if (options?.eager !== undefined) {
          await this.#runEagerOrThrow(
            { graph: merged, schemaVersion: activeRow.version },
            options.eager,
          );
        }
        return this;
      }
      const caughtUp = this.#cloneWithGraph(
        baseline,
        options?.ref,
        await schemaMetadataFromRow(activeRow),
      );
      if (options?.eager !== undefined) {
        await this.#runEagerOrThrow(
          { graph: merged, schemaVersion: activeRow.version },
          options.eager,
        );
      }
      return caughtUp;
    }

    // Classification gates the schema commit. Same-shape re-evolves
    // already short-circuited above; here we know there's at least
    // one delta. Additive changes produce `allowed` deltas (no entry);
    // tightening changes produce `requireEmpty` entries that we
    // promote to incompatible only when the kind has rows; genuinely
    // incompatible changes (REMOVE_PROPERTY, TYPE_CHANGE) are
    // rejected unconditionally.
    // A kind cannot be re-added while its cleanup is still queued. The rows
    // of the previous incarnation are still in the base relations, and reads
    // filter only by (graph_id, kind) — there is no schema-generation
    // boundary — so re-adding makes them visible again alongside whatever the
    // new incarnation writes. Worse, `materializeRemovals` then declines the
    // queued row (the kind is live), so those rows are never reclaimed.
    //
    // The documented cycle is remove -> materializeRemovals -> re-add, which
    // this leaves untouched. Blocking here rather than at cleanup time keeps
    // the diagnosis where the caller can act on it.
    await this.#assertNoPendingRemovalFor(merged, baseline);

    const baselineDocument = baseline.extension ?? Object.freeze({});
    const classification = classifyModifications(baselineDocument, extension);
    if (classification.incompatible.length > 0) {
      throw new IncompatibleChangeError(
        classification.incompatible,
        this.graphId,
      );
    }
    // Extension `evolve()` used to pass ontology through `classifyModifications`
    // unclassified — that function's own docblock explains why (ontology is out
    // of its scope by design). The ontology half is classified here instead,
    // against the exact after-document the commit is about to publish.
    const schemaTighteningPreflight = prepareStoreVerbSchemaTighteningPreflight(
      {
        verb: "store.evolve()",
        graphId: this.graphId,
        fromVersion: activeRow.version,
        toVersion: activeRow.version + 1,
        before: storedSchema,
        after: serializeSchemaPreservingUnknownFields(
          merged,
          activeRow.version + 1,
          storedSchema,
        ),
      },
    );
    const identityCandidate =
      merged.identity === undefined ?
        undefined
      : this.#cloneWithGraph(merged, undefined);

    // Commit via `commitNewSchemaVersion` directly (the row-returning
    // sibling of `migrateSchema`). The classification step above is the
    // authoritative compatibility gate — `ensureSchema`'s
    // `isBackwardsCompatible` check would over-restrict ADD-required-
    // on-empty / TIGHTEN-on-empty modifications that the classifier
    // already approved.
    // Check the identity relations BEFORE the schema-commit transaction: a
    // missing ledger is refused here rather than surfacing as a raw "no such
    // table" from inside the commit. Any DERIVED relation the transition still
    // owes comes back as DDL and is issued inside the commit transaction
    // below, so an evolution that fails or is refused leaves nothing behind.
    const identityProvisioning =
      identityCandidate === undefined ? undefined : (
        await ensureIdentityStorageOnAdoptedBaseSchema(
          this.#baseBackend,
          this.#sqlSchema(),
          {
            graphId: this.graphId,
            enablement: false,
            // The evolved graph's registry — the one the candidate's own
            // preflight rebuilds through, so the predicate and the fill agree
            // on which assertions count.
            registry: buildKindRegistry(merged),
          },
        )
      );
    // Ordering — and the "ontology before identity" reasoning — is spelled
    // once, at `composeSchemaCommitPreflight` in `../schema/manager`.
    const preflight = planSchemaCommitPreflight({
      structural: (target) =>
        assertEvolvedSchemaRequiredKindsEmpty(
          target,
          this.graphId,
          classification,
        ),
      edgeMatchIdentity: undefined,
      tightening: schemaTighteningPreflight,
      identity:
        identityCandidate === undefined ? undefined : (
          (operation: Operation<SchemaCommitPreflightBackend>) =>
            identityCandidate.identitySchemaPreflight(
              operation,
              identityProvisioning?.provisionInCommit ?? [],
            )
        ),
    });
    const committed =
      preflight === undefined ?
        classification.requireEmpty.length > 0 ?
          await commitEvolvedSchemaWhenRequiredKindsAreEmpty(
            this.#backend,
            merged,
            activeRow.version,
            classification,
            storedSchema,
          )
        : await commitNewSchemaVersion(
            this.#backend,
            merged,
            activeRow.version,
            storedSchema,
          )
      : await commitNewSchemaVersionWithPreflight(
          this.#backend,
          merged,
          activeRow.version,
          preflight,
          storedSchema,
        );
    // Provision per-field vector tables + durable markers for any embedding
    // fields this evolution introduced (idempotent for fields that already
    // existed). `evolve()` is a privileged migrator path — it commits schema
    // versions and runs index DDL in eager mode — so emitting the table DDL
    // here mirrors how `createStoreWithSchema` provisions at first boot, and
    // keeps a runtime write to a freshly-added embedding field from hitting
    // an unmaterialized slot. The shared fulltext table needs no such step
    // (one table for all kinds); vectors are per-`(kind, field)`.
    await materializeVectorContributions(this.#backend, merged);
    const evolved = this.#cloneWithGraph(
      merged,
      options?.ref,
      await schemaMetadataFromRow(committed),
    );
    if (options?.eager !== undefined) {
      await this.#runEagerOrThrow(
        { graph: merged, schemaVersion: committed.version },
        options.eager,
      );
    }
    return evolved;
  }

  /**
   * `evolve`'s eager materialization of exactly the graph it preflighted
   * and the schema version that graph was committed (or caught up) at.
   * Unlike the public `materializeIndexes()`, it does not reload the active
   * schema: a later writer's version may carry declarations the preflight
   * never saw.
   */
  async #runEagerOrThrow(
    preflighted: Readonly<{ graph: G; schemaVersion: number }>,
    eager: MaterializeIndexesOptions,
  ): Promise<void> {
    const result = await materializeIndexesImpl(
      {
        graph: preflighted.graph,
        graphId: this.graphId,
        backend: this.#baseBackend,
        schemaVersion: preflighted.schemaVersion,
      },
      eager,
    );
    if (result.results.some((entry) => entry.status === "failed")) {
      throw new EagerMaterializationError(result, this.graphId);
    }
  }

  /**
   * Marks the named node and edge kinds as soft-deprecated. Surfaces in
   * `store.introspect().deprecatedKinds` for introspection (codegen,
   * UI tooling, lints) but does not gate reads, writes, or queries —
   * deprecation is a signal, not a removal.
   *
   * Atomically commits a new schema version through the same primitive
   * `evolve()` uses, so concurrent deprecate/evolve calls produce
   * `StaleVersionError | SchemaContentConflictError` race losers that
   * the caller refetches and retries. Idempotent: re-deprecating a
   * kind that's already marked is a no-op (no version bump).
   *
   * @param names - Node or edge kind names to mark as deprecated.
   * @param options.ref - Optional handle to be re-pointed to the replacement
   *   Store before a successful call resolves, mirroring `evolve()`.
   *
   * @throws {ConfigurationError} on `DEPRECATE_BEFORE_INITIALIZE` (no
   *   schema yet) or `DEPRECATE_UNKNOWN_KIND` (name not on the graph).
   * @throws {StaleVersionError} when another writer has advanced the
   *   schema since this store was constructed; refetch and retry per
   *   the same recipe `evolve()` documents.
   * @throws {SchemaContentConflictError} when a row already exists at
   *   the target version with a different content hash.
   */
  async deprecateKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{ ref?: StoreRef<TRefStore> }>,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    return this.#updateDeprecatedKinds("add", names, options);
  }

  /**
   * Reverses `deprecateKinds(...)` for the named kinds. Same race +
   * idempotency semantics: removing a name that isn't currently
   * deprecated is a no-op for that name (the call as a whole is a
   * no-op only if every name was already absent).
   *
   * @param names - Node or edge kind names to remove from the
   *   deprecated set.
   * @param options.ref - Optional handle to be re-pointed to the replacement
   *   Store before a successful call resolves.
   *
   * @throws {ConfigurationError} on `DEPRECATE_BEFORE_INITIALIZE`.
   * @throws {StaleVersionError} on a CAS race with another writer.
   * @throws {SchemaContentConflictError} on a same-version content
   *   conflict.
   */
  async undeprecateKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{ ref?: StoreRef<TRefStore> }>,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    return this.#updateDeprecatedKinds("remove", names, options);
  }

  /**
   * Runs `CREATE INDEX` DDL for the indexes declared on this graph and
   * records per-deployment status in `typegraph_index_materializations`.
   * The status table is per-database (two replicas of the same
   * `schema_doc` are still two different databases for DDL purposes),
   * so the same call against two replicas materializes independently.
   *
   * Idempotent. Re-running the verb against an already-materialized
   * index is a no-op (`status: "alreadyMaterialized"`). Postgres uses
   * `CREATE INDEX CONCURRENTLY` so live tables never take an
   * `AccessExclusiveLock`. SQLite is single-writer regardless.
   *
   * Best-effort by default: a failed index records `status: "failed"`
   * with the error and the loop continues. Pass `{ stopOnError: true }`
   * to halt on the first failure.
   *
   * @param options.kinds - Restrict to indexes whose `kind` is in this
   *   set. Throws `ConfigurationError` (`code:
   *   "MATERIALIZE_UNKNOWN_KIND"`) if any name doesn't match a known
   *   compile-time or extension kind.
   * @param options.stopOnError - Halt on first failure. Default false.
   *
   * @throws {ConfigurationError} `MATERIALIZE_BACKEND_UNSUPPORTED` if
   *   the backend lacks `executeDdl`, `getIndexMaterialization`, or
   *   `recordIndexMaterialization`; `MATERIALIZE_UNKNOWN_KIND` for an
   *   unknown kind name; `MATERIALIZE_BEFORE_INITIALIZE` if the store
   *   has no schema yet.
   */
  async materializeIndexes(
    options?: MaterializeIndexesOptions,
  ): Promise<MaterializeIndexesResult> {
    const { activeRow, baseline } = await this.#loadCaughtUp("materialize");
    return materializeIndexesImpl(
      {
        graph: baseline,
        graphId: this.graphId,
        backend: this.#baseBackend,
        schemaVersion: activeRow.version,
      },
      options ?? {},
    );
  }

  /**
   * Materializes TypeGraph's own base-relation indexes
   * (`SYSTEM_INDEX_DECLARATIONS`) against the live database.
   *
   * Bootstrap DDL runs only on first boot, so a system index shipped in a
   * newer library version never reaches an already-initialized database on
   * its own. `createStoreWithSchema` runs this automatically; deployments
   * that boot with plain `createStore` / `createVerifiedStore` (zero-DDL by
   * contract) adopt new system indexes by calling this once under a role
   * that may run DDL. Same status-table, drift-signature, and Postgres
   * `CREATE INDEX CONCURRENTLY` claim semantics as `materializeIndexes`.
   */
  async materializeSystemIndexes(
    options?: MaterializeSystemIndexesOptions,
  ): Promise<MaterializeIndexesResult> {
    const { activeRow } = await this.#loadCaughtUp("materialize");
    return materializeSystemIndexesImpl(
      {
        backend: this.#baseBackend,
        graphId: this.graphId,
        schemaVersion: activeRow.version,
      },
      options ?? {},
    );
  }

  /**
   * Recreate a vector field's per-field storage at its current declared
   * dimension, then optionally re-embed existing rows.
   *
   * Use this after changing a field's `embedding(N)` to `embedding(M)` (e.g. a
   * new embedding model): the stored N-dim vectors are invalid under the new
   * dimension and must be recomputed, not converted. This drops and recreates
   * the per-`(graphId, kind, field)` table at the new dimension — a brief
   * window where the field returns no vector hits — resets its materialization
   * marker, then, when `options.embed` is supplied, pages the kind's nodes,
   * calls `embed(batch)`, and upserts the returned vectors. Without `embed`,
   * storage is recreated empty and the caller re-embeds via normal
   * `update()` / `upsertEmbedding` writes.
   *
   * @throws {ConfigurationError} when the backend has no vector strategy or
   *   cannot execute DDL, or `(kind, fieldPath)` is not a declared embedding.
   */
  async reembedVectorField(
    kind: string,
    fieldPath: string,
    options?: ReembedVectorFieldOptions,
  ): Promise<ReembedVectorFieldResult> {
    // Validate up front, before any drop/recreate side effects.
    if (
      options?.batchSize !== undefined &&
      (!Number.isInteger(options.batchSize) || options.batchSize <= 0)
    ) {
      throw new RangeError(
        `reembedVectorField batchSize must be a positive integer, got: ${options.batchSize}`,
      );
    }
    const { activeRow, baseline } = await this.#loadCaughtUp("reembed");
    const backend = this.#baseBackend;
    const strategy = backend.vectorStrategy;
    if (strategy === undefined) {
      throw new ConfigurationError(
        "reembedVectorField requires a backend with a vector strategy and executeDdl.",
        {
          backend: backend.dialect,
          capability: "vector",
          operation: "reembed",
        },
      );
    }
    const declaration = await withRootWrite(this, async (source) => {
      if (!hasStatement(source, "executeDdl")) {
        throw new ConfigurationError(
          "reembedVectorField requires a backend with a vector strategy and executeDdl.",
          {
            backend: operationFacts(source).dialect,
            capability: "vector",
            operation: "reembed",
          },
        );
      }
      const declaration = (baseline.indexes ?? []).find(
        (candidate): candidate is VectorIndexDeclaration =>
          candidate.entity === "vector" &&
          candidate.kind === kind &&
          candidate.fieldPath === fieldPath,
      );
      if (declaration === undefined) {
        throw new ConfigurationError(
          `No embedding field "${kind}.${fieldPath}" is declared in the active schema.`,
          { kind, fieldPath, operation: "reembed" },
        );
      }

      const slot: VectorSlot = {
        graphId: this.graphId,
        nodeKind: kind,
        fieldPath,
        dimensions: declaration.dimensions,
        metric: declaration.metric,
        indexType: declaration.indexType,
      };

      // Recreate storage at the new dimension: drop, then re-create the per-
      // field table the strategy owns (libSQL/sqlite-vec also (re)create their
      // index/vtable here; pgvector's index is built via createVectorIndex
      // below). `ensureVectorSlotContribution({ force: true })` re-runs the
      // table DDL AND re-stamps the durable contribution marker at the new
      // signature, bypassing the drift-guard — this is the sanctioned shape
      // change. Without the marker reset, the post-reembed runtime assert would
      // see a stale marker and refuse every write. Backends without the marker
      // method (custom, pre-#135) fall back to raw recreate DDL.
      for (const ddl of strategy.buildDropStorage(slot)) {
        await dispatch(source, "executeDdl", ddl);
      }
      const requiresRawRecreate = !hasStatement(
        source,
        "ensureVectorSlotContribution",
      );
      if (requiresRawRecreate) {
        for (const contribution of strategy.ownedTables(slot)) {
          for (const ddl of contribution.createDdl) {
            await dispatch(source, "executeDdl", ddl);
          }
        }
      } else {
        await dispatch(source, "ensureVectorSlotContribution", slot, {
          force: true,
        });
      }

      // Whether this backend would actually materialize an ANN index for the
      // declared slot — brute-force-only ("none") slots and index types the
      // backend doesn't advertise are skipped. Gates both the index (re)build
      // and the materialization-marker reset below so they stay in lockstep.
      const declaredIndexMaterializes =
        declaration.indexType !== "none" &&
        operationFacts(source).capabilities.vector?.indexTypes.includes(
          declaration.indexType,
        ) === true;

      // (Re)build the ANN index with the field's DECLARED tuning. The table was
      // just recreated above, so createVectorIndex's own ensure is a safe no-op
      // even if the latch is stale.
      if (
        declaredIndexMaterializes &&
        hasStatement(source, "createVectorIndex")
      ) {
        await dispatch(source, "createVectorIndex", {
          graphId: this.graphId,
          nodeKind: kind,
          fieldPath,
          dimensions: declaration.dimensions,
          metric: declaration.metric,
          indexType: declaration.indexType,
          indexParams: {
            m: declaration.indexParams.m,
            efConstruction: declaration.indexParams.efConstruction,
            ...(declaration.indexParams.lists === undefined ?
              {}
            : { lists: declaration.indexParams.lists }),
          },
        });
      }

      // Reset the index-materialization marker so a later materializeIndexes()
      // sees the new-dimension signature as already materialized, not as drift.
      if (
        declaredIndexMaterializes &&
        hasStatement(source, "recordIndexMaterialization")
      ) {
        const tableName = strategy.tableName(this.graphId, kind, fieldPath);
        const signature = await computeIndexSignature(
          operationFacts(source).dialect,
          tableName,
          declaration,
        );
        const now = nowIso();
        await dispatch(source, "recordIndexMaterialization", {
          indexName: vectorStatusKey(this.graphId, declaration.name),
          graphId: this.graphId,
          entity: "vector",
          kind,
          signature,
          schemaVersion: activeRow.version,
          attemptedAt: now,
          materializedAt: now,
          error: undefined,
        });
      }
      return declaration;
    });

    if (options?.embed === undefined) {
      return { recreated: true, reembedded: 0 };
    }

    const canUpsertEmbedding = await withRootRead(this, (source) =>
      Promise.resolve(hasStatement(source, "upsertEmbedding")),
    );
    if (!canUpsertEmbedding) {
      throw new ConfigurationError(
        "reembedVectorField with an `embed` callback requires a backend that supports upsertEmbedding.",
        {
          backend: backend.dialect,
          capability: "vector",
          operation: "reembed",
        },
      );
    }

    // Re-embed: page the kind's nodes, compute vectors, upsert. Offset paging
    // is stable because upserts target the per-field table, not the nodes table.
    const batchSize = options.batchSize ?? DEFAULT_REEMBED_BATCH_SIZE;
    const collection = this.getNodeCollectionOrThrow(kind);
    let reembedded = 0;
    let offset = 0;
    for (;;) {
      const batch = (await collection.find({
        limit: batchSize,
        offset,
      })) as readonly Node[];
      if (batch.length === 0) break;
      const vectors = await options.embed(batch);
      await withRootWrite(this, async (source) => {
        for (const node of batch) {
          const embedding = vectors.get(node.id);
          if (embedding === undefined) continue;
          await dispatch(source, "upsertEmbedding", {
            graphId: this.graphId,
            nodeKind: kind,
            nodeId: node.id,
            fieldPath,
            embedding,
            dimensions: declaration.dimensions,
            metric: declaration.metric,
            indexType: declaration.indexType,
          });
          reembedded += 1;
        }
      });
      offset += batch.length;
      if (batch.length < batchSize) break;
    }
    return { recreated: true, reembedded };
  }

  /**
   * Diagnostic: compare each contribution currently expected by this graph
   * and the backend strategies with its durable marker and the physical
   * catalog. Reports detected unusable contributions, including a recorded
   * failed materialization whose absent table agrees with the marker.
   * Contributions with neither marker nor table and retired marker rows are
   * omitted, so an empty array is not proof that storage was initialized.
   *
   * Opening a store never probes the catalog — `ensureRuntimeContributions`
   * and the runtime asserts short-circuit on a per-instance signature cache
   * and then on the marker row alone, which is the right default for a hot
   * path. The cost is that a database whose contribution tables were dropped
   * out of band (a partial restore, a hand-run `DROP`, a schema-scoped
   * restore that missed them) opens completely clean and then fails at the
   * first read or write that depends on the affected slot. This is the
   * explicit, operator-invoked check for that state; it is not, and should not
   * become, a boot step.
   *
   * Purely read-only: one existence query per distinct contribution table
   * plus one marker read per graph, no DDL and no writes, so it is safe to
   * run under a least-privilege runtime role and safe to run on a live
   * store. Each entry carries identity resolved from the active contribution
   * declaration and matching the marker contract, so callers can route to a
   * repair without reconstructing any internal naming contract.
   *
   * Route on `state`, NOT on whether the entry is a vector slot: the
   * repairs differ per state and the wrong one destroys data.
   * {@link Store.reembedVectorField} drops and recreates storage, so
   * applying it to a `missing-marker` — table intact, only the marker
   * wrong — discards every embedding to fix bookkeeping. See
   * {@link ContributionDiagnostic} and the per-state repair tables in the
   * troubleshooting guide.
   *
   * Vector slots are enumerated from the graph's declared embedding fields
   * and are considered only when the backend advertises vector support; a
   * backend without it never materialized them, so there is nothing to
   * compare. Current fulltext contributions are always considered. For a
   * readiness check, first construct the Store through a verified attach so
   * initialization is established independently.
   *
   * @throws {ConfigurationError} when the backend cannot probe its own
   *   catalog. Reporting "no problems found" on a backend that never
   *   looked would be the one answer this diagnostic must never give.
   */
  async verifyContributions(): Promise<readonly ContributionDiagnostic[]> {
    const backend = this.#baseBackend;
    requireExtras(
      CONTRIBUTION_HEALTH,
      this.#contributionHealth,
      "contribution verify",
      () => {
        throw new ConfigurationError(
          "verifyContributions requires a backend that can probe its catalog " +
            "for contribution tables.",
          {
            backend: backend.dialect,
            capability: "contributions",
            operation: "verify",
          },
        );
      },
    );
    const { verifyContributions: verify } = bindExtra(
      backend,
      this.#contributionHealth.extras.verifyContributions,
      CONTRIBUTION_HEALTH.id,
    );
    const vectorSlots =
      backend.capabilities.vector?.supported === true ?
        resolveGraphVectorSlots(this.#graph)
      : [];
    return verify(this.graphId, vectorSlots);
  }

  /**
   * Read-only diagnostic: every claim axis this graph's data ALREADY contends
   * for — a scoped unique key two live nodes hold, an id live under both kinds
   * of a `disjointWith` pair, or a declared edge cardinality two live edges
   * exceed.
   *
   * The claim relations refuse a second claimant from the first write after
   * upgrade onward, but they repair nothing that predates them: a database that
   * carried a violation keeps carrying it until a write touches that axis, and
   * is then refused with the ordinary typed error naming the incumbent. This is
   * how an operator sees that state before a user does.
   *
   * Reports; never repairs. Which of two live claimants keeps the axis is a
   * data-loss decision that belongs to the operator.
   *
   * Declarations are resolved from the active persisted schema, not this
   * Store's construction-time graph snapshot. A Store left stale by another
   * instance's `evolve()` therefore audits the constraints that currently
   * govern the database instead of returning a false clean report.
   *
   * @throws {ConfigurationError} `CONSTRAINT_FENCE_AUDIT_UNSUPPORTED` when the
   *   backend cannot run the audit — an empty report from a backend that never
   *   looked is indistinguishable from a clean database.
   */
  async verifyConstraintFences(): Promise<readonly ConstraintFenceViolation[]> {
    const activeRow = await withRootRead(this, (operation) =>
      dispatch(operation, "getActiveSchema", this.graphId),
    );
    const graph =
      activeRow === undefined ?
        this.#graph
      : this.#catchUpToStored(parseSerializedSchema(activeRow.schema_doc));
    const registry =
      graph === this.#graph ? this.#registry : buildKindRegistry(graph);
    return verifyConstraintFencesImpl({
      graph,
      registry,
      graphId: this.graphId,
      backend: this.#baseBackend,
      batchPointRead: this.#batchPointRead,
    });
  }

  /**
   * Non-destructively repairs contribution states whose physical storage can
   * be preserved: `missing-marker` and `failed-materialization`.
   * `orphaned-marker` and `stale` findings are returned as
   * `requires-rebuild`; this method never drops contribution tables or
   * fabricates the data needed to rebuild them.
   *
   * The repair re-audits inside the backend and resolves every declaration
   * from the committed schema. Callers do not supply diagnostics, physical
   * names, or DDL. A stale Store is caught up to the active persisted graph
   * before its vector slots are enumerated, so repair does not use declarations
   * from the Store's stale in-memory graph snapshot.
   *
   * @throws {ConfigurationError} when no schema has been initialized or the
   *   backend cannot probe and repair strategy-owned contributions.
   */
  async repairContributions(): Promise<ContributionRepairResult> {
    const backend = this.#baseBackend;
    requireExtras(
      CONTRIBUTION_HEALTH,
      this.#contributionHealth,
      "contribution repair",
      () => {
        throw new ConfigurationError(
          "repairContributions requires a backend that can probe and repair " +
            "strategy-owned contribution tables.",
          {
            backend: backend.dialect,
            capability: "contributions",
            operation: "repair",
          },
        );
      },
    );
    const { repairContributions: repair } = bindExtra(
      backend,
      this.#contributionHealth.extras.repairContributions,
      CONTRIBUTION_HEALTH.id,
    );

    const { baseline } = await this.#loadCaughtUp("repair");
    const vectorSlots =
      backend.capabilities.vector?.supported === true ?
        resolveGraphVectorSlots(baseline)
      : [];
    return repair(this.graphId, vectorSlots);
  }

  /**
   * Read-only readiness check for the search projections: are dependent reads
   * and writes coherent with the graph right now, or are they about to hit a
   * degraded index?
   *
   * The read-only half of {@link Store.repairContributions}, and the
   * bottom rung of the contribution health ladder — probe (read) →
   * `repairContributions()` (incremental, non-destructive) →
   * {@link Store.rebuildContribution} (destructive full reset). It shares
   * the detection logic of the other two exactly: a second implementation
   * would be free to disagree with the one the hot-path gate consults,
   * and a health check that disagrees with the gate is worse than none.
   *
   * Writes nothing — no DDL, no marker writes, no effect on the
   * per-instance caches the hot path relies on — so it is safe on a read
   * path, on a replica, and under a least-privilege role. That is the
   * whole reason it exists: the alternative for a caller who wants to
   * know whether search is ready was to run `repairContributions()`, a
   * write with repair side effects, and hope.
   *
   * One entry per search projection that this graph actually declares
   * contributions for. A projection with none is omitted rather than
   * reported `ready`, so an empty `entries` array means "nothing to
   * assess" — never "assessed and healthy". Use
   * {@link Store.verifyContributions} for the structured per-table
   * diagnostics behind a `degraded` entry.
   *
   * @throws {ConfigurationError} when the backend provisions
   *   contributions but cannot probe its own catalog. Answering `ready`
   *   without having looked is the one answer this method must never
   *   give. A backend with no contribution machinery at all has nothing
   *   to assess and resolves to empty entries instead.
   */
  async probeContributions(): Promise<ContributionProbeResult> {
    const backend = this.#baseBackend;
    const probeVerdict = this.#contributionHealth.extras.probeContributions;
    if (!probeVerdict.present) {
      if (backend.capabilities.contributions?.supported !== true) {
        return { entries: [] };
      }
      throw new ConfigurationError(
        "probeContributions requires a backend that can probe its catalog " +
          "for contribution tables.",
        {
          backend: backend.dialect,
          capability: "contributions",
          operation: "probe",
        },
      );
    }
    const { probeContributions: probe } = bindExtra(
      backend,
      probeVerdict,
      CONTRIBUTION_HEALTH.id,
    );

    // The graph snapshot this Store holds, deliberately not a catch-up
    // read: the probe must stay read-only, and `#loadCaughtUp` commits
    // schema work. A Store whose in-memory graph has fallen behind
    // reports on the slots it believes are declared, which is the same
    // set its own reads and writes will use.
    const vectorSlots =
      backend.capabilities.vector?.supported === true ?
        resolveGraphVectorSlots(this.#graph)
      : [];
    const entries = await probe(this.graphId, vectorSlots);
    const revision = await this.revisionNow();
    return {
      ...(revision === undefined ? {} : { graphRevision: revision }),
      entries,
    };
  }

  /**
   * Destructively rebuilds one search projection for THIS graph: clears the
   * graph's rows from the projection's storage, recreates that storage from
   * the current DDL when recreating it is safe, reconstructs the content
   * from the node rows, and stamps the durable marker at the current
   * signature.
   *
   * **Scoped to this graph.** The fulltext table is one physical table
   * holding every graph's rows, keyed by `graph_id`, and this method is
   * fenced per graph — so it removes only this graph's rows
   * (`DELETE ... WHERE graph_id`, the same statement `clear()` uses) and
   * escalates to dropping and recreating the table only when no other graph
   * has rows in it. That drop is the one repair for storage provisioned at a
   * shape the current DDL no longer produces; when another graph's content
   * is in the way it is refused
   * ({@link ContributionRebuildUnsupportedError}, reason
   * `shared-storage-in-use`) rather than taken, because fulltext content is
   * reconstructed from a graph's own nodes through its own schema and no
   * other process can put back what the drop would destroy.
   *
   * The top rung of the health ladder, and the repair
   * {@link Store.repairContributions} deliberately refuses to perform.
   * Never reachable from that method — a `stale` contribution's table
   * exists at the *old* shape, so the ordinary ensure path's idempotent
   * `CREATE ... IF NOT EXISTS` no-ops and re-stamping the marker there
   * would leave it blessing a table whose shape is wrong, which is
   * exactly what the drift guard exists to prevent. Only a recreate makes
   * the ensure meaningful, and destroying content is a decision stated at
   * the call site rather than reached through a flag named `force`.
   *
   * **This destroys this graph's index content.** For `"fulltext"` nothing
   * is permanently lost: the searchable content is derived from node
   * properties TypeGraph already stores, so the refill reconstructs it in
   * the same transaction. Nodes whose stored `props` cannot be read as an
   * object are counted in `skipped` and are absent from the rebuilt index —
   * `store.search.rebuildFulltext()` reports their ids individually.
   *
   * Atomic: the clear (or drop), recreate, refill, and stamp all run inside
   * one transaction under the same per-graph fence as a schema commit, plus
   * a database-scoped advisory lock serializing this contribution's DDL
   * across graphs, so an interrupted rebuild leaves the contribution exactly
   * as it was rather than attested-but-empty.
   *
   * The cost differs by path, and only one of them is a maintenance-window
   * operation. A rebuild that drops and recreates the shared table takes
   * `ACCESS EXCLUSIVE` on it before deciding to — the verdict "no other
   * graph has rows here" is only sound under the exclusion the drop needs —
   * so on PostgreSQL every graph's fulltext writers wait for the whole
   * refill. That was already true of the drop itself, which holds the same
   * lock to commit; the exclusion now merely starts a few statements
   * earlier. The graph-scoped path takes no table lock at all: its
   * `DELETE ... WHERE graph_id` is transactional and touches only this
   * graph's rows, so it never makes another graph's writers wait.
   * `store.search.rebuildFulltext()` remains the incremental, resumable way
   * to refresh content when the storage shape is fine.
   *
   * @throws {ContributionRebuildUnsupportedError} for `"vector"`, always:
   *   TypeGraph stores the vectors callers supply and never the inputs
   *   that produced them, so embeddings exist only in the storage a
   *   rebuild would drop and there is nothing to reconstruct them from.
   *   `store.reembedVectorField(kind, fieldPath, { embed })` is the
   *   sanctioned destructive path — it takes the callback that can
   *   regenerate what the drop destroys. Also thrown when the active
   *   strategy declares no teardown DDL, when the backend has no
   *   transactional schema fence to make the sequence atomic, and when the
   *   recorded shape is stale but the storage that would have to be
   *   recreated holds another graph's rows (`shared-storage-in-use`). Every
   *   one of these refuses before anything is dropped or deleted.
   * @throws {ConfigurationError} when the backend cannot rebuild
   *   strategy-owned contributions at all.
   */
  async rebuildContribution(
    scope: ContributionRebuildScope,
    options?: RebuildContributionOptions,
  ): Promise<ContributionRebuildResult> {
    const backend = this.#baseBackend;
    requireExtras(
      CONTRIBUTION_HEALTH,
      this.#contributionHealth,
      "contribution rebuild",
      () => {
        throw new ConfigurationError(
          "rebuildContribution requires a backend that can drop, recreate, " +
            "and re-stamp strategy-owned contribution tables.",
          {
            backend: backend.dialect,
            capability: "contributions",
            operation: "rebuild",
          },
        );
      },
    );
    const { rebuildContribution: rebuild } = bindExtra(
      backend,
      this.#contributionHealth.extras.rebuildContribution,
      CONTRIBUTION_HEALTH.id,
    );

    // Catch up first: a rebuild recreates storage from the CURRENT
    // declarations, so running it against a stale in-memory graph would
    // provision the shape this Store remembers rather than the one the
    // committed schema asks for.
    await this.#loadCaughtUp("rebuild");
    const registry = this.#registry;
    const graphId = this.graphId;
    return rebuild(
      graphId,
      scope,
      async (transaction: StoreTransactionBackend) => {
        // This callback only knows how to reconstruct fulltext content, and
        // the port's contract is that implementations refuse `"vector"`
        // before reaching it. Restate that here rather than trusting it: a
        // backend that accepted the scope anyway would have this write
        // fulltext rows over storage it had just dropped for another
        // projection, which is worse than the refusal it skipped.
        if (scope !== "fulltext") {
          throw new ContributionRebuildUnsupportedError(
            "vector-source-unavailable",
            { graphId, contribution: scope, backend: backend.dialect },
          );
        }
        // The engine opened this transaction for the rebuild: its session
        // opens here, and the refill is its one operation.
        return withDirectSession(transaction, async (operation) => {
          const result = await repopulateFulltextInTransaction(
            { graphId, registry },
            operation,
            options?.pageSize === undefined ?
              {}
            : { pageSize: options.pageSize },
          );
          return {
            processed: result.processed,
            repopulated: result.upserted,
            skipped: result.skipped,
          };
        });
      },
    );
  }

  /**
   * Removes extension kinds from the schema with cascading edge and
   * ontology cleanup. Two-phase by design:
   *
   *   1. **Schema commit (this method).** Validates the removal,
   *      rebuilds the persisted extension without the named kinds
   *      (and without extension edges that lose their last endpoint),
   *      CAS-commits the new schema version, and queues
   *      per-deployment data-cleanup status. Millisecond budget.
   *   2. **Data cleanup (`materializeRemovals`).** Deletes the orphan
   *      rows from the nodes/edges tables. Bounded by row count.
   *
   * Pass `{ eager: {} }` to run the data-cleanup pass inline with
   * default options, or `{ eager: { ... } }` to scope it; otherwise
   * call `materializeRemovals()` later.
   *
   * Idempotent: removing a name that doesn't exist is a no-op (no
   * version bump). Removing an extension kind referenced by a compile-
   * time edge or ontology relation throws `KindHasReferentsError`.
   * Removing a compile-time kind throws `RemoveCompileTimeKindError` —
   * compile-time kinds are removed by recompiling and redeploying.
   *
   * @throws {RemoveCompileTimeKindError} when `names` includes a
   *   compile-time kind.
   * @throws {KindHasReferentsError} when an extension kind being
   *   removed is referenced by a compile-time declaration.
   * @throws {MigrationError} (`reason: "ontology-tightening-violated"`)
   *   when a surviving kind was assignable to an edge endpoint only through
   *   a removed kind and a live edge still relies on it.
   * @throws {MigrationError} (`reason: "custom-relation-removal"`) when
   *   the stored schema holds a relation whose meta-edge is not built in,
   *   as `evolve()` does.
   * @throws {MigrationError} (`reason: "unique-constraint-requires-empty-kind"`)
   *   when a removed kind that sorts before a surviving, populated kind
   *   leaves its `kindWithSubClasses` subclass component, where its uniqueness
   *   claims may sit.
   * @throws {StaleVersionError} on a CAS race with another writer.
   * @throws {SchemaContentConflictError} on a same-version content
   *   conflict.
   */
  async removeKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
      eager?: MaterializeRemovalsOptions;
    }>,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    assertFixedSchemaWorkingCopyAllows(this.#baseBackend, "removeKinds");
    const { activeRow, storedSchema, baseline } =
      await this.#loadCaughtUp("remove");
    const plan = planRemovals(baseline, names);

    // True no-op: every name was either absent or already removed.
    // Mirrors the (un)deprecateKinds same-set short-circuit.
    if (
      plan.removedNodeKinds.length === 0 &&
      plan.removedEdgeKinds.length === 0
    ) {
      if (baseline === this.#graph) {
        syncStoreReplacementRef(options?.ref, this);
        return this;
      }
      return this.#cloneWithGraph(
        baseline,
        options?.ref,
        await schemaMetadataFromRow(activeRow),
      );
    }

    // Build the post-removal graph: rebuild from the new
    // extension by re-applying the merge against the host
    // graph's compile-time slice. Take the host's compile-time
    // graph (the `Store<G>`'s original `#graph` minus extension
    // kinds) and merge the planned extension on top of it.
    const compileTimeGraph = stripGraphExtension(this.#graph);
    const merged =
      plan.document === undefined ?
        compileTimeGraph
      : mergeGraphExtension(compileTimeGraph, plan.document);
    const finalGraph = applyDeprecatedKinds(merged, baseline.deprecatedKinds);

    // Atomic schema commit via the lower-level `migrateSchema`
    // primitive — `ensureSchema`'s breaking-change check would
    // reject the kind removal as a destructive diff. The removal IS
    // destructive by design; that's why removeKinds is a separate
    // verb. Concurrent commits surface as `StaleVersionError` from
    // `commitSchemaVersion` (CAS check).
    const identityCascade = await this.#identityRemovalPreflight(
      finalGraph,
      plan.removedNodeKinds,
    );
    // A removal usually only drops declarations, but removing a kind from
    // the middle of a subclass chain cuts its surviving descendants off from
    // every edge kind that admitted them through it. The preflight decides,
    // from the same before/after documents every commit path hands it.
    const schemaTighteningPreflight = prepareStoreVerbSchemaTighteningPreflight(
      {
        verb: "store.removeKinds()",
        graphId: this.graphId,
        fromVersion: activeRow.version,
        toVersion: activeRow.version + 1,
        before: storedSchema,
        after: serializeSchemaPreservingUnknownFields(
          finalGraph,
          activeRow.version + 1,
          storedSchema,
        ),
      },
    );
    // No structural gate: dropping kinds that still hold rows is this verb's
    // purpose (materializeRemovals reclaims them). No edge match identity
    // step: a removal declares no new durable key.
    const preflight = planSchemaCommitPreflight({
      structural: undefined,
      edgeMatchIdentity: undefined,
      tightening: schemaTighteningPreflight,
      identity: identityCascade,
    });
    const committedRow =
      preflight === undefined ?
        await commitNewSchemaVersion(
          this.#backend,
          finalGraph,
          activeRow.version,
          storedSchema,
        )
      : await commitNewSchemaVersionWithPreflight(
          this.#backend,
          finalGraph,
          activeRow.version,
          preflight,
          storedSchema,
        );

    // Queue per-deployment data-cleanup status — one row per removed
    // kind. The status table is best-effort: if recordKindRemoval
    // throws, the schema commit is already done and the rows just
    // become invisible (queries against the kind go through the new
    // store). Operators reconcile via materializeRemovals later.
    const recordKindRemoval = this.#backend.recordKindRemoval;
    if (recordKindRemoval !== undefined) {
      await ensureFocusedStatusTable(this.#backend, "ensureKindRemovalsTable");
      const attemptedAt = nowIso();
      const newSchemaVersion = committedRow.version;
      const queue = (kindName: string, entity: KindEntity): Promise<void> =>
        recordKindRemoval(
          buildPendingKindRemoval({
            graphId: this.graphId,
            kindName,
            entity,
            schemaVersion: newSchemaVersion,
            attemptedAt,
          }),
        );
      // One marker per removed kind, recorded one after another: on a
      // backend built over a caller's transaction every member is a call of
      // that transaction until it settles, and a second member started
      // beside it is refused (`root-savepoint-units.ts`).
      for (const name of plan.removedNodeKinds) await queue(name, "node");
      for (const name of plan.removedEdgeKinds) await queue(name, "edge");
    }

    const evolved = this.#cloneWithGraph(
      finalGraph,
      options?.ref,
      await schemaMetadataFromRow(committedRow),
    );
    if (options?.eager !== undefined) {
      // Scope to just the kinds removed by THIS call (other pending
      // removals from prior calls aren't this caller's concern).
      const kinds = [...plan.removedNodeKinds, ...plan.removedEdgeKinds];
      await evolved.materializeRemovals({
        ...options.eager,
        kinds: options.eager.kinds ?? kinds,
      });
    }
    return evolved;
  }

  /**
   * The identity cascade `removeKinds()` commits with, or `undefined` when the
   * removal cannot touch the assertion ledger.
   *
   * Identity being switched OFF is not that case: disabling identity retains
   * the assertion rows, so a graph with no profile can still hold assertions
   * naming the kinds being removed. Those rows are cascaded too — otherwise
   * they survive as current orphans that a later re-enablement filters out of
   * the closure while raw ledger reads and merge staging still see them. What
   * the profile's absence does remove is the closure contract, so the repair
   * pass is skipped and the ledger cleanup runs alone — and a graph that has no
   * such rows keeps committing through the plain schema-commit primitive.
   */
  async #identityRemovalPreflight(
    finalGraph: G,
    removedNodeKinds: readonly string[],
  ): Promise<
    | ((operation: Operation<SchemaCommitPreflightBackend>) => Promise<void>)
    | undefined
  > {
    if (removedNodeKinds.length === 0) return undefined;
    const repairClosure = finalGraph.identity !== undefined;
    if (
      !repairClosure &&
      !(await identityKindCascadeNeeded(
        this.#backend,
        this.#sqlSchema(),
        this.graphId,
        removedNodeKinds,
      ))
    ) {
      return undefined;
    }
    const candidate = this.#cloneWithGraph(finalGraph, undefined);
    return async (operation: Operation<SchemaCommitPreflightBackend>) =>
      candidate.removeIdentityKindsInSchemaPreflight(
        operation,
        removedNodeKinds,
        { repairClosure },
      );
  }

  /**
   * Runs the data-cleanup phase for any kinds removed via
   * `removeKinds()` whose data has not yet been deleted on this
   * deployment. Safe to call repeatedly; idempotent.
   */
  async materializeRemovals(
    options?: MaterializeRemovalsOptions,
  ): Promise<MaterializeRemovalsResult> {
    return materializeRemovalsImpl(
      {
        graphId: this.graphId,
        backend: this.#baseBackend,
        captureRecordedRemovals: this.#captureEnabled,
        ...(this.#captureEnabled && { recordedSchema: this.#sqlSchema() }),
      },
      options ?? {},
    );
  }

  async #updateDeprecatedKinds<TRefStore extends StoreCore<G>>(
    direction: "add" | "remove",
    names: readonly string[],
    options: Readonly<{ ref?: StoreRef<TRefStore> }> | undefined,
  ): Promise<StoreImplementation<G, TNativeTransaction>> {
    assertFixedSchemaWorkingCopyAllows(
      this.#baseBackend,
      direction === "add" ? "deprecateKinds" : "undeprecateKinds",
    );
    const verb = direction === "add" ? "deprecate" : "undeprecate";
    const { activeRow, storedSchema, baseline } =
      await this.#loadCaughtUp(verb);
    const nextSet = new Set(baseline.deprecatedKinds);

    if (direction === "add") {
      for (const name of names) {
        if (!isKnownKind(baseline, name)) {
          // Deprecate accepts either node OR edge kinds — the runtime
          // kind type is reported as "node" here for the error
          // message default; consumers branch on `kindName` not
          // `entity` for this code path.
          throw new KindNotFoundError(
            name,
            isKnownEdgeKind(baseline, name) ? "edge" : "node",
            {
              graphId: this.graphId,
              suggestion:
                "Only kinds declared on the graph (compile-time or runtime) can be deprecated.",
            },
          );
        }
        nextSet.add(name);
      }
    } else {
      for (const name of names) nextSet.delete(name);
    }

    if (setsEqual(nextSet, baseline.deprecatedKinds)) {
      // True no-op only when the catch-up didn't change anything
      // either. Otherwise the caller's `this` reference is stale
      // relative to the persisted state — return a clone of the
      // caught-up baseline so they pick up another writer's
      // extension kinds and deprecation flags.
      if (baseline === this.#graph) {
        syncStoreReplacementRef(options?.ref, this);
        return this;
      }
      return this.#cloneWithGraph(
        baseline,
        options?.ref,
        await schemaMetadataFromRow(activeRow),
      );
    }

    const merged = applyDeprecatedKinds(baseline, nextSet);
    const result = await ensureSchemaImpl(this.#backend, merged, {
      preloaded: { activeRow, storedSchema },
      autoMigrate: true,
      historyEnabled: this.#captureEnabled,
    });
    // Use the committed row from the migration result when available,
    // skipping the post-commit `getActiveSchema` round-trip. The
    // `unchanged` / `pending` / `breaking` branches don't write a new
    // version, so the existing `activeRow` metadata is still authoritative.
    const metadata = await schemaMetadataForResult(activeRow, result);
    return this.#cloneWithGraph(merged, options?.ref, metadata);
  }

  #catchUpToStored(storedSchema: SerializedSchema): G {
    // Strip the local extension slice before re-applying the persisted
    // extension. Otherwise a stale store whose `this.#graph` carries
    // extension kinds another writer has since removed would resurrect
    // them: `unionDocuments` unions local extension nodes/edges back in,
    // and the absent-from-stored kinds win the spread. Stripping first
    // makes the merge a function of the persisted document alone, so
    // removeKinds on one store cannot be silently undone by a stale peer.
    const compileTimeGraph = stripGraphExtension(this.#graph);
    const withGraphExtension =
      storedSchema.extension === undefined ?
        compileTimeGraph
      : mergeGraphExtension(compileTimeGraph, storedSchema.extension);
    return applyDeprecatedKinds(
      withGraphExtension,
      storedSchema.deprecatedKinds,
    );
  }

  /**
   * Loads the active schema row, parses it, and catches the in-memory
   * graph up to the persisted state — the shared preamble for
   * `evolve`, `materializeIndexes`, and `(un)deprecateKinds`.
   *
   * Throws `ConfigurationError` with a verb-specific code when the
   * graph has not been initialized yet. The catch-up step replays the
   * persisted graph-extension document and deprecation set on top of the
   * compile-time graph so we diff against the same baseline another
   * writer would; the CAS guard inside `commitSchemaVersion` still
   * serializes the actual commit.
   */
  async #loadCaughtUp(verb: CaughtUpVerb): Promise<{
    activeRow: SchemaVersionRow;
    storedSchema: SerializedSchema;
    baseline: G;
  }> {
    const activeRow = await loadActiveSchemaWithBootstrap(
      this.#backend,
      this.graphId,
    );
    if (activeRow === undefined) {
      const { phrase, code } = CAUGHT_UP_VERB_DETAILS[verb];
      throw new ConfigurationError(
        `Cannot ${phrase} graph "${this.graphId}": no schema has been initialized. Call createStoreWithSchema first.`,
        { code },
      );
    }
    const storedSchema = parseSerializedSchema(activeRow.schema_doc);
    const baseline = this.#catchUpToStored(storedSchema);
    return { activeRow, storedSchema, baseline };
  }

  /**
   * Refuses an evolve that re-adds a kind whose data cleanup is still pending.
   *
   * Returns silently on backends without the removal queue: they cannot have
   * a pending row, so there is nothing to conflict with.
   */
  async #assertNoPendingRemovalFor(
    merged: G,
    baseline: G,
    target?: OperationBackend,
  ): Promise<void> {
    const backend = target ?? this.#backend;
    const getPendingKindRemovals = backend.getPendingKindRemovals;
    if (getPendingKindRemovals === undefined) return;

    // Own keys only: `baseline` is rebuilt from the PARSED stored schema, so a kind
    // named after an `Object.prototype` member would otherwise always look
    // still-present and skip the pending-removal refusal this guard exists for.
    const addedNodes = Object.keys(merged.nodes).filter(
      (kind) => !hasOwnKey(baseline.nodes, kind),
    );
    const addedEdges = Object.keys(merged.edges).filter(
      (kind) => !hasOwnKey(baseline.edges, kind),
    );
    if (addedNodes.length === 0 && addedEdges.length === 0) return;

    if (target === undefined) {
      await ensureFocusedStatusTable(this.#backend, "ensureKindRemovalsTable");
    }
    const pending = await getPendingKindRemovals(this.graphId);
    if (pending.length === 0) return;

    const blocked = pending.filter((row) =>
      row.entity === "node" ?
        addedNodes.includes(row.kindName)
      : addedEdges.includes(row.kindName),
    );
    if (blocked.length === 0) return;

    const named = blocked
      .map((row) => `${row.entity} "${row.kindName}"`)
      .join(", ");
    throw new ConfigurationError(
      `Cannot re-add ${named} for graph "${this.graphId}": the previous ` +
        `removal's data cleanup has not run, so the old rows are still in ` +
        `the database and would become visible again alongside the new ` +
        `ones. Run store.materializeRemovals() first, then evolve.`,
      {
        code: "KIND_READD_BLOCKED_BY_PENDING_REMOVAL",
        graphId: this.graphId,
        kinds: blocked.map((row) => row.kindName),
      },
    );
  }

  #cloneWithGraph<TRefStore extends StoreCore<G>>(
    graph: G,
    ref: StoreRef<TRefStore> | undefined,
    schemaMetadata: StoreSchemaMetadata = this.#schemaMetadata,
  ): StoreImplementation<G, TNativeTransaction> {
    const next: StoreImplementation<G, TNativeTransaction> =
      this.#adapterBackend === undefined ?
        new StoreImplementation<G, TNativeTransaction>(
          graph,
          this.#baseBackend,
          this.#options,
          schemaMetadata,
        )
      : new AdapterStoreImplementation(
          graph,
          this.#adapterBackend,
          this.#options,
          schemaMetadata,
        );
    syncStoreReplacementRef(ref, next);
    return next;
  }

  /**
   * Closes the store and releases underlying resources.
   *
   * Note: When using the Drizzle adapter, this method does not close the database
   * connection itself, as Drizzle delegates connection management to the user.
   * You should close the underlying database connection (e.g., better-sqlite3 or pg pool)
   * using their respective APIs.
   */
  async close(): Promise<void> {
    await this.#backend.close();
  }

  // === Internal: Operation Contexts ===

  #immediateHookRunner(session?: TransactionSession): OperationHookRunner {
    return <T>(
      ctx: OperationHookContext,
      fn: () => Promise<T>,
      didWrite?: (result: T) => boolean,
      operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
    ) => this.#withOperationHooks(ctx, fn, didWrite, operationFacts, session);
  }

  #immediateBulkHookRunner(
    session?: TransactionSession,
  ): BulkOperationHookRunner {
    return <T extends Readonly<{ affectedCount: number }>>(
      ctx: BulkOperationHookContext,
      fn: () => Promise<T>,
    ) => this.#withBulkOperationHooks(ctx, fn, session);
  }

  /** The one binding of the node window-end identity hook to this graph. */
  readonly #requireValidityEndCompatible = (
    frame: OperationEntry,
    target: IdentityTarget,
    ref: Readonly<{ kind: string; id: string }>,
    validTo: string | undefined,
  ): Promise<void> =>
    requireNodeValidityEndCompatible(
      { graphId: this.graphId, schema: this.#sqlSchema() },
      frame,
      target,
      ref,
      validTo,
    );

  /**
   * The slice of a node operation context `applyIdentityWindowEnd` reads, for
   * the import update leg, which holds no operation context of its own.
   */
  #identityWindowEndContext(): IdentityWindowEndContext {
    return this.#graph.identity === undefined ?
        {}
      : {
          identity: {
            requireValidityEndCompatible: this.#requireValidityEndCompatible,
          },
        };
  }

  /**
   * `receiptRecorders` is the CHAIN of receipts a write through the
   * collections built from this context belongs to: the enclosing
   * transaction's recorder, plus one per `tx.measure(...)` scope the
   * collections were built for (see {@link #attachMeasure}). Empty outside a
   * receipt-tracked transaction, which is what leaves `recordCascadedParts`
   * absent there.
   */
  #createNodeOperationContext(
    runHooks: OperationHookRunner = this.#immediateHookRunner(),
    runBulkHooks: BulkOperationHookRunner = this.#immediateBulkHookRunner(),
    attempt = 1,
    receiptRecorders: readonly TransactionReceiptRecorder[] = [],
    isReadOnlyTransaction?: () => boolean,
    getSchemaVersion: () => number | undefined = () =>
      this.#schemaMetadata.schemaVersion,
  ): NodeOperationContext<G> {
    const identityConfig = this.#graph.identity;
    return {
      graph: this.#graph,
      graphId: this.graphId,
      isReadOnlyTransaction,
      get schemaVersion(): number | undefined {
        return getSchemaVersion();
      },
      historyEnabled: this.#captureEnabled,
      revisionTrackingEnabled: this.#revisionTrackingEnabled,
      coalesceUnchangedUpsertsEnabled: this.#coalescesUnchangedUpserts(),
      revisionSchema: this.#sqlSchema(),
      statementExecution: this.#statementExecution,
      registry: this.#registry,
      claimsVerdict: this.#claimsVerdict,
      batchPointRead: this.#batchPointRead,
      uniqueSidecarBatch: this.#uniqueSidecarBatch,
      ...(identityConfig === undefined ?
        {}
      : {
          identity: {
            lock: (target: IdentityTarget) =>
              lockIdentityGraph(target, this.graphId),
            assertFoldable: (
              frame: OperationEntry,
              target: IdentityTarget,
              references: readonly Readonly<{ kind: string; id: string }>[],
            ) =>
              assertIdentityFoldable(
                {
                  graphId: this.graphId,
                  registry: this.#registry,
                  sameIdAcrossKinds: identityConfig.sameIdAcrossKinds,
                  schema: this.#sqlSchema(),
                },
                frame,
                target,
                references,
              ),
            applyFold: (
              frame: OperationEntry,
              target: IdentityTarget,
              plan: IdentityFoldPlan,
              cause: "fold" | "restore",
            ) =>
              applyIdentityFold(
                {
                  graphId: this.graphId,
                  registry: this.#registry,
                  sameIdAcrossKinds: identityConfig.sameIdAcrossKinds,
                  schema: this.#sqlSchema(),
                },
                frame,
                target,
                plan,
                cause,
              ),
            detachDeleted: (
              frame: OperationEntry,
              target: IdentityTarget,
              ref: Readonly<{ kind: string; id: string }>,
              mode: "soft" | "hard",
              assertionEnds: ReadonlyMap<string, string> | undefined,
            ) =>
              detachIdentityForNode(
                {
                  graphId: this.graphId,
                  sameIdAcrossKinds: identityConfig.sameIdAcrossKinds,
                  schema: this.#sqlSchema(),
                },
                frame,
                target,
                ref,
                mode,
                assertionEnds,
              ),
            participants: (
              target: IdentityTarget,
              kind: string,
              ids: readonly string[],
            ) =>
              readIdentityParticipants(
                { graphId: this.graphId, schema: this.#sqlSchema() },
                target,
                kind,
                ids,
              ),
            requireValidityEndCompatible: this.#requireValidityEndCompatible,
          },
        }),
      createOperationContext: (operation, entity, kind, id) =>
        this.#createOperationContext(operation, entity, kind, id, attempt),
      withOperationHooks: runHooks,
      // Present only inside a receipt-tracked transaction; its absence is
      // why a top-level delete records nothing (there is no receipt to
      // record into). Fans out to the whole chain: a delete issued through a
      // `tx.measure(...)` scope's collections populates that scope's receipt
      // AND every receipt enclosing it, while one issued through the outer
      // context reaches only the recorders that context was built with.
      ...(receiptRecorders.length === 0 ?
        {}
      : {
          recordCascadedParts: (parts: readonly CompositionCascadedPart[]) => {
            for (const recorder of receiptRecorders) {
              recorder.recordCascadedParts(parts);
            }
          },
        }),
      createBulkOperationContext: (operation, kind) => ({
        ...this.#createHookContext(attempt),
        operation,
        entity: "node",
        kind,
      }),
      withBulkOperationHooks: runBulkHooks,
    };
  }

  #createEdgeOperationContext(
    runHooks: OperationHookRunner = this.#immediateHookRunner(),
    attempt = 1,
    getSchemaVersion: () => number | undefined = () =>
      this.#schemaMetadata.schemaVersion,
  ): EdgeOperationContext<G> {
    return {
      graph: this.#graph,
      graphId: this.graphId,
      get schemaVersion(): number | undefined {
        return getSchemaVersion();
      },
      historyEnabled: this.#captureEnabled,
      revisionTrackingEnabled: this.#revisionTrackingEnabled,
      coalesceUnchangedUpsertsEnabled: this.#coalescesUnchangedUpserts(),
      revisionSchema: this.#sqlSchema(),
      registry: this.#registry,
      claimsVerdict: this.#claimsVerdict,
      batchPointRead: this.#batchPointRead,
      uniqueSidecarBatch: this.#uniqueSidecarBatch,
      statementExecution: this.#statementExecution,
      createOperationContext: (operation, entity, kind, id) =>
        this.#createOperationContext(operation, entity, kind, id, attempt),
      withOperationHooks: runHooks,
    };
  }

  /** The single owner of the store-wide unchanged-upsert enablement decision. */
  #coalescesUnchangedUpserts(): boolean {
    return this.#options?.coalesceUnchangedUpserts === true;
  }

  // === Internal: Hook Helpers ===

  /**
   * Decorates the query execution port so hooks observe each statement the
   * query builder submits to the backend. A selective-projection retry
   * therefore emits two independent start/end pairs with their actual SQL.
   *
   * Decoration goes through {@link deriveBackend}, which carries the
   * projection's serialized-resource ownership: the hooked backend still
   * executes on the source's connection, so it must answer the same "shares one
   * serialized connection" question as its source.
   */
  #createHookedQueryBackend(
    backend: StatementBackend,
    attempt = 1,
  ): GraphBackend {
    if (
      this.#hooks.onQueryStart === undefined &&
      this.#hooks.onQueryEnd === undefined &&
      this.#hooks.onError === undefined
    ) {
      return backend as GraphBackend;
    }

    const executeRaw = backend.executeRaw;
    const compileSql = backend.compileSql;
    // Store backends may be frozen. Decorate an allowlist projection so
    // execute/executeRaw can be replaced without mutating the source.
    const projected = projectGraphBackend(backend as GraphBackend);

    return deriveBackend(projected, {
      execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
        const compiled =
          compileSql === undefined ?
            renderSql(query, backend.dialect)
          : compileSql(query);
        return this.#withQueryHooks(
          compiled.sql,
          compiled.params,
          () => backend.execute<T>(query),
          attempt,
        );
      },
      ...(executeRaw === undefined ?
        {}
      : {
          executeRaw: <T>(
            sqlText: string,
            params: readonly unknown[],
          ): Promise<readonly T[]> =>
            this.#withQueryHooks(
              sqlText,
              params,
              () => executeRaw<T>(sqlText, params),
              attempt,
            ),
        }),
    });
  }

  async #withQueryHooks<T>(
    sql: string,
    params: readonly unknown[],
    execute: () => Promise<readonly T[]>,
    attempt = 1,
  ): Promise<readonly T[]> {
    const ctx: QueryHookContext = {
      ...this.#createHookContext(attempt),
      sql,
      params,
    };
    this.#hooks.onQueryStart?.(ctx);
    const startTime = Date.now();
    try {
      const rows = await execute();
      this.#hooks.onQueryEnd?.(ctx, {
        rowCount: rows.length,
        durationMs: Date.now() - startTime,
      });
      return rows;
    } catch (error) {
      this.#reportError(ctx, asError(error));
      throw error;
    }
  }

  /**
   * `attempt` is 1 everywhere outside a retried `store.transaction`; its
   * attempt factory is the only caller that threads its own attempt number
   * through, so a listener can tell a replay from a fresh operation.
   */
  #createHookContext(attempt = 1): HookContext {
    return {
      operationId: generateId(),
      graphId: this.graphId,
      startedAt: new Date(),
      attempt,
    };
  }

  #createOperationContext(
    operation: "create" | "update" | "delete",
    entity: KindEntity,
    kind: string,
    id: string,
    attempt = 1,
  ): OperationHookContext {
    return {
      ...this.#createHookContext(attempt),
      operation,
      entity,
      kind,
      id,
    };
  }

  async #withOperationHooks<T>(
    ctx: OperationHookContext,
    fn: () => Promise<T>,
    didWrite?: (result: T) => boolean,
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
    session?: TransactionSession,
  ): Promise<T> {
    this.#hooks.onOperationStart?.(ctx);
    const startTime = Date.now();
    try {
      const result = await fn();
      const durationMs = Date.now() - startTime;
      const endContext = operationEndContext(ctx, result, operationFacts);
      const outcome =
        didWrite === undefined ? "unknown"
        : didWrite(result) ? "written"
        : "unchanged";
      publishSavepointEffect(
        session?.native,
        () => this.#hooks.onOperationEnd?.(endContext, { durationMs, outcome }),
        (cause) => {
          this.#reportError(endContext, asError(cause));
        },
      );
      return result;
    } catch (error) {
      this.#reportError(ctx, asError(error));
      throw error;
    }
  }

  async #withBulkOperationHooks<T extends Readonly<{ affectedCount: number }>>(
    ctx: BulkOperationHookContext,
    fn: () => Promise<T>,
    session?: TransactionSession,
  ): Promise<T> {
    this.#hooks.onBulkOperationStart?.(ctx);
    const startTime = Date.now();
    try {
      const result = await fn();
      const durationMs = Date.now() - startTime;
      publishSavepointEffect(
        session?.native,
        () =>
          this.#hooks.onBulkOperationEnd?.(ctx, {
            affectedCount: result.affectedCount,
            durationMs,
          }),
        (cause) => {
          this.#reportError(ctx, asError(cause));
        },
      );
      return result;
    } catch (error) {
      this.#reportError(ctx, asError(error));
      throw error;
    }
  }

  /**
   * THE one caller of `hooks.onError`. A hook that throws while being told
   * about a failure must not replace that failure: the error being reported
   * is what the caller — and, for a unit nested in a retried transaction,
   * the retry owner classifying it — receives, so the hook's own exception
   * is discarded here (see `StoreHooks.onError`).
   */
  #reportError(ctx: HookContext, error: Error): void {
    try {
      this.#hooks.onError?.(ctx, error);
    } catch {
      // Discarded on purpose; see `StoreHooks.onError`.
    }
  }

  /**
   * A hook runner for operations that execute INSIDE an explicit
   * `store.transaction`: `onOperationStart` (and a failed operation's
   * `onError`) fire immediately — the attempt and the failure are real when
   * they happen — but a successful operation's `onOperationEnd` is only
   * BUFFERED. `transaction()` flushes the buffer after the backend COMMIT
   * succeeds, or converts every buffered success into `onError` when the
   * transaction fails, so `onOperationEnd` always means durably committed
   * even for operations nested in a caller-controlled transaction.
   */
  #createBufferedHookRunner(
    pending: PendingOperationOutcome[],
    session: TransactionSession,
  ): OperationHookRunner {
    return async <T>(
      ctx: OperationHookContext,
      fn: () => Promise<T>,
      didWrite?: (result: T) => boolean,
      operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
    ): Promise<T> => {
      this.#hooks.onOperationStart?.(ctx);
      const startTime = Date.now();
      try {
        const result = await fn();
        const endContext = operationEndContext(ctx, result, operationFacts);
        const outcome = {
          type: "operation",
          ctx: endContext,
          durationMs: Date.now() - startTime,
          outcome:
            didWrite === undefined ? "unknown"
            : didWrite(result) ? "written"
            : "unchanged",
        } satisfies PendingOperationOutcome;
        publishSavepointEffect(
          session.native,
          () => {
            pending.push(outcome);
          },
          (cause) => {
            this.#reportError(endContext, asError(cause));
          },
        );
        return result;
      } catch (error) {
        this.#reportError(ctx, asError(error));
        throw error;
      }
    };
  }

  /** Buffered counterpart for set-based operations inside `transaction()`. */
  #createBufferedBulkHookRunner(
    pending: PendingOperationOutcome[],
    session: TransactionSession,
  ): BulkOperationHookRunner {
    return async <T extends Readonly<{ affectedCount: number }>>(
      ctx: BulkOperationHookContext,
      fn: () => Promise<T>,
    ): Promise<T> => {
      this.#hooks.onBulkOperationStart?.(ctx);
      const startTime = Date.now();
      try {
        const result = await fn();
        const outcome = {
          type: "bulkOperation",
          ctx,
          affectedCount: result.affectedCount,
          durationMs: Date.now() - startTime,
        } satisfies PendingOperationOutcome;
        publishSavepointEffect(
          session.native,
          () => {
            pending.push(outcome);
          },
          (cause) => {
            this.#reportError(ctx, asError(cause));
          },
        );
        return result;
      } catch (error) {
        this.#reportError(ctx, asError(error));
        throw error;
      }
    };
  }

  // === Internal: Temporal Filtering ===

  #temporalRowMatcher(options?: QueryOptions): (
    row: Readonly<{
      deleted_at: string | undefined;
      valid_from: string | undefined;
      valid_to: string | undefined;
    }>,
  ) => boolean {
    // Resolve the coordinate ONCE (via the shared resolveTemporalReadParams, so
    // the in-memory getById/getByIds filter cannot drift from the SQL-side
    // filter, and a non-canonical asOf is rejected here too). Returning a
    // predicate lets getByIds pin one instant for the whole batch instead of
    // recomputing nowIso() — and re-validating — per row.
    const { temporalMode, asOf } = resolveTemporalReadParams(
      options,
      this.#graph.defaults.temporalMode,
    );

    return (row) => {
      switch (temporalMode) {
        case "current":
        case "asOf": {
          // resolveTemporalReadParams always resolves an instant for these modes.
          if (row.deleted_at || asOf === undefined) return false;
          return validityWindowContainsInstant(
            row.valid_from,
            row.valid_to,
            asOf,
          );
        }
        case "includeEnded": {
          return !row.deleted_at;
        }
        case "includeTombstones": {
          return true;
        }
      }
    };
  }

  /**
   * The operation source a read built inside a transaction carries: each
   * execution enters one operation of `session`, counted as a running read
   * call ({@link countReadCall}) until it settles, and is handed what that
   * operation's statements go through, `decorate`d as the read decorates
   * `backend`.
   *
   * The operation's handle is the transaction it was entered from (the brand
   * is a phantom), so `decorated` (the decoration already built for
   * `backend`) serves it; a handle that is a different object is decorated on
   * its own. Rebuilding the same decoration per execution costs a hooked read
   * tens of microseconds.
   */
  #readOperationSource<Backend extends StatementBackend>(
    session: TransactionSession,
    backend: StatementBackend,
    decorated: Backend,
    decorate: (handle: StatementBackend) => Backend,
  ): QueryOperationSource<Backend> {
    return {
      enter: () => {
        const operation = enterOperation(session);
        const handle = operationEntryBackend(operation);
        const entered = handle === backend ? decorated : decorate(handle);
        // Counted once nothing left can throw: a read whose handle failed to
        // build rejects without ever being running, so it leaves no count
        // behind for its `exit` to miss.
        const read = countReadCall(operation);
        return { backend: entered, read };
      },
      exit: (read) => {
        exitReadCall(read);
      },
    };
  }

  /** {@link #readOperationSource} for a read whose statements are hook-observed. */
  #hookedReadOperationSource(
    session: TransactionSession,
    backend: StatementBackend,
    queryBackend: GraphBackend,
    attempt: number,
  ): QueryOperationSource {
    return this.#readOperationSource(session, backend, queryBackend, (handle) =>
      this.#createHookedQueryBackend(handle, attempt),
    );
  }

  /**
   * `session` is the transaction session a query built inside a transaction
   * belongs to: each of its executions enters one operation of that session
   * and runs its statements through the operation's handle, hook-observed like
   * any other query statement. `backend` still supplies what the builder
   * reads before execution (dialect, capabilities, compilation, provenance),
   * and its hook-observed form is what an operation of the session whose
   * handle is that same transaction runs its statements through.
   */
  #createQueryForBackend<CoordinateState extends QueryCoordinateState = "open">(
    backend: StatementBackend,
    sealedCoordinate: ReadCoordinate | undefined,
    attempt: number,
    expectedSchemaVersion: Readonly<{ value: number | undefined }> | undefined,
    session: TransactionSession | undefined,
  ): InitialQueryBuilder<G, CoordinateState> {
    const queryBackend = this.#createHookedQueryBackend(backend, attempt);
    return createInternalQueryBuilder<G, CoordinateState>(
      this.graphId,
      this.#registry,
      {
        // TransactionBackend omits transaction/close, but query execution only needs
        // the read-path/query capabilities shared with GraphBackend.
        backend: queryBackend,
        dialect: backend.dialect,
        defaultTraversalExpansion: this.#defaultTraversalExpansion,
        defaultExpansion: this.#defaultExpansion,
        runtimeKindTokenResolver: (token, entity) =>
          this.#resolveRuntimeKindToken(token, entity),
        ...(this.#schema !== undefined && { schema: this.#schema }),
        ...(this.#recordedReadBinding !== undefined && {
          recordedReadBinding: this.#recordedReadBinding,
        }),
        ...(sealedCoordinate !== undefined && { sealedCoordinate }),
        ...(expectedSchemaVersion !== undefined && { expectedSchemaVersion }),
        ...(session !== undefined && {
          operationSource: this.#hookedReadOperationSource(
            session,
            backend,
            queryBackend,
            attempt,
          ),
        }),
      },
    );
  }
}

/** Runtime implementation for the explicit adapter-interoperability surface. */
class AdapterStoreImplementation<
  G extends GraphDef,
  TNativeTransaction,
> extends StoreImplementation<G, TNativeTransaction> {
  readonly backend: GraphBackend | HistoryStoreBackend;

  constructor(
    graph: G,
    backend: AdapterBackend<TNativeTransaction>,
    options?: StoreOptions,
    schemaMetadata?: StoreSchemaMetadata,
  ) {
    super(graph, backend, options, schemaMetadata, backend);
    // Projections remain mutable while they serve as internal overlay targets;
    // freeze only the final object exposed at this public boundary.
    this.backend =
      options?.history === true ?
        createHistoryStoreBackendProjection(storeRuntime(this).backend)
      : Object.freeze(projectGraphBackend(storeRuntime(this).backend));
  }

  /**
   * Rebind this store's already-reconciled schema onto a fresh backend/
   * connection, returning a new equivalent store with **no** verify round-trip.
   * The connection is captured at construction and never mutated, so this
   * returns a new instance rather than rebinding in place — the serverless
   * per-request primitive: verify once per isolate, then `withBackend` the
   * per-request connection.
   */
  withBackend(
    backend: AdapterBackend<TNativeTransaction>,
  ): AdapterStoreImplementation<G, TNativeTransaction> {
    const state = this.reconstructionState();
    return new AdapterStoreImplementation(
      state.graph,
      backend,
      state.options,
      state.schemaMetadata,
    );
  }

  override async evolve<TRefStore extends StoreCore<G>>(
    extension: GraphExtension,
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
      eager?: MaterializeIndexesOptions;
    }>,
  ): Promise<AdapterStoreImplementation<G, TNativeTransaction>> {
    return this.#withAdapterReplacement(options?.ref, (replacementRef) =>
      super.evolve(
        extension,
        options?.eager === undefined ?
          { ref: replacementRef }
        : { eager: options.eager, ref: replacementRef },
      ),
    );
  }

  override async deprecateKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
    }>,
  ): Promise<AdapterStoreImplementation<G, TNativeTransaction>> {
    return this.#withAdapterReplacement(options?.ref, (replacementRef) =>
      super.deprecateKinds(names, { ref: replacementRef }),
    );
  }

  override async undeprecateKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
    }>,
  ): Promise<AdapterStoreImplementation<G, TNativeTransaction>> {
    return this.#withAdapterReplacement(options?.ref, (replacementRef) =>
      super.undeprecateKinds(names, { ref: replacementRef }),
    );
  }

  override async removeKinds<TRefStore extends StoreCore<G>>(
    names: readonly string[],
    options?: Readonly<{
      ref?: StoreRef<TRefStore>;
      eager?: MaterializeRemovalsOptions;
    }>,
  ): Promise<AdapterStoreImplementation<G, TNativeTransaction>> {
    return this.#withAdapterReplacement(options?.ref, (replacementRef) =>
      super.removeKinds(
        names,
        options?.eager === undefined ?
          { ref: replacementRef }
        : { eager: options.eager, ref: replacementRef },
      ),
    );
  }

  async #withAdapterReplacement<TRefStore extends StoreCore<G>>(
    ref: StoreRef<TRefStore> | undefined,
    operation: (ref: StoreRef<Store<G>>) => Promise<Store<G>>,
  ): Promise<AdapterStoreImplementation<G, TNativeTransaction>> {
    const tracked = createTrackedReplacementRef<G>(this);
    try {
      await operation(tracked.ref);
    } catch (error) {
      if (tracked.wasReplaced()) {
        const replacement = requireAdapterStoreImplementation<
          G,
          TNativeTransaction
        >(tracked.ref.current);
        syncAdapterReplacementRef(ref, replacement);
      }
      throw error;
    }
    const replacement = requireAdapterStoreImplementation<
      G,
      TNativeTransaction
    >(tracked.ref.current);
    syncAdapterReplacementRef(ref, replacement);
    return replacement;
  }
}

function createTrackedReplacementRef<G extends GraphDef>(
  initial: Store<G>,
): Readonly<{
  ref: StoreRef<Store<G>>;
  wasReplaced: () => boolean;
}> {
  let current = initial;
  let replaced = false;
  return {
    ref: {
      get current(): Store<G> {
        return current;
      },
      set current(next: Store<G>) {
        current = next;
        replaced = true;
      },
    },
    wasReplaced: () => replaced,
  };
}

function syncAdapterReplacementRef<
  G extends GraphDef,
  TNativeTransaction,
  TRefStore extends StoreCore<G>,
>(
  ref: StoreRef<TRefStore> | undefined,
  replacement: AdapterStoreImplementation<G, TNativeTransaction>,
): void {
  if (ref === undefined) return;
  // Public StoreEvolution only accepts refs whose value is a supertype of the
  // returned Store flavor. This implementation class is deliberately broader
  // because one runtime class backs live, recorded-read, and history overloads.
  ref.current = replacement as unknown as TRefStore;
}

function requireAdapterStoreImplementation<
  G extends GraphDef,
  TNativeTransaction,
>(store: Store<G>): AdapterStoreImplementation<G, TNativeTransaction> {
  if (isAdapterStoreImplementation<G, TNativeTransaction>(store)) return store;
  throw new ConfigurationError(
    "Adapter store replacement lost its adapter capabilities.",
    { code: "ADAPTER_STORE_REPLACEMENT_INVARIANT" },
  );
}

function isAdapterStoreImplementation<G extends GraphDef, TNativeTransaction>(
  store: Store<G>,
): store is AdapterStoreImplementation<G, TNativeTransaction> {
  return store instanceof AdapterStoreImplementation;
}

function asAdapterStoreSurface<G extends GraphDef, TNativeTransaction>(
  store: AdapterStoreImplementation<G, TNativeTransaction>,
):
  | AdapterStore<G, TNativeTransaction>
  | AdapterHistoryStore<G, TNativeTransaction>
  | AdapterRecordedReadStore<G, TNativeTransaction> {
  // One runtime implementation backs the three option-discriminated overloads.
  // It constructs the matching backend projection and replacement flavor, but
  // TypeScript cannot derive that structural union from constructor options.
  return store as unknown as
    | AdapterStore<G, TNativeTransaction>
    | AdapterHistoryStore<G, TNativeTransaction>
    | AdapterRecordedReadStore<G, TNativeTransaction>;
}

// ============================================================
// Factory Function
// ============================================================

export type AdapterHistoryTransactionContext<
  G extends GraphDef,
  TNativeTransaction,
> = Omit<
  AdapterTransactionContext<G, TNativeTransaction>,
  "sql" | "sqlAvailability"
> &
  RecordedRevisionRequest &
  RecordedHeterogeneousNodeWriteBatch<G> &
  Readonly<{
    sqlAvailability: "history";
  }>;

/**
 * The {@link AdapterHistoryTransactionContext} handed to a `withRecordedTransaction`
 * callback, extended with {@link ScopedMeasure}. Its `measure` scopes to a child
 * {@link MeasurableAdapterHistoryTransactionContext} (so nested scopes keep the
 * history-safe absent-`sql` / backend typing). Assignable to
 * {@link MeasurableTransactionContext} (and hence to {@link TransactionContext}),
 * so a projector helper typed against either still accepts it.
 */
export type MeasurableAdapterHistoryTransactionContext<
  G extends GraphDef,
  TNativeTransaction,
> = AdapterHistoryTransactionContext<G, TNativeTransaction> &
  Readonly<{
    measure: ScopedMeasure<
      MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>
    >;
  }>;

/**
 * One transaction write surface, built for one receipt chain: the node/edge
 * collection maps and the identity facade a caller writes through, UNWRAPPED
 * (the receipt counters' wrapping is applied per recorder by the builder's
 * caller), plus the node operation context those collections are bound to.
 *
 * The context travels with the surface because it is what carries facts no
 * collection wrapper can observe — a node delete's composition
 * `cascadedParts` — to the receipts the surface belongs to, and because
 * `TRANSACTION_RUNTIME`'s delete port must run against the same one.
 */
type TransactionWriteSurface<G extends GraphDef> = Readonly<{
  /** The internal delete/revive port, bound to this surface's own node operation context. */
  runtime: TransactionRuntime;
  nodes: GraphNodeCollections<G>;
  edges: GraphEdgeCollections<G>;
  identity?: IdentityFacade<G>;
  /** The heterogeneous upsert envelope, recording into this surface's receipt chain. */
  writeNodeUpsertBatch: RecordedHeterogeneousNodeWriteBatch<G>["writeNodeUpsertBatch"];
}>;

/**
 * Counts one node write made through a transaction runtime port, which the
 * collection wrappers of {@link wrapTransactionWriteSurface} never see, in every
 * receipt of the surface the port belongs to.
 */
function recordPortNodeWrite(
  recorders: readonly TransactionReceiptRecorder[],
  kind: string,
): void {
  for (const recorder of recorders) recorder.recordNode(kind, 1);
}

function refuseNativeReadOnlyWrite(
  session: TransactionSession,
  operation: string,
): void {
  const graphId = nativeReadOnlyGraphId(session.native);
  if (graphId !== undefined) {
    refuseReadOnlyTransactionWrite(
      operation,
      graphId,
      'Open the transaction without accessMode: "read_only" when it must write.',
    );
  }
}

/** Gate every collection write through the same runtime access check. */
function wrapTransactionWriteSurface<G extends GraphDef>(
  surface: TransactionWriteSurface<G>,
): Readonly<{
  nodes: GraphNodeCollections<G>;
  edges: GraphEdgeCollections<G>;
  identity: IdentityFacade<G> | undefined;
}> {
  const gate = surface.runtime;
  const { nodes, edges } = wrapTransactionCollections(
    surface.nodes,
    surface.edges,
    gate,
  );
  return {
    nodes,
    edges,
    identity:
      surface.identity === undefined ?
        undefined
      : wrapTransactionIdentity(surface.identity, gate),
  };
}

export type AdapterRecordedReadStore<
  G extends GraphDef,
  TNativeTransaction,
> = ResolvedStoreCore<G> &
  StoreEvolution<G, AdapterRecordedReadStore<G, TNativeTransaction>> &
  AdapterStoreTransactions<G, TNativeTransaction> &
  AdapterStoreReconciliation<
    G,
    TNativeTransaction,
    AdapterRecordedReadStore<G, TNativeTransaction>
  > &
  Readonly<{
    backend: GraphBackend;
    recordedReadBound: true;
  }>;

export type RecordedReadStore<G extends GraphDef> = ResolvedStoreCore<G> &
  StoreTransactions<G> &
  StoreEvolution<G, RecordedReadStore<G>> &
  Readonly<{ recordedReadBound: true }>;

export type HistoryStore<G extends GraphDef> = ResolvedStoreCore<G> &
  StoreEvolution<G, HistoryStore<G>> &
  Readonly<{
    transaction: <T>(
      fn: (tx: HistoryTransactionContext<G>) => Promise<T>,
      options?: StoreTransactionOptions,
    ) => Promise<T>;
    transactionWithReceipt: <T>(
      fn: (tx: MeasurableHistoryTransactionContext<G>) => Promise<T>,
      options?: StoreTransactionOptions,
    ) => Promise<TransactionOutcome<T>>;
    historyEnabled: true;
    recordedReadBound: true;
  }>;

export type AdapterHistoryStore<
  G extends GraphDef,
  TNativeTransaction,
> = ResolvedStoreCore<G> &
  StoreEvolution<G, AdapterHistoryStore<G, TNativeTransaction>> &
  AdapterHistoryStoreTransactions<G, TNativeTransaction> &
  AdapterStoreReconciliation<
    G,
    TNativeTransaction,
    AdapterHistoryStore<G, TNativeTransaction>
  > &
  Readonly<{
    backend: HistoryStoreBackend;
    historyEnabled: true;
    recordedReadBound: true;
  }>;

export type AdapterHistoryStoreTransactions<
  G extends GraphDef,
  TNativeTransaction,
> = Readonly<{
  transaction: <T>(
    fn: (
      tx: AdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<T>;
  transactionWithReceipt: <T>(
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: StoreTransactionOptions,
  ) => Promise<TransactionOutcome<T>>;
  withEvolvedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    plan: EvolutionPlan,
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
    options?: EvolvedTransactionOptions,
  ) => Promise<EvolvedTransactionOutcome<T>>;
  withRecordedTransaction: <T>(
    externalTransaction: TNativeTransaction,
    fn: (
      tx: MeasurableAdapterHistoryTransactionContext<G, TNativeTransaction>,
    ) => Promise<T>,
  ) => Promise<TransactionOutcome<T>>;
}>;

/**
 * Creates a new Store instance.
 *
 * @param graph - The graph definition
 * @param backend - The database backend
 * @param options - Optional store configuration including observability hooks
 * @returns A new Store instance
 *
 * @example
 * ```typescript
 * // Basic usage
 * const store = createStore(graph, backend);
 *
 * // With observability hooks
 * const store = createStore(graph, backend, {
 *   hooks: {
 *     onOperationStart: (ctx) => {
 *       console.log(`Starting ${ctx.operation} on ${ctx.entity}:${ctx.kind}`);
 *     },
 *     onOperationEnd: (ctx, result) => {
 *       console.log(`Completed in ${result.durationMs}ms`);
 *     },
 *     onError: (ctx, error) => {
 *       console.error(`Operation ${ctx.operationId} failed:`, error);
 *     },
 *   },
 * });
 * ```
 */
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: HistoryStoreOptions,
): HistoryStore<G>;
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: RecordedReadStoreOptions,
): RecordedReadStore<G>;
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: UnboundLiveStoreOptions,
): Store<G>;
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: LiveStoreOptions | undefined,
): Store<G> | RecordedReadStore<G>;
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: StoreOptions | undefined,
): Store<G> | HistoryStore<G> | RecordedReadStore<G>;
export function createStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: StoreOptions,
): Store<G> | HistoryStore<G> | RecordedReadStore<G> {
  return new StoreImplementation<G>(graph, backend, options);
}

export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: HistoryStoreOptions & ReconciledOption<G>,
): AdapterHistoryStore<G, TNativeTransaction>;
export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: RecordedReadStoreOptions & ReconciledOption<G>,
): AdapterRecordedReadStore<G, TNativeTransaction>;
export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: UnboundLiveStoreOptions & ReconciledOption<G>,
): AdapterStore<G, TNativeTransaction>;
export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: (LiveStoreOptions & ReconciledOption<G>) | undefined,
):
  | AdapterStore<G, TNativeTransaction>
  | AdapterRecordedReadStore<G, TNativeTransaction>;
export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: (StoreOptions & ReconciledOption<G>) | undefined,
):
  | AdapterStore<G, TNativeTransaction>
  | AdapterHistoryStore<G, TNativeTransaction>
  | AdapterRecordedReadStore<G, TNativeTransaction>;
export function createAdapterStore<G extends GraphDef, TNativeTransaction>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: StoreOptions & ReconciledOption<G>,
):
  | AdapterStore<G, TNativeTransaction>
  | AdapterHistoryStore<G, TNativeTransaction>
  | AdapterRecordedReadStore<G, TNativeTransaction> {
  const reconciled = options?.reconciled;
  if (reconciled !== undefined && reconciled.graph.id !== graph.id) {
    // Same-shaped graphs are structurally interchangeable to TypeScript, so a
    // snapshot from a different graph would silently reroute reads/writes to
    // the wrong graph ID. Reject it — this is a zero-query check.
    throw new ConfigurationError(
      `Reconciled snapshot is for graph "${reconciled.graph.id}", not "${graph.id}".`,
      { code: "RECONCILED_GRAPH_MISMATCH" },
      {
        suggestion:
          "Pass the ReconciledSchema produced from the same graph you are building the store with; snapshots are not interchangeable across graphs.",
      },
    );
  }
  const storeOptions = stripReconciledOption(options);
  // A reconciled snapshot is a pre-computed (graph, schemaMetadata) — the
  // zero-round-trip equivalent of `prepareVerifiedStore`. Resolve the inputs,
  // then take the single construction path. The merged graph is a superset of
  // the compile-time `graph`, so runtime-committed kinds validate.
  const resolvedGraph = reconciled?.graph ?? graph;
  const schemaMetadata =
    reconciled === undefined ? undefined : reconciledSchemaMetadata(reconciled);
  return asAdapterStoreSurface(
    new AdapterStoreImplementation(
      resolvedGraph,
      backend,
      storeOptions,
      schemaMetadata,
    ),
  );
}

function isKnownEdgeKind(graph: GraphDef, name: string): boolean {
  return Object.hasOwn(graph.edges, name);
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

async function schemaMetadataFromRow(
  row: SchemaVersionRow | undefined,
): Promise<StoreSchemaMetadata> {
  if (row === undefined) return UNKNOWN_SCHEMA_METADATA;
  return Object.freeze({
    schemaVersion: row.version,
    schemaHash: await activeSchemaHash(row),
  });
}

function reconciledSchemaMetadata(
  reconciled: ReconciledSchema<GraphDef>,
): StoreSchemaMetadata {
  return Object.freeze({
    schemaVersion: reconciled.version,
    schemaHash: reconciled.hash,
  });
}

/**
 * Splits the construction-time `reconciled` snapshot off the persisted store
 * options. The store keeps its options verbatim to reconstruct the next store
 * on `evolve()`, so the snapshot — a one-shot construction source — must never
 * be carried forward.
 */
function stripReconciledOption<G extends GraphDef>(
  options: (StoreOptions & ReconciledOption<G>) | undefined,
): StoreOptions | undefined {
  if (options === undefined || !("reconciled" in options)) return options;
  const { reconciled: _reconciled, ...rest } = options;
  return rest;
}

function schemaMetadataForResult(
  activeRow: SchemaVersionRow | undefined,
  result: SchemaValidationResult,
): Promise<StoreSchemaMetadata> {
  if (result.status === "initialized" || result.status === "migrated") {
    return schemaMetadataFromRow(result.committedRow);
  }
  return schemaMetadataFromRow(activeRow);
}

/**
 * Prefer the #129 contribution path; fall back to the pre-#129
 * `ensureFulltextTable` for backends that predate it. Idempotent and
 * cheap on a warm re-call (per-instance cache + recorded-signature
 * short-circuit).
 */
async function materializeRuntimeContributions(
  backend: GraphBackend,
  graphId: string,
): Promise<void> {
  if (hasStatement(backend, "ensureRuntimeContributions")) {
    await dispatch(backend, "ensureRuntimeContributions", graphId);
    return;
  }
  if (hasStatement(backend, "ensureFulltextTable"))
    await dispatch(backend, "ensureFulltextTable", graphId);
}

/**
 * Privileged boot step: materialize every embedding `(kind, field)` slot's
 * per-field vector table + durable marker, enumerated from the graph via
 * {@link resolveGraphVectorSlots}. The vector counterpart of
 * {@link materializeRuntimeContributions} (fulltext) — runs once under the
 * privileged role inside `createStoreWithSchema` so a least-privilege runtime
 * can assert the markers (a cached SELECT) and write embeddings without
 * holding `CREATE` on the schema. No-op on backends without vector support
 * (both vector contribution methods absent, or `capabilities.vector`
 * unsupported) and for graphs that declare no embedding fields. Built-in
 * backends use the batch method; the singular loop is the compatibility path.
 *
 * `onDrift: "skip"`: a slot already provisioned at a DIFFERENT shape (the
 * declared dimension changed since the table was created) is warned about
 * and left untouched rather than refused — boot must stay reachable so the
 * operator can run `store.reembedVectorField(kind, fieldPath)`, the
 * sanctioned recreate-and-restamp path. Until then, writes to that slot
 * fail with a typed `stale` StoreNotInitializedError.
 */
async function materializeVectorContributions(
  backend: GraphBackend,
  graph: GraphDef,
): Promise<void> {
  if (backend.capabilities.vector?.supported !== true) return;
  const slots = resolveGraphVectorSlots(graph);
  if (hasStatement(backend, "ensureVectorSlotContributions")) {
    await dispatch(backend, "ensureVectorSlotContributions", slots, {
      onDrift: "skip",
    });
    return;
  }
  if (!hasStatement(backend, "ensureVectorSlotContribution")) return;
  for (const slot of slots) {
    await dispatch(backend, "ensureVectorSlotContribution", slot, {
      onDrift: "skip",
    });
  }
}

// ============================================================
// Async Factory with Schema Management
// ============================================================

// Re-export schema manager types
export type {
  SchemaManagerOptions,
  SchemaValidationResult,
} from "../schema/manager";

/**
 * Creates a store and ensures the schema is initialized/migrated.
 *
 * This is the recommended way to create a store in production.
 * It automatically:
 * - Creates base tables on a fresh database (if the backend supports bootstrapTables)
 * - Initializes the schema on first run (version 1)
 * - Auto-migrates safe changes (additive changes)
 * - Throws MigrationError for breaking changes
 * - Fences managed writes against concurrent schema-version commits; a stale Store
 *   fails before writing instead of landing rows against a replaced schema
 *   (official transactional backends only; unsupported custom backends fail
 *   closed on their first managed write)
 *
 * @param graph - The graph definition
 * @param backend - The database backend
 * @param options - Store and schema options
 * @returns A tuple of [store, validationResult]
 *
 * @example
 * ```typescript
 * const [store, result] = await createStoreWithSchema(graph, backend);
 *
 * if (result.status === "initialized") {
 *   console.log("Schema initialized at version", result.version);
 * } else if (result.status === "migrated") {
 *   console.log(`Migrated from v${result.fromVersion} to v${result.toVersion}`);
 * } else if (result.status === "pending") {
 *   console.log(`Safe changes pending at version ${result.version}`);
 * }
 * ```
 */
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: HistoryStoreOptions & SchemaManagerOptions,
): Promise<[HistoryStore<G>, SchemaValidationResult]>;
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: RecordedReadStoreOptions & SchemaManagerOptions,
): Promise<[RecordedReadStore<G>, SchemaValidationResult]>;
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: UnboundLiveStoreOptions & SchemaManagerOptions,
): Promise<[Store<G>, SchemaValidationResult]>;
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: (LiveStoreOptions & SchemaManagerOptions) | undefined,
): Promise<[Store<G> | RecordedReadStore<G>, SchemaValidationResult]>;
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: (StoreOptions & SchemaManagerOptions) | undefined,
): Promise<
  [Store<G> | HistoryStore<G> | RecordedReadStore<G>, SchemaValidationResult]
>;
export async function createStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: StoreOptions & SchemaManagerOptions,
): Promise<
  [Store<G> | HistoryStore<G> | RecordedReadStore<G>, SchemaValidationResult]
> {
  const prepared = await prepareStoreWithSchema(graph, backend, options);
  return [
    new StoreImplementation(
      prepared.graph,
      backend,
      options,
      prepared.schemaMetadata,
    ),
    prepared.result,
  ];
}

type PreparedStore<G extends GraphDef> = Readonly<{
  graph: G;
  result: SchemaValidationResult;
  schemaMetadata: StoreSchemaMetadata;
}>;

async function assertHistorySchemaOnOpen(
  backend: GraphBackend,
  graph: GraphDef,
  options: StoreOptions | undefined,
): Promise<void> {
  if (options?.history !== true) return;
  // Only a TypeGraph-owned store reads or writes the recorded relations
  // this check verifies; an engine-native backend has none, and gating on
  // `history` alone would refuse it with RECORDED_SCHEMA_INCOMPATIBLE for a
  // table shape it was never going to touch.
  if (resolveRecordedTimeOwnership(backend) !== "typegraph-relations") return;
  const schema =
    options.schema === undefined ?
      createSqlSchema(backend.tableNames)
    : requireSqlSchema(options.schema, "store schema");
  await assertCurrentRecordedSchema(
    backend,
    schema,
    graph.identity !== undefined,
  );
}

const IDENTITY_ONTOLOGY_META_EDGES: ReadonlySet<string> = new Set([
  META_EDGE_DISJOINT_WITH,
  META_EDGE_EQUIVALENT_TO,
  META_EDGE_SAME_AS,
  META_EDGE_SUB_CLASS_OF,
]);

function identityOntologyChanged(
  before: SerializedSchema,
  after: SerializedSchema,
): boolean {
  function relevantRelations(schema: SerializedSchema): readonly string[] {
    return schema.ontology.relations
      .filter((relation) => IDENTITY_ONTOLOGY_META_EDGES.has(relation.metaEdge))
      .map((relation) =>
        JSON.stringify([relation.metaEdge, relation.from, relation.to]),
      )
      .toSorted();
  }
  return (
    JSON.stringify(relevantRelations(before)) !==
    JSON.stringify(relevantRelations(after))
  );
}

/** Which identity semantic change is waiting on an unapplied migration. */
type IdentitySchemaGate = "enablement" | "profile" | "ontology";

const IDENTITY_GATE_CODES = {
  enablement: "IDENTITY_ENABLEMENT_PENDING",
  profile: "IDENTITY_PROFILE_MIGRATION_PENDING",
  ontology: "IDENTITY_SCHEMA_MIGRATION_PENDING",
} as const;

/**
 * Runs the schema gate, but lets the identity-specific refusal win over the
 * generic `MigrationError` when the identity change is the *only* breaking
 * change in the diff.
 *
 * A `sameIdAcrossKinds` flip is classified breaking (it rewrites every
 * `areSame` / `membersOf` answer), so the generic gate would otherwise be the
 * only thing a caller ever sees and the documented `IDENTITY_*` codes would be
 * unreachable. When the diff carries other breaking changes too, the generic
 * error wins: it enumerates all of them, which the identity error cannot.
 */
async function ensureSchemaWithIdentityPrecedence<G extends GraphDef>(
  backend: GraphBackend,
  graph: G,
  options: StoreOptions & SchemaManagerOptions,
  gate: IdentitySchemaGate | undefined,
): Promise<SchemaValidationResult> {
  try {
    return await ensureSchemaImpl(backend, graph, options);
  } catch (error) {
    if (gate === undefined || !isIdentityOnlyBreakingChange(error)) throw error;
    throw identityMigrationRequiredError(graph.id, gate, {
      blockedBy: "breaking-change",
      cause: error,
    });
  }
}

function isIdentityOnlyBreakingChange(error: unknown): boolean {
  if (!(error instanceof MigrationError)) return false;
  const diff = "diff" in error.details ? error.details.diff : undefined;
  if (diff?.identity?.severity !== "breaking") return false;
  return ![
    ...diff.nodes,
    ...diff.edges,
    ...diff.ontology,
    ...diff.indexes,
  ].some((change) => change.severity === "breaking");
}

function identityMigrationRequiredError(
  graphId: string,
  gate: IdentitySchemaGate,
  context: Readonly<{
    blockedBy: "breaking-change" | "auto-migrate-disabled";
    pendingVersion?: number;
    cause?: unknown;
  }>,
): ConfigurationError {
  const blocker =
    context.blockedBy === "breaking-change" ?
      "but the change is breaking and has not been applied."
    : "but autoMigrate is disabled and the change is pending.";
  return new ConfigurationError(
    `Changing Operational Identity semantics requires the schema migration to commit, ${blocker}`,
    {
      code: IDENTITY_GATE_CODES[gate],
      graphId,
      ...(context.pendingVersion === undefined ?
        {}
      : { pendingVersion: context.pendingVersion }),
    },
    {
      cause: context.cause,
      suggestion:
        "Apply the migration explicitly with migrateSchema(backend, graph, activeVersion) — it commits the new version and rebuilds the identity closure in the same transaction — or, for a change that is not breaking, enable autoMigrate.",
    },
  );
}

/** One fenced, revision-neutral entry for public and startup identity repair. */
function rebuildIdentityClosureWithSchemaFence<G extends GraphDef>(
  identityContext: IdentityRebuildContext<G>,
  writeContext: WriteTransactionContext,
  // The pooled root (public and startup repair), or the entry of the
  // transaction the caller is recomputing inside.
  entry: OperationEntry,
): Promise<void> {
  return runInWriteTransaction(
    writeContext,
    entry,
    async (_operation, _lock, _transactionMode, frame) =>
      rebuildIdentityClosureForContext(identityContext, frame),
    { didWrite: () => false },
  );
}

async function prepareStoreWithSchema<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: (StoreOptions & SchemaManagerOptions) | undefined,
): Promise<PreparedStore<G>> {
  // Fold any persisted graph extension into the graph BEFORE
  // constructing the Store. The prefetched row + parsed schema thread
  // through to ensureSchema so each Store boot pays for one DB round
  // trip and one Zod parse, not two. Additional extension kinds are
  // reachable through the registry but invisible to the type system —
  // see `mergeGraphExtension`.
  const {
    graph: merged,
    activeRow,
    storedSchema,
  } = await loadAndMergeGraphExtensionDocument(backend, graph);

  const identityProfileChanged =
    activeRow !== undefined &&
    storedSchema?.identity?.sameIdAcrossKinds !==
      merged.identity?.sameIdAcrossKinds;
  // The very first schema commit is an enablement too: a legacy database
  // populated through an unmanaged `createStore` can already hold same-id
  // peers and assertions, so initialization must run the same fold scan,
  // contradiction validation, and closure build as a later enablement
  // migration — an empty database just makes them cheap no-ops.
  const identityInitialization =
    activeRow === undefined && merged.identity !== undefined;
  const identityEnablement =
    identityInitialization ||
    (identityProfileChanged &&
      storedSchema?.identity === undefined &&
      merged.identity !== undefined);
  const identitySemanticsChanged =
    identityProfileChanged ||
    (activeRow !== undefined &&
      storedSchema !== undefined &&
      merged.identity !== undefined &&
      identityOntologyChanged(
        storedSchema,
        serializeSchema(merged, activeRow.version + 1),
      ));

  // Resolved before the provisioning below, which asks whether a schema commit
  // is already going to rebuild the derived identity relations.
  const identityGate: IdentitySchemaGate | undefined =
    identitySemanticsChanged ?
      identityEnablement ? "enablement"
      : identityProfileChanged ? "profile"
      : "ontology"
    : undefined;

  // First enablement over an existing populated database: createStore /
  // createSqliteBackend / createPostgresBackend ran no DDL, so the identity
  // relations the enablement preflight reads/writes may not exist yet.
  // Ensure them BEFORE the schema-commit transaction — running enablement DDL
  // inside the preflight would re-enter the backend's per-graph write lock the
  // commit already holds. Idempotent (CREATE TABLE / CREATE INDEX IF NOT
  // EXISTS), so it is a harmless no-op when the schema turns out to be pending
  // (finding: enablement requires an applied migration) or the tables already
  // exist.
  const identityProfile = merged.identity;
  if (identityProfile !== undefined) {
    // Brand-validate BEFORE the DDL: a counterfeit schema-shaped object must
    // reject with INVALID_SQL_SCHEMA and leave no tables behind — and must
    // not surface as IDENTITY_STORAGE_MISSING on an already enabled graph.
    const resolvedIdentitySchema =
      options?.schema === undefined ?
        createSqlSchema(backend.tableNames)
      : requireSqlSchema(options.schema, "store schema");
    // One registry for the decision and the derivation it predicts: the
    // predicate must scope the ledger by exactly the kinds the rebuild below
    // derives through, or it asks for a rebuild that cannot converge.
    const identityRegistry = buildKindRegistry(merged);
    // THE RETURNED OBLIGATION IS DISCARDED HERE, DELIBERATELY. It is non-empty
    // only on the gated path below (recompute withheld), and it names DDL that
    // must be issued INSIDE the schema-commit transaction — which this call
    // site does not own. `prepareIdentitySchemaCommit` re-derives it by calling
    // `ensureIdentitySchemaStorage` again, from the same backend, schema,
    // registry and enablement flag, and hands it to the commit preflight that
    // can honor it. What keeps that safe is the equality of those four inputs,
    // so a change that lets this site resolve the schema or build the registry
    // differently from `prepareIdentitySchemaCommit` breaks it — silently, by
    // provisioning for one shape and filling for another. The call is still
    // load-bearing for its EFFECT: it runs the idempotent identity DDL before
    // the commit takes the per-graph write lock.
    await ensureIdentityStorageOnAdoptedBaseSchema(
      backend,
      resolvedIdentitySchema,
      {
        graphId: merged.id,
        enablement: identityEnablement,
        registry: identityRegistry,
        // A derived relation this library version added, absent from (or left
        // empty in) a database that predates it, is created and FILLED as one
        // unit here — never created now and filled at the end of boot. Between
        // those two points sit the schema commit, the history assertion, three
        // materialization steps and an index build, and for that whole window an
        // empty separation relation would answer "not separated" to every
        // concurrent `assertSame`. See `ensureIdentitySchemaStorage`.
        //
        // Withheld when a schema commit is gated on an identity SEMANTICS
        // change: that commit's own preflight creates AND rebuilds inside the
        // commit transaction, under the semantics being committed. Filling here
        // would instead derive classes from semantics this database has not
        // accepted yet — and would keep them if the commit were then refused.
        // Nothing is provisioned on that path either, so a refused commit leaves
        // the relation absent rather than readable-empty, and the next open of a
        // graph whose semantics ARE committed heals it here.
        ...(identityGate === undefined ?
          {
            // The registry was resolved before this transaction. Pin its schema
            // version before taking the identity lock: a concurrent migration
            // may already have rebuilt under different semantics, and a stale
            // startup must not overwrite that closure even if boot later fails.
            recomputeDerivedRelations: (entry) =>
              rebuildIdentityClosureWithSchemaFence(
                {
                  graphId: merged.id,
                  registry: identityRegistry,
                  schema: resolvedIdentitySchema,
                  sameIdAcrossKinds: identityProfile.sameIdAcrossKinds,
                },
                {
                  graphId: merged.id,
                  schemaVersion: activeRow?.version,
                  historyEnabled: false,
                  revisionTrackingEnabled: false,
                  revisionSchema: resolvedIdentitySchema,
                },
                entry,
              ),
          }
        : {}),
      },
    );
  }

  // No identity preflight is passed here — the schema manager derives the
  // mandatory one itself (from `options.schema` when supplied), so no public
  // caller can substitute or suppress the closure rebuild.
  const ensureOptions = {
    // The fallback is not useless: spreading `options` while it is possibly
    // undefined makes TypeScript distribute the StoreOptions union through
    // the literal and reject the call below.
    // eslint-disable-next-line unicorn/no-useless-fallback-in-spread
    ...(options ?? {}),
    preloaded: { activeRow, storedSchema },
    // This IS the first point a capture session could exist for this graph —
    // `StoreImplementation`'s constructor, which normally wraps the backend
    // with `createRecordedBackend`, has not run yet. Threaded so the identity
    // preflight can bind its OWN transaction target to a capture session
    // instead of silently dropping every ledger touch and transition note.
    // Engine-native `history: true` captures nothing TypeGraph-owned, exactly
    // as the Store it opens will not.
    historyEnabled: capturesTypeGraphRecordedHistory(
      options?.history === true,
      backend,
    ),
  };

  // An identity semantic change reaches the store only after the preflight
  // (closure materialization + same-id fold) has COMMITTED with the schema
  // version; otherwise `store.identity` would answer from an empty or stale
  // closure — silently wrong reads. Two blockers stop that commit, and each
  // must surface the identity-specific code rather than a generic failure:
  // an unapplied breaking change (a `sameIdAcrossKinds` flip or a disable),
  // and `autoMigrate: false` leaving a safe change pending.
  const result = await ensureSchemaWithIdentityPrecedence(
    backend,
    merged,
    ensureOptions,
    identityGate,
  );

  if (identityGate !== undefined && result.status === "pending") {
    throw identityMigrationRequiredError(merged.id, identityGate, {
      blockedBy: "auto-migrate-disabled",
      pendingVersion: result.version,
    });
  }

  await assertHistorySchemaOnOpen(backend, merged, options);

  // This path runs under the schema owner. Runtime store construction and
  // lineage reads only verify the journal, so a DML-only role never creates it.
  if (
    result.status !== "breaking" &&
    result.status !== "pending" &&
    options?.revisionTracking === true &&
    options.history !== true &&
    options.revisionJournal !== false &&
    !hasStatement(backend, "lineage.revision") &&
    hasStatement(backend, "ensureRevisionChangesJournal")
  ) {
    await installRevisionChangesJournal(backend);
  }

  // #135/#143: this is the single durable-marker writer, and it MUST
  // run after ensureSchemaImpl so the breaking-change gate is reached
  // first — otherwise contribution DDL derived from the new code graph
  // would hit a stale table shape and mask `MigrationError`.
  await materializeRuntimeContributions(backend, merged.id);
  // Provision every embedding field's per-`(kind, field)` vector table +
  // durable marker under the privileged role, so a least-privilege runtime
  // asserts the markers (SELECT) and writes embeddings without `CREATE`.
  await materializeVectorContributions(backend, merged);
  // Bring the base-relation system indexes up to this library version.
  // Bootstrap DDL only runs on first boot, so an index shipped in a newer
  // version reaches already-initialized databases here — this is the same
  // privileged-boot step the contributions above use. `systemIndexes:
  // "skip"` defers to an out-of-band store.materializeSystemIndexes()
  // for deployments that must not run index builds inline at boot.
  if (options?.systemIndexes !== "skip") {
    await materializeSystemIndexesOnBoot(backend, merged.id, result);
  }

  // No late derived-relation fill runs here, and that absence is the point.
  // Boot has exactly two provisioning sites now, each of which publishes a
  // CREATE and its fill as one transaction: the fence above (no identity
  // semantics change) and the schema commit's own preflight (there is one).
  // A fill deferred to this point would have spent the whole commit + history
  // + materialization + index-build sequence answering "not separated" for
  // every pair — and would have been skipped entirely whenever the commit it
  // belonged to was refused, leaving that answer permanent.

  return {
    graph: merged,
    result,
    schemaMetadata: await schemaMetadataForResult(activeRow, result),
  };
}

export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: HistoryStoreOptions & SchemaManagerOptions,
): Promise<
  [AdapterHistoryStore<G, TNativeTransaction>, SchemaValidationResult]
>;
export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: RecordedReadStoreOptions & SchemaManagerOptions,
): Promise<
  [AdapterRecordedReadStore<G, TNativeTransaction>, SchemaValidationResult]
>;
export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: UnboundLiveStoreOptions & SchemaManagerOptions,
): Promise<[AdapterStore<G, TNativeTransaction>, SchemaValidationResult]>;
export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: (LiveStoreOptions & SchemaManagerOptions) | undefined,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
>;
export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: (StoreOptions & SchemaManagerOptions) | undefined,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterHistoryStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
>;
export async function createAdapterStoreWithSchema<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: StoreOptions & SchemaManagerOptions,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterHistoryStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
> {
  const prepared = await prepareStoreWithSchema(graph, backend, options);
  return [
    asAdapterStoreSurface(
      new AdapterStoreImplementation(
        prepared.graph,
        backend,
        options,
        prepared.schemaMetadata,
      ),
    ),
    prepared.result,
  ];
}

/**
 * Boot-path system-index materialization. Lenient where the explicit
 * `store.materializeSystemIndexes()` API is strict:
 *
 * - Backends without `executeDdl` / status primitives are skipped —
 *   their deployments keep the bootstrap-only behavior they had before
 *   system indexes were materialized at boot, instead of failing to boot.
 * - Skipped when the schema gate did not pass (`"breaking"`).
 * - Individual index failures degrade to a warning: system indexes are a
 *   performance concern, and a store that cannot build one must still
 *   come up (the operator retries via `store.materializeSystemIndexes()`).
 */
async function materializeSystemIndexesOnBoot(
  backend: GraphBackend,
  graphId: string,
  result: SchemaValidationResult,
): Promise<void> {
  if (result.status === "breaking") return;
  if (!backendSupportsIndexMaterialization(backend)) return;
  const schemaVersion =
    result.status === "migrated" ? result.toVersion : result.version;
  try {
    const { results } = await materializeSystemIndexesImpl(
      { backend: asRawBackend(backend), graphId, schemaVersion },
      {},
    );
    const failed = results.filter(
      (entryResult) => entryResult.status === "failed",
    );
    if (failed.length === 0) return;
    console.warn(
      `[typegraph] ${String(failed.length)} system index(es) failed to ` +
        `materialize at boot (${failed
          .map((entryResult) => entryResult.indexName)
          .join(", ")}); the store is usable but the affected access paths ` +
        "fall back to scans. Retry via store.materializeSystemIndexes().",
      failed[0]?.error,
    );
  } catch (error) {
    // Leniency must hold for infrastructure throws too (status-table
    // ensure/preload/record failures, claim writes) — not only per-index
    // build failures. A store that booted on the previous version must
    // still come up after an upgrade; the operator retries explicitly.
    console.warn(
      "[typegraph] system-index materialization failed at boot; the store " +
        "is usable but new system indexes were not adopted. Retry via " +
        "store.materializeSystemIndexes().",
      error,
    );
  }
}

/**
 * Creates a Store after **verifying** that the database is at the same
 * schema version as the code graph — without running any DDL, bootstrap,
 * or marker writes. The runtime counterpart of `createStoreWithSchema`
 * for the deployment model in "Database roles & least privilege":
 *
 * - **`createStoreWithSchema(graph, backend)`** runs DDL (bootstrap,
 *   safe auto-migrations, durable contribution materialization). Run it
 *   once at startup under a privileged role that holds `CREATE` / DDL.
 * - **`createVerifiedStore(graph, backend)`** is the zero-DDL runtime
 *   attach with a verification gate. Throws `MigrationError` when the
 *   persisted schema is behind the code graph (any pending change, safe
 *   or breaking), `ConfigurationError` when no schema has been
 *   initialized, or `StoreNotInitializedError` when the schema is
 *   current but the runtime-contribution markers are missing/stale.
 *   The runtime can use a least-privilege, DML-only database role.
 *   Managed writes are fenced against concurrent schema-version commits just like
 *   `createStoreWithSchema`; a stale verified Store fails before writing.
 *   Runtime backends must support transactions and the schema-write fence;
 *   unsupported custom or HTTP backends attach for reads but fail closed on a
 *   managed write.
 * - **`createStore(graph, backend)`** is the same zero-DDL attach
 *   *without* the verification gate — fastest, but schema drift goes
 *   undetected until a hot-path operation trips.
 *
 * Folds any persisted graph-extension document into the supplied graph
 * before building the Store, just like `createStoreWithSchema`.
 *
 * @param graph - The graph definition
 * @param backend - The database backend
 * @param options - Optional store configuration
 * @returns A tuple of [store, validationResult] — `result.status` is
 *   always `"unchanged"` on success
 *
 * @example
 * ```typescript
 * // Runtime — least-privilege, DML-only role. Zero DDL.
 * const [store, result] = await createVerifiedStore(graph, backend);
 * // result.status === "unchanged" — the privileged migrator is current.
 * ```
 *
 * @throws ConfigurationError if no schema has been initialized.
 * @throws MigrationError if the persisted schema is behind the code graph.
 * @throws StoreNotInitializedError if runtime-contribution markers are
 *   missing/stale/failed for this graph on this connection.
 */
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: HistoryStoreOptions,
): Promise<[HistoryStore<G>, SchemaValidationResult]>;
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: RecordedReadStoreOptions,
): Promise<[RecordedReadStore<G>, SchemaValidationResult]>;
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: UnboundLiveStoreOptions,
): Promise<[Store<G>, SchemaValidationResult]>;
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: LiveStoreOptions | undefined,
): Promise<[Store<G> | RecordedReadStore<G>, SchemaValidationResult]>;
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: StoreOptions | undefined,
): Promise<
  [Store<G> | HistoryStore<G> | RecordedReadStore<G>, SchemaValidationResult]
>;
export async function createVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options?: StoreOptions,
): Promise<
  [Store<G> | HistoryStore<G> | RecordedReadStore<G>, SchemaValidationResult]
> {
  const prepared = await prepareVerifiedStore(graph, backend, options);
  const store = new StoreImplementation(
    prepared.graph,
    backend,
    options,
    prepared.schemaMetadata,
  );
  await store.validateIdentity();
  return [store, prepared.result];
}

async function prepareVerifiedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: StoreOptions | undefined,
): Promise<PreparedStore<G>> {
  const {
    graph: merged,
    activeRow,
    result,
  } = await loadAndVerifyGraph(backend, graph);
  await assertHistorySchemaOnOpen(backend, merged, options);
  return {
    graph: merged,
    result,
    schemaMetadata: await schemaMetadataFromRow(activeRow),
  };
}

export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: HistoryStoreOptions,
): Promise<
  [AdapterHistoryStore<G, TNativeTransaction>, SchemaValidationResult]
>;
export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: RecordedReadStoreOptions,
): Promise<
  [AdapterRecordedReadStore<G, TNativeTransaction>, SchemaValidationResult]
>;
export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: UnboundLiveStoreOptions,
): Promise<[AdapterStore<G, TNativeTransaction>, SchemaValidationResult]>;
export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: LiveStoreOptions | undefined,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
>;
export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options: StoreOptions | undefined,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterHistoryStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
>;
export async function createVerifiedAdapterStore<
  G extends GraphDef,
  TNativeTransaction,
>(
  graph: G,
  backend: AdapterBackend<TNativeTransaction>,
  options?: StoreOptions,
): Promise<
  [
    (
      | AdapterStore<G, TNativeTransaction>
      | AdapterHistoryStore<G, TNativeTransaction>
      | AdapterRecordedReadStore<G, TNativeTransaction>
    ),
    SchemaValidationResult,
  ]
> {
  const prepared = await prepareVerifiedStore(graph, backend, options);
  const store = new AdapterStoreImplementation(
    prepared.graph,
    backend,
    options,
    prepared.schemaMetadata,
  );
  await store.validateIdentity();
  return [asAdapterStoreSurface(store), prepared.result];
}
