export {
  type MaterializedGraph,
  materializeGraph,
  type MaterializeGraphOptions,
} from "./materialize-graph";

// Types
export type { EngineRevision, EntityKey, LineageDelta } from "../backend/types";
export type {
  RuntimeEdgeKind,
  RuntimeEdgeTypeFor,
  RuntimeNodeKind,
  RuntimeNodeTypeFor,
} from "../core/runtime-kind";
export type {
  EdgeReadWindow,
  NeighborNodeOrderField,
  NeighborOrder,
  NeighborOrderField,
  NeighborReadOptions,
  NeighborResult,
} from "./neighbors";
export type {
  ReadSetEdgeDirection,
  ReadSetEdgeReference,
  ReadSetScope,
} from "./read-set";
export type { CheckedReadScope } from "./store";
export type { StoreEvolution } from "./store";
export {
  type AdapterTransactionContext,
  type BaseStoreOptions,
  type BulkEdgeSourceGroup,
  type BulkFindEdgesFromParams,
  type BulkFindEdgesFromResult,
  type BulkFindEdgesToParams,
  type BulkFindEdgesToResult,
  type BulkFindRuntimeEdgesFromParams,
  type BulkFindRuntimeEdgesFromResult,
  type BulkOperationHookContext,
  type CompareAndSetAbsent,
  type CompareAndSetExpected,
  type ConstraintNames,
  type CreateEdgeInput,
  type CreateNodeInput,
  type DeepReadonlyInput,
  type DynamicEdgeCollection,
  type DynamicNode,
  type DynamicNodeCollection,
  type DynamicNodeReference,
  type DynamicStoreViewEdgeCollection,
  type Edge,
  type EdgeBatchReads,
  type EdgeCollection,
  type EdgeFindByEndpointsOptions,
  type EdgeGetOrCreateByEndpointsOptions,
  type EdgeGetOrCreateByEndpointsResult,
  type EdgeTemporalReads,
  type EdgeWrites,
  type GetOrCreateAction,
  type GraphEdgeForKinds,
  type GraphNodeReference,
  type HistoryStoreOptions,
  type HistoryTransactionContext,
  type HookContext,
  type IfExistsMode,
  type LiveStoreOptions,
  type MeasurableAdapterTransactionContext,
  type MeasurableHistoryTransactionContext,
  type MeasurableTransactionContext,
  type Node,
  type NodeBulkFindByIndexOptions,
  type NodeBulkGetOrCreateByConstraintItem,
  type NodeBulkGetOrCreateByConstraintOptions,
  type NodeCollection,
  type NodeCurrentReads,
  type NodeGetOrCreateByConstraintOptions,
  type NodeGetOrCreateByConstraintResult,
  type NodeRef,
  type NodeTemporalReads,
  type NodeWrites,
  type NoRecordedCoordinate,
  type OperationHookContext,
  type PartialPropsInput,
  type PropsInput,
  type QueryHookContext,
  type QueryOptions,
  type RecordedAdjacencyEntry,
  type RecordedAdjacencyOptions,
  type RecordedAdjacencyPage,
  type RecordedReadStoreOptions,
  type RecordedRevisionRequest,
  type RecordedScanOptions,
  type RecordedScanPage,
  type RecordedStoreViewEdgeCollection,
  type RecordedStoreViewEdgeCollections,
  type RecordedStoreViewNodeCollection,
  type RecordedStoreViewNodeCollections,
  type RuntimeBulkEdgeSourceGroup,
  type RuntimeEdgeCollection,
  type RuntimeEdgeFor,
  type RuntimeNodeCollection,
  type RuntimeNodeReferenceFor,
  type ScopedMeasure,
  type SqlAvailability,
  type StoreHooks,
  type StoreOptions,
  type StoreRef,
  type StoreViewEdgeCollection,
  type StoreViewEdgeCollections,
  type StoreViewNodeCollection,
  type StoreViewNodeCollections,
  type TransactionContext,
  type TransactionOutcome,
  type TransactionReceipt,
  type TypedEdgeCollection,
  type TypedRecordedStoreViewEdgeCollection,
  type TypedStoreViewEdgeCollection,
  type UnboundLiveStoreOptions,
  type UpdateEdgeInput,
  type UpdateNodeInput,
  type WorkingCopyOptions,
} from "./types";
export { compareAndSetAbsent } from "./types";

// StoreView (read-only as-of lens)
export type {
  ResolvedStoreViewGraphAlgorithms,
  StoreViewCanReachOptions,
  StoreViewCoordinate,
  StoreViewDegreeOptions,
  StoreViewFindCyclesOptions,
  StoreViewGraphAlgorithms,
  StoreViewLabelPropagationOptions,
  StoreViewNeighborsOptions,
  StoreViewPageRankOptions,
  StoreViewPersonalizedPageRankOptions,
  StoreViewReachableOptions,
  StoreViewShortestPathOptions,
  StoreViewStronglyConnectedComponentsOptions,
  StoreViewSubgraphOptions,
  StoreViewWeaklyConnectedComponentsOptions,
  StoreViewWeightedShortestPathOptions,
  StoreViewWidestPathScoresOptions,
} from "./store-view";
export { RecordedStoreView, StoreView } from "./store-view";

// Subgraph extraction
export type {
  AnyEdge,
  AnyNode,
  SubgraphCompositionSelection,
  SubgraphEdgeKey,
  SubgraphEdgeLookup,
  SubgraphIndex,
  SubgraphKindSelection,
  SubgraphNodeKey,
  SubgraphNodeLookup,
  SubgraphOptions,
  SubgraphResult,
  SubgraphResultEdgeKinds,
  SubsetEdge,
  SubsetNode,
} from "./subgraph";
export { defineSubgraphProject, indexSubgraph } from "./subgraph";

// Store
export type { ClaimOwner, ClaimTarget } from "./claims/axis";
export type { ConstraintFenceViolation } from "./claims/verify";
export type { ErasedRelation, ErasureNotReached, ErasureReport } from "./erase";
export type { HistoryStoreBackend } from "./history-store-backend";
export type {
  MaterializeIndexesEntry,
  MaterializeIndexesOptions,
  MaterializeIndexesResult,
  MaterializeSystemIndexesOptions,
} from "./materialize-indexes";
export type {
  MaterializeRemovalsEntry,
  MaterializeRemovalsOptions,
  MaterializeRemovalsResult,
  ReclaimedVectorFieldEntry,
} from "./materialize-removals";
export type {
  AdapterHistoryStore,
  AdapterHistoryTransactionContext,
  AdapterRecordedReadStore,
  AdapterStore,
  BatchReadBuilder,
  EdgeCollectionLookup,
  EdgePropsSchemaLookup,
  HistoryStore,
  MeasurableAdapterHistoryTransactionContext,
  NodeCollectionLookup,
  NodePropsSchemaLookup,
  RebuildContributionOptions,
  ReconciledSchema,
  RecordedReadStore,
  ReembedFunction,
  ReembedVectorFieldOptions,
  ReembedVectorFieldResult,
  RequiredEdgeCollectionLookup,
  RequiredEdgePropsSchemaLookup,
  RequiredNodeCollectionLookup,
  RequiredNodePropsSchemaLookup,
  SchemaManagerOptions,
  SchemaValidationResult,
  Store,
  StoreTransactionOptions,
} from "./store";
export {
  createAdapterStore,
  createAdapterStoreWithSchema,
  createStore,
  createStoreWithSchema,
  createVerifiedAdapterStore,
  createVerifiedStore,
} from "./store";

// Search facade and option / result types
export type {
  EdgeIntrospection,
  KindIntrospection,
  OntologyIntrospection,
  SchemaIntrospection,
  UniqueIntrospection,
} from "./introspect";
export type {
  FulltextSearchHit,
  FulltextSearchOptions,
  HybridFulltextOptions,
  HybridFusionOptions,
  HybridSearchHit,
  HybridSearchOptions,
  HybridVectorOptions,
  SearchScopeOptions,
  VectorSearchHit,
  VectorSearchOptions,
} from "./search";
export { StoreSearch } from "./search-facade";

// Current population and declared-schema analysis
export type {
  KindPopulationStatistics,
  PropertyPopulationStatistics,
  StoreAnalysisCursorStaleErrorDetails,
  StoreAnalysisSchemaCoordinate,
  StoreDescription,
  StorePopulationStatistics,
  StoreValidationFailure,
  StoreValidationPage,
  ValidateStoreOptions,
} from "./store-analysis";
export { StoreAnalysisCursorStaleError } from "./store-analysis";

// Graph algorithm accelerator & semantic helpers
export {
  type AcceleratableStore,
  type AcceleratorEdgeRow,
  type AcceleratorEdgeWeightRow,
  type AcceleratorGraphSnapshot,
  type AcceleratorHydratedEntities,
  type AcceleratorHydratedNodeRow,
  type AcceleratorIdentityClosureRow,
  type AcceleratorLiveFingerprint,
  type AcceleratorNodeRow,
  type AcceleratorOutcome,
  type AcceleratorQueryInspection,
  type AcceleratorRevisionChange,
  type AcceleratorRevisionDelta,
  type AcceleratorSnapshotReadOptions,
  type AcceleratorTemporalReadWindow,
  type AcceleratorVectorSlot,
  type AlgorithmContext,
  assertSemanticOptionsSupported,
  createAcceleratorContext,
  type GraphAlgorithmAccelerator,
  type GraphQueryPushdownAccelerator,
  inspectAcceleratorQuery,
  type OrientedEdgeKinds,
  pickSemanticOptions,
  readAcceleratorEdgesByKeys,
  readAcceleratorEdgeWeightsByProperty,
  readAcceleratorEntitiesForHydration,
  readAcceleratorGraphSnapshot,
  readAcceleratorIdentityClosure,
  readAcceleratorLiveFingerprint,
  readAcceleratorNodeRowsByKeys,
  readAcceleratorNodesByKeys,
  readAcceleratorRevisionDelta,
  resolveAcceleratorVectorSlots,
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
  resolveSemanticNodeKinds,
  type SemanticAlgorithmOptions,
  type SemanticEdgeMember,
  withGraphAccelerator,
} from "./algorithms";

// Fulltext rebuild
export type {
  EvolvedTransactionOptions,
  EvolvedTransactionOutcome,
  PlanEvolutionOptions,
  RefreshSchemaOptions,
} from "./evolution";
export type {
  RebuildFulltextOptions,
  RebuildFulltextResult,
} from "./fulltext-rebuild";
export type {
  PruneRecordedInstantsOptions,
  PruneRecordedInstantsResult,
} from "./recorded-anchor-log";
