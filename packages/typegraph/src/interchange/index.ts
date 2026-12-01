/**
 * Graph Interchange Module
 *
 * Provides import/export functionality for graph data in a standardized
 * JSON format. Use this module to:
 *
 * - Export graph data for backup or transfer
 * - Exchange data between TypeGraph instances and external systems
 * - Compare graph snapshots
 *
 * @example
 * ```typescript
 * import { importGraph, exportGraph, GraphDataSchema } from "@nicia-ai/typegraph/interchange";
 *
 * // Validate and import data exported from another store
 * const data = GraphDataSchema.parse(exportedJson);
 * const result = await importGraph(store, data, {
 *   onConflict: "update",
 *   onUnknownProperty: "strip",
 * });
 *
 * // Export for backup
 * const backup = await exportGraph(store, { includeMeta: true });
 * ```
 */

export type {
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionRepairEntry,
  ContributionRepairResult,
} from "../backend/types";
export type { CompiledOneStatementRead } from "../query";
export type { BatchReadBuilder } from "../store";

// ============================================================
// Types & Schemas
// ============================================================

export {
  // Inferred types
  type ConflictStrategy,
  // Zod schemas (for validation, JSON Schema generation)
  ConflictStrategySchema,
  type ExportOptions,
  type ExportOptionsInput,
  ExportOptionsSchema,
  type ExportStreamOptions,
  type ExportStreamOptionsInput,
  ExportStreamOptionsSchema,
  FORMAT_VERSION,
  type GraphData,
  type GraphDataHeader,
  GraphDataHeaderSchema,
  GraphDataSchema,
  type GraphDataSource,
  GraphDataSourceSchema,
  type GraphInterchangeChunk,
  GraphInterchangeChunkSchema,
  type IdentityInterchangeMode,
  IdentityInterchangeModeSchema,
  type ImportError,
  ImportErrorSchema,
  type ImportOptions,
  ImportOptionsSchema,
  type ImportResult,
  ImportResultSchema,
  type InterchangeEdge,
  InterchangeEdgeSchema,
  type InterchangeIdentity,
  type InterchangeIdentityAssertion,
  InterchangeIdentityAssertionSchema,
  type InterchangeIdentityRetention,
  InterchangeIdentityRetentionSchema,
  InterchangeIdentitySchema,
  type InterchangeIdentityTransition,
  InterchangeIdentityTransitionSchema,
  type InterchangeNode,
  InterchangeNodeSchema,
  type UnknownPropertyStrategy,
  UnknownPropertyStrategySchema,
} from "./types";

// ============================================================
// Functions
// ============================================================

export {
  diffGraphs,
  type DiffGraphsOptions,
  type GraphDiff,
  GraphDiffSchema,
} from "./diff";
export { exportGraph, exportGraphStream } from "./export";
export { importGraph, importGraphStream, type ImportTarget } from "./import";
export type { IngestionImportTarget } from "./ingestion-import-target";
export {
  trustedImportGraph,
  trustedImportGraphStream,
  type TrustedImportResult,
} from "./trusted-import";
