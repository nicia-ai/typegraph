export type {
  CompatibleMergeReview,
  MergePlanApplied,
  MergePlanApplyOptions,
  MergePlanDecisionOptions,
  MergePlanReadContext,
} from "./apply-callbacks";
// Public barrel for @nicia-ai/typegraph/graph-merge.
//
// Keep this surface deliberately narrower than the implementation modules:
// branch()/merge(), the stable option/report types, working-copy extension
// points, typed errors, and durable provenance helpers. The phase-level
// algorithms stay internal and are covered through relative test imports.
export type {
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionRepairEntry,
  ContributionRepairResult,
} from "../backend/types";
export type { GraphAllocationOwner } from "../core/allocation-owner";
export type { EdgeCycleWitness } from "../errors";
// The error `operateStore` returns for a Store another copy of TypeGraph
// built; also exported from `@nicia-ai/typegraph/errors`.
export {
  StoreFromAnotherCopyError,
  type StoreFromAnotherCopyOperation,
} from "../errors";
export type { IngestionImportTarget } from "../interchange/ingestion-import-target";
export type { CompiledOneStatementRead } from "../query";
export type { BatchReadBuilder } from "../store";
export type { TransactionReceipt } from "../store/types";
export { computeBaseVersion } from "./base-version";
export { branch } from "./branch";
export type {
  PlanCandidateWriteSetReviewArgs,
  RevalidateCandidateWriteSetReviewArgs,
} from "./candidate-review";
export {
  planCandidateWriteSetReview,
  revalidateCandidateWriteSetReview,
} from "./candidate-review";
export type {
  CandidateWriteSet,
  CandidateWriteSetPlan,
  CandidateWriteSetTarget,
  PlanCandidateWriteSetArgs,
  PlanCandidateWriteSetForEvolutionArgs,
} from "./candidate-write-set";
export {
  CANDIDATE_WRITE_SET_FORMAT_VERSION,
  CandidateWriteSetSchema,
  CandidateWriteSetTargetSchema,
  captureCandidateWriteSetTarget,
  captureCandidateWriteSetTargetForEvolution,
  planCandidateWriteSet,
  planCandidateWriteSetForEvolution,
} from "./candidate-write-set";
export type {
  DurableBranch,
  DurableBranchDescriptor,
  DurableBranchOptions,
  DurableBranchOrigin,
  DurableGraphBranch,
  DurableStoreDescriptor,
  DurableWorkingCopyAccess,
  DurableWorkingCopyStrategy,
} from "./durable-branch";
export {
  branchDurable,
  destroyDurableBranch,
  durableDescriptorRefusal,
  durableOriginOfDescriptor,
  durableOriginsEqual,
  reopenDurableBranch,
} from "./durable-branch";
export type { ApplyDurableMergePlanArgs } from "./durable-merge";
export { applyDurableMergePlan } from "./durable-merge";
export type {
  DurableBranchCoordinates,
  DurableBranchOperation,
  DurableBranchOperationEvidence,
  DurableBranchOperationRequest,
  DurableOperationCapability,
  DurableOperationOutcome,
  DurableOperationRequest,
  DurableOperationScan,
  DurableOperationUnsupportedDimension,
} from "./durable-operation";
export {
  computeDurableOperationDigest,
  DURABLE_OPERATION_SCAN_DEFAULT_LIMIT,
  DURABLE_OPERATION_SCAN_MAX_LIMIT,
  durableBranchHasUndeliveredEvidence,
  getDurableOperation,
  markDurableOperationDelivered,
  operateDurableBranch,
  scanDurableOperations,
} from "./durable-operation";
export { DURABLE_OPERATION_KEY_MAX_BYTES } from "./durable-operation";
export type {
  AcyclicityMergeConflictDetails,
  IdentityMergeConflictCode,
  MergeConflictEdge,
  MergeConstraintConflictErrorDetails,
  MergeErrorOptions,
  StructuralMergeConflictDetails,
} from "./errors";
export {
  AcyclicityMergeConflictError,
  BaseVersionMismatchError,
  BranchError,
  CandidatePlanningScopeError,
  CandidateSourceError,
  CandidateWriteSetError,
  CardinalityMergeConflictError,
  CompositionWindowMergeConflictError,
  DurableEvidenceUndeliveredError,
  DurableOperationConflictError,
  DurableOperationError,
  DurableOperationEvidenceError,
  DurableOperationOwnerMismatchError,
  DurableOperationRequestError,
  DurableOperationUnsupportedError,
  IdentityMergeConflictError,
  InvalidMergeOptionsError,
  InvalidMergePlanError,
  MatchEvidenceError,
  MERGE_ERROR_CODES,
  MergeCompositionOrphanError,
  MergeConflictError,
  MergeConstraintConflictError,
  MergeError,
  MergePlanCapabilityError,
  MergePlanDigestMismatchError,
  MergePlanningStaleError,
  MergePlanOwnerMismatchError,
  MergePlanSchemaMismatchError,
  MergePlanTargetMismatchError,
  MergeReviewError,
  RestrictedDeleteMergeConflictError,
  SimilarityUnavailableError,
  StaleMergePlanError,
  StoreOperationError,
  UnsupportedMergePlanVersionError,
} from "./errors";
export type {
  CandidateDiagnostic,
  CandidateDiagnostics,
  ClusterExclusionReason,
  EntityRef,
  MatchEvidence,
  MatchSource,
  MatchStrategy,
} from "./evidence";
export type { EvolutionBranchOptions } from "./evolution-branch";
export { branchForEvolution } from "./evolution-branch";
export { ingestionBranch } from "./ingestion-branch";
export {
  applyMergePlan,
  applyMergePlanInTransaction,
  merge,
  mergeIncremental,
  planMerge,
  planMergeForEvolution,
  planMergeIncremental,
} from "./merge";
export type {
  MutationAuthoringOptions,
  MutationCreateOptions,
  MutationDocument,
  MutationOperation,
  MutationPlanBuilder,
  MutationPlanningOptions,
} from "./mutation-plan";
export {
  createMutationPlanBuilder,
  MUTATION_DOCUMENT_FORMAT_VERSION,
  MutationDocumentSchema,
  planMutations,
} from "./mutation-plan";
export type { NamespaceFork, NamespaceForkProof } from "./namespace-fork";
export {
  forkGraphNamespace,
  prepareNamespaceForkTarget,
} from "./namespace-fork";
export type { NormalizedMergeOptions } from "./options";
export { MERGE_OPTION_DEFAULTS, normalizeMergeOptions } from "./options";
export type {
  LegacyMergePlanReview,
  MergePlanAnchors,
  MergePlanArtifact,
  MergePlanArtifactInput,
  MergePlanArtifactV1,
  MergePlanArtifactV1Input,
  MergePlanArtifactV2,
  MergePlanArtifactV2Input,
  MergePlanArtifactV3,
  MergePlanArtifactV3Input,
  MergePlanBranchAnchor,
  MergePlanCandidateDiagnostic,
  MergePlanCanonicalMapping,
  MergePlanCompositionOrphan,
  MergePlanDiagnostics,
  MergePlanDigest,
  MergePlanEdgeDelete,
  MergePlanEdgeUpsert,
  MergePlanEntityRef,
  MergePlanEntityResolution,
  MergePlanGuards,
  MergePlanIdentityAssertion,
  MergePlanMatchEvidence,
  MergePlanMatchSource,
  MergePlanNodeDelete,
  MergePlanNodeUpsert,
  MergePlanProposedSummary,
  MergePlanProvenanceOptions,
  MergePlanRetype,
  MergePlanReview,
  MergePlanRevisionFence,
  MergePlanSchemaFence,
  MergePlanSimilarityStrategy,
  MergePlanTargetFence,
  MergePlanTypeReconciliation,
  MergePlanWrites,
} from "./plan-schema";
export {
  MERGE_PLAN_DIGEST_ALGORITHM,
  MERGE_PLAN_FORMAT_VERSION,
} from "./plan-schema";
export type { PlanningScope } from "./planning-scope";
export type {
  ProvenanceGraph,
  ProvenanceNode,
  ProvenanceQuery,
} from "./provenance-store";
export {
  openProvenanceStore,
  persistProvenanceRecords,
  provenanceGraphId,
  readProvenance,
  readProvenanceStore,
} from "./provenance-store";
export type { Result } from "./result";
export { isErr, isOk, unwrap } from "./result";
export type {
  MergeReviewArtifact,
  MergeReviewBaseline,
  MergeReviewDifference,
  MergeReviewPolicy,
  MergeReviewRevalidation,
  MergeReviewRow,
} from "./review-schema";
export {
  MERGE_REVIEW_FORMAT_VERSION,
  MERGE_REVIEW_FORMAT_VERSION_CANDIDATE_SCOPED,
} from "./review-schema";
export type {
  BaseNodeLookup,
  CandidateSource,
  KeylessConfig,
  SourceScope,
} from "./sources";
export type {
  CandidatePlanningScope,
  CandidatePlanningScopeReason,
  FullPlanningScope,
} from "./sparse-candidate-branch";
export {
  captureStoreOperationTarget,
  getStoreOperation,
  operateStore,
  type StoreOperationApply,
  type StoreOperationEvidence,
  type StoreOperationLookup,
  type StoreOperationOutcome,
  type StoreOperationRequest,
  type StoreOperationTarget,
} from "./store-operation";
export type {
  IdentityAssertionWriteFacade,
  IdentityDecisionProvenance,
  IdentityRelation,
  IdentityTransferAssertion,
} from "./typegraph-internal";
export type {
  AppliedMergeReport,
  BaseAmbiguity,
  BaseVersion,
  BranchId,
  BranchOptions,
  BranchProvenance,
  CandidateDiagnosticsOptions,
  ComparisonCeilingPolicy,
  ConflictingValue,
  DeleteModifyConflict,
  DeleteModifyPolicy,
  DroppedItem,
  Embedder,
  EntityResolution,
  GraphBranch,
  IdentityUnresolvedConflict,
  IngestionBranch,
  IngestionNodeCollections,
  MergeBranch,
  MergedCounts,
  MergeIncrementalArgs,
  MergeOptions,
  MergeReport,
  PropertyConflict,
  PropertyConflictPolicy,
  ProvenanceIndex,
  ProvenanceRecord,
  ReconcileTypesMode,
  RecordedForkPoint,
  ResolveConfig,
  ResolvedCluster,
  ResolveMap,
  SimilarityStrategy,
  TypeReconciliation,
  ValidityEndResolution,
} from "./types";
export {
  asBaseVersion,
  asBranchId,
  VALIDITY_END_TARGET_PRECEDENCE,
} from "./types";
export type {
  ForkedWorkingCopyOptions,
  ForkHandle,
  MakeBackend,
  WorkingCopyStrategy,
} from "./working-copy";
export {
  cloneWorkingCopyStrategy,
  forkedWorkingCopyStrategy,
} from "./working-copy";

/**
 * Types the public declarations name without being everyday API: exported so
 * a consumer's declaration emit can spell an inferred type through a public
 * specifier. Entrypoints whose declarations name them load this entrypoint's
 * declarations (contract 3 in `tests/public-type-reachability.test.ts`).
 */
export type { MergeKey } from "./node-key";
export type { MergeReviewFormatVersion } from "./review-schema";
export type { CandidateEdge, CandidatePair } from "./scoring";
export type { BaseLookupStore, BaseMember, SourceResult } from "./sources";
export type { ReportNodeIdentity } from "./types";
