/**
 * Schema Management Module
 *
 * Provides serialization, deserialization, migration, and versioning
 * for TypeGraph schemas.
 *
 * @example
 * ```typescript
 * import { initializeSchema, ensureSchema, migrateSchema } from "@nicia-ai/typegraph/schema";
 *
 * // Initialize schema versioning for a store
 * await initializeSchema(store);
 *
 * // Ensure schema matches the graph definition
 * const result = await ensureSchema(store);
 *
 * // Compute diff between schema versions
 * const diff = computeSchemaDiff(oldSchema, newSchema);
 * ```
 */

export { installRevisionChangesJournal } from "../backend/revision-journal";
export type {
  CompositionClaimScope,
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionProbeContribution,
  ContributionProbeEntry,
  ContributionProbeResult,
  ContributionProbeState,
  ContributionRebuildResult,
  ContributionRebuildScope,
  ContributionRepairEntry,
  ContributionRepairResult,
  EdgeCardinalityDeclaration,
  SchemaVersionRow,
} from "../backend/types";

// ============================================================
// Serialization
// ============================================================

export { type DeserializedSchema, deserializeSchema } from "./deserializer";
export type {
  EvolutionPlan,
  EvolutionRequirement,
  EvolutionRequirements,
} from "./evolution-plan";
export type {
  GraphTemplate,
  InstantiateGraphTemplateResult,
} from "./graph-templates";
export {
  instantiateGraph,
  instantiateGraphTemplate,
  registerGraphTemplate,
} from "./graph-templates";
export {
  computeSchemaHash,
  deserializeWherePredicate,
  serializeSchema,
} from "./serializer";

// ============================================================
// Schema Manager
// ============================================================

export {
  applyDeprecatedKinds,
  assertSchemaCurrent,
  ensureSchema,
  getActiveSchema,
  getCommittedSchemaVersion,
  getSchemaChanges,
  initializeSchema,
  isSchemaInitialized,
  loadActiveSchemaWithBootstrap,
  loadAndMergeGraphExtensionDocument,
  migrateSchema,
  type MigrateSchemaOptions,
  type MigrationHookContext,
  parseSerializedSchema,
  requiresMigration,
  rollbackSchema,
  type SchemaManagerOptions,
  type SchemaValidationResult,
} from "./manager";

// ============================================================
// Migration
// ============================================================

export {
  type ChangeSeverity,
  type ChangeType,
  classifySchemaChanges,
  computeSchemaDiff,
  type DeprecatedKindsChange,
  type EdgeChange,
  type ExtensionChange,
  getMigrationActions,
  type GraphAnnotationsChange,
  type IdentityChange,
  type IndexChange,
  isBackwardsCompatible,
  type NodeChange,
  type OntologyChange,
  type SchemaChangeClassification,
  type SchemaDiff,
} from "./migration";
export type { UniquenessClaimGate } from "./uniqueness-claim-gate";

// ============================================================
// Structural Subtyping
// ============================================================

export {
  isStructuralSubtype,
  isTypeLevelSubtype,
  type StructuralSubsumptionVerdict,
} from "./structural-subsumption";
export {
  type StructuralIncomparableReason,
  type StructuralSubtypeReason,
  type StructuralSubtypeResult,
} from "./structural-subtype";

// ============================================================
// Ontology change classification (data-validated tightening)
// ============================================================

export {
  classifyOntologyChanges,
  type OntologySnapshot,
} from "./ontology-change";

// ============================================================
// Validation Utilities
// ============================================================

export type { ValidationContext } from "../errors/validation";
export {
  createValidationError,
  validateEdgeProps,
  validateNodeProps,
  validateProps,
  wrapZodError,
} from "../errors/validation";

// ============================================================
// Types
// ============================================================

export type { GraphIdentityConfig } from "../core/define-graph";
export type {
  JsonSchema,
  SchemaHash,
  SchemaIdentity,
  SerializedClosures,
  SerializedEdgeDef,
  SerializedMetaEdge,
  SerializedNodeDef,
  SerializedOntology,
  SerializedOntologyRelation,
  SerializedSchema,
  SerializedUniqueConstraint,
} from "./types";

// Verify-only store factories: open a store and refuse when the committed
// schema differs, for deployments whose migrations run elsewhere
export {
  createVerifiedAdapterStore,
  createVerifiedStore,
} from "../store/store";
export type { ReconciledSchema } from "../store/store-types";

/**
 * Types the public declarations name without being everyday API: exported so
 * a consumer's declaration emit can spell an inferred type through a public
 * specifier. Entrypoints whose declarations name them load this entrypoint's
 * declarations (contract 3 in `tests/public-type-reachability.test.ts`).
 */
export type { EvolutionPlanBase } from "./evolution-plan";
export type { EnsureSchemaPreloadedOptions } from "./manager";
export type {
  FieldPredicateBuilder,
  PredicateBuilder,
  SerializedPredicate,
} from "./serializer";
