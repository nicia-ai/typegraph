import { type GraphDef } from "../core/define-graph";
import { type AnyEdgeType, type AnyNodeType } from "../core/types";
import { type IdentityFacade } from "../identity/types";
import type {
  EdgeCollection,
  NodeCollection,
  StoreViewEdgeCollection,
  StoreViewNodeCollection,
} from "./types";

/**
 * StoreView collection surface buckets.
 *
 * The live NodeCollection / EdgeCollection partition into buckets a StoreView
 * treats differently:
 *
 * - temporal reads honor the pinned coordinate;
 * - current reads have no temporal axis and are refused on temporal pins;
 * - writes are never available on a read-only view; and
 * - batch reads require store.batch() and are absent from a view.
 *
 * These arrays are the single runtime source of truth for the proxy routing and
 * the type-level source for the derived StoreView collection types. The
 * StoreView surface-classification test asserts they exactly partition the live
 * collection methods so new collection methods cannot be silently omitted.
 */

/** Temporal-aware node read method names. */
export const NODE_TEMPORAL_READ_NAMES = [
  "getById",
  "getByIds",
  "find",
  "count",
] as const satisfies readonly (keyof NodeCollection<AnyNodeType, string>)[];

/** Current-state-only node reads (constraint / index lookups, delete plans). */
export const CURRENT_ONLY_READ_NAMES = [
  "findByConstraint",
  "bulkFindByConstraint",
  "bulkFindByIndex",
  "planDelete",
] as const satisfies readonly (keyof NodeCollection<AnyNodeType, string>)[];

/** Node write method names: never available on a read-only StoreView. */
export const NODE_WRITE_NAMES = [
  "create",
  "createFromRecord",
  "update",
  "reparent",
  "bulkReparent",
  "compareAndSet",
  "updateWhere",
  "delete",
  "hardDelete",
  "upsertById",
  "upsertByIdFromRecord",
  "bulkCreate",
  "bulkReplaceById",
  "bulkUpsertById",
  "bulkInsert",
  "bulkDelete",
  "bulkHardDelete",
  "getOrCreateByConstraint",
  "bulkGetOrCreateByConstraint",
] as const satisfies readonly (keyof NodeCollection<AnyNodeType, string>)[];

/** Temporal-aware edge read method names. */
export const EDGE_TEMPORAL_READ_NAMES = [
  "getById",
  "getByIds",
  "find",
  "count",
  "findFrom",
  "findTo",
  "bulkFindFrom",
  "bulkFindTo",
  "findByEndpoints",
] as const satisfies readonly (keyof EdgeCollection<
  AnyEdgeType,
  AnyNodeType,
  AnyNodeType
>)[];

/** Deferred edge batch-read method names. */
export const EDGE_BATCH_READ_NAMES = [
  "batchFindFrom",
  "batchFindTo",
  "batchFindByEndpoints",
] as const satisfies readonly (keyof EdgeCollection<
  AnyEdgeType,
  AnyNodeType,
  AnyNodeType
>)[];

/** Edge write method names: never available on a read-only StoreView. */
export const EDGE_WRITE_NAMES = [
  "create",
  "update",
  "delete",
  "hardDelete",
  "bulkCreate",
  "bulkUpsertById",
  "bulkInsert",
  "bulkDelete",
  "bulkHardDelete",
  "getOrCreateByEndpoints",
  "bulkGetOrCreateByEndpoints",
] as const satisfies readonly (keyof EdgeCollection<
  AnyEdgeType,
  AnyNodeType,
  AnyNodeType
>)[];

/** Identity facade read method names: available on a read-only StoreView. */
export const IDENTITY_READ_NAMES = [
  "classes",
  "representativeOf",
  "membersOf",
  "nodesOf",
  "areSame",
  "areDifferent",
  "assertionsOf",
  "explainSame",
] as const satisfies readonly (keyof IdentityFacade<GraphDef>)[];

/**
 * Identity facade methods that answer across every recorded coordinate
 * (transition history), never available on a coordinate-pinned StoreView —
 * and not receipt-tracked writes either, so they are neither a "read" (the
 * `IdentityReadFacade` split) nor a "write" (the receipt counters) in the
 * senses those two buckets mean.
 */
export const IDENTITY_HISTORY_NAMES = [
  "transitionsOf",
  "replay",
] as const satisfies readonly (keyof IdentityFacade<GraphDef>)[];

/** Identity facade write method names: never available on a read-only view. */
export const IDENTITY_WRITE_NAMES = [
  "assertSame",
  "assertDifferent",
  "bulkAssertSame",
  "bulkAssertDifferent",
  "retractAssertion",
  "retractSameAssertion",
  "retractDifferentAssertion",
  "bulkRetractAssertions",
] as const satisfies readonly (keyof IdentityFacade<GraphDef>)[];

/** Recorded-time collection point reads that reconstruct safely by id. */
export const RECORDED_POINT_READ_NAMES = [
  "getById",
  "getByIds",
] as const satisfies readonly (keyof StoreViewNodeCollection<AnyNodeType> &
  keyof StoreViewEdgeCollection<AnyEdgeType, AnyNodeType, AnyNodeType>)[];
