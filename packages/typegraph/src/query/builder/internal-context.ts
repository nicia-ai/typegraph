/**
 * Module-private builder context used by StoreView and recorded-time reads.
 *
 * These values are real query-builder mechanics, but not public builder API:
 * callers should pin coordinates through Store/StoreView and bind recorded
 * reads through Store options. A WeakMap keeps the public QueryBuilderConfig
 * free of internal-only fields while preserving clone-by-config behavior.
 */
import { type RuntimeKindTokenResolver } from "../../core/runtime-kind";
import { type ReadCoordinate } from "../../core/temporal";
import { type RecordedReadBinding } from "../compiler/schema";
import { type JsonPointer } from "../json-pointer";
import { type QueryBuilderConfig } from "./types";

export type QueryBuilderInternalContext = Readonly<{
  recordedReadBinding?: RecordedReadBinding | undefined;
  sealedCoordinate?: ReadCoordinate | undefined;
  runtimeKindTokenResolver?: RuntimeKindTokenResolver | undefined;
  /** Expected active schema version applied automatically by a checked scope. */
  expectedSchemaVersion?: Readonly<{ value: number | undefined }>;
  /** `CompileQueryOptions.indexedDatePointers` of the Store's graph. */
  indexedDatePointers?: ReadonlySet<JsonPointer> | undefined;
  /** `CompileQueryOptions.spellScannedKind` for the Store's graph. */
  spellScannedKind?: true | undefined;
}>;

const contexts = new WeakMap<QueryBuilderConfig, QueryBuilderInternalContext>();

export function registerQueryBuilderInternalContext(
  config: QueryBuilderConfig,
  context: QueryBuilderInternalContext,
): void {
  if (
    context.recordedReadBinding === undefined &&
    context.sealedCoordinate === undefined &&
    context.runtimeKindTokenResolver === undefined &&
    context.expectedSchemaVersion === undefined &&
    context.indexedDatePointers === undefined &&
    context.spellScannedKind === undefined
  ) {
    return;
  }
  contexts.set(config, context);
}

export function getQueryBuilderInternalContext(
  config: QueryBuilderConfig,
): QueryBuilderInternalContext {
  return contexts.get(config) ?? {};
}
