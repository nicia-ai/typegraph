/**
 * Node Operations for Store
 *
 * Handles node CRUD operations: create, update, delete.
 *
 * ## A write asserts every component its verdict READ
 *
 * `performNodeUpdate` is a probe-and-write pair: it reads the row, decides from
 * what it finds, and then writes. Under PostgreSQL READ COMMITTED a concurrent
 * `hardDelete` + recreate re-resolves `(graph_id, kind, id)` between the two,
 * so anything the decision consumed and the statement does not restate is a
 * decision that can land on a row it was never computed for — and the write
 * reports success. Every value read off the probed row, and where it is
 * asserted:
 *
 *  - `kind` / `id` — the write key itself, restated in every UPDATE's `WHERE`.
 *  - `deleted_at` (which leg runs, and whether to sample a resurrection
 *    instant) — asserted as `deleted_at IS NULL` on the in-place leg and
 *    `IS NOT NULL` on the resurrecting one, so each leg can only hit a row in
 *    the state it was chosen for.
 *  - `valid_from` — asserted via `UpdateNodeParams.expectedValidFrom` WHEN the
 *    window verdict read it ({@link ValidityWindowVerdict}): the caller stated
 *    a `validFrom` to compare against the row's, or a lone `validTo` to invert
 *    against it. A plain `update({ props })` states no window, so the verdict
 *    is independent of the row's bound and the write carries no predicate for
 *    it — the same "only what it asserted" rule the edge identity components
 *    follow, and for the same reason: inventing a predicate for a component the
 *    caller made no claim about refuses writes that are legitimate. A
 *    resurrection is judged against the write instant rather than the row's
 *    bound, so it asserts none either; its own tombstone predicate fences it.
 *  - `props` — read twice, as the merge base for the caller's partial update
 *    and as the `oldProps` side of the uniqueness diff — and NOT assertable: a
 *    props blob is TEXT on SQLite and `jsonb` on PostgreSQL, and neither
 *    comparison is stable under key reordering. Bounded instead, two ways: the
 *    sidecar writes are gated on the primary UPDATE's rowcount (see
 *    `applyNodeUpdate`), and
 *    {@link performNodeUpdateWithResurrectionRecovery} re-reads and re-merges
 *    whenever a predicate catches a replaced row.
 *  - the uniques-table row behind `getOrCreateByConstraint` — read to resolve
 *    WHICH node the key names. Not assertable by the node UPDATE (it is a
 *    different table); bounded by the constraint write fence, which makes the
 *    probe and the write it authorizes commit under one per-graph mutual
 *    exclusion. Its `deleted_at`, however, is NOT the owner of "does this write
 *    resurrect" — both the single and bulk paths read that from the node row
 *    they are about to write, because one decision with two owners drifts.
 */
import { z } from "zod";

import {
  type AtomicNodeBatchEntry,
  type AtomicNodeClaimSupport,
  type AtomicNodeDeleteBatchExecutor,
  AtomicNodeDeleteRestrictedRefusalError,
  type AtomicNodeProjection,
  type AtomicNodeReplacementEntry,
  type AtomicNodeResolvedUpdateBatchExecutor,
  supportsAtomicNodeClaims,
} from "../../backend/capabilities/atomic-mutation-program";
import { isBundledRootAutocommitEligible } from "../../backend/capabilities/autocommit-single-statement";
import { bindExtraIfReachable } from "../../backend/capabilities/bind";
import {
  BATCH_POINT_READ,
  type STATEMENT_EXECUTION,
  UNIQUE_SIDECAR_BATCH,
} from "../../backend/capabilities/bundle-registry";
import {
  rephaseAtomicNodeClaimPlan,
  supportsNodeCreatePlan,
  supportsNodeInsertProjections,
} from "../../backend/capabilities/node-insert-projections";
import {
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
  missingRequiredExtras,
} from "../../backend/capabilities/resolve";
import { isSchemaFencedInsertEligible } from "../../backend/capabilities/schema-fenced-insert";
import {
  resolveWriteFencePlan,
  serializesWriters,
} from "../../backend/capabilities/write-fence";
import { deriveBackend } from "../../backend/derive-backend";
import { resolvedNodeUpdateBatchFitsBindBudget } from "../../backend/resolved-node-update-batch";
import { isSavepointlessSession } from "../../backend/session-savepoint";
import { isBundledInsertNodeIfAbsentMember } from "../../backend/transaction-gate";
import {
  type EdgeRow as BackendEdgeRow,
  type GraphBackend,
  type InsertNodeParams,
  isLiveNodeRow,
  isLiveNodeRowPresent,
  isTombstonedNodeRow,
  type LiveNodeRow,
  type NodeInsertProjection,
  type NodePropertyExpectation,
  type NodeRow as BackendNodeRow,
  rowPropsToObject,
  type TombstonedNodeRow,
  type UniqueHolder,
  type UniqueRow,
} from "../../backend/types";
import {
  checkDisjointness,
  uniqueConstraintKey,
  uniqueConstraintKeyMoves,
} from "../../constraints";
import { type GraphDef } from "../../core/define-graph";
import { assertJsonValue } from "../../core/json-value";
import { type KindSchema, objectSchemaShape } from "../../core/kind-schema";
import {
  type AnyNodeType,
  type JsonScalar,
  type JsonValue,
  type KindEntity,
  type UniqueConstraint,
} from "../../core/types";
import {
  CompilerInvariantError,
  CompositionConfigurationError,
  ConfigurationError,
  DatabaseOperationError,
  KindNotFoundError,
  NodeConstraintNotFoundError,
  NodeIndexNotFoundError,
  NodeNotFoundError,
  RestrictedDeleteError,
  UniquenessError,
  UnsupportedBackendCapabilityError,
  ValidationError,
} from "../../errors";
import {
  parseNodeProps,
  parseStoredNodeProps,
  throwUnstorableDate,
  unrecognizedOptionKeyIssues,
  unstorableDateIssue,
  unstorableDateIssueOf,
  validateStoredNodeProps,
} from "../../errors/validation";
import { type IdentityFoldPlan } from "../../identity/service";
import { type IdentityTarget } from "../../identity/sql-target";
import {
  compileIndexWhere,
  compileNodeIndexFieldKeys,
  type IndexCompilationContext,
  indexNeedsOwnKind,
  pairIndexFieldValueTypes,
} from "../../indexes/compiler";
import { type ExplainWriteFailure } from "../../indexes/row-too-large";
import { type NodeIndexDeclaration } from "../../indexes/types";
import { type ValueType } from "../../query/ast";
import { compileScannedKindFilter } from "../../query/compiler/predicate-utils";
import {
  createSqlSchema,
  DEFAULT_SQL_SCHEMA,
  type SqlSchema,
} from "../../query/compiler/schema";
import { getDialect } from "../../query/dialect";
import { type DialectAdapter } from "../../query/dialect/types";
import { type JsonPointer, resolveJsonPointer } from "../../query/json-pointer";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import type { CompiledSelectSql } from "../../query/sql-intent";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import { compositionViaKind } from "../../registry/composition-relation";
import { type KindRegistry } from "../../registry/kind-registry";
import { canonicalEqual } from "../../schema/canonical";
import { chunk } from "../../utils/array";
import { compareCodePoints, compareStrings } from "../../utils/compare";
import {
  assertOrderedValidityWindow,
  assertWritableValidityWindow,
  dateInstantText,
  isCanonicalDateOperand,
  nowIso,
  preservesImmutableLowerBound,
  resolveStampedValidityLowerBound,
  validateOptionalCanonicalIsoDate,
  validateStatedValidityLowerBound,
} from "../../utils/date";
import { generateId } from "../../utils/id";
import { getOrCreateLru } from "../../utils/lru";
import { createDataKeyedBag, hasOwnKey } from "../../utils/object";
import { requireDefined } from "../../utils/presence";
import { settleAll } from "../../utils/settle-all";
import { encodeTupleKey, nodeRefKey } from "../../utils/tuple-key";
import { acyclicRelationCountsRow } from "../acyclicity";
import { type ClaimOwner, uniquenessProbeKinds } from "../claims/axis";
import { type CompositionWindowTransition } from "../claims/composition-windows";
import {
  assertNodeClaimTransitionsAvailable,
  checkUniquenessConstraints,
  createUniquenessContext,
  groupNodeUniquenessProbes,
  isUniquenessClaimEntry,
  keepsEveryNodeClaim,
  nodeClaimEntries,
  type NodeClaimItem,
  nodeClaimKeySchema,
  nodeClaimMove,
  type NodeClaimReservation,
  type NodeClaimTransition,
  nodeClaimTransition,
  type NodeCreateClaimPlan,
  nodeCreateClaimReservations,
  planNodeCreateClaims,
  probeUniqueKey,
  refuseNodeCreateClaimError,
  reservationsNotOwed,
} from "../claims/node-claims";
import {
  liveNodeClaimMoves,
  resolvedNodeBatchCanMoveClaims,
} from "../claims/resolved-node-claims";
import { type UpsertDirtyCheck } from "../collections/coalesce";
import {
  type NodeCreateBatchOptions,
  type NodeSetUpdateRequest,
  type NodeUpsertUpdateBatchEntry,
  type UpsertUpdateNodeInput,
} from "../collections/node-collection";
import {
  checkDisjointnessConstraint,
  type ConstraintContext,
  type ConstraintFenceReason,
  edgeWriteNeedsConstraintFence,
  nodeDeleteNeedsConstraintFence,
  nodeRestoreNeedsConstraintFence,
  nodeWriteNeedsConstraintFence,
} from "../constraints";
import { resolveNodeEmbeddingProjectionTransitions } from "../embedding-sync";
import { resolveNodeFulltextProjection } from "../fulltext-sync";
import { getNodeRowsByIds } from "../node-fetch";
import {
  mayContinue,
  type OperationEntry,
  operationEntryBackend,
  operationMayReachUntrustedMember,
  runOperationUnit,
  type StatementBackend,
} from "../operation-scope";
import {
  collectRecordedIdentityTransitionNotes,
  runRecordedTransactionSavepoint,
} from "../recorded-capture";
import type { RecordedAutocommit } from "../recorded-capture/autocommit";
import {
  type GraphWriteLock,
  uncapturedGraphWriteLock,
} from "../recorded-capture/clock";
import {
  appliedResolvedMutationSet,
  type ResolvedMutationSetAttempt,
  ResolvedMutationSetMoved,
  unsupportedResolvedMutationSet,
} from "../resolved-mutation-set";
import { type NodeRow, rowToEdge, rowToNode } from "../row-mappers";
import { encodeStoredDatesFor } from "../stored-date-revival";
import {
  type BulkOperationHookContext,
  compareAndSetAbsent,
  type CompositionAttachment,
  type CompositionCascadedPart,
  type CompositionNodeRef,
  type CreateNodeInput,
  type Edge,
  type GetOrCreateAction,
  type IfExistsMode,
  type Node,
  type NodeBulkFindByIndexOptions,
  type NodeBulkGetOrCreateByConstraintItem,
  type NodeBulkGetOrCreateByConstraintOptions,
  type NodeDeletePlan,
  type NodeGetOrCreateByConstraintOptions,
  type NodeReparentOptions,
  type NodeReparentResult,
  type OperationHookContext,
  type OperationOutcomeFacts,
  type UpdateNodeInput,
} from "../types";
import { patchFromCreateInput, resolveUpdateImage } from "../update-image";
import {
  assertClearValidToSupported,
  assertValidityEndMutation,
  validityEndAfterMutation,
} from "../validity-end";
import {
  createAlreadyExistsError,
  withAlreadyExistsTranslation,
} from "./already-exists";
import {
  assertAtomicDeleteSchemaFenceMatched,
  type AtomicNodeDeleteBatchEligibilityInput,
  nodeProjectionFamilies,
  recordedAutocommitForNodeDelete,
  reportAtomicProgramFailure,
  resolveAtomicNodeBatchExecutor,
  resolveAtomicNodeDeleteBatchExecutor,
  resolveAtomicNodeReplacementBatchProgram,
  resolveAtomicNodeResolvedMutationSetExecutor,
  resolveAtomicNodeResolvedUpdateBatchExecutor,
} from "./atomic-mutation-program";
import {
  AutocommitWriteRequiresTransaction,
  canFuseSchemaFenceInFirstWrite,
  isAutocommitSingleStatementWrite,
  type NodeAutocommitSingleStatementCandidate,
  recordedAutocommitForNodeBatchCreate,
  recordedAutocommitForNodeCreate,
  recordedAutocommitForNodeUpdate,
} from "./autocommit-single-statement";
import {
  cascadedPartReferences,
  type CascadeMemberRowReader,
  type CompositionCascadePlan,
  fenceCompositionCascadeSnapshot,
  planCompositionCascade,
  readCascadeMemberRows,
  requireCompositionPairVia,
  wholeCascadesToParts,
} from "./composition-cascade";
import {
  assertCompositionExistencePreserved,
  assertCompositionWholeEndpointLive,
  assertRestoredRequiredPartsAttached,
  assertSatisfiedMoveInstantHonored,
  buildCompositionCreateEdgeInput,
  type CompositionAttachmentRequest,
  type CompositionCreateWork,
  type CompositionIncumbentDisposition,
  type CompositionMoveInstant,
  decideCompositionAttachmentUnderFence,
  type FencedCompositionAttachment,
  findLiveCompositionAttachment,
  incumbentSatisfiesRequestedAttachment,
  readCompositionAttachment,
  readNodeRowsByRef,
  readReparentOptions,
  resolveCompositionAttachmentRequest,
  resolveCompositionCreate,
  resolveCompositionMoveInstant,
  type ResolvedCompositionMoveInstant,
} from "./composition-create";
import {
  createEdgeBatchValidationBackend,
  createRetiringEdgeValidationBackend,
  type RetiringEdge,
} from "./edge-batch-validation";
import {
  assertCompositionEdgeWindowEndable,
  assertPreparedEdgeCreateRelations,
  type EdgeCreatePrepared,
  edgeInsertWork,
  endCompositionEdgeWindow,
  validateAndPrepareEdgeCreate,
} from "./edge-operations";
import { assertNodeDeletePlanExpected } from "./node-delete-expectation";
import {
  groupNodeRowsByKind,
  holdNodeRowsByKind,
  lockNodeRow,
  lockNodeRows,
  lockNodeRowsById,
  writersWaitForEachOther,
} from "./node-row-locks";
import {
  assertNodeUpdatePreconditionSupported,
  nodeRowPrecondition,
  type NodeUpdateClaimReads,
  nodeUpdateClaimReads,
} from "./node-row-precondition";
import {
  assertNodeSetUpdateSidecars,
  compareAndSetParams,
  decideNodeDeleteBehavior,
  judgeNodeDeleteBehavior,
  type NodeCompareAndSetWork,
  type NodeDeleteMode,
  type NodeDeletePolicy,
  type NodeDeleteRequest,
  nodeDeleteRequiresPortablePath,
  type NodeInsertSyncItem,
  type NodeSetUpdateResult,
  type NodeSetUpdateWork,
  readEdgesConnectedToNodes,
  refuseNodeSetUpdateTarget,
  refuseNodeSetUpdateUnit,
  resolveNodeInsertProjections,
  validateReturnedSetRows,
} from "./node-write-pipeline";
import {
  atomicResolvedUpdateAttemptBudget,
  executeWriteProgram,
  type HookedWritePlanContext,
  requireTransactionForContendedUpdate,
  runAtomicProgramWithHooks,
  runHookedWritePlan,
  runWritePlan,
  runWritePlanPreferringProgram,
  writeResultAlwaysChanges,
  type WriteRowWork,
} from "./write-executor";
import { type NodeUpdateFences } from "./write-fences";
import {
  mixedBatchWritePlan,
  mixedWritePlan,
  nodeBatchWritePlan,
  nodeWritePlan,
} from "./write-plan";
import {
  type NodeCreateWork,
  type NodeWriteSession,
  unfencedTarget,
  type WriteAttempt,
  type WriteSession,
  type WriteTarget,
} from "./write-session";
import {
  diagnoseFusedSchemaFenceNoRow,
  hasLeasedSchemaFence,
  lockSchemaVersionForStoreWrite,
  memoizeLeasedSchemaFence,
  refuseReadOnlyTransactionWrite,
  resolveWriteTransactionMode,
  resolveWriteUnitRefusal,
  runBulkHardDeleteWrites,
  runFrameWriteCall,
  runOwnedMutationSetTransaction,
} from "./write-transaction";

// ============================================================
// Types
// ============================================================

export type NodeOperationContext<G extends GraphDef> = Readonly<{
  graph: G;
  graphId: string;
  /**
   * The context belongs to `store.transaction(fn, { accessMode: "read_only" })`.
   * Operations that would take a write lock there refuse up front instead
   * (`refuseReadOnlyTransactionWrite`).
   */
  isReadOnlyTransaction: (() => boolean) | undefined;
  schemaVersion: number | undefined;
  historyEnabled: boolean;
  revisionTrackingEnabled: boolean;
  coalesceUnchangedUpsertsEnabled: boolean;
  revisionSchema: SqlSchema;
  registry: KindRegistry;
  /**
   * The `claims` bundle's memoized, at-most-once verdict thunk — threaded
   * through to `createNodeWriteContext` by
   * `runWritePlan`'s session mint, and called at the write-session sites that
   * issue or release a claim.
   */
  claimsVerdict: ClaimsVerdictThunk;
  /** Threaded from `store.ts`'s `#batchPointRead` — never re-resolved here. */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  /** Threaded from `store.ts`'s `#uniqueSidecarBatch` — never re-resolved here. */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  /** Threaded from `store.ts`; exact transaction targets bind separately. */
  statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
  /** `explainIndexRowTooLarge` bound to the store's indexes. */
  explainWriteFailure: ExplainWriteFailure;
  createOperationContext: (
    operation: "create" | "update" | "delete",
    entity: KindEntity,
    kind: string,
    id: string,
  ) => OperationHookContext;
  withOperationHooks: <T>(
    ctx: OperationHookContext,
    fn: () => Promise<T>,
    didWrite?: (result: T) => boolean,
    operationFacts?: (result: T) => OperationOutcomeFacts | undefined,
  ) => Promise<T>;
  /**
   * Reports the composition parts one node delete's cascade removed to every
   * receipt that covers this operation (`TransactionReceipt.cascadedParts`):
   * the enclosing transaction's, plus each `tx.measure(...)` scope the write
   * was actually issued through. Present only inside a receipt-tracked
   * transaction — a top-level delete has no receipt to record into, which is
   * why its absence is the off switch rather than a wiring bug.
   *
   * Which receipts those are is decided where the collections are built
   * (`store.ts`), not here: a scoped context's collections are bound to an
   * operation context carrying the scope's recorder alongside the outer ones,
   * so attribution is structural, exactly as the write COUNTERS' is. The SAME
   * refs the delete's `onOperationEnd` context carries, from the same cascade
   * plan, so the hook and every receipt agree.
   */
  recordCascadedParts?: (parts: readonly CompositionCascadedPart[]) => void;
  createBulkOperationContext: (
    operation: "compareAndSet" | "updateWhere",
    kind: string,
  ) => BulkOperationHookContext;
  withBulkOperationHooks: <T extends Readonly<{ affectedCount: number }>>(
    ctx: BulkOperationHookContext,
    fn: () => Promise<T>,
  ) => Promise<T>;
  /**
   * The identity hooks a node write participates in, on {@link IdentityTarget}
   * — the projection identity STATEMENTS run against — so a fold or a detach
   * can be issued from inside a write frame, whose handle is the read-only
   * {@link WriteTarget}. Identity assertions are not node rows: they never
   * travel through the session, and this is their seam.
   */
  identity?: Readonly<{
    lock: (target: IdentityTarget) => Promise<void>;
    /**
     * The read half of folding created or restored rows into identity:
     * refuses, writing nothing, what folding `references` would refuse, so a
     * frame that creates or restores rows reaches that verdict before its
     * first statement. Returns the fold it decided, for {@link applyFold}.
     */
    assertFoldable: (
      frame: OperationEntry,
      target: IdentityTarget,
      references: readonly Readonly<{ kind: string; id: string }>[],
    ) => Promise<IdentityFoldPlan>;
    /**
     * The write half: folds what `assertFoldable` decided earlier in the
     * same frame, once its rows are written, without reading the verdict
     * again.
     */
    applyFold: (
      frame: OperationEntry,
      target: IdentityTarget,
      plan: IdentityFoldPlan,
      cause: "fold" | "restore",
    ) => Promise<void>;
    detachDeleted: (
      frame: OperationEntry,
      target: IdentityTarget,
      ref: Readonly<{ kind: string; id: string }>,
      mode: "soft" | "hard",
      assertionEnds: ReadonlyMap<string, string> | undefined,
    ) => Promise<void>;
    /**
     * The ids, among `ids` of `kind`, whose hard delete owes
     * {@link detachDeleted} any work: an assertion names them or the closure
     * holds them. Read set-wise; the node batch hard delete sends exactly these
     * through the single-node path and skips the detach for the rest.
     */
    participants: (
      target: IdentityTarget,
      kind: string,
      ids: readonly string[],
    ) => Promise<ReadonlySet<string>>;
    /**
     * Moves `ref`'s identity view along with its own window end: refuses a
     * `validTo` that would strand identity assertion history and notes the
     * membership boundary the move creates. `undefined` is a CLEARED end
     * (`clearValidTo`), which strands nothing but still moves the boundary.
     */
    requireValidityEndCompatible: (
      frame: OperationEntry,
      target: IdentityTarget,
      ref: Readonly<{ kind: string; id: string }>,
      validTo: string | undefined,
    ) => Promise<void>;
  }>;
}>;

type NodeCreatePrepared = Readonly<{
  kind: string;
  id: string;
  nodeKind: AnyNodeType;
  validatedProps: Record<string, unknown>;
  uniqueConstraints: readonly UniqueConstraint[];
  claimPlan: NodeCreateClaimPlan;
  insertParams: InsertNodeParams;
  /**
   * `true` when the caller supplied `input.id`. A generated id cannot
   * already exist under another kind, so identity folding can skip its
   * cross-kind probe entirely for those rows.
   */
  idProvided: boolean;
  /**
   * The soft-deleted row occupying this id, or `undefined` when the id is
   * free. Named for what it can hold rather than what it was read as: the
   * duplicate-existence probe in {@link finishNodeCreatePreparation} throws
   * on a LIVE row, so what survives is always a tombstone awaiting
   * resurrection. Carrying it here is what lets the create path route
   * insert-vs-resurrect without re-reading the same (graph, kind, id).
   */
  tombstone: BackendNodeRow | undefined;
  /**
   * This caller-supplied id has no pre/post claims, so a first-party backend
   * can learn whether the primary-key slot is free from the INSERT itself.
   */
  insertIfAbsent: boolean;
}>;

type CachedNodeRow = Awaited<ReturnType<GraphBackend["getNode"]>>;
type CachedUniqueRow = Awaited<ReturnType<GraphBackend["checkUnique"]>>;

// ============================================================
// Helper Functions
// ============================================================

// Own-key membership, matching `store.getNodePropsSchema` and the collections
// proxy: kind names are arbitrary identifiers, so a `toString`-named kind that
// is NOT registered would otherwise read the inherited function as its
// registration and fail with a `TypeError` off `registration.type` instead of
// the `KindNotFoundError` this guard exists to raise.
function getNodeRegistration<G extends GraphDef>(graph: G, kind: string) {
  if (!hasOwnKey(graph.nodes, kind)) throw new KindNotFoundError(kind, "node");
  const registration = graph.nodes[kind];
  if (registration === undefined) throw new KindNotFoundError(kind, "node");
  return registration;
}

/**
 * WHICH constraint makes this node write one whose probe no database key
 * repeats at write time, so it must take the per-graph write fence — or be
 * refused where no fence exists. The classification itself lives with the
 * constraints ({@link file://../constraints.ts nodeWriteNeedsConstraintFence});
 * this is only the graph-def lookup that feeds it.
 *
 * A kind this graph does not define answers `undefined`: choosing the fence
 * must not become the thing that reports an unknown kind, which the write path
 * raises from inside its hooked transaction where `onError` observes it.
 */
function nodeFencesConstraintProbe<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "registry">,
  kind: string,
  operation: "create" | "update",
): ConstraintFenceReason | undefined {
  if (!hasOwnKey(ctx.graph.nodes, kind)) return undefined;
  return nodeWriteNeedsConstraintFence(
    ctx.registry,
    kind,
    getNodeRegistration(ctx.graph, kind).unique ?? [],
    operation,
  );
}

/**
 * Whether an update of any of `kinds` decides uniqueness claims
 * ({@link NodeUpdateClaimReads}), for the update entry points' refusal
 * ({@link assertNodeUpdatePreconditionSupported}): the first such kind, or
 * `undefined`. A kind this graph does not define answers `undefined`, as
 * {@link nodeFencesConstraintProbe} does, so the refusal never becomes the
 * thing that reports an unknown kind.
 */
function nodeKindsClaimReads<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "graphId" | "registry">,
  kinds: Iterable<string>,
): NodeUpdateClaimReads | undefined {
  for (const kind of kinds) {
    if (!hasOwnKey(ctx.graph.nodes, kind)) continue;
    const reads = nodeUpdateClaimReads(
      ctx.graphId,
      ctx.registry,
      kind,
      getNodeRegistration(ctx.graph, kind).unique ?? [],
    );
    if (reads !== undefined) return reads;
  }
  return undefined;
}

/**
 * The collection's partition-time refusal for an update of `kind` through
 * `backend`: {@link assertNodeUpdatePreconditionSupported} with the kind's
 * claim dependence, so a collection names no claim classification itself.
 */
export function assertNodeKindUpdateSupported<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "graphId" | "registry">,
  kind: string,
  backend: StatementBackend,
): void {
  assertNodeUpdatePreconditionSupported(
    backend,
    nodeKindsClaimReads(ctx, [kind]),
  );
}

/**
 * The per-item constraint probes a batch write plan folds.
 *
 * "A batch fences when ANY item does" is `foldBatchConstraintProbe`'s rule
 * (`write-plan.ts`), which `mixedBatchWritePlan` applies to this function's
 * output — this only supplies the per-item classifications, so the fold
 * itself has one spelling rather than one here and one in the plan builder.
 */
function nodeBatchConstraintProbes<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "registry">,
  inputs: readonly Readonly<{ kind: string }>[],
  operation: "create" | "update",
): readonly (ConstraintFenceReason | undefined)[] {
  return inputs.map((input) =>
    nodeFencesConstraintProbe(ctx, input.kind, operation),
  );
}

/**
 * The constraint probes a set of node updates owes: for an entry that clears
 * a tombstone, the restore probe
 * ({@link file://../constraints.ts nodeRestoreNeedsConstraintFence}), then
 * each entry's own update probe — so every restore entry, single or batched,
 * fences its required-part verdict through one fold. The restore probe comes
 * first so a plan that owes it names it, and takes the fence in the deciding
 * form up front; the verdict's own gate
 * (`fenceCompositionExistenceDecision`) holds whichever reason is named.
 */
function nodeUpdateConstraintProbes<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "registry">,
  entries: readonly Readonly<{
    input: Readonly<{ kind: string }>;
    clearDeleted: boolean;
  }>[],
): readonly (ConstraintFenceReason | undefined)[] {
  return [
    ...entries.map((entry) =>
      entry.clearDeleted ?
        nodeRestoreNeedsConstraintFence(ctx.registry, entry.input.kind)
      : undefined,
    ),
    ...entries.map((entry) =>
      nodeFencesConstraintProbe(ctx, entry.input.kind, "update"),
    ),
  ];
}

/**
 * WHICH constraint makes a node DELETE a constrained write — the graph-def
 * lookup only. The classification itself lives with the constraints
 * ({@link file://../constraints.ts nodeDeleteNeedsConstraintFence}); this
 * mirrors {@link nodeFencesConstraintProbe}'s split from
 * `nodeWriteNeedsConstraintFence` above, so a new constraint kind teaches
 * one function, not every write path that calls it.
 *
 * A kind this graph does not define answers `undefined`: choosing the fence
 * must not become the thing that reports an unknown kind.
 */
function nodeDeleteConstraintProbe<G extends GraphDef>(
  ctx: Pick<NodeOperationContext<G>, "graph" | "registry">,
  kind: string,
): ConstraintFenceReason | undefined {
  if (!hasOwnKey(ctx.graph.nodes, kind)) return undefined;
  return nodeDeleteNeedsConstraintFence(ctx.registry, kind);
}

/**
 * Folds a composition cascade's consumed edge ids into a delete policy, for
 * the ROOT node's own delete-behavior enforcement — the cascade already
 * excludes these from every MEMBER's own restrict count (via the policy
 * `cascadeMemberDeletePolicy` builds for them); this is what excludes them from
 * the root's, so a whole declared `onDelete: "restrict"` with only
 * composition edges to its (now-deleted) parts still deletes.
 */
function withCascadeConsumedEdges(
  policy: NodeDeletePolicy | undefined,
  consumedEdgeIds: ReadonlySet<string>,
): NodeDeletePolicy | undefined {
  if (consumedEdgeIds.size === 0) return policy;
  const merged = new Set(policy?.consumedEdgeIds);
  for (const edgeId of consumedEdgeIds) merged.add(edgeId);
  return {
    enforceDeleteBehavior: policy?.enforceDeleteBehavior ?? true,
    consumedEdgeIds: merged,
    ...(policy?.cascadeComposition === undefined ?
      {}
    : { cascadeComposition: policy.cascadeComposition }),
  };
}

/**
 * ONE node row's delete inside an already-open write frame: the registration
 * lookup, the soft path's live pre-image, the `retireNode`/`purgeNode` choice,
 * and the identity detach. Every in-frame node delete — both top-level
 * deletes, the batch, and each cascade member — runs through this, so what one
 * node's delete owes has a single owner.
 *
 * `existing` is the live row a top-level soft delete read before planning its
 * cascade. A cascade member supplies none: its row is read here, at the
 * moment of its own delete. Either way the row is evidence the node was live,
 * not the pre-image its uniqueness release is computed from — that is read
 * after the tombstone, by `applyNodeSoftDelete`. Returns whether a row was
 * written: `false` only on the soft path, for a row that is already gone —
 * which a caller supplying `existing` has already ruled out.
 */
async function deleteNodeRowInFrame<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  mode: NodeDeleteMode,
  kind: string,
  id: string,
  policy: NodeDeletePolicy | undefined,
  existing?: LiveNodeRow,
): Promise<boolean> {
  const registration = getNodeRegistration(ctx.graph, kind);
  if (mode === "soft") {
    const preflight = existing ?? (await target.getNode(ctx.graphId, kind, id));
    if (!isLiveNodeRowPresent(preflight)) return false;
    await session.retireNode(
      {
        existing: preflight,
        schema: registration.type.schema,
        uniqueConstraints: registration.unique ?? [],
        onDelete: registration.onDelete,
      },
      policy,
    );
  } else {
    await session.purgeNode(
      {
        kind,
        id,
        schema: registration.type.schema,
        onDelete: registration.onDelete,
      },
      policy,
    );
  }
  await ctx.identity?.detachDeleted(
    frame,
    target,
    { kind, id },
    mode,
    policy?.identityAssertionEnds,
  );
  return true;
}

/**
 * ONE tombstoned node row's revival inside an already-open write frame — the
 * inverse of {@link deleteNodeRowInFrame}'s soft path: the stored props come
 * back as they were (uniqueness claims re-taken, embeddings and fulltext
 * re-synced) and the node re-enters identity as a restore, its fold decided
 * before the row is revived.
 */
async function reviveNodeRowInFrame<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  existing: TombstonedNodeRow,
): Promise<void> {
  const registration = getNodeRegistration(ctx.graph, existing.kind);
  const foldRevived = await prepareNodeFold(ctx, frame, target, [
    { kind: existing.kind, id: existing.id },
  ]);
  await session.reviveNode({
    existing,
    schema: registration.type.schema,
    uniqueConstraints: registration.unique ?? [],
  });
  await foldRevived("restore");
}

/**
 * The edges and nodes the deletes a frame has ALREADY planned will have
 * removed by the time a later delete of the same frame runs. Threaded through
 * {@link planCascadingNodeDelete} so each delete is judged against the graph
 * its own turn will find, not the one the frame started from.
 */
type PlannedDeleteEffects = Readonly<{
  removedEdgeIds: Set<string>;
  deletedNodeKeys: Set<string>;
}>;

function noPlannedDeleteEffects(): PlannedDeleteEffects {
  return { removedEdgeIds: new Set(), deletedNodeKeys: new Set() };
}

/**
 * The READ half of one whole delete: plans the parts closure under `lock`
 * (`planCompositionCascade`) and reaches every delete-behavior refusal the
 * cascade and the root's own delete can raise — before the frame's first
 * statement.
 *
 * The cascade deletes members leaf-first and each member's `onDelete:
 * "restrict"` verdict used to be reached only as that member was deleted, so
 * a refusal arrived after the parts beneath it were already gone; a caller
 * catching it inside an enclosing `store.transaction(...)` (no nested frame
 * to roll back) kept a half-applied cascade. Every member, then the root, is
 * judged here in deletion order through the delete pipeline's own owner
 * ({@link judgeNodeDeleteBehavior}), with the edges each earlier delete
 * removes folded into the next one's policy — the verdict each delete reaches
 * in sequence, without the writes.
 *
 * `judgeRoot: false` is the delete whose root statement is the frame's first
 * write when it has no parts: that statement's own enforcement already
 * precedes everything, and judging it here would only repeat its read. A
 * cascade with a consumed edge to remove writes first, so its root is judged
 * here whatever the caller says ({@link cascadeWritesBeforeRoot}).
 *
 * `lockMembers` is every delete that goes on to write: it reads the members'
 * liveness through their delete locks ({@link lockCascadeMembers}), so a part
 * deleted concurrently drops out of the plan before the first member is
 * judged rather than staying in it. `planDelete`'s preview writes nothing and
 * takes none.
 *
 * An empty plan when `policy?.cascadeComposition` is `false` (merge apply's
 * request: its plan already carries the part deletions) or when the kind
 * declares no composition parts.
 */
async function planCascadingNodeDelete<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  root: Readonly<{ kind: string; id: string }>,
  target: WriteTarget,
  lock: GraphWriteLock,
  policy: NodeDeletePolicy | undefined,
  effects: PlannedDeleteEffects,
  options: Readonly<{ judgeRoot: boolean; lockMembers: boolean }>,
): Promise<CompositionCascadePlan> {
  const plan: CompositionCascadePlan = withoutPlannedDeleteEffects(
    policy?.cascadeComposition === false ?
      { members: [], consumedEdgeIds: new Set() }
    : await planCompositionCascade(
        { graphId: ctx.graphId, registry: ctx.registry, lock },
        root.kind,
        root.id,
        target,
        options.lockMembers ?
          lockCascadeMembers(ctx, target)
        : readCascadeMemberRows(ctx, target),
      ),
    effects,
  );

  const judge = async (
    node: Readonly<{ kind: string; id: string }>,
    nodePolicy: NodeDeletePolicy | undefined,
  ): Promise<void> => {
    const verdict = await judgeNodeDeleteBehavior(
      ctx,
      {
        kind: node.kind,
        id: node.id,
        onDelete: getNodeRegistration(ctx.graph, node.kind).onDelete,
      },
      target,
      withCascadeConsumedEdges(nodePolicy, effects.removedEdgeIds),
    );
    for (const edgeId of verdict.removedEdgeIds) {
      effects.removedEdgeIds.add(edgeId);
    }
    effects.deletedNodeKeys.add(nodeRefKey(node));
  };

  const memberPolicy = cascadeMemberDeletePolicy(plan);
  for (const member of plan.members) await judge(member, memberPolicy);
  if (options.judgeRoot || cascadeWritesBeforeRoot(plan)) {
    await judge(root, withCascadeConsumedEdges(policy, plan.consumedEdgeIds));
  }
  for (const edgeId of plan.consumedEdgeIds) effects.removedEdgeIds.add(edgeId);
  return plan;
}

/**
 * The cascade's member reader for a delete that writes: it reads every
 * discovered member's row through the delete lock a direct delete of that
 * member takes (`node-row-locks.ts`), before any member's connected edges are
 * read. Liveness is judged from the locked row, so a part deleted
 * concurrently is either committed before the read (and drops out of the
 * plan) or waits for this frame; and an edge write that holds a member as a
 * locked endpoint commits first, so the member's delete sees and removes its
 * edge instead of leaving it pointing at a deleted part.
 *
 * One statement per member kind, kinds in code-point order like every other
 * multi-kind lock read, and each kind's rows in id order inside `lockNodes`;
 * the per-graph write lock the cascade holds already orders it against every
 * other cascade. Where writers serialize there is nothing to wait for, so the
 * members are read without a lock clause.
 */
function lockCascadeMembers<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
): CascadeMemberRowReader {
  if (serializesWriters(resolveWriteFencePlan(target))) {
    return readCascadeMemberRows(ctx, target);
  }
  return async (members) => {
    const memberIdsByKind = new Map<string, string[]>();
    for (const member of members) {
      const ids = memberIdsByKind.get(member.kind) ?? [];
      ids.push(member.id);
      memberIdsByKind.set(member.kind, ids);
    }
    const lockOrder = [...memberIdsByKind].toSorted(([left], [right]) =>
      compareCodePoints(left, right),
    );
    const lockedRows = new Map<string, BackendNodeRow>();
    for (const [kind, ids] of lockOrder) {
      for (const row of await lockNodeRows(
        target,
        ctx.graphId,
        kind,
        ids,
        "delete",
      )) {
        lockedRows.set(nodeRefKey(row), row);
      }
    }
    return members.map((member) => lockedRows.get(nodeRefKey(member)));
  };
}

/**
 * Whether the cascade issues a statement ahead of the root's own delete: a
 * live member to delete, or a consumed edge to remove. A member the walk found
 * already dead still has its edge in `plan.consumedEdgeIds`, and that edge's
 * removal is a write like any other, so the root's refusal must precede it.
 */
function cascadeWritesBeforeRoot(plan: CompositionCascadePlan): boolean {
  return plan.members.length > 0 || plan.consumedEdgeIds.size > 0;
}

/**
 * `plan` with what the frame's EARLIER deletes already take out of it.
 *
 * Every plan of a batch is read before any delete is applied, so a plan reads
 * the graph as the frame started it: a whole named after one of its own
 * parts (reflexive composition, `bulkDelete([child, root])`) still finds that
 * part — and the part's descendants — live, though the earlier item's cascade
 * deletes them first. Applying that plan unfiltered would delete them a
 * second time through a pre-image that is no longer live and report them in
 * `cascadedParts` twice. A member an earlier item already deletes, and an
 * edge an earlier item already removes, belongs to that earlier item alone.
 */
function withoutPlannedDeleteEffects(
  plan: CompositionCascadePlan,
  effects: PlannedDeleteEffects,
): CompositionCascadePlan {
  return {
    members: plan.members.filter(
      (member) => !effects.deletedNodeKeys.has(nodeRefKey(member)),
    ),
    consumedEdgeIds: new Set(
      [...plan.consumedEdgeIds].filter(
        (edgeId) => !effects.removedEdgeIds.has(edgeId),
      ),
    ),
  };
}

/** The policy every member of one cascade is deleted (and judged) under. */
function cascadeMemberDeletePolicy(
  plan: CompositionCascadePlan,
): NodeDeletePolicy {
  return {
    enforceDeleteBehavior: true,
    consumedEdgeIds: plan.consumedEdgeIds,
    cascadeComposition: false,
  };
}

/**
 * The WRITE half of one whole delete's cascade, for a plan
 * {@link planCascadingNodeDelete} already judged: deletes each part
 * LEAF-FIRST through its own node-delete pipeline — `session.retireNode` /
 * `session.purgeNode`, exactly as a direct delete of that part would run, so
 * its own non-composition edges, uniqueness/claim release, embedding and
 * fulltext projections, and identity cascade all apply — then explicitly
 * deletes every composition edge the cascade consumed, since each member's
 * own delete-behavior enforcement was told to skip them (they would
 * otherwise survive: a `consumedEdgeIds` edge is excluded from BOTH the
 * restrict count and the cascade/disconnect removal of the delete that
 * consumed it).
 *
 * The caller folds `plan.consumedEdgeIds` into the ROOT's own policy
 * ({@link withCascadeConsumedEdges}) for the root delete that follows.
 * Returns the members it deleted, in deletion order — what `cascadedParts`
 * reports.
 */
async function applyCompositionCascade<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  plan: CompositionCascadePlan,
  target: WriteTarget,
  mode: NodeDeleteMode,
  session: NodeWriteSession,
  frame: OperationEntry,
): Promise<readonly CompositionCascadedPart[]> {
  const memberPolicy = cascadeMemberDeletePolicy(plan);
  const deletedMembers: CompositionCascadePlan["members"][number][] = [];
  for (const member of plan.members) {
    // Each member's delete reads its own row now rather than writing against
    // one the plan read: a member gone by then is skipped, and not reported.
    // What the delete releases is decided later still, from the row as
    // tombstoned (`applyNodeSoftDelete`), because an ordinary update takes no
    // per-graph lock and can commit at any point before that.
    const deleted = await deleteNodeRowInFrame(
      ctx,
      session,
      frame,
      target,
      mode,
      member.kind,
      member.id,
      memberPolicy,
    );
    if (deleted) deletedMembers.push(member);
  }
  // Runs even when no member is live. A member the plan found already dead is
  // absent from `plan.members` while its edge is still in
  // `plan.consumedEdgeIds`, and the root's own delete is told to skip every
  // consumed edge, so nothing else would remove it.
  //
  // The explicit cleanup that guarantees no composition edge row survives
  // its endpoints, even when a member's own onDelete is `restrict`: every
  // consumed edge was deliberately excluded from each endpoint's own
  // cascade/disconnect removal above.
  //
  // Sorted for the same reason `cascadeDeletionOrder` sorts the members: the
  // set's iteration order is the order the walk happened to read the rows, and
  // two cascades whose closures overlap must take their EDGE row locks in one
  // agreed order too, not only their node row locks.
  await session.deleteCompositionEdges(
    [...plan.consumedEdgeIds].toSorted((left, right) =>
      compareStrings(left, right),
    ),
    mode,
  );
  return cascadedPartReferences({ ...plan, members: deletedMembers });
}

/**
 * The write half of one planned node delete: its composition cascade,
 * leaf-first, then the root's own row, told to skip every edge the cascade
 * consumed. Returns the parts the cascade deleted, in deletion order.
 *
 * The cascade (connected edges, uniques, embeddings, fulltext, node) is not
 * individually atomic, so every caller runs it inside one write frame. Under
 * recorded-time capture that also collapses it into a single recorded commit
 * instant instead of one instant per sub-write.
 */
async function deleteRootWithCascade<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  mode: NodeDeleteMode,
  root: Readonly<{ kind: string; id: string }>,
  policy: NodeDeletePolicy | undefined,
  cascadePlan: CompositionCascadePlan,
  preflight?: LiveNodeRow,
): Promise<readonly CompositionCascadedPart[]> {
  const cascadedParts = await applyCompositionCascade(
    ctx,
    cascadePlan,
    target,
    mode,
    session,
    frame,
  );
  await deleteNodeRowInFrame(
    ctx,
    session,
    frame,
    target,
    mode,
    root.kind,
    root.id,
    withCascadeConsumedEdges(policy, cascadePlan.consumedEdgeIds),
    preflight,
  );
  return cascadedParts;
}

/**
 * The executor context this module's writes run under: the operation context
 * plus HOW it acquires the identity lock.
 *
 * The plan says WHETHER identity participates; the context says how. A graph
 * with no identity configured supplies no acquirer, and its plans declare no
 * participation — the two are derived from the same `ctx.identity`, which is
 * what makes "declared participation with no acquirer" an unreachable wiring
 * bug rather than a silently skipped lock.
 */
function nodeWritePlanContext<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
): HookedWritePlanContext {
  const identity = ctx.identity;
  if (identity === undefined) return ctx;
  return { ...ctx, identityLock: identity.lock };
}

/**
 * The participation a write declares, or `undefined` on a graph with no
 * identity — the one place the `if (identity !== undefined)` that used to be
 * re-spelled at every node write site now lives.
 */
function nodeRequiresIdentityLock<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
): boolean {
  return ctx.identity !== undefined;
}

/**
 * A generated id cannot already belong to another node, so it cannot take
 * part in identity folding. Keep the identity advisory lock for caller-
 * supplied ids, whose cross-kind collision probe and fold do need it.
 */
function nodeCreateRequiresIdentityLock<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: Readonly<{ id?: string }>,
): boolean {
  return input.id !== undefined && nodeRequiresIdentityLock(ctx);
}

/**
 * A schema fence can move into the first INSERT only when it remains the first
 * lock-bearing operation. Claims, identity, recorded capture and revision
 * tracking all acquire a lock before row work, so they deliberately retain the
 * ordinary explicit fence.
 */
/** Whether any member of a node-create batch can participate in identity. */
function nodeBatchCreateRequiresIdentityLock<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly Readonly<{ id?: string }>[],
): boolean {
  return (
    nodeRequiresIdentityLock(ctx) &&
    inputs.some((input) => input.id !== undefined)
  );
}

function buildNodeCacheKey(graphId: string, kind: string, id: string): string {
  return encodeTupleKey([graphId, kind, id]);
}

function buildUniqueCacheKey(
  graphId: string,
  nodeKind: string,
  constraintName: string,
  key: string,
): string {
  return encodeTupleKey([graphId, nodeKind, constraintName, key]);
}

function buildInsertNodeParams(
  graphId: string,
  kind: string,
  id: string,
  props: Record<string, unknown>,
  validFrom: string | null | undefined,
  validTo: string | undefined,
): InsertNodeParams {
  const insertParams: {
    graphId: string;
    kind: string;
    id: string;
    props: Record<string, unknown>;
    validFrom?: string | null;
    validTo?: string;
  } = {
    graphId,
    kind,
    id,
    props,
  };
  if (validFrom !== undefined) insertParams.validFrom = validFrom;
  if (validTo !== undefined) insertParams.validTo = validTo;
  return insertParams;
}

/**
 * Materializes the claim row a not-yet-flushed batch member holds, so a later
 * member's probe reads the same shape it would read from the database.
 *
 * It invents no kind: the owner pair comes from the pending registration. The
 * predecessor wrote `concrete_kind: nodeKind` — the axis the probe QUERIED,
 * which the pending writer never supplied — so `Employee "X"` followed by
 * `Contractor "X"` on one shared-scope key read back as the same owner, the
 * in-batch refusal was suppressed, and the real one arrived at the flush as a
 * whole-batch abort. This is the third renderer of claim ownership; it must
 * agree with the TypeScript predicate and the SQL arms.
 */
function createPendingUniqueRow(
  graphId: string,
  nodeKind: string,
  constraintName: string,
  key: string,
  owner: ClaimOwner,
): UniqueRow {
  return {
    graph_id: graphId,
    node_kind: nodeKind,
    constraint_name: constraintName,
    key,
    node_id: owner.nodeId,
    concrete_kind: owner.concreteKind,
    deleted_at: undefined,
  };
}

function resolveConstraint<G extends GraphDef>(
  graph: G,
  kind: string,
  constraintName: string,
): UniqueConstraint {
  const registration = getNodeRegistration(graph, kind);
  const constraints = registration.unique ?? [];
  const constraint = constraints.find(
    (candidate) => candidate.name === constraintName,
  );
  if (constraint === undefined) {
    throw new NodeConstraintNotFoundError(constraintName, kind);
  }
  return constraint;
}

// ============================================================
// Batch Validation Cache
//
// During batch operations, multiple items may reference the same
// nodes/unique keys. This cache avoids redundant backend lookups
// and tracks pending (not-yet-flushed) inserts so that later items
// in the batch can see earlier ones during validation.
// ============================================================

/**
 * The reads a batch's pending-aware validation answers itself.
 *
 * Published as the OVERLAY SPEC alongside the reader built from it, because
 * two different handles have to carry these answers: the caller reads through
 * `reader`, and interchange import ALSO hands the spec to the executor, which
 * decorates the write frame's own target with it so a session can be minted
 * over the same pending state. A decorated backend alone could not do that —
 * its static type would have to be the full backend union for the session mint
 * to accept it, which is the widening this seam exists to remove — and two
 * independently built overlays would be two spellings of one decision.
 */
export type NodeBatchValidationReads = Readonly<
  Pick<WriteTarget, "getNode" | "checkUnique">
>;

export function createNodeBatchValidationSeams(
  graphId: string,
  registry: KindRegistry,
  backend: WriteTarget,
): Readonly<{
  reads: NodeBatchValidationReads;
  reader: WriteTarget;
  registerPendingNode: (params: InsertNodeParams) => void;
  registerPendingUniqueEntries: (
    kind: string,
    id: string,
    props: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ) => void;
  registerAppliedNodeUpdate: (
    kind: string,
    id: string,
    storedProps: Record<string, unknown>,
    newProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ) => void;
  /**
   * Reconciles the caches with a row an in-slice update read and then
   * refused because another session moved it: see
   * {@link reconcileRefusedNodeUpdate}.
   */
  reconcileRefusedNodeUpdate: (
    kind: string,
    id: string,
    readProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ) => Promise<void>;
  /**
   * Reconciles the caches with an in-slice update refused for a declared
   * constraint after it was planned: see {@link forgetAttemptedNodeClaims}.
   */
  forgetAttemptedNodeClaims: (
    kind: string,
    id: string,
    attemptedProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ) => void;
  seedNodeRow: (kind: string, id: string, row: CachedNodeRow) => void;
  seedUniqueRow: (
    kind: string,
    constraintName: string,
    key: string,
    row: CachedUniqueRow,
  ) => void;
}> {
  const nodeCache = new Map<string, CachedNodeRow>();
  const pendingNodes = new Map<string, NonNullable<CachedNodeRow>>();
  const uniqueCache = new Map<string, CachedUniqueRow>();
  // The pending OWNER PAIR, never the bare id: two batch members sharing an id
  // under different kinds are two claimants, and an id-keyed cache reads them
  // as one.
  const pendingUniqueOwners = new Map<string, ClaimOwner>();
  // Per (constraint, owner) an in-slice update gave its claims back for: the
  // key it kept, if any. The update released BY OWNER, so every other claim
  // that owner holds under the constraint reads as free, whatever its key.
  const releasedOwners = new Map<string, string | undefined>();

  function releasedByOwner(row: UniqueRow): boolean {
    const release = encodeTupleKey([
      row.constraint_name,
      row.concrete_kind,
      row.node_id,
    ]);
    return (
      releasedOwners.has(release) && releasedOwners.get(release) !== row.key
    );
  }

  async function getNodeCached(
    lookupGraphId: string,
    kind: string,
    id: string,
  ): Promise<CachedNodeRow> {
    const cacheKey = buildNodeCacheKey(lookupGraphId, kind, id);
    const pendingNode = pendingNodes.get(cacheKey);
    if (pendingNode !== undefined) return pendingNode;
    if (nodeCache.has(cacheKey)) return nodeCache.get(cacheKey);
    const existing = await backend.getNode(lookupGraphId, kind, id);
    nodeCache.set(cacheKey, existing);
    return existing;
  }

  async function checkUniqueCached(
    params: Parameters<GraphBackend["checkUnique"]>[0],
  ): Promise<CachedUniqueRow> {
    const row = await lookupUniqueCached(params);
    return row !== undefined && releasedByOwner(row) ? undefined : row;
  }

  async function lookupUniqueCached(
    params: Parameters<GraphBackend["checkUnique"]>[0],
  ): Promise<CachedUniqueRow> {
    const cacheKey = buildUniqueCacheKey(
      params.graphId,
      params.nodeKind,
      params.constraintName,
      params.key,
    );
    const pendingOwner = pendingUniqueOwners.get(cacheKey);
    if (pendingOwner !== undefined) {
      return createPendingUniqueRow(
        params.graphId,
        params.nodeKind,
        params.constraintName,
        params.key,
        pendingOwner,
      );
    }
    if (uniqueCache.has(cacheKey)) return uniqueCache.get(cacheKey);
    const existing = await backend.checkUnique(params);
    uniqueCache.set(cacheKey, existing);
    return existing;
  }

  function registerPendingNode(params: InsertNodeParams): void {
    const cacheKey = buildNodeCacheKey(params.graphId, params.kind, params.id);
    pendingNodes.set(cacheKey, {
      graph_id: params.graphId,
      kind: params.kind,
      id: params.id,
      props: params.props,
      version: 1,
      // The simulated cached row only needs a NodeRow-shaped valid_from
      // (string | undefined, never null) for existence/uniqueness checks,
      // which don't inspect its value — normalize the write protocol's explicit-NULL
      // sentinel away rather than widen this cache's row shape.
      valid_from: params.validFrom ?? undefined,
      valid_to: params.validTo,
      created_at: "",
      updated_at: "",
      deleted_at: undefined,
    });
  }

  // Records the claims a not-yet-flushed create will write, at the AXIS it will
  // write them: one entry per claim, not one per kind in scope. The fan-out
  // this replaces existed because the claim used to be written under the
  // node's own kind while the probe read every kind in scope; now both sides
  // name the axis, so a second entry would be a second spelling of the same
  // reservation.
  function registerPendingUniqueEntries(
    kind: string,
    id: string,
    props: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ): void {
    for (const entry of nodeClaimEntries(
      registry,
      kind,
      id,
      props,
      constraints,
      "create",
    )) {
      pendingUniqueOwners.set(
        buildUniqueCacheKey(
          graphId,
          entry.axis,
          entry.constraintName,
          entry.key,
        ),
        { concreteKind: kind, nodeId: id },
      );
    }
  }

  // Reflects a completed in-slice node update in the uniqueness caches so a
  // later row's pre-check sees the post-update reservation state — the state
  // the sequential path's per-row backend read would observe. The batch path
  // primes the caches ONCE before routing, but an in-slice update mutates the
  // real backend's uniqueness rows directly; without reconciling here a later
  // create either (a) claims a value this update just freed yet gets rejected
  // against the stale reservation, or (b) passes the stale "free" cache for a
  // value this update just took and then violates the real constraint at
  // flush, aborting the whole import. Mirrors the claim transition: for each
  // constraint whose key moved (`uniqueConstraintKeyMoves`, the decision the
  // transition itself makes from the same stored and new props), the update
  // gave back every other claim its owner held under it — by owner, so the
  // overlay frees them by owner too, never by a key recomputed from the row it
  // replaced — and holds the new key AT ITS AXIS, the one row the transition
  // wrote, while the remaining kinds the probe reads are recorded as vacant,
  // which they are: the probe that let this update through visited every one
  // of them. A constraint whose key did not move was not touched, and neither
  // is its overlay.
  function registerAppliedNodeUpdate(
    kind: string,
    id: string,
    storedProps: Record<string, unknown>,
    newProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ): void {
    const owner: ClaimOwner = { concreteKind: kind, nodeId: id };
    const newEntries = new Map(
      nodeClaimEntries(registry, kind, id, newProps, constraints, "update").map(
        (entry) => [entry.constraintName, entry],
      ),
    );

    const schema =
      constraints.length === 0 ? undefined : nodeClaimKeySchema(registry, kind);
    for (const constraint of constraints) {
      if (
        schema === undefined ||
        !uniqueConstraintKeyMoves(constraint, schema, storedProps, newProps)
      ) {
        continue;
      }
      const newEntry = newEntries.get(constraint.name);
      releasedOwners.set(
        encodeTupleKey([constraint.name, kind, id]),
        newEntry?.key,
      );
      if (newEntry === undefined) continue;
      for (const kindToCheck of uniquenessProbeKinds(
        kind,
        constraint.scope,
        registry,
      )) {
        const cacheKey = buildUniqueCacheKey(
          graphId,
          kindToCheck,
          constraint.name,
          newEntry.key,
        );
        if (kindToCheck === newEntry.axis) {
          // This node now holds the key on the real backend. A pending owner
          // shadows the seeded uniqueCache entry (checkUniqueCached consults
          // it first), matching registerPendingUniqueEntries' reservation.
          pendingUniqueOwners.set(cacheKey, owner);
          continue;
        }
        pendingUniqueOwners.delete(cacheKey);
        uniqueCache.set(cacheKey, undefined);
      }
    }
  }

  /**
   * An in-slice update whose write matched nothing because another session
   * wrote the row after the slice read it leaves the caches describing the
   * row it READ: its node entry, and the claims primed while the row held
   * `readProps`. Those are now wrong in both directions — a value the row gave
   * up reads as held, and one it took reads as free, so a later create of the
   * first is refused for nothing and one of the second passes validation and
   * collides at flush. This re-reads the row from the real target and moves
   * the caches from what was read to what it holds now, by the same owner a
   * landed update uses ({@link registerAppliedNodeUpdate}); a row that is gone
   * or tombstoned holds no claim. The keys the row was read holding are then
   * dropped from the cache, so their next probe reads the target: the same
   * session that moved the row may have given such a key to another node,
   * whose claim the release by owner does not mask.
   */
  async function reconcileRefusedNodeUpdate(
    kind: string,
    id: string,
    readProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ): Promise<void> {
    const current = await backend.getNode(graphId, kind, id);
    nodeCache.set(buildNodeCacheKey(graphId, kind, id), current);
    registerAppliedNodeUpdate(
      kind,
      id,
      readProps,
      isLiveNodeRowPresent(current) ? rowPropsToObject(current.props) : {},
      constraints,
    );
    forgetCachedClaimProbes(kind, id, readProps, constraints);
  }

  /**
   * An in-slice update refused by a declared constraint wrote nothing (its
   * claim transition is all-or-nothing), so the row still holds the claims
   * the caches primed for it. What may be wrong is the caches' answer for a
   * key the update tried to take: the claim that refused it can belong to
   * another session, committed after the slice primed the key as free. The
   * keys of `attemptedProps` are dropped from the cache, so their next probe
   * reads the target and a later create of one is refused per row instead of
   * colliding at flush.
   */
  function forgetAttemptedNodeClaims(
    kind: string,
    id: string,
    attemptedProps: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ): void {
    forgetCachedClaimProbes(kind, id, attemptedProps, constraints);
  }

  /**
   * Drops the cached probe of every key `props` claims, at every kind the
   * key is probed at, so the next probe of each reads the target.
   */
  function forgetCachedClaimProbes(
    kind: string,
    id: string,
    props: Record<string, unknown>,
    constraints: readonly UniqueConstraint[],
  ): void {
    const constraintsByName = new Map(
      constraints.map((constraint) => [constraint.name, constraint] as const),
    );
    for (const entry of nodeClaimEntries(
      registry,
      kind,
      id,
      props,
      constraints,
      "update",
    )) {
      const constraint = constraintsByName.get(entry.constraintName);
      if (constraint === undefined) continue;
      for (const kindToCheck of uniquenessProbeKinds(
        kind,
        constraint.scope,
        registry,
      )) {
        uniqueCache.delete(
          buildUniqueCacheKey(
            graphId,
            kindToCheck,
            entry.constraintName,
            entry.key,
          ),
        );
      }
    }
  }

  // Seed functions let batch preparation prime the caches from one
  // getNodes / checkUniqueBatch round trip instead of a per-row probe.
  // Seeding an absent result (`undefined`) is meaningful — it marks the
  // key as known-missing so the per-row check skips the backend read.
  // Existing entries are never overwritten: a pending registration or an
  // earlier lookup always wins.
  function seedNodeRow(kind: string, id: string, row: CachedNodeRow): void {
    const cacheKey = buildNodeCacheKey(graphId, kind, id);
    if (nodeCache.has(cacheKey)) return;
    nodeCache.set(cacheKey, row);
  }

  function seedUniqueRow(
    kind: string,
    constraintName: string,
    key: string,
    row: CachedUniqueRow,
  ): void {
    const cacheKey = buildUniqueCacheKey(graphId, kind, constraintName, key);
    if (uniqueCache.has(cacheKey)) return;
    uniqueCache.set(cacheKey, row);
  }

  const reads: NodeBatchValidationReads = {
    getNode: getNodeCached,
    checkUnique: checkUniqueCached,
  };

  return {
    reads,
    reader: deriveBackend(backend, reads),
    registerPendingNode,
    registerPendingUniqueEntries,
    registerAppliedNodeUpdate,
    reconcileRefusedNodeUpdate,
    forgetAttemptedNodeClaims,
    seedNodeRow,
    seedUniqueRow,
  };
}

// ============================================================
// Shared Create Pipeline
// ============================================================

/**
 * The synchronous half of create preparation: kind resolution, Zod
 * validation, and date validation. Produces everything the async
 * constraint checks need, so batch preparation can validate every input
 * first and then prime the validation caches with batched reads before
 * running {@link finishNodeCreatePreparation} per row.
 */
/**
 * Internal create options threaded from operations that validated props
 * BEFORE calling into the create path. Never exposed on the public store
 * surface.
 */
type NodeCreateInternalOptions = Readonly<{
  /** `input.props` is already the output of `validateStoredNodeProps`. */
  propsPreValidated?: boolean;
}>;

/** Whether create preparation retains application probes or defers them to
 * the authoritative verdict returned by the planned insert statement. */
type NodeCreatePreparationMode =
  "probe" | "authoritative-plan" | "atomic-batch";

export type NodeCreateDraft = Readonly<{
  kind: string;
  id: string;
  idProvided: boolean;
  nodeKind: AnyNodeType;
  uniqueConstraints: readonly UniqueConstraint[];
  validatedProps: Record<string, unknown>;
  validFrom: string | null | undefined;
  validTo: string | undefined;
}>;

function draftNodeCreate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: CreateNodeInput,
  id: string,
  options?: NodeCreateInternalOptions,
): NodeCreateDraft {
  const kind = input.kind;
  const registration = getNodeRegistration(ctx.graph, kind);
  const nodeKind = registration.type;

  // getOrCreate / findByConstraint variants validate props up front (the
  // key computation needs the PARSED shape), then hand the validated
  // object here — re-running the full Zod parse on it would double the
  // validation cost of every create leg for no additional safety (hooks
  // wrap the transaction and cannot transform inputs in between).
  const validatedProps =
    options?.propsPreValidated === true ?
      input.props
    : validateStoredNodeProps(nodeKind.schema, input.props, {
        kind,
        operation: "create",
      });

  const validFrom = validateStatedValidityLowerBound(
    input.validFrom,
    "validFrom",
  );
  const validTo = validateOptionalCanonicalIsoDate(input.validTo, "validTo");
  // A stated pair must be ordered, and on an insert that is the COMPLETE rule.
  // A lone historical validTo is NOT an error — it means "born already ended"
  // (see assertWritableValidityWindow), and the insert stores no lower bound for
  // it rather than one past the stated end, so there is no effective bound left
  // for this layer to judge. Both create paths (single and batch) draft through
  // here, so this is the only insert-side check needed.
  assertOrderedValidityWindow(`${kind} "${id}"`, validFrom, validTo);

  return {
    kind,
    id,
    idProvided: input.id !== undefined,
    nodeKind,
    uniqueConstraints: registration.unique ?? [],
    validatedProps,
    validFrom,
    validTo,
  };
}

/**
 * The async half: existence, disjointness, and uniqueness checks.
 *
 * The existence probe's row is returned on the prepared record so fresh
 * inserts avoid a second read. Resurrection is the rare exception: it
 * re-checks the row immediately before writing because another transaction
 * may have resurrected it after preparation.
 */
async function finishNodeCreatePreparation<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  draft: NodeCreateDraft,
  backend: WriteTarget,
  allowInsertIfAbsent = true,
  mode: NodeCreatePreparationMode = "probe",
  preparedClaimPlan?: NodeCreateClaimPlan,
): Promise<NodeCreatePrepared> {
  const { kind, id, validatedProps, uniqueConstraints } = draft;
  const claimPlan =
    preparedClaimPlan ??
    planNodeCreateClaims(ctx, {
      kind,
      id,
      props: validatedProps,
      constraints: uniqueConstraints,
    });

  // A caller-provided ID can use insert-first only when the resolved plan
  // owes no claims. A claim-bearing resurrection must arbitrate its sidecars.
  const insertIfAbsent =
    allowInsertIfAbsent &&
    draft.idProvided &&
    backend.insertNodeIfAbsent !== undefined &&
    claimPlan.entries.length === 0;

  // Generated ids are fresh by construction on the ordinary path. The atomic
  // path deliberately skips this read for caller ids too: its backend program
  // owns absent-insert, tombstone-resurrection, and live-duplicate semantics.
  // A decorated or custom `insertNodeIfAbsent` is never trusted as a proven
  // no-change refusal (G2), so probe `getNode` first so an existing live row
  // refuses cleanly (G1) before invoking the non-bundled insert member.
  const probeBeforeDecoratedInsertIfAbsent =
    insertIfAbsent && !isBundledInsertNodeIfAbsentMember(backend);
  const existingNode =
    mode === "atomic-batch" ? undefined
    : (
      draft.idProvided &&
      (!insertIfAbsent || probeBeforeDecoratedInsertIfAbsent)
    ) ?
      await backend.getNode(ctx.graphId, kind, id)
    : undefined;
  if (existingNode && !existingNode.deleted_at) {
    throw createAlreadyExistsError("node", kind, id);
  }

  // A fresh row whose claims are going through the transaction-scoped
  // planned insert gets its ownership verdict from that statement. Keep the
  // same probes for fallback backends, no-return writes, and tombstones (the
  // latter route through the resurrection transition rather than this plan).
  const deferConstraintProbes =
    (mode === "authoritative-plan" || mode === "atomic-batch") &&
    existingNode === undefined &&
    claimPlan.claims.length > 0;
  if (mode !== "atomic-batch" && !deferConstraintProbes) {
    const constraintContext: ConstraintContext = {
      graphId: ctx.graphId,
      registry: ctx.registry,
      backend,
    };
    // Disjointness is also keyed by the id. A generated id cannot already be
    // present under a disjoint kind, so its cross-kind reads are the same pure
    // cost as the same-kind existence probe above.
    if (draft.idProvided && !insertIfAbsent) {
      await checkDisjointnessConstraint(constraintContext, kind, id);
    }

    if (uniqueConstraints.length > 0) {
      await checkUniquenessConstraints(
        createUniquenessContext(ctx, backend),
        kind,
        id,
        validatedProps,
        uniqueConstraints,
      );
    }
  }

  return {
    kind,
    id,
    idProvided: draft.idProvided,
    claimPlan,
    tombstone: existingNode,
    insertIfAbsent,
    nodeKind: draft.nodeKind,
    validatedProps,
    uniqueConstraints,
    insertParams: buildInsertNodeParams(
      ctx.graphId,
      kind,
      id,
      validatedProps,
      draft.validFrom,
      draft.validTo,
    ),
  };
}

/** What a prepared create hands the claim seam and the sync fans. */
function nodeCreateSideEffectItem(
  prepared: NodeCreatePrepared,
): NodeInsertSyncItem {
  return {
    kind: prepared.kind,
    id: prepared.id,
    schema: prepared.nodeKind.schema,
    props: prepared.validatedProps,
    uniqueConstraints: prepared.uniqueConstraints,
  };
}

function nodeCreateClaimItem(prepared: NodeCreatePrepared): NodeClaimItem {
  return {
    kind: prepared.kind,
    id: prepared.id,
    props: prepared.validatedProps,
    constraints: prepared.uniqueConstraints,
  };
}

/** Complete projection transitions for an atomic node postimage. */
function resolveAtomicNodeProjections(
  schema: z.ZodType,
  props: Record<string, unknown>,
  options?: Readonly<{ omitEmbeddingDeletes?: boolean }>,
): readonly AtomicNodeProjection[] {
  const fulltext = resolveNodeFulltextProjection(schema, props);
  return [
    ...(fulltext === undefined ? [] : [fulltext]),
    ...resolveNodeEmbeddingProjectionTransitions(schema, props, {
      omitDeletes: options?.omitEmbeddingDeletes === true,
    }),
  ];
}

/**
 * One prepared create as the session's insert unit: the row params, the claims
 * the row owes, and the sidecar inputs, as ONE value.
 *
 * This replaces the `finalizeNodeCreate` / `finalizeNodeCreateBatch` pair and
 * the claim seam the create paths used to open around their own insert. Each was
 * a HALF of a create, callable — and forgettable — on its own; the session takes
 * the whole unit and applies all three in the pinned order (pre-insert claims,
 * row, post-insert claims, sync fans).
 */
function nodeCreateWork(
  prepared: NodeCreatePrepared,
  projections: readonly NodeInsertProjection[] = [],
  allowNonTransactionalClaims = false,
): NodeCreateWork {
  return {
    params: prepared.insertParams,
    idGenerated: !prepared.idProvided,
    allowNonTransactionalClaims,
    claim: nodeCreateClaimItem(prepared),
    claimPlan: prepared.claimPlan,
    sideEffects: nodeCreateSideEffectItem(prepared),
    projections,
  };
}

/**
 * The created references identity folding actually has to consider.
 *
 * Folding looks for a live node carrying the SAME id under a DIFFERENT kind.
 * A generated id is fresh — nothing can already hold it — so only
 * caller-supplied ids can participate, and a batch of purely auto-id creates
 * needs no cross-kind probe at all.
 */
function foldReferences(
  preparedCreates: readonly NodeCreatePrepared[],
): readonly Readonly<{ kind: string; id: string }>[] {
  return preparedCreates
    .filter((prepared) => prepared.idProvided)
    .map((prepared) => ({ kind: prepared.kind, id: prepared.id }));
}

/**
 * The identity fold a write frame decided, written by calling it once the
 * frame's rows land. The cause is the row's: `"restore"` for a tombstone
 * brought back, `"fold"` for an insert.
 */
type PreparedNodeFold = (cause: "fold" | "restore") => Promise<void>;

/**
 * Decides, writing nothing, the identity fold a write frame owes the node rows
 * it inserts or brings back, before the frame's first write: a fold the
 * identity rules refuse is raised here, so a refusal caught inside a caller's
 * transaction leaves none of the frame's rows behind. The returned function
 * writes the fold as decided, with no second read, once the rows are written:
 * a row's own write changes neither its live same-id peers nor any class.
 */
async function prepareNodeFold<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  frame: OperationEntry,
  target: WriteTarget,
  references: readonly Readonly<{ kind: string; id: string }>[],
): Promise<PreparedNodeFold> {
  const identity = ctx.identity;
  if (identity === undefined) return () => Promise.resolve();
  const plan = await identity.assertFoldable(frame, target, references);
  return (cause) => identity.applyFold(frame, target, plan, cause);
}

/**
 * The fold a create frame owes its rows ({@link prepareNodeFold}), judged
 * against the identity state as stored: a batch is one kind and two of its
 * rows never share an id, so no row's fold depends on another's.
 */
function prepareNodeCreatesFold<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  frame: OperationEntry,
  target: WriteTarget,
  preparedCreates: readonly NodeCreatePrepared[],
): Promise<PreparedNodeFold> {
  return prepareNodeFold(ctx, frame, target, foldReferences(preparedCreates));
}

// ============================================================
// Shared Update Pipeline
//
// executeNodeUpdate wraps this in operation hooks.
// executeNodeUpsertUpdate calls it directly (no hooks) for
// getOrCreate resurrections.
// ============================================================

/**
 * The exact props an update would persist: the caller's partial input merged
 * over the current props and run through the kind's Zod schema (defaults
 * applied, values normalized). Also returns the resolved registration so
 * callers need not look it up again. Operates on PARSED props so both the write
 * path (which parses the row) and the coalesce dirty-check (which may compare
 * against a batch-local running value, never a row) share one validation.
 */
function computeNodeUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  existingProps: Record<string, unknown>,
  inputProps: Partial<Record<string, unknown>>,
) {
  const registration = getNodeRegistration(ctx.graph, kind);
  const schema = registration.type.schema;
  const validatedProps = resolveUpdateImage({
    schema,
    stored: existingProps,
    patch: inputProps,
    context: { entityType: "node", kind, id },
  });
  return { registration, validatedProps };
}

/**
 * Row-based wrapper over {@link computeNodeUpdate} for the write path. Reads the
 * kind/id off the row (a `getNode(kind, id)` result always carries the
 * requested kind), matching {@link resolveEdgeUpdateProps}.
 */
function resolveNodeUpdateProps<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  existing: Pick<NodeRow, "kind" | "id" | "props">,
  inputProps: Partial<Record<string, unknown>>,
) {
  const existingProps = rowPropsToObject(existing.props);
  const { registration, validatedProps } = computeNodeUpdate(
    ctx,
    existing.kind,
    existing.id,
    existingProps,
    inputProps,
  );
  return { registration, existingProps, validatedProps };
}

/**
 * The coalesce dirty-check: returns the props an `upsertById` would persist and
 * whether they equal `existingProps` (so the write can be skipped). Compares on
 * the storage-normalized representation (validated, key-order-independent), so
 * it answers exactly "would the persisted JSON differ?". `existingProps` is the
 * PARSED current props — the row's, or the batch-local running value for a
 * repeated id in `bulkUpsertById`.
 */
export function nodeUpsertDirtyCheck<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  existingProps: Record<string, unknown>,
  inputProps: Record<string, unknown>,
): UpsertDirtyCheck {
  const { validatedProps } = computeNodeUpdate(
    ctx,
    kind,
    id,
    existingProps,
    inputProps,
  );
  return {
    validatedProps,
    unchanged: canonicalEqual(validatedProps, existingProps),
  };
}

/** The props one node update stores, with what they were decided from. */
type NodeUpdateImage = ReturnType<typeof resolveNodeUpdateProps>;

/** An image, or what its schema threw, held until its entry is judged. */
type SettledNodeUpdateImage =
  | Readonly<{ success: true; data: NodeUpdateImage }>
  | Readonly<{ success: false; error: unknown }>;

/** What an update set has decided for one of its entries. */
type NodeUpdateDecision = Readonly<{
  /** The row the image was resolved against. */
  stored: BackendNodeRow;
  image: SettledNodeUpdateImage;
  /**
   * Claims taken ahead of the write, each time the entry was planned with the
   * image that plan was made from: an entry may be planned again, and take
   * claims again, before it is written.
   */
  reserved?: readonly Readonly<{
    image: SettledNodeUpdateImage;
    claims: readonly NodeClaimReservation[];
  }>[];
}>;

/**
 * The decision for each entry, keyed by its input, which one call builds and no
 * later call shares. A create batch decides for the updates its caller writes
 * in a frame of their own, which finds the decisions here.
 */
const nodeUpdateDecisions = new WeakMap<
  UpsertUpdateNodeInput,
  NodeUpdateDecision
>();

/**
 * THE image of one entry of an update set against a row as read. A schema may
 * transform or default a value differently each time, so an entry has one image
 * for as long as its row stands: a frame that reads the row again, after a
 * batch that wrote nothing or in the update half of a create batch, gets the
 * image that was judged. A row that moved is resolved afresh.
 */
function settleNodeUpdateImage<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: NodeUpsertUpdateBatchEntry,
  stored: BackendNodeRow,
): SettledNodeUpdateImage {
  const settled = nodeUpdateDecisions.get(entry.input);
  if (settled !== undefined && holdsSamePreimage(settled.stored, stored)) {
    return settled.image;
  }
  const image = resolveSettledNodeUpdateImage(ctx, entry, stored);
  nodeUpdateDecisions.set(entry.input, { ...settled, stored, image });
  return image;
}

/** Whether two reads of one row found the props an image is resolved from. */
function holdsSamePreimage(
  left: BackendNodeRow,
  right: BackendNodeRow,
): boolean {
  return (
    left === right ||
    (left.version === right.version &&
      canonicalEqual(
        rowPropsToObject(left.props),
        rowPropsToObject(right.props),
      ))
  );
}

/** The props an entry of an update set stores, or what its schema threw. */
function settledNodeUpdateProps<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: NodeUpsertUpdateBatchEntry,
  stored: BackendNodeRow,
): Record<string, unknown> {
  const image = settleNodeUpdateImage(ctx, entry, stored);
  if (!image.success) throw image.error;
  return image.data.validatedProps;
}

function resolveSettledNodeUpdateImage<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: NodeUpsertUpdateBatchEntry,
  stored: BackendNodeRow,
): SettledNodeUpdateImage {
  try {
    return {
      success: true,
      data: resolveNodeUpdateImage(
        ctx,
        stored,
        entry.input,
        entry.replacementProps,
      ),
    };
  } catch (error) {
    return { success: false, error };
  }
}

function resolveNodeUpdateImage<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  existing: BackendNodeRow,
  input: UpsertUpdateNodeInput,
  replacementProps: Record<string, unknown> | undefined,
): NodeUpdateImage {
  return replacementProps === undefined ?
      resolveNodeUpdateProps(ctx, existing, input.props)
    : {
        registration: getNodeRegistration(ctx.graph, input.kind),
        existingProps: rowPropsToObject(existing.props),
        validatedProps: replacementProps,
      };
}

type NodeUpdateExecutionOptions = Readonly<{
  clearDeleted?: boolean;
  replacementProps?: Record<string, unknown>;
}>;

/**
 * One node update with every verdict its own preparation reaches and no
 * statement issued: the row's presence, the merged props, the window verdict
 * and the fence it hands the statement. The uniqueness transition is stated
 * here (`work.claimTransition`) and judged by the write, so a frame preparing
 * several updates judges their transitions together.
 *
 * `rowAfter` is the row as the write leaves it, which a frame preparing
 * several writes judges the next one against ({@link prepareNodeUpdateSet}).
 */
type NodeUpdatePrepared = Readonly<{
  work: Parameters<NodeWriteSession["reviseNode"]>[0];
  fences: NodeUpdateFences;
  rowAfter: BackendNodeRow;
}>;

async function performNodeUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  session: NodeWriteSession,
  target: WriteTarget,
  options?: NodeUpdateExecutionOptions,
  resolvedExisting?: BackendNodeRow,
): Promise<Node> {
  const prepared = await prepareNodeUpdate(
    ctx,
    input,
    target,
    options,
    resolvedExisting,
  );
  return writePreparedNodeUpdate(session, prepared);
}

/** The WRITE half of {@link performNodeUpdate}: one prepared update's statement. */
async function writePreparedNodeUpdate(
  session: NodeWriteSession,
  { work, fences }: NodeUpdatePrepared,
): Promise<Node> {
  return rowToNode(await session.reviseNode(work, fences));
}

/**
 * The READ half of {@link performNodeUpdate}; see {@link NodeUpdatePrepared}.
 * `settledImage` is the image already resolved against `resolvedExisting`.
 */
async function prepareNodeUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  target: WriteTarget,
  options?: NodeUpdateExecutionOptions,
  resolvedExisting?: BackendNodeRow,
  settledImage?: SettledNodeUpdateImage,
): Promise<NodeUpdatePrepared> {
  const { kind, id } = input;

  assertValidityEndMutation(input, { entityType: "node", kind, id });

  // The planning read: locked for the update until its write transaction
  // ends (`lockNodeRow`). A caller that hands `resolvedExisting` read
  // it through the same owner, inside the same transaction.
  const existing =
    resolvedExisting ??
    (await lockNodeRow(target, ctx.graphId, kind, id, "update"));
  if (!existing) throw new NodeNotFoundError(kind, id);

  if (settledImage?.success === false) throw settledImage.error;
  const { registration, existingProps, validatedProps } =
    settledImage?.data ??
    resolveNodeUpdateImage(ctx, existing, input, options?.replacementProps);
  const nodeKind = registration.type;

  const validTo = validateOptionalCanonicalIsoDate(input.validTo, "validTo");
  // A node resurrection RESETS `valid_from` (see `buildUpdateNode`), so its
  // effective lower bound is one this write stamps rather than the row's stored
  // one. The instant is sampled HERE and the bound resolved from it travels to
  // the backend as an explicit `validFrom`, because the guard has to measure
  // the bound the write will actually store: left to default, the builder's own
  // `resolveStampedValidityLowerBound` call would judge the backend's strictly
  // later sample, and a `validTo` at this instant would pass the guard as
  // zero-width and land as a different shape a millisecond later (issue #413).
  // An in-place update keeps the row's stored bound, which no write rewrites and
  // so needs no prediction.
  const resurrectionInstant =
    options?.clearDeleted === true && existing.deleted_at !== undefined ?
      nowIso()
    : undefined;
  // Event materializers may state the source row's lower bound on every
  // delivery while asking a live update to preserve the bound already stored.
  // This is explicit create/resurrection-only input, not the old silent drop:
  // the default remains `"refuse"`, and a resurrection still validates and
  // stores the stated value below.
  const preservesLiveLowerBound =
    resurrectionInstant === undefined &&
    preservesImmutableLowerBound(input.onImmutableLowerBound);
  const statedValidFrom = validateStatedValidityLowerBound(
    input.validFrom,
    "validFrom",
  );
  const validFrom = preservesLiveLowerBound ? undefined : statedValidFrom;
  // The bound this resurrection will STORE, decided by the same owner every
  // insert builder decides through, against the instant sampled above. Asking
  // the owner rather than assuming `resurrectionInstant` is what makes a
  // resurrection carrying only a historical `validTo` reach the shape a create
  // reaches — no lower bound, "ended at T, start unknown" — instead of being
  // refused for inverting against an instant the write would never have stored
  // (I12). `undefined` here means "no bound", which is nothing to invert
  // against, so the verdict below judges exactly what lands.
  const resurrectionBound =
    resurrectionInstant === undefined ? undefined : (
      resolveStampedValidityLowerBound(validFrom, validTo, resurrectionInstant)
    );
  // A resurrection STORES a stated `validFrom` (it rewrites the whole window);
  // an in-place update never does, so one that differs from the row's stored
  // bound is refused rather than accepted and dropped.
  const windowVerdict = assertWritableValidityWindow(
    `${kind} "${id}"`,
    validFrom,
    resurrectionInstant === undefined ?
      {
        effectiveValidFrom: existing.valid_from,
        appliesStatedValidFrom: false,
        effectiveBoundIsStored: true,
      }
    : {
        effectiveValidFrom: resurrectionBound,
        appliesStatedValidFrom: true,
        // The bound this write is about to stamp, not one the row holds.
        effectiveBoundIsStored: false,
      },
    validTo,
  );

  const claimTransition = nodeClaimTransition(
    existing,
    existingProps,
    validatedProps,
    registration.unique ?? [],
  );
  const shared = {
    schema: nodeKind.schema,
    claimTransition,
    ...(validTo !== undefined && { validTo }),
    ...(input.clearValidTo === true && { clearValidTo: true as const }),
  };
  // The bound the verdict above READ, carried into the UPDATE's own `WHERE` so
  // the row this writes is the row that was judged. The verdict hands over the
  // predicate rather than a flag, so both conditions that decide it — did the
  // verdict consult the effective bound, and WAS that bound the row's stored
  // one — are answered where they are known. A plain `update({ props })`
  // states no window, reads no bound, and stays unfenced: the same rule
  // `UpdateEdgeParams`'s identity components follow, for the same reason. The
  // resurrecting leg is judged against `resurrectionInstant` and so fences on
  // `deleted_at IS NOT NULL` alone, converging through the recovery below.
  //
  // It is now a REQUIRED argument rather than a spread convention: an update
  // that forgot to carry the bound its verdict read is a compile error.
  const fences: NodeUpdateFences = {
    validityLowerBound: windowVerdict.storedLowerBoundFence,
  };
  const validToAfter =
    resurrectionInstant === undefined ?
      validityEndAfterMutation(
        input.clearValidTo === true ? { clearValidTo: true }
        : validTo === undefined ? {}
        : { validTo },
        existing.valid_to,
      )
    : validTo;
  // The row this write leaves: a resurrection rewrites the whole window and
  // brings the row back; an in-place update keeps its stored lower bound.
  const rowAfter: BackendNodeRow = {
    ...existing,
    props: validatedProps,
    version: existing.version + 1,
    valid_from:
      resurrectionInstant === undefined ?
        existing.valid_from
      : resurrectionBound,
    valid_to: validToAfter,
    deleted_at:
      resurrectionInstant === undefined ? existing.deleted_at : undefined,
  };

  // A resurrecting upsert (clearDeleted) whose read found a tombstone takes the
  // resurrecting leg. One whose read found the row LIVE (a peer resurrected it
  // between the collection's probe and here) is an in-place update: its claim
  // transition was planned for a live row, so the write must land only on a
  // live row. The resurrecting leg's `deleted_at IS NOT NULL` would match a
  // row the peer soft-deleted again before the UPDATE — a soft delete keeps
  // the version and props and releases the claims — and bring it back holding
  // a unique value no claim reserves. The in-place leg's `deleted_at IS NULL`
  // misses it instead, and the recovery re-reads the tombstone and resurrects
  // from it.
  if (options?.clearDeleted === true && resurrectionInstant !== undefined) {
    await checkDisjointnessConstraint(
      { graphId: ctx.graphId, registry: ctx.registry, backend: target },
      kind,
      id,
    );
    // Keyed on the SAME condition the verdict was, because only that condition
    // produces a verdict to state. With `resurrectionInstant` defined this is
    // the DECISION, never an absence: omitting the key would let
    // `buildUpdateNode` re-derive the bound against the backend's own, strictly
    // later `timestamp`, so the two layers would agree only while the two clocks
    // do — the #413 hazard, one layer out. `null` is how `UpdateNodeParams`
    // spells "store no lower bound", which is what this decision resolves to for
    // a resurrection that ends at or before the instant it judged.
    return {
      work: {
        ...shared,
        existing,
        clearDeleted: true,
        // eslint-disable-next-line unicorn/no-null -- `validFrom: null` means "store NULL"; omitting the key means "decide for me", and this path has already decided. See UpdateNodeParams.validFrom.
        validFrom: resurrectionBound ?? null,
      },
      fences,
      rowAfter,
    };
  }

  if (!isLiveNodeRow(existing)) throw new NodeNotFoundError(kind, id);
  return {
    // An in-place update must not rewrite the stored bound, so it keeps the
    // conditional spread: `buildUpdateNode` ignores `validFrom` off the
    // resurrection leg, and stating one here would claim a rewrite that no
    // statement performs.
    work: {
      ...shared,
      existing,
      ...(validFrom !== undefined && { validFrom }),
    },
    fences,
    rowAfter,
  };
}

/**
 * How many probe-and-write rounds a node update gets before it stops trying to
 * converge. One retry: enough to absorb a single concurrent write to the row —
 * an update that moved its version, or a recreate — bounded so a peer that
 * keeps rewriting the row cannot livelock this caller (the same shape, and the
 * same reasoning, as `getOrCreateByEndpoints`'s bounded loop).
 */
const NODE_UPDATE_ATTEMPTS = 2;

/**
 * One update attempt inside its own recorded savepoint, for a call that may
 * reach an untrusted member: the unit restores the attempt's writes before a
 * retry. A call that reaches only trusted members runs the attempt directly.
 */
async function performProtectedNodeUpdateAttempt<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  session: NodeWriteSession,
  target: WriteTarget,
  frame: OperationEntry,
  statementExecution: Parameters<typeof runRecordedTransactionSavepoint>[2],
  attempt: number,
  options: NodeUpdateExecutionOptions | undefined,
  resolvedExisting: BackendNodeRow | undefined,
): Promise<Node> {
  return runRecordedTransactionSavepoint(
    frame,
    target,
    statementExecution,
    `tg_node_update_attempt_${attempt}`,
    async () => ({
      action: "release",
      value: await performNodeUpdate(
        ctx,
        input,
        session,
        target,
        options,
        resolvedExisting,
      ),
    }),
    "s4-attempt",
  );
}

/**
 * Runs a node update and CONVERGES on the row that is actually there when a
 * predicated UPDATE matches nothing.
 *
 * `performNodeUpdate` is a probe-and-write pair, and every predicate its
 * statement carries beyond `(graph_id, kind, id)` can stop matching between the
 * two under PostgreSQL READ COMMITTED:
 *
 *  - `version` and `props` on both legs — a peer wrote the row after this
 *    update read it, or hard-deleted and recreated it with other props, so
 *    the props it merged and the claims it planned describe a superseded row
 *    (`nodeRowPrecondition`, `node-row-precondition.ts`);
 *  - `deleted_at IS NOT NULL` on the resurrecting leg — a peer resurrected the
 *    tombstone first;
 *  - `expectedValidFrom` on the in-place leg — a peer hard-deleted and
 *    recreated the row, so the bound this update's window verdict was computed
 *    against is gone.
 *
 * All are the SAME event from the caller's side: the row moved under a
 * decision already made. Neither may surface as the zero-row
 * `DatabaseOperationError` the backend raises, which is an internal sentinel
 * and names nothing a caller can act on. So this re-reads and re-derives:
 *
 *  - row gone, or tombstoned where the leg needs a live one — `NodeNotFoundError`,
 *    exactly what the pre-write probe would have thrown;
 *  - row live — retry the whole thing. The retry re-reads, re-merges the
 *    caller's partial props over the CURRENT props, and re-judges the window
 *    against the CURRENT bound, so a stated window that no longer fits is
 *    refused with the same typed `ValidationError` the first attempt would have
 *    raised. A resurrection that lost its race converges to an ordinary update,
 *    which is upsert's documented semantics: the peer owns the new window, this
 *    late writer owns the properties — and a caller that STATED a lower bound
 *    for the resurrection it lost is therefore refused rather than silently
 *    updated without it.
 *
 * Retrying rather than refusing is what keeps the fence from being a behavior
 * regression: the losing writer still lands its properties, on the row that is
 * really there, judged against the bounds that row really carries.
 */
async function performNodeUpdateWithResurrectionRecovery<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  session: NodeWriteSession,
  target: WriteTarget,
  frame: OperationEntry,
  options?: NodeUpdateExecutionOptions,
  resolvedExisting?: BackendNodeRow,
): Promise<Node> {
  // Whether the next attempt may resurrect. A retry that finds the row live
  // converges as an ordinary update; one that finds it still deleted — a peer
  // revived, wrote and deleted it again after this call read it, so the write
  // missed on the version — resurrects it again when this call was allowed to.
  const attemptState = { resurrects: options?.clearDeleted === true };
  const protectUntrustedAttempt =
    operationMayReachUntrustedMember(frame) &&
    !isSavepointlessSession(target) &&
    ctx.statementExecution.supported;
  for (let attempt = 1; attempt <= NODE_UPDATE_ATTEMPTS; attempt += 1) {
    try {
      const attemptOptions =
        attempt === 1 ? options
        : attemptState.resurrects ? { ...options, clearDeleted: true }
        : options?.replacementProps === undefined ? undefined
        : { replacementProps: options.replacementProps };
      const attemptExisting = attempt === 1 ? resolvedExisting : undefined;
      return await (protectUntrustedAttempt ?
        performProtectedNodeUpdateAttempt(
          ctx,
          input,
          session,
          target,
          frame,
          ctx.statementExecution,
          attempt,
          attemptOptions,
          attemptExisting,
        )
      : performNodeUpdate(
          ctx,
          input,
          session,
          target,
          attemptOptions,
          attemptExisting,
        ));
    } catch (error) {
      if (!mayContinue(frame)) throw error;
      if (!isNodeUpdateNoRowError(error) || attempt === NODE_UPDATE_ATTEMPTS) {
        throw nodeUpdateRaceError(input, error);
      }
      const current = await target.getNode(ctx.graphId, input.kind, input.id);
      if (current === undefined) {
        throw new NodeNotFoundError(input.kind, input.id);
      }
      if (current.deleted_at !== undefined && !attemptState.resurrects) {
        throw new NodeNotFoundError(input.kind, input.id);
      }
      attemptState.resurrects =
        attemptState.resurrects && current.deleted_at !== undefined;
    }
  }
  // Unreachable: the loop either returns or throws on its last attempt.
  throw new NodeNotFoundError(input.kind, input.id);
}

/** The update options one batch entry carries into the shared update body. */
function nodeUpdateBatchEntryOptions(
  entry: NodeUpsertUpdateBatchEntry,
): NodeUpdateExecutionOptions | undefined {
  return entry.clearDeleted || entry.replacementProps !== undefined ?
      {
        ...(entry.clearDeleted ? { clearDeleted: true } : {}),
        ...(entry.replacementProps === undefined ?
          {}
        : { replacementProps: entry.replacementProps }),
      }
    : undefined;
}

/**
 * One entry of a prepared node update set: its prepared write, and whether it
 * was prepared against the row as STORED — see {@link EdgeUpdateSetEntry}'s
 * edge counterpart (`edge-operations.ts`) for why a write re-prepares an entry
 * judged on a projection.
 */
type NodeUpdateSetEntry = Readonly<{
  prepared: NodeUpdatePrepared;
  preparedAgainstStoredRow: boolean;
  /** The claims the entry can take before the first of the set is written. */
  reservations: readonly NodeClaimReservation[];
}>;

/**
 * A row an earlier write of the set leaves, in the form a read of it returns:
 * props as stored, so that an entry judged against it is judged as it will be
 * against the row itself, and keeps the image it was judged by.
 */
function projectedRowAsRead(row: BackendNodeRow): BackendNodeRow {
  return {
    ...row,
    props: rowPropsToObject(JSON.stringify(rowPropsToObject(row.props))),
  };
}

/**
 * The row a create this frame is about to issue will leave, as the update
 * set's projections read it. The lower bound is the one the insert stamps
 * ({@link resolveStampedValidityLowerBound}), taken at this frame's clock — an
 * instant the insert's own stamp can only follow.
 */
function nodeRowOfPendingCreate(prepared: NodeCreatePrepared): BackendNodeRow {
  const instant = nowIso();
  const params = prepared.insertParams;
  return {
    graph_id: params.graphId,
    kind: params.kind,
    id: params.id,
    props: params.props,
    version: (prepared.tombstone?.version ?? 0) + 1,
    valid_from: resolveStampedValidityLowerBound(
      params.validFrom,
      params.validTo,
      instant,
    ),
    valid_to: params.validTo,
    created_at: instant,
    updated_at: instant,
    deleted_at: undefined,
  };
}

/** A set of node updates every one of which may be written. */
type PreparedNodeUpdateSet = Readonly<{
  entries: readonly NodeUpdateSetEntry[];
  /** Whether a restored row has same-id peers, which identity folds it with. */
  foldsRestoredRows: boolean;
}>;

/**
 * What {@link prepareNodeUpdateSet} reads the verdicts of its set through: the
 * live holders of disjoint kinds and the unique claims, read for the whole set
 * at once and answered from memory. It changes which statements read them, never
 * what is judged or in which order.
 *
 * The claims to read follow from the props each entry will store, so those are
 * settled here ({@link settleNodeUpdateImage}). An entry whose props do not
 * validate is refused when its turn comes. A schema may count its runs, so they
 * are settled in the order of the set, and only up to the first entry for a node
 * written earlier in it: that one's props follow from the earlier write. The
 * claims of the entries from there on are read one at a time.
 *
 * The reader is `target` itself when an entry's row was not read beforehand: its
 * claims are then judged from reads that follow the held read of that row.
 */
async function prefetchNodeUpdateSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  target: WriteTarget,
  sources: Readonly<{
    storedRows?: ReadonlyMap<string, BackendNodeRow>;
    pendingCreates?: readonly NodeCreatePrepared[];
  }>,
): Promise<WriteTarget> {
  const pendingCreates = sources.pendingCreates ?? [];
  if (entries.length + pendingCreates.length < 2) return target;
  const writtenEarlier = new Set(
    pendingCreates.map((created) => nodeRefKey(created)),
  );
  const disjointIds = new Map<string, Set<string>>();
  const claimants: UniqueClaimant[] = pendingCreates.map((created) => ({
    ...created,
    props: created.validatedProps,
  }));
  // `let` earns its place: one pass, in the order the schemas must run in.
  let settlesImages = true;
  for (const entry of entries) {
    const { kind, id } = entry.input;
    const ref = nodeRefKey({ kind, id });
    if (writtenEarlier.has(ref)) {
      settlesImages = false;
      continue;
    }
    writtenEarlier.add(ref);
    const stored = sources.storedRows?.get(id);
    if (stored === undefined) return target;
    if (stored.deleted_at !== undefined) {
      for (const disjointKind of ctx.registry.getDisjointKinds(kind)) {
        const ids = disjointIds.get(disjointKind) ?? new Set<string>();
        ids.add(id);
        disjointIds.set(disjointKind, ids);
      }
    }
    const uniqueConstraints = getNodeRegistration(ctx.graph, kind).unique ?? [];
    if (!settlesImages || uniqueConstraints.length === 0) continue;
    const image = settleNodeUpdateImage(ctx, entry, stored);
    if (!image.success) continue;
    const { existingProps, validatedProps: props } = image.data;
    const transition = nodeClaimTransition(
      stored,
      existingProps,
      props,
      uniqueConstraints,
    );
    if (!keepsEveryNodeClaim(ctx.registry, transition))
      claimants.push({ kind, id, props, uniqueConstraints });
  }

  const seams = createNodeBatchValidationSeams(
    ctx.graphId,
    ctx.registry,
    target,
  );
  for (const [kind, ids] of disjointIds) {
    const rows = await getNodeRowsByIds(
      target,
      ctx.batchPointRead,
      ctx.graphId,
      kind,
      [...ids],
    );
    for (const id of ids) seams.seedNodeRow(kind, id, rows.get(id));
  }
  await primeUniqueClaims(ctx, claimants, target, seams.seedUniqueRow);
  return seams.reader;
}

/**
 * The READ half of a SET of node updates a frame writes one row at a time:
 * every refusal any entry can reach by reading, reached before the first is
 * written, so a caller that catches it inside an enclosing
 * `store.transaction(...)` is left with none of the set's writes.
 *
 * The set is judged as the state it produces, in write order — the rows of
 * `pendingCreates` (creates this frame writes BEFORE the updates) first:
 *
 * - each entry is prepared ({@link prepareNodeUpdate}: presence, merged
 *   props, window verdict) against the row the earlier writes leave — its
 *   stored row, the `rowAfter` of the last earlier entry for the same node, or
 *   a pending create's row;
 * - every uniqueness transition is probed in order, a later row seeing the
 *   keys an earlier row or a pending create gives up or takes
 *   ({@link assertNodeClaimTransitionsAvailable});
 * - a restoring entry may not bring back a row whose id a disjoint kind now
 *   holds ({@link checkDisjointnessConstraint}), nor a required part with no
 *   live whole ({@link assertRestoredRequiredPartsAttached}), nor one its
 *   identity fold would refuse (the identity hook `assertFoldable`);
 * - an entry that moves its window end is judged by the identity hook the
 *   write runs ({@link applyIdentityWindowEnd}), its note withdrawn — the write
 *   notes it again when it lands.
 *
 * `storedRows` are rows read inside this frame's transaction; an entry whose
 * node has none is read from `target`. When every entry has one, the rows and
 * claims the verdicts read are read for the whole set first
 * ({@link prefetchNodeUpdateSet}).
 */
async function prepareNodeUpdateSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  frame: OperationEntry,
  target: WriteTarget,
  lock: GraphWriteLock,
  sources: Readonly<{
    storedRows?: ReadonlyMap<string, BackendNodeRow>;
    pendingCreates?: readonly NodeCreatePrepared[];
  }> = {},
): Promise<PreparedNodeUpdateSet> {
  const reader = await prefetchNodeUpdateSet(ctx, entries, target, sources);
  const projected = new Map<string, BackendNodeRow>();
  const transitions: NodeClaimTransition[] = [];
  for (const created of sources.pendingCreates ?? []) {
    projected.set(nodeRefKey(created), nodeRowOfPendingCreate(created));
    transitions.push({
      kind: created.kind,
      id: created.id,
      restores: true,
      props: created.validatedProps,
      constraints: created.uniqueConstraints,
    });
  }

  const restored: CompositionNodeRef[] = [];
  const prepared: Omit<NodeUpdateSetEntry, "reservations">[] = [];
  for (const entry of entries) {
    const ref = { kind: entry.input.kind, id: entry.input.id };
    const projection = projected.get(nodeRefKey(ref));
    const row =
      projection === undefined ?
        (sources.storedRows?.get(ref.id) ??
        (await lockNodeRow(target, ctx.graphId, ref.kind, ref.id, "update")))
      : projectedRowAsRead(projection);
    const update = await prepareNodeUpdate(
      ctx,
      entry.input,
      reader,
      nodeUpdateBatchEntryOptions(entry),
      row,
      row === undefined ? undefined : settleNodeUpdateImage(ctx, entry, row),
    );
    if (entry.clearDeleted) {
      restored.push(ref);
      if (row?.deleted_at !== undefined) {
        await checkDisjointnessConstraint(
          { graphId: ctx.graphId, registry: ctx.registry, backend: reader },
          ref.kind,
          ref.id,
        );
      }
    }
    if (nodeWriteMovesWindowEnd(entry.input)) {
      const withdrawWindowEndNote =
        await collectRecordedIdentityTransitionNotes(frame, target, () =>
          applyIdentityWindowEnd(ctx, frame, target, entry.input),
        );
      withdrawWindowEndNote();
    }
    transitions.push(update.work.claimTransition);
    projected.set(nodeRefKey(ref), update.rowAfter);
    prepared.push({
      prepared: update,
      preparedAgainstStoredRow: projection === undefined,
    });
  }

  await assertRestoredRequiredPartsAttached(
    { graphId: ctx.graphId, registry: ctx.registry, lock },
    target,
    restored,
  );
  const restoredFold = await ctx.identity?.assertFoldable(
    frame,
    target,
    restored,
  );
  const reservations = await assertNodeClaimTransitionsAvailable(
    createUniquenessContext(ctx, reader),
    transitions,
  );
  // The pending creates, judged first, take their own claims.
  const pendingCreateCount = sources.pendingCreates?.length ?? 0;
  return {
    entries: prepared.map((entry, index) => ({
      ...entry,
      reservations: requireDefined(reservations[pendingCreateCount + index]),
    })),
    foldsRestoredRows: (restoredFold?.closureReferences.length ?? 0) > 0,
  };
}

/** Writes one entry of a node update set, restoring its fold when it resurrects. */
async function writeNodeUpdateSetEntry<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  entry: NodeUpsertUpdateBatchEntry,
  preparedEntry: NodeUpdateSetEntry,
  restoresFold: boolean | undefined,
): Promise<Node> {
  const { prepared: update, preparedAgainstStoredRow } = preparedEntry;
  // Decide against the folds the earlier restores wrote, before this row's write.
  const foldRestored =
    restoresFold === true ?
      await prepareNodeFold(ctx, frame, target, [
        { kind: entry.input.kind, id: entry.input.id },
      ])
    : undefined;
  const node = await writeNodeRowMovingWindowEnd(
    ctx,
    frame,
    target,
    entry.input,
    async () => {
      if (preparedAgainstStoredRow)
        return writePreparedNodeUpdate(session, update);
      const { kind, id } = entry.input;
      const row = await lockNodeRow(target, ctx.graphId, kind, id, "update");
      if (row === undefined) throw new NodeNotFoundError(kind, id);
      const planned = await prepareNodeUpdate(
        ctx,
        entry.input,
        target,
        nodeUpdateBatchEntryOptions(entry),
        row,
        settleNodeUpdateImage(ctx, entry, row),
      );
      return writePreparedNodeUpdate(session, planned);
    },
  );
  await foldRestored?.("restore");
  return node;
}

/**
 * The claims of a frame's remaining writes that it has to take ahead of them:
 * all of `writes`, which holds each write's own, when other writers can wait
 * for the frame and more than one write takes any, `createCount` inserts
 * included. One write takes its claims in order already; two do not, whether
 * or not they write the same node.
 */
function claimsToReserve(
  target: WriteTarget,
  createCount: number,
  writes: readonly (readonly NodeClaimReservation[])[],
): readonly NodeClaimReservation[] {
  const claiming = writes.filter((claims) => claims.length > 0);
  if (claiming.length === 0 || createCount + claiming.length < 2) return [];
  return writersWaitForEachOther(target) ? claiming.flat() : [];
}

/** {@link claimsToReserve} for a set's updates, noted for each entry. */
function updateClaimsToReserve(
  target: WriteTarget,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  prepared: PreparedNodeUpdateSet,
  others?: Readonly<{
    createCount: number;
    writes: readonly (readonly NodeClaimReservation[])[];
  }>,
): readonly NodeClaimReservation[] {
  const planned = prepared.entries.map(({ reservations }) => reservations);
  const reserved = claimsToReserve(target, others?.createCount ?? 0, [
    ...(others?.writes ?? []),
    ...planned,
  ]);
  if (reserved.length === 0) return reserved;
  for (const [index, { input }] of entries.entries()) {
    const claims = requireDefined(planned[index]);
    if (claims.length === 0) continue;
    const decision = requireDefined(nodeUpdateDecisions.get(input));
    nodeUpdateDecisions.set(input, {
      ...decision,
      reserved: [
        ...(decision.reserved ?? []),
        { image: decision.image, claims },
      ],
    });
  }
  return reserved;
}

/**
 * Gives back what was reserved for entries that were then planned afresh,
 * because the row they were written over was not the one they were judged
 * against: a claim that the writes, as they were made, leave the node without.
 * An entry written by the image it was judged by leaves nothing to give back.
 */
async function releaseReplannedClaims<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  entries: readonly NodeUpsertUpdateBatchEntry[],
): Promise<void> {
  const decisions = entries.flatMap(({ input }) => {
    const decision = nodeUpdateDecisions.get(input);
    return decision === undefined ? [] : [decision];
  });
  const replanned = decisions.flatMap(({ image, reserved = [] }) =>
    reserved.flatMap((plan) => (plan.image === image ? [] : plan.claims)),
  );
  if (replanned.length === 0) return;
  // Each image is the one its entry was written by, over the row it names.
  const written = decisions.flatMap(({ stored, image }) =>
    image.success ?
      [
        nodeClaimTransition(
          stored,
          image.data.existingProps,
          image.data.validatedProps,
          getNodeRegistration(ctx.graph, stored.kind).unique ?? [],
        ),
      ]
    : [],
  );
  await session.releaseReservedNodeClaims(
    reservationsNotOwed(ctx.registry, written, replanned),
  );
}

/** The claims each of a create batch's resurrections takes, after its inserts. */
function resurrectionClaims<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  resurrections: readonly NodeCreatePrepared[],
): readonly (readonly NodeClaimReservation[])[] {
  return resurrections.map((prepared) =>
    nodeCreateClaimReservations(ctx, {
      kind: prepared.kind,
      id: prepared.id,
      props: prepared.validatedProps,
      constraints: prepared.uniqueConstraints,
    }),
  );
}

/**
 * Writes a set of node updates, every one of them prepared before the first
 * is written ({@link prepareNodeUpdateSet}), and CONVERGES as
 * {@link performNodeUpdateWithResurrectionRecovery} does for one: when an
 * entry's predicated UPDATE matched nothing and its row is still there, the
 * entries not yet written are prepared again — all of them, before the next
 * write — against the rows actually there, the moved entry as an ordinary
 * update when its row is live, or as a resurrection again when it was one and
 * its row is still deleted, and the set carries on from it. Each entry gets the one retry the single-row path gives it.
 *
 * The claims of several nodes are taken together before the first row, in the
 * order every write takes them ({@link claimsToReserve}); each row's own write
 * then finds them held. A set that fails after that commits nothing: a failed
 * row write ends the transaction.
 */
async function writeNodeUpdateSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  lock: GraphWriteLock,
  storedRows: ReadonlyMap<string, BackendNodeRow> | undefined,
  preparedSet?: PreparedNodeUpdateSet,
): Promise<readonly Node[]> {
  const nodes: Node[] = [];
  const protectUntrustedAttempt =
    operationMayReachUntrustedMember(frame) &&
    !isSavepointlessSession(target) &&
    ctx.statementExecution.supported;
  // Per retried entry, whether its retry still resurrects: only an entry
  // allowed to, whose row a peer left deleted again after it was read.
  const retriedEntries = new Map<number, boolean>();
  // `let` earns its place: once a row moved, the rows read before the first
  // write no longer describe the entries still to be written.
  let rows = storedRows;
  let current = preparedSet;
  while (nodes.length < entries.length) {
    const written = nodes.length;
    const remaining = entries.slice(written).map((entry, offset) =>
      retriedEntries.has(written + offset) ?
        {
          ...entry,
          clearDeleted: retriedEntries.get(written + offset) === true,
        }
      : entry,
    );
    const prepared =
      current ??
      (await prepareNodeUpdateSet(ctx, remaining, frame, target, lock, {
        ...(rows === undefined ? {} : { storedRows: rows }),
      }));
    current = undefined;
    const reserved = updateClaimsToReserve(target, remaining, prepared);
    if (reserved.length > 0) await session.reserveNodeClaims(reserved);
    try {
      for (const [offset, entry] of remaining.entries()) {
        const preparedEntry = requireDefined(prepared.entries[offset]);
        const restoresFold = requireDefined(
          entries[written + offset],
        ).clearDeleted;
        const node =
          protectUntrustedAttempt ?
            await runRecordedTransactionSavepoint(
              frame,
              target,
              ctx.statementExecution,
              `tg_node_update_set_attempt_${written + offset}`,
              async () => ({
                action: "release",
                value: await writeNodeUpdateSetEntry(
                  ctx,
                  session,
                  frame,
                  target,
                  entry,
                  preparedEntry,
                  restoresFold,
                ),
              }),
              "s4-attempt",
            )
          : await writeNodeUpdateSetEntry(
              ctx,
              session,
              frame,
              target,
              entry,
              preparedEntry,
              restoresFold,
            );
        nodes.push(node);
      }
    } catch (error) {
      if (!mayContinue(frame)) throw error;
      if (!isNodeUpdateNoRowError(error)) throw error;
      const movedIndex = nodes.length;
      const moved = requireDefined(entries[movedIndex]).input;
      if (retriedEntries.has(movedIndex))
        throw nodeUpdateRaceError(moved, error);
      const row = await target.getNode(ctx.graphId, moved.kind, moved.id);
      const resurrects = requireDefined(entries[movedIndex]).clearDeleted;
      if (row === undefined || (row.deleted_at !== undefined && !resurrects)) {
        throw new NodeNotFoundError(moved.kind, moved.id);
      }
      retriedEntries.set(
        movedIndex,
        resurrects && row.deleted_at !== undefined,
      );
      rows = undefined;
    }
  }
  return nodes;
}

/**
 * The error a caller sees when a node update exhausts its attempts, or fails
 * with something that is not the zero-row sentinel.
 *
 * A non-sentinel error passes through untouched. The sentinel does not: it says
 * "the statement matched nothing", which after {@link NODE_UPDATE_ATTEMPTS}
 * rounds means a peer is replacing this row faster than this writer can read
 * it. That is a contention fact, and it is reported as one rather than as a
 * missing node — the node is present, it just is not staying still.
 */
function nodeUpdateRaceError(
  input: Readonly<{ kind: string; id: string }>,
  error: unknown,
): unknown {
  if (!isNodeUpdateNoRowError(error)) return error;
  return new DatabaseOperationError(
    `Node update for ${input.kind} "${input.id}" could not be applied to a stable row after ${NODE_UPDATE_ATTEMPTS} attempts: the row was written by another session, or removed and recreated, between each read and its write. A concurrent writer is rewriting this node faster than it can be read; serialize the writers, or retry.`,
    {
      operation: "update",
      entity: "node",
      attempted: [{ kind: input.kind, id: input.id }],
    },
    { cause: error },
  );
}

// ============================================================
// Shared Batch Preparation
//
// Both returning and non-returning batch creates share the same
// validate-and-register loop. This extracts it.
// ============================================================

/**
 * Primes the batch validation caches with batched reads: one `getNodes`
 * per kind for existence probes and one `checkUniqueBatch` per
 * (constraint, kind) for uniqueness pre-checks. The per-row checks in
 * {@link finishNodeCreatePreparation} then hit memory instead of issuing
 * one probe per row. Backends without the batch primitives skip priming
 * and keep the per-row fallback.
 */
export async function primeBatchValidationCaches(
  ctx: Readonly<{
    graphId: string;
    registry: KindRegistry;
    batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
    uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  }>,
  drafts: readonly NodeCreateDraft[],
  backend: WriteTarget,
  seams: Readonly<{
    seedNodeRow: (kind: string, id: string, row: CachedNodeRow) => void;
    seedUniqueRow: (
      kind: string,
      constraintName: string,
      key: string,
      row: CachedUniqueRow,
    ) => void;
  }>,
  /**
   * `"update"` when an existing row the drafts name is updated from the row
   * primed here (import's `onConflict: "update"`): the prime is then that
   * update's planning read, taken through {@link lockNodeRowsById}.
   */
  purpose: "create" | "update" = "create",
): Promise<void> {
  const boundGetNodes = bindExtraIfReachable(
    backend,
    ctx.batchPointRead.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  if (boundGetNodes !== undefined || purpose === "update") {
    const idsByKind = new Map<string, Set<string>>();
    for (const draft of drafts) {
      // Generated ids follow the same insert-first contract as the singleton
      // create path: there is no existing row to classify or resurrect, and a
      // vanishingly unlikely primary-key collision is authoritatively refused
      // by the INSERT. Priming those ids performed a guaranteed-empty read and
      // added one transport exchange to every generated-id bulk create.
      if (!draft.idProvided) continue;
      const ids = idsByKind.get(draft.kind) ?? new Set<string>();
      ids.add(draft.id);
      idsByKind.set(draft.kind, ids);
    }
    for (const [kind, ids] of idsByKind) {
      const orderedIds = [...ids];
      const readRows = async (): Promise<
        ReadonlyMap<string, BackendNodeRow>
      > => {
        if (boundGetNodes === undefined) {
          return getNodeRowsByIds(
            backend,
            ctx.batchPointRead,
            ctx.graphId,
            kind,
            orderedIds,
          );
        }
        const rows = await boundGetNodes.getNodes(
          ctx.graphId,
          kind,
          orderedIds,
        );
        return new Map(rows.map((row) => [row.id, row]));
      };
      const rowsById =
        purpose === "update" ?
          await lockNodeRowsById(
            backend,
            ctx.graphId,
            kind,
            orderedIds,
            "update",
            readRows,
            ctx.batchPointRead,
          )
        : await readRows();
      for (const id of orderedIds) {
        seams.seedNodeRow(kind, id, rowsById.get(id));
      }
    }
  }

  await primeUniqueClaims(
    ctx,
    drafts.map((draft) => ({ ...draft, props: draft.validatedProps })),
    backend,
    seams.seedUniqueRow,
  );
}

/** A node about to hold `props`, whose unique keys are to be probed. */
type UniqueClaimant = Readonly<{
  kind: string;
  id: string;
  props: Record<string, unknown>;
  uniqueConstraints: readonly UniqueConstraint[];
}>;

/** The uniqueness half of {@link primeBatchValidationCaches}. */
async function primeUniqueClaims(
  ctx: Readonly<{
    graphId: string;
    registry: KindRegistry;
    uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  }>,
  claimants: readonly UniqueClaimant[],
  backend: WriteTarget,
  seedUniqueRow: (
    kind: string,
    constraintName: string,
    key: string,
    row: CachedUniqueRow,
  ) => void,
): Promise<void> {
  const boundCheckUniqueBatch = bindExtraIfReachable(
    backend,
    ctx.uniqueSidecarBatch.extras.checkUniqueBatch,
    UNIQUE_SIDECAR_BATCH.id,
  );
  if (boundCheckUniqueBatch === undefined) return;
  const groups = groupNodeUniquenessProbes(
    ctx.registry,
    claimants.map(({ kind, id, props, uniqueConstraints }) => ({
      kind,
      entries: nodeClaimEntries(
        ctx.registry,
        kind,
        id,
        props,
        uniqueConstraints,
        "create",
      ),
    })),
  );
  for (const group of groups) {
    const rows = await boundCheckUniqueBatch.checkUniqueBatch({
      graphId: ctx.graphId,
      nodeKind: group.nodeKind,
      constraintName: group.constraintName,
      keys: group.keys,
    });
    const rowsByKey = new Map(rows.map((row) => [row.key, row]));
    for (const key of group.keys) {
      seedUniqueRow(
        group.nodeKind,
        group.constraintName,
        key,
        rowsByKey.get(key),
      );
    }
  }
}

async function prepareBatchCreates<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  backend: WriteTarget,
  options?: NodeCreateInternalOptions,
): Promise<readonly NodeCreatePrepared[]> {
  const {
    reader: validationBackend,
    registerPendingNode,
    registerPendingUniqueEntries,
    seedNodeRow,
    seedUniqueRow,
  } = createNodeBatchValidationSeams(ctx.graphId, ctx.registry, backend);

  // Pass 1 (synchronous): validate every input and assign ids. This
  // surfaces a later row's validation error before an earlier row's
  // constraint error — both fail the whole batch, so ordering across
  // error categories is not part of the contract.
  const drafts = inputs.map((input) =>
    draftNodeCreate(ctx, input, input.id ?? generateId(), options),
  );

  await primeBatchValidationCaches(ctx, drafts, backend, {
    seedNodeRow,
    seedUniqueRow,
  });

  // Pass 2: per-row constraint checks against the primed caches, in input
  // order, registering pendings so later rows see earlier ones.
  const preparedCreates: NodeCreatePrepared[] = [];
  for (const draft of drafts) {
    const prepared = await finishNodeCreatePreparation(
      ctx,
      draft,
      validationBackend,
      false,
    );
    preparedCreates.push(prepared);
    registerPendingNode(prepared.insertParams);
    registerPendingUniqueEntries(
      prepared.kind,
      prepared.id,
      prepared.validatedProps,
      prepared.uniqueConstraints,
    );
  }

  return preparedCreates;
}

/**
 * Prepares the closed atomic node-batch shape without any external reads.
 *
 * The draft and claim planners remain the owners of validation and claim
 * semantics. The atomic backend owns row-state semantics, so this preparation
 * records the caller/generated source for every id and rejects duplicate
 * (graph, kind, id) inputs before dispatch.
 */
async function prepareAtomicBatchCreates<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  backend: WriteTarget,
  options?: NodeCreateInternalOptions,
): Promise<readonly NodeCreatePrepared[]> {
  const drafts = inputs.map((input) =>
    draftNodeCreate(ctx, input, input.id ?? generateId(), options),
  );

  const seen = new Set<string>();
  for (const draft of drafts) {
    const key = buildNodeCacheKey(ctx.graphId, draft.kind, draft.id);
    if (seen.has(key)) {
      throw createAlreadyExistsError("node", draft.kind, draft.id);
    }
    seen.add(key);
  }

  return settleAll(
    drafts.map((draft) => async () => {
      const claimPlan = planNodeCreateClaims(ctx, {
        kind: draft.kind,
        id: draft.id,
        props: draft.validatedProps,
        constraints: draft.uniqueConstraints,
      });
      return finishNodeCreatePreparation(
        ctx,
        draft,
        backend,
        false,
        "atomic-batch",
        claimPlan,
      );
    }),
  );
}

function atomicNodeBatchEntries(
  preparedCreates: readonly NodeCreatePrepared[],
  claimSupport: AtomicNodeClaimSupport | undefined,
): readonly AtomicNodeBatchEntry[] | undefined {
  const entries: AtomicNodeBatchEntry[] = [];
  const ownerByClaimTarget = new Map<
    string,
    Readonly<{ kind: string; id: string }>
  >();
  for (const prepared of preparedCreates) {
    const projections = resolveAtomicNodeProjections(
      prepared.nodeKind.schema,
      prepared.validatedProps,
      { omitEmbeddingDeletes: !prepared.idProvided },
    );
    if (prepared.claimPlan.claims.length === 0) {
      entries.push({
        idSource: prepared.idProvided ? "caller" : "generated",
        params: prepared.insertParams,
        projections,
      });
      continue;
    }

    const rephased = rephaseAtomicNodeClaimPlan(
      {
        entity: "node",
        params: prepared.insertParams,
        idGenerated: !prepared.idProvided,
        mode: { kind: "ordinary" },
        claims: prepared.claimPlan.claims,
        projections: [],
      },
      claimSupport,
    );
    if (rephased === undefined) return;
    for (const claim of rephased.claims) {
      const targetKey = encodeTupleKey([
        prepared.insertParams.graphId,
        claim.axis,
        claim.constraintName,
        claim.key,
      ]);
      const existingOwner = ownerByClaimTarget.get(targetKey);
      if (existingOwner !== undefined) {
        const error = new UniquenessError({
          constraintName: claim.constraintName,
          kind: existingOwner.kind,
          existingId: existingOwner.id,
          newId: prepared.id,
          fields:
            claim.verdict.kind === "uniqueness" ? claim.verdict.fields : [],
          axis: claim.axis,
        });
        refuseNodeCreateClaimError(error, prepared.claimPlan);
      }
      ownerByClaimTarget.set(targetKey, {
        kind: prepared.kind,
        id: prepared.id,
      });
    }
    entries.push({
      idSource: prepared.idProvided ? "caller" : "generated",
      params: prepared.insertParams,
      claims: rephased.claims,
      projections,
    });
  }
  if (
    entries.some(
      (entry) => !supportsAtomicNodeClaims(claimSupport, entry.claims ?? []),
    )
  ) {
    return;
  }
  return entries;
}

/**
 * Validates a replacement document once for both atomic and portable paths.
 * The portable update carries this complete postimage through its internal
 * replacement marker instead of parsing or merging it again.
 */
export function prepareNodeReplacement<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  props: Record<string, unknown>,
): Record<string, unknown> {
  const schema = getNodeRegistration(ctx.graph, kind).type.schema;
  return validateStoredNodeProps(schema, props, { kind, operation: "update" });
}

/**
 * The frame the portable `bulkReplaceById` runs in: its partition read, which
 * locks every member row it finds for the update planned from it
 * (`lockNodeRowsById` with `"update"`), runs as this frame's row work, after
 * the frame has taken the fences.
 *
 * ## The one lock order
 *
 * Schema-version fence, then the per-graph write fence, then the identity
 * lock, then node row locks — the order every managed write takes
 * (`write-transaction.ts`, "Lock order"). An ordinary update takes the graph
 * fence in its frame before its planning read locks its row; a replacement
 * that locked its rows first and reached the graph fence only when its create
 * or update batch opened its frame held a row while waiting for the fence
 * that update held, and the update waited for the row: a deadlock. Here the
 * fences come first, and the batches the row work runs join this frame's
 * session and work under the graph fence token it acquired.
 *
 * The plan folds every fence a member's write can owe — a create, an update,
 * and the restore a tombstone's resurrection owes — so the frame takes the
 * graph fence exactly when one of the batches it runs would; identity
 * participates whenever the graph has identity, since every member states its
 * id.
 */
export function runNodeReplacementPartitionFrame<G extends GraphDef, T>(
  ctx: NodeOperationContext<G>,
  kind: string,
  entry: OperationEntry,
  rowWork: (frame: OperationEntry) => Promise<T>,
): Promise<T> {
  return runWritePlan(
    nodeWritePlanContext(ctx),
    nodeBatchWritePlan(
      [
        nodeRestoreNeedsConstraintFence(ctx.registry, kind),
        nodeFencesConstraintProbe(ctx, kind, "create"),
        nodeFencesConstraintProbe(ctx, kind, "update"),
      ],
      nodeRequiresIdentityLock(ctx),
    ),
    entry,
    ({ frame }) => rowWork(frame),
    // The frame itself writes nothing: each batch its row work runs is a
    // frame of its own and reports its own write, so this one must not
    // advance the revision clock a second time.
    { didWrite: frameWritesNothing },
  );
}

function frameWritesNothing(): boolean {
  return false;
}

/**
 * Attempts one read-free, schema-fenced replacement program.
 *
 * `unsupported` proves that no SQL ran; the collection then enters the full
 * portable upsert path with the replacement patches prepared above.
 */
export async function executeNodeReplacementBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  items: readonly Readonly<{ id: string; props: Record<string, unknown> }>[],
  entry: OperationEntry,
): Promise<ResolvedMutationSetAttempt<readonly Node[]>> {
  const backend = operationEntryBackend(entry);
  // Every write this entry point makes is a node update planned from a read
  // row: refused before any statement on a backend that cannot bind it to
  // that row (`assertNodeUpdatePreconditionSupported`). The program reads
  // nothing before it writes and decides its claims inside its one atomic
  // submission, so a claimed kind needs no held read here; the portable
  // fallback, which does read first, is refused for one by the collection
  // (`assertUpdateSupported`) before its partition read.
  assertNodeUpdatePreconditionSupported(backend);
  if (items.length === 0) return appliedResolvedMutationSet([]);
  const program = resolveAtomicNodeReplacementBatchProgram({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    kind,
    entryCount: items.length,
    schemaVersion: ctx.schemaVersion,
    identityEnabled: ctx.identity !== undefined,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  });
  if (program === undefined) return unsupportedResolvedMutationSet();
  const { executor, releaseClaims } = program;

  const inputs = items.map((item) => ({
    kind,
    id: item.id,
    props: item.props,
  }));
  const preparedCreates = await prepareAtomicBatchCreates(
    ctx,
    inputs,
    backend,
    { propsPreValidated: true },
  );
  const createEntries = atomicNodeBatchEntries(
    preparedCreates,
    executor.claimSupport,
  );
  if (createEntries === undefined) return unsupportedResolvedMutationSet();
  const entries: readonly AtomicNodeReplacementEntry[] = createEntries.map(
    ({ params, claims, projections }) => ({
      params,
      ...(claims === undefined ? {} : { claims }),
      ...(projections === undefined ? {} : { projections }),
    }),
  );
  if (executor.accepts?.(entries) === false) {
    return unsupportedResolvedMutationSet();
  }
  const returnedRows = await withAtomicNodeClaimTranslation(
    backend,
    "node.bulkReplaceById",
    preparedCreates,
    () =>
      executor({
        entries,
        releaseClaims,
        schemaFence: {
          graphId: ctx.graphId,
          expectedVersion: requireDefined(ctx.schemaVersion),
        },
      }),
  );
  if (returnedRows.length === 0) {
    await diagnoseAtomicNodeBatchNoRow(
      ctx,
      backend,
      preparedCreates,
      "replace",
    );
  }
  if (returnedRows.length !== items.length) {
    throw new DatabaseOperationError(
      "Atomic node replacement returned a partial result.",
      {
        operation: "upsert",
        entity: "node",
        attempted: items.map((item) => ({ kind, id: item.id })),
      },
    );
  }
  memoizeLeasedSchemaFence(ctx, entry);
  return appliedResolvedMutationSet(
    restoreAtomicNodeBatchRows(ctx.graphId, preparedCreates, returnedRows).map(
      (row) => rowToNode(row),
    ),
  );
}

async function withAtomicNodeClaimTranslation<TResult>(
  backend: StatementBackend,
  operation: string,
  preparedCreates: readonly NodeCreatePrepared[],
  execute: () => Promise<TResult>,
): Promise<TResult> {
  try {
    return await execute();
  } catch (error) {
    refuseNodeCreateClaimError(
      reportAtomicProgramFailure(backend, operation, error),
      {
        entries: preparedCreates.flatMap(
          (prepared) => prepared.claimPlan.entries,
        ),
        claims: preparedCreates.flatMap(
          (prepared) => prepared.claimPlan.claims,
        ),
        verdicts: preparedCreates.flatMap(
          (prepared) => prepared.claimPlan.verdicts,
        ),
      },
    );
  }
}

/** Bounds concurrent custom-backend reads on the exceptional diagnosis path. */
const ATOMIC_NODE_CLAIM_DIAGNOSTIC_WINDOW_SIZE = 32;
/** Keeps optional custom getNodes ports below legacy SQLite bind ceilings. */
const ATOMIC_NODE_CLAIM_DIAGNOSTIC_BATCH_SIZE = 512;

type AtomicNodeClaimDiagnosticVerdict =
  Readonly<{ kind: "clear" }> | Readonly<{ kind: "refusal"; error: unknown }>;

const ATOMIC_NODE_CLAIM_CLEAR = { kind: "clear" } as const;

async function captureAtomicNodeClaimDiagnosticVerdicts(
  preparedCreates: readonly NodeCreatePrepared[],
  diagnose: (prepared: NodeCreatePrepared) => Promise<void>,
): Promise<readonly AtomicNodeClaimDiagnosticVerdict[]> {
  return settleAll(
    preparedCreates.map((prepared) => async () => {
      try {
        await diagnose(prepared);
        return ATOMIC_NODE_CLAIM_CLEAR;
      } catch (error) {
        return { kind: "refusal" as const, error };
      }
    }),
  );
}

async function runAtomicNodeClaimDiagnosticGroups<T>(
  groups: readonly T[],
  read: (group: T) => Promise<void>,
): Promise<void> {
  for (const window of chunk(
    groups,
    ATOMIC_NODE_CLAIM_DIAGNOSTIC_WINDOW_SIZE,
  )) {
    await settleAll(window.map((group) => async () => read(group)));
  }
}

async function diagnoseAtomicNodeIdentity<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  preparedCreates: readonly NodeCreatePrepared[],
): Promise<readonly AtomicNodeClaimDiagnosticVerdict[]> {
  const boundGetNodes = bindExtraIfReachable(
    backend,
    ctx.batchPointRead.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  if (boundGetNodes === undefined) {
    return captureAtomicNodeClaimDiagnosticVerdicts(
      preparedCreates,
      async (prepared) => {
        const existing = await backend.getNode(
          ctx.graphId,
          prepared.kind,
          prepared.id,
        );
        if (isLiveNodeRowPresent(existing))
          throw createAlreadyExistsError("node", prepared.kind, prepared.id);
      },
    );
  }

  const idsByKind = new Map<string, Set<string>>();
  for (const prepared of preparedCreates) {
    const ids = idsByKind.get(prepared.kind) ?? new Set<string>();
    ids.add(prepared.id);
    idsByKind.set(prepared.kind, ids);
  }
  const occupiedReferences = new Set<string>();
  await runAtomicNodeClaimDiagnosticGroups(
    [...idsByKind],
    async ([kind, ids]) => {
      for (const idsWindow of chunk(
        [...ids],
        ATOMIC_NODE_CLAIM_DIAGNOSTIC_BATCH_SIZE,
      )) {
        const rows = await boundGetNodes.getNodes(ctx.graphId, kind, idsWindow);
        for (const row of rows) {
          if (isLiveNodeRow(row))
            occupiedReferences.add(nodeRefKey({ kind: row.kind, id: row.id }));
        }
      }
    },
  );
  return preparedCreates.map((prepared) =>
    (
      occupiedReferences.has(
        nodeRefKey({ kind: prepared.kind, id: prepared.id }),
      )
    ) ?
      {
        kind: "refusal",
        error: createAlreadyExistsError("node", prepared.kind, prepared.id),
      }
    : ATOMIC_NODE_CLAIM_CLEAR,
  );
}

async function diagnoseAtomicNodeDisjointness<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  preparedCreates: readonly NodeCreatePrepared[],
): Promise<readonly AtomicNodeClaimDiagnosticVerdict[]> {
  const boundGetNodes = bindExtraIfReachable(
    backend,
    ctx.batchPointRead.extras.getNodes,
    BATCH_POINT_READ.id,
  );
  const constraintContext: ConstraintContext = {
    graphId: ctx.graphId,
    registry: ctx.registry,
    backend,
  };
  if (boundGetNodes === undefined) {
    return captureAtomicNodeClaimDiagnosticVerdicts(
      preparedCreates,
      async (prepared) =>
        checkDisjointnessConstraint(
          constraintContext,
          prepared.kind,
          prepared.id,
        ),
    );
  }

  type DisjointReadGroup = Readonly<{ kind: string; ids: Set<string> }>;
  const disjointKindsByInput = preparedCreates.map((prepared) =>
    ctx.registry.getDisjointKinds(prepared.kind),
  );
  const groupsByKind = new Map<string, DisjointReadGroup>();
  for (const [index, prepared] of preparedCreates.entries()) {
    for (const kind of requireDefined(disjointKindsByInput[index])) {
      const group = groupsByKind.get(kind) ?? { kind, ids: new Set<string>() };
      group.ids.add(prepared.id);
      groupsByKind.set(kind, group);
    }
  }

  const rowsByReference = new Map<string, BackendNodeRow>();
  await runAtomicNodeClaimDiagnosticGroups(
    [...groupsByKind.values()],
    async (group) => {
      const rows = await boundGetNodes.getNodes(ctx.graphId, group.kind, [
        ...group.ids,
      ]);
      for (const row of rows) {
        rowsByReference.set(nodeRefKey({ kind: row.kind, id: row.id }), row);
      }
    },
  );

  return preparedCreates.map((prepared, index) => {
    for (const conflictingKind of requireDefined(disjointKindsByInput[index])) {
      const row = rowsByReference.get(
        nodeRefKey({ kind: conflictingKind, id: prepared.id }),
      );
      if (!isLiveNodeRowPresent(row)) continue;
      const error = checkDisjointness(
        prepared.id,
        prepared.kind,
        [conflictingKind],
        ctx.registry,
      );
      if (error !== undefined) return { kind: "refusal" as const, error };
    }
    return ATOMIC_NODE_CLAIM_CLEAR;
  });
}

async function diagnoseAtomicNodeUniqueness<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  preparedCreates: readonly NodeCreatePrepared[],
): Promise<readonly AtomicNodeClaimDiagnosticVerdict[]> {
  const boundCheckUniqueBatch = bindExtraIfReachable(
    backend,
    ctx.uniqueSidecarBatch.extras.checkUniqueBatch,
    UNIQUE_SIDECAR_BATCH.id,
  );
  const uniquenessContext = createUniquenessContext(ctx, backend);
  if (boundCheckUniqueBatch === undefined) {
    return captureAtomicNodeClaimDiagnosticVerdicts(
      preparedCreates,
      async (prepared) =>
        checkUniquenessConstraints(
          uniquenessContext,
          prepared.kind,
          prepared.id,
          prepared.validatedProps,
          prepared.uniqueConstraints,
        ),
    );
  }

  const probeItems = preparedCreates.map((prepared) => ({
    kind: prepared.kind,
    entries: nodeClaimEntries(
      ctx.registry,
      prepared.kind,
      prepared.id,
      prepared.validatedProps,
      prepared.uniqueConstraints,
      "create",
    ),
  }));
  const groups = groupNodeUniquenessProbes(ctx.registry, probeItems);

  const rowsByTarget = new Map<string, UniqueRow>();
  await runAtomicNodeClaimDiagnosticGroups(groups, async (group) => {
    const rows = await boundCheckUniqueBatch.checkUniqueBatch({
      graphId: ctx.graphId,
      nodeKind: group.nodeKind,
      constraintName: group.constraintName,
      keys: group.keys,
    });
    for (const row of rows) {
      rowsByTarget.set(
        encodeTupleKey([group.nodeKind, group.constraintName, row.key]),
        row,
      );
    }
  });

  return settleAll(
    preparedCreates.map((prepared, index) => async () => {
      for (const entry of requireDefined(probeItems[index]).entries) {
        if (!isUniquenessClaimEntry(entry)) continue;
        try {
          await probeUniqueKey(
            uniquenessContext,
            prepared.kind,
            prepared.id,
            entry,
            (nodeKind, claimEntry) =>
              rowsByTarget.get(
                encodeTupleKey([
                  nodeKind,
                  claimEntry.constraintName,
                  claimEntry.key,
                ]),
              ),
          );
        } catch (error) {
          return { kind: "refusal" as const, error };
        }
      }
      return ATOMIC_NODE_CLAIM_CLEAR;
    }),
  );
}

/**
 * Diagnoses a database-enforced all-or-nothing claim refusal after rollback.
 *
 * The atomic program deliberately reports only the rollback sentinel: claim
 * ownership is read again from committed state so a successful sibling chunk
 * can never be mistaken for permission to commit. These are the same portable
 * verdict owners used outside the native program, preserving their typed errors
 * and input order on the failure-only path.
 */
async function diagnoseAtomicNodeBatchNoRow<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  preparedCreates: readonly NodeCreatePrepared[],
  operation: "create" | "replace",
): Promise<never> {
  await diagnoseFusedSchemaFenceNoRow(ctx, backend);
  const hasSetOrientedDiagnosis =
    bindExtraIfReachable(
      backend,
      ctx.batchPointRead.extras.getNodes,
      BATCH_POINT_READ.id,
    ) !== undefined &&
    bindExtraIfReachable(
      backend,
      ctx.uniqueSidecarBatch.extras.checkUniqueBatch,
      UNIQUE_SIDECAR_BATCH.id,
    ) !== undefined;
  const diagnosticWindows =
    hasSetOrientedDiagnosis ?
      [preparedCreates]
    : chunk(preparedCreates, ATOMIC_NODE_CLAIM_DIAGNOSTIC_WINDOW_SIZE);
  for (const window of diagnosticWindows) {
    // A replacement expects its ID to exist. Creates diagnose ID and claim
    // verdicts for the same window, then report the first input's refusal.
    const identityVerdicts =
      operation === "create" ?
        await diagnoseAtomicNodeIdentity(ctx, backend, window)
      : window.map(() => ATOMIC_NODE_CLAIM_CLEAR);
    const [disjointnessVerdicts, uniquenessVerdicts] =
      hasSetOrientedDiagnosis ?
        await settleAll([
          () => diagnoseAtomicNodeDisjointness(ctx, backend, window),
          () => diagnoseAtomicNodeUniqueness(ctx, backend, window),
        ])
      : [
          await diagnoseAtomicNodeDisjointness(ctx, backend, window),
          await diagnoseAtomicNodeUniqueness(ctx, backend, window),
        ];
    for (const [index] of window.entries()) {
      const identity = requireDefined(identityVerdicts[index]);
      if (identity.kind === "refusal") throw identity.error;
      const disjointness = requireDefined(disjointnessVerdicts[index]);
      if (disjointness.kind === "refusal") throw disjointness.error;
      const uniqueness = requireDefined(uniquenessVerdicts[index]);
      if (uniqueness.kind === "refusal") throw uniqueness.error;
    }
  }
  throw new DatabaseOperationError(
    "Atomic node batch returned no postimages, but current schema-fence and " +
      "claim state do not explain the refusal. Database state may have " +
      "changed after the atomic program rolled back.",
    {
      operation: "insert",
      entity: "node",
      attempted: preparedCreates.map((prepared) => ({
        kind: prepared.kind,
        id: prepared.id,
      })),
    },
  );
}

/**
 * The backend may return rows in any order. Validate the complete result set
 * before restoring caller order so a malformed native result cannot silently
 * attach one returned payload to another input.
 */
function restoreAtomicNodeBatchRows(
  graphId: string,
  preparedCreates: readonly NodeCreatePrepared[],
  returnedRows: readonly BackendNodeRow[],
): readonly BackendNodeRow[] {
  const rowsByReference = new Map<string, BackendNodeRow>();
  for (const row of returnedRows) {
    if (row.graph_id !== graphId) {
      throw new CompilerInvariantError(
        "Atomic node batch returned a row for the wrong graph.",
        { expectedGraphId: graphId, actualGraphId: row.graph_id },
      );
    }
    const key = nodeRefKey({ kind: row.kind, id: row.id });
    if (rowsByReference.has(key)) {
      throw new CompilerInvariantError(
        "Atomic node batch returned duplicate node references.",
        { kind: row.kind, id: row.id },
      );
    }
    rowsByReference.set(key, row);
  }

  return preparedCreates.map((prepared) => {
    const row = rowsByReference.get(
      nodeRefKey({ kind: prepared.kind, id: prepared.id }),
    );
    if (row === undefined) {
      throw new CompilerInvariantError(
        "Atomic node batch omitted a written node row.",
        { kind: prepared.kind, id: prepared.id },
      );
    }
    return row;
  });
}

type CreatePartition = Readonly<{
  inserts: readonly NodeCreatePrepared[];
  resurrections: readonly NodeCreatePrepared[];
}>;

/**
 * Splits prepared creates into fresh inserts and tombstone resurrections.
 *
 * Purely in-memory: preparation already read each id's row under this write
 * lock (batched through `getNodes` when the backend has it, per-row through
 * the validation cache otherwise) and carried it on the prepared record, so
 * routing costs no additional round trip.
 */
function partitionCreates(
  preparedCreates: readonly NodeCreatePrepared[],
): CreatePartition {
  const inserts: NodeCreatePrepared[] = [];
  const resurrections: NodeCreatePrepared[] = [];

  for (const prepared of preparedCreates) {
    if (prepared.tombstone === undefined) {
      inserts.push(prepared);
    } else {
      resurrections.push(prepared);
    }
  }
  return { inserts, resurrections };
}

/**
 * What a portable create batch's frame holds before its first claim
 * ({@link holdCreateBatchRows}): the stored row of every paired update, and
 * of every create landing on a tombstone, as the held read returned it.
 */
type HeldCreateBatchRows = Readonly<{
  pairedUpdates: readonly NodeUpsertUpdateBatchEntry[];
}>;

/**
 * THE owner of a portable create batch's row-before-claim order. Every stored
 * row the frame will write without having minted it — each tombstone a create
 * lands on, and each row a paired update (`NodeCreateBatchOptions`) is planned
 * from when its caller read it unheld — is read here through the held read
 * (`lockNodeRowsById` with `"update"`): kind by kind in code-point order, ids
 * in code-point order within a kind, after the frame's fences and before the
 * batch issues any claim. A writer that holds one of these rows while it
 * waits on a key this batch would claim therefore finds the batch waiting on
 * the row, not holding the key.
 *
 * Every decision that depends on those rows is then taken against them before
 * the first write. A tombstone another session revived since preparation read
 * it is refused as a create of an existing node, and one hard deleted since is
 * refused as the resurrection's own disappeared-tombstone error. A paired
 * update is returned planned from its held row (an entry whose row is gone
 * carries none, and its preparation reports it missing), so the create
 * batch's preflight of the paired updates judges the rows they will write.
 *
 * Where writers serialize the read takes no lock and the rows the caller read
 * stand: the write transaction has held the writer slot since that read.
 */
async function holdCreateBatchRows<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  frame: OperationEntry,
  resurrections: readonly NodeCreatePrepared[],
  pairedUpdates: readonly NodeUpsertUpdateBatchEntry[],
  pairedUpdatesHeld: boolean,
): Promise<HeldCreateBatchRows> {
  const unheld = groupNodeRowsByKind([
    ...resurrections.map((prepared) => requireDefined(prepared.tombstone)),
    ...(pairedUpdatesHeld ?
      []
    : pairedUpdates.flatMap((update) =>
        update.existing === undefined ? [] : [update.existing],
      )),
  ]);
  if (unheld.size === 0) return { pairedUpdates };

  const heldByKind = await holdNodeRowsByKind(
    frame,
    ctx.graphId,
    unheld,
    ctx.batchPointRead,
  );
  const held = {
    get: (ref: Readonly<{ kind: string; id: string }>) =>
      heldByKind.get(ref.kind)?.get(ref.id),
  };

  for (const prepared of resurrections) {
    const row = held.get(prepared);
    if (row === undefined) {
      throw new DatabaseOperationError(
        `Node tombstone disappeared before resurrection: ${prepared.kind} ${prepared.id}`,
        { operation: "update", entity: "node" },
      );
    }
    if (row.deleted_at === undefined) {
      throw createAlreadyExistsError("node", prepared.kind, prepared.id);
    }
  }
  if (pairedUpdatesHeld) return { pairedUpdates };
  return {
    pairedUpdates: pairedUpdates.map((update) => {
      if (update.existing === undefined) return update;
      const { existing: _unheld, ...planned } = update;
      const row = held.get(update.input);
      return row === undefined ? planned : { ...planned, existing: row };
    }),
  };
}

function isNodeUpdateNoRowError(
  error: unknown,
): error is DatabaseOperationError {
  return (
    error instanceof DatabaseOperationError &&
    error.details.operation === "update" &&
    error.details.entity === "node" &&
    error.details.reason === "no_row_returned"
  );
}

/**
 * A create landing on a tombstone: the tombstone is rewritten with the
 * create's props. The write is bound to the tombstone's version and stored
 * props (`nodeRowPrecondition`), so a peer that wrote the row after it was
 * read makes it match nothing; the create then converges as an update does — a row a peer
 * brought back is the create's duplicate, and a tombstone still there is
 * resurrected again, from the row as it is now, within the same bounded
 * attempts.
 */
async function resurrectPreparedNode<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  target: WriteTarget,
  prepared: NodeCreatePrepared,
): Promise<BackendNodeRow> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await resurrectPreparedNodeOnce(ctx, session, target, prepared);
    } catch (error) {
      if (!isNodeUpdateNoRowError(error) || attempt >= NODE_UPDATE_ATTEMPTS) {
        throw nodeUpdateRaceError(prepared, error);
      }
    }
  }
}

async function resurrectPreparedNodeOnce<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  target: WriteTarget,
  prepared: NodeCreatePrepared,
): Promise<BackendNodeRow> {
  // The resurrection's planning read, locked as every node update's is.
  const current = await lockNodeRow(
    target,
    ctx.graphId,
    prepared.kind,
    prepared.id,
    "update",
  );
  if (current === undefined) {
    throw new DatabaseOperationError(
      `Node tombstone disappeared before resurrection: ${prepared.kind} ${prepared.id}`,
      { operation: "update", entity: "node" },
    );
  }
  if (current.deleted_at === undefined) {
    throw createAlreadyExistsError("node", prepared.kind, prepared.id);
  }
  // A create landing on a tombstone RESETS the window, so this leg stamps a
  // bound whenever the caller stated none — and it decides which one through
  // the same owner `performNodeUpdate`'s resurrection leg and every insert
  // builder use, against an instant sampled HERE. Two consequences. The stored
  // bound is the one this layer judged rather than the backend's strictly later
  // sample, so one write has one instant (issue #413). And a create carrying
  // only a historical `validTo` reaches the same stored shape on a tombstoned
  // id as on a fresh one — no lower bound (I12).
  const resurrectionInstant = nowIso();
  const resurrectionBound = resolveStampedValidityLowerBound(
    prepared.insertParams.validFrom,
    prepared.insertParams.validTo,
    resurrectionInstant,
  );
  try {
    return await session.reviseNode(
      {
        existing: current,
        clearDeleted: true,
        schema: prepared.nodeKind.schema,
        claimTransition: nodeClaimTransition(
          current,
          rowPropsToObject(current.props),
          prepared.validatedProps,
          prepared.uniqueConstraints,
        ),
        // The decision itself, never an absence — see the same spelling on
        // `performNodeUpdate`'s resurrection leg.
        // eslint-disable-next-line unicorn/no-null -- `validFrom: null` means "store NULL"; omitting the key means "decide for me", and this path has already decided. See UpdateNodeParams.validFrom.
        validFrom: resurrectionBound ?? null,
        ...(prepared.insertParams.validTo === undefined ?
          {}
        : { validTo: prepared.insertParams.validTo }),
      },
      // This resurrection reads no stored bound: it rewrites the whole window
      // and is fenced by the UPDATE's own `deleted_at IS NOT NULL` predicate,
      // so it asserts nothing about `valid_from`. `{}` is how a write states
      // that, and it is the only way to state it.
      { validityLowerBound: {} },
    );
  } catch (error) {
    if (!isNodeUpdateNoRowError(error)) throw error;
    // The UPDATE itself has a tombstone predicate, closing the remaining gap
    // between the re-read and write. Translate a peer resurrection into the
    // create API's stable duplicate error instead of leaking a 0-row update.
    const afterFailure = await target.getNode(
      ctx.graphId,
      prepared.kind,
      prepared.id,
    );
    if (afterFailure !== undefined && afterFailure.deleted_at === undefined) {
      throw createAlreadyExistsError("node", prepared.kind, prepared.id);
    }
    throw error;
  }
}

// ============================================================
// Shared Constraint Lookup
//
// Both single and bulk find/getOrCreate operations need to look up
// unique constraint entries across all applicable kinds.
// ============================================================

interface UniqueMatchRow {
  node_id: string;
  concrete_kind: string;
  deleted_at: string | undefined;
}

/** One claim row a lookup found for a key, and the axis it sits at. */
type ClaimCandidate = Readonly<{
  axis: string;
  claim: UniqueMatchRow;
  /** The node the claim names, if the read that found the claim returned it. */
  owner: Readonly<{ node: BackendNodeRow | undefined }> | undefined;
}>;

/**
 * THE preference rule when a key has claim rows at more than one kind — which a
 * database carrying pre-axis rows legitimately can, at the axis AND at a
 * concrete kind, with different owners:
 *
 * 1. Visit the AXIS first, then the remaining kinds in scope in code-point
 *    order — the order {@link uniquenessProbeKinds} defines, so this reads what
 *    the write path claims before it reads what an older version claimed.
 * 2. Prefer a LIVE row over a tombstoned one, wherever each was found: a
 *    tombstone is a released reservation, and reviving it while a live holder
 *    exists would hand the caller the wrong node.
 * 3. Among rows of the same liveness prefer the axis row, which rule 1 already
 *    delivers.
 *
 * Stated rather than left to iteration order because `getOrCreateByConstraint`
 * decides which node to revive from it. The candidates arrive in visiting
 * order (rule 1); this is the stable partition that applies rules 2 and 3.
 * It ORDERS rather than picks, because a released candidate can turn out
 * inert ({@link claimedNodeRow}), and the next eligible one must then answer.
 */
function orderClaimCandidates(
  candidates: readonly ClaimCandidate[],
): readonly ClaimCandidate[] {
  return [
    ...candidates.filter(
      (candidate) => candidate.claim.deleted_at === undefined,
    ),
    ...candidates.filter(
      (candidate) => candidate.claim.deleted_at !== undefined,
    ),
  ];
}

/** Which keys of a constraint to look up, and where. */
type ConstraintLookup = Readonly<{
  constraintName: string;
  /** Distinct. */
  keys: readonly string[];
  /** In {@link uniquenessProbeKinds} order. */
  kindsToCheck: readonly string[];
  /** Whether released claims may answer. */
  includeDeleted: boolean;
}>;

/**
 * Every claim row each key has at the kinds, in preference order; a key without
 * one is absent. The bundled backends read the owners' nodes in the same
 * statement, and the candidates then carry them.
 */
async function findClaimCandidates<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: WriteTarget,
  lookup: ConstraintLookup,
): Promise<ReadonlyMap<string, readonly ClaimCandidate[]>> {
  const { graphId, uniqueSidecarBatch } = ctx;
  const { constraintName, keys, kindsToCheck, includeDeleted } = lookup;
  const candidatesByKey = new Map<string, ClaimCandidate[]>();
  function addCandidate(
    axis: string,
    claim: UniqueRow,
    owner?: ClaimCandidate["owner"],
  ): void {
    const candidate = { axis, claim, owner };
    const existing = candidatesByKey.get(claim.key);
    if (existing === undefined) candidatesByKey.set(claim.key, [candidate]);
    else existing.push(candidate);
  }
  const boundFindUniqueHolders = bindExtraIfReachable(
    backend,
    uniqueSidecarBatch.extras.findUniqueHolders,
    UNIQUE_SIDECAR_BATCH.id,
  );
  const boundCheckUniqueBatch = bindExtraIfReachable(
    backend,
    uniqueSidecarBatch.extras.checkUniqueBatch,
    UNIQUE_SIDECAR_BATCH.id,
  );

  if (boundFindUniqueHolders !== undefined) {
    const holders = await boundFindUniqueHolders.findUniqueHolders({
      graphId,
      nodeKinds: kindsToCheck,
      constraintName,
      keys,
      includeDeleted,
    });
    const position = new Map(kindsToCheck.map((kind, index) => [kind, index]));
    const visitedAt = ({ claim }: UniqueHolder): number =>
      requireDefined(position.get(claim.node_kind));
    for (const { claim, node } of holders.toSorted(
      (left, right) => visitedAt(left) - visitedAt(right),
    ))
      addCandidate(claim.node_kind, claim, { node });
  } else if (boundCheckUniqueBatch === undefined) {
    for (const nodeKind of kindsToCheck) {
      for (const key of keys) {
        const row = await backend.checkUnique({
          graphId,
          nodeKind,
          constraintName,
          key,
          includeDeleted,
        });
        if (row !== undefined) addCandidate(nodeKind, row);
      }
    }
  } else {
    for (const nodeKind of kindsToCheck) {
      const rows = await boundCheckUniqueBatch.checkUniqueBatch({
        graphId,
        nodeKind,
        constraintName,
        keys,
        includeDeleted,
      });
      for (const row of rows) addCandidate(nodeKind, row);
    }
  }

  return new Map(
    [...candidatesByKey].map(([key, candidates]) => [
      key,
      orderClaimCandidates(candidates),
    ]),
  );
}

/**
 * The constraint the claim's OWNER declares under the name being looked up,
 * provided its current scope still reads the axis the claim sits at — or
 * `undefined`, in which case the owner holds nothing under that name there.
 *
 * Related kinds may each declare a constraint of the same name over different
 * fields, collations or predicates, and a scope can change after a claim was
 * written. Whether the owner still holds a key is a question about the
 * owner's declaration, never the requesting kind's.
 */
function ownerClaimConstraint<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  ownerKind: string,
  constraintName: string,
  axis: string,
): UniqueConstraint | undefined {
  if (!hasOwnKey(ctx.graph.nodes, ownerKind)) return undefined;
  const constraint = getNodeRegistration(ctx.graph, ownerKind).unique?.find(
    (candidate) => candidate.name === constraintName,
  );
  if (constraint === undefined) return undefined;
  const coveredAxes = uniquenessProbeKinds(
    ownerKind,
    constraint.scope,
    ctx.registry,
  );
  return coveredAxes.includes(axis) ? constraint : undefined;
}

/**
 * THE decision whether a claim candidate a constraint lookup found still
 * names the node it should act on — the row it returns — or is inert. Every
 * find and getOrCreate lookup reads it, through
 * {@link findNodesByConstraintKeys}.
 *
 * A LIVE claim names its holder. A RELEASED claim is a soft-deleted
 * reservation, and a delete is not the only thing that releases one: an update
 * that changes the key releases the old key while its owner lives on, and a
 * tombstone can move off the key before its delete. So a released row names
 * its node only while that node — live or deleted — still holds this key
 * under its OWN declaration of the constraint ({@link ownerClaimConstraint}):
 * a tombstone to revive, or a node a peer revived after the lookup read the
 * claim. Any other released row — owner gone, owner on another key, owner no
 * longer claiming here — is inert, which is what keeps a lookup from handing
 * back, or rewriting, a node the key no longer belongs to. Read rather than
 * written away because databases already carry such rows.
 *
 * The node's key is derived from the value it stores, through its OWN kind's
 * schema by the key owner, never a re-parse, which would key a value the row
 * does not hold.
 */
function claimedNodeRow<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  candidate: ClaimCandidate,
  node: BackendNodeRow | undefined,
  constraintName: string,
  key: string,
): BackendNodeRow | undefined {
  if (candidate.claim.deleted_at === undefined || node === undefined) {
    return node;
  }
  const ownerConstraint = ownerClaimConstraint(
    ctx,
    node.kind,
    constraintName,
    candidate.axis,
  );
  if (ownerConstraint === undefined) return undefined;
  const heldKey = uniqueConstraintKey(
    ownerConstraint,
    getNodeRegistration(ctx.graph, node.kind).type.schema,
    rowPropsToObject(node.props),
  );
  return heldKey === key ? node : undefined;
}

/**
 * The candidates that may answer for a key, in preference order. Live ones
 * never fall through to released ones: a live claim is a reservation in force,
 * so while any exists only a live claim may answer — even when none of them
 * names a node that still exists. Reviving a tombstone over a live reservation
 * would hand back a node the key is not reserved for; the key instead reads as
 * absent, and the create that follows meets the live reservation.
 */
function answeringCandidates(
  candidates: readonly ClaimCandidate[],
): readonly ClaimCandidate[] {
  const liveCandidates = candidates.filter(
    (candidate) => candidate.claim.deleted_at === undefined,
  );
  return liveCandidates.length > 0 ? liveCandidates : candidates;
}

/**
 * The node each key resolves to — for getOrCreate, and for the find lookups,
 * whose live-only reads see live claims alone: the first of the
 * {@link answeringCandidates} that {@link claimedNodeRow} does not find inert.
 * An inert released candidate never hides an eligible one behind it; a key
 * with no eligible candidate is absent.
 */
async function findNodesByConstraintKeys<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: WriteTarget,
  lookup: ConstraintLookup,
): Promise<ReadonlyMap<string, BackendNodeRow>> {
  if (lookup.keys.length === 0) return new Map();
  const candidatesByKey = await findClaimCandidates(ctx, backend, lookup);

  const idsByKind = new Map<string, Set<string>>();
  for (const candidates of candidatesByKey.values()) {
    for (const { claim, owner } of answeringCandidates(candidates)) {
      if (owner !== undefined) continue;
      const ids = idsByKind.get(claim.concrete_kind);
      if (ids === undefined)
        idsByKind.set(claim.concrete_kind, new Set([claim.node_id]));
      else ids.add(claim.node_id);
    }
  }

  const rowsByKind = new Map<string, ReadonlyMap<string, BackendNodeRow>>();
  for (const [kind, ids] of idsByKind) {
    rowsByKind.set(
      kind,
      await getNodeRowsByIds(backend, ctx.batchPointRead, ctx.graphId, kind, [
        ...ids,
      ]),
    );
  }

  const nodesByKey = new Map<string, BackendNodeRow>();
  for (const [key, candidates] of candidatesByKey) {
    for (const candidate of answeringCandidates(candidates)) {
      const { claim, owner } = candidate;
      const node = claimedNodeRow(
        ctx,
        candidate,
        owner === undefined ?
          rowsByKind.get(claim.concrete_kind)?.get(claim.node_id)
        : owner.node,
        lookup.constraintName,
        key,
      );
      if (node === undefined) continue;
      nodesByKey.set(key, node);
      break;
    }
  }
  return nodesByKey;
}

// ============================================================
// Node Create Operations
// ============================================================

/**
 * What a composition edge's preparation already HOLDS about its two endpoint
 * rows, and therefore what it still owes — stated as the evidence rather than
 * as a "skip the reads" flag, so each arm is bound to the proof that earned
 * it:
 *
 * - `"read"` — nothing is known; the ordinary edge-create preparation reads
 *   both endpoint rows in their public order (`assertLiveEdgeEndpoints`,
 *   `edge-operations.ts`). Every single-row create path.
 * - `"primedWhole"` — the WHOLE's row was already read by the caller (one
 *   `getNodes` per kind for a whole batch) and travels here to be judged by
 *   {@link assertCompositionWholeEndpointLive}; the PART is a row this same
 *   frame writes after the preparation, so there is nothing to read yet and
 *   its insert is the liveness proof. Every node create
 *   ({@link prepareCompositionEdgeForCreate},
 *   {@link prepareBatchCompositionCreateEdges}).
 * - `"wholeInFrame"` — the whole is ALSO a row this frame writes (another
 *   item of the same batch, or the part itself), so neither endpoint has a row
 *   to read: both are proven by the frame's own inserts.
 * - `"restoredByUpdate"` — the part row is a tombstone at read time and a
 *   later statement of this same frame restores it (the get-or-create
 *   resurrection leg); the whole was already refused-or-passed at decide time
 *   by `decideCompositionAttachmentUnderFence`, through the same
 *   {@link assertCompositionWholeEndpointLive} owner.
 */
type CompositionEndpointEvidence =
  | Readonly<{ source: "read" }>
  | Readonly<{ source: "primedWhole"; wholeRow: BackendNodeRow | undefined }>
  | Readonly<{ source: "wholeInFrame" }>
  | Readonly<{ source: "restoredByUpdate" }>;

/**
 * The READ half of a composition edge's insert: every refusal the edge can
 * reach before its insert, with no statement issued. It runs the ordinary
 * edge-create validation (`validateAndPrepareEdgeCreate`, `edge-operations.ts`)
 * — the identical work a caller's own `store.edges.<kind>.create(...)` would
 * run — against this frame's `target`, so the edge lands in the SAME
 * transaction as the row work that owes it.
 * {@link insertPreparedCompositionEdge} is the one statement that follows;
 * `edgeInsertClaims` (`composition-claims.ts`) remains the sole owner of the
 * claim it carries.
 *
 * An attachment whose window would leave the edge born NOT attaching its part
 * never reaches here: `resolveCompositionCreate` /
 * `resolveCompositionAttachmentRequest` refuse it read-free, before the
 * frame's first statement.
 *
 * `endpoints` says what this call still owes on the endpoint rows, and
 * `validateRelations` whether it owes the relation walk — see
 * {@link CompositionEndpointEvidence} and
 * {@link prepareBatchCompositionCreateEdges}.
 */
async function prepareCompositionCreateEdge<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  work: CompositionCreateWork,
  partId: string,
  temporal: Readonly<{ validFrom?: string | null; validTo?: string }>,
  options: Readonly<{
    endpoints: CompositionEndpointEvidence;
    validateRelations: boolean;
    /** A `reparent`'s instant; see `assertCompositionEdgeWindowCurrent`. */
    moveInstant?: ResolvedCompositionMoveInstant | undefined;
  }>,
): Promise<EdgeCreatePrepared> {
  if (options.endpoints.source === "primedWhole") {
    assertCompositionWholeEndpointLive(work, options.endpoints.wholeRow);
  }
  const edgeInput = buildCompositionCreateEdgeInput(work, partId, temporal);
  return validateAndPrepareEdgeCreate(ctx, edgeInput, generateId(), target, {
    endpoints: options.endpoints.source === "read" ? "read" : "provenByFrame",
    validateCardinality: true,
    validateRelations: options.validateRelations,
    lock,
    moveInstant: options.moveInstant,
  });
}

/**
 * The WRITE half of {@link prepareCompositionCreateEdge}: the one insert
 * statement, carrying the claims the prepared declarations decide.
 */
async function insertPreparedCompositionEdge<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: WriteSession,
  prepared: EdgeCreatePrepared,
): Promise<void> {
  await session.createEdgeNoReturn(edgeInsertWork(ctx, prepared));
}

/**
 * The two batch create paths' (`executeNodeCreateNoReturnBatch`,
 * `executeNodeCreateBatch`) shared per-input composition resolution: computed
 * from the ORIGINAL `inputs` (an item's `id` may be `undefined`, and must
 * reach `draftNodeCreate`'s `idProvided` check unresolved — pre-filling it
 * here would make every generated id look caller-supplied to the batch
 * preparation that follows), synchronous and read-free so the two refusal
 * arms throw before any row is touched. `undefined` entries (no composition
 * work) are kept, so the result stays index-aligned with `inputs`.
 */
function resolveBatchCompositionWorks<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  backend: StatementBackend,
): readonly (CompositionCreateWork | undefined)[] {
  return inputs.map((input) =>
    resolveCompositionCreate(ctx.registry, input, backend),
  );
}

/**
 * The constraint-fence probe a composition attachment owes for the edge it
 * writes — `composition: true` makes `edgeWriteNeedsConstraintFence` answer
 * `"edgeComposition"` unconditionally, whatever else the realizing edge kind
 * declares, so a backend that cannot hold the fence refuses the whole write
 * rather than writing a node it cannot attach. The single spelling of that
 * probe, reused by every create, restore and reparent path that attaches.
 */
const COMPOSITION_EDGE_FENCE = edgeWriteNeedsConstraintFence({
  composition: true,
});

/**
 * The constraint-fence probes a batch's composition edges owe, folded
 * alongside the batch's own node probes by both create paths
 * (`executeNodeCreateNoReturnBatch`, `executeNodeCreateBatch`). Every
 * attachment owes the same probe and a batch is constrained when any member
 * is, so one entry stands for all of them.
 */
function compositionBatchConstraintProbes(
  compositionWorks: readonly (CompositionCreateWork | undefined)[],
): readonly (ConstraintFenceReason | undefined)[] {
  return compositionWorks.some((work) => work !== undefined) ?
      [COMPOSITION_EDGE_FENCE]
    : [];
}

/** One batch item that owes a composition edge: the written row and its work. */
type BatchCompositionAttachment = Readonly<{
  prepared: NodeCreatePrepared;
  work: CompositionCreateWork;
}>;

/**
 * The batch's items that owe a composition edge, in input order.
 *
 * `preparedCreates` preserves `inputs`' order (see `prepareBatchCreates`), so
 * zipping it against `compositionWorks` (index-aligned with the ORIGINAL
 * `inputs`, from {@link resolveBatchCompositionWorks}) is the one place a
 * resolved id and its composition work are joined.
 */
function batchCompositionAttachments(
  preparedCreates: readonly NodeCreatePrepared[],
  compositionWorks: readonly (CompositionCreateWork | undefined)[],
): readonly BatchCompositionAttachment[] {
  return preparedCreates.flatMap((prepared, index) => {
    const work = compositionWorks[index];
    return work === undefined ? [] : [{ prepared, work }];
  });
}

/**
 * The READ half of one node create's composition edge, run BEFORE the node
 * row is written: the whole's liveness, cardinality and acyclicity are all
 * judged while the frame has issued no statement, so a caller that catches
 * the refusal inside an enclosing `store.transaction(...)` — where there is
 * no nested frame to roll back — is left with no part row. The one statement
 * left after the node insert is {@link insertPreparedCompositionEdge}.
 *
 * Only the PART endpoint goes unread: its row does not exist yet (or is the
 * tombstone this create restores), and the frame's own write is its proof. A
 * part named as its own whole has no whole row to read either; the
 * acyclicity probe refuses that self-loop.
 *
 * A lost claim at insert time is not a refusal this ordering leaves open:
 * every create that owes a composition edge holds the constraint fence
 * ({@link COMPOSITION_EDGE_FENCE}), so no other writer can change
 * what these reads judged before the insert lands, and the claim rows stay
 * the database backstop for the same verdict.
 */
async function prepareCompositionEdgeForCreate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  work: CompositionCreateWork,
  part: Readonly<{ kind: string; id: string }>,
): Promise<EdgeCreatePrepared | undefined> {
  const wholeIsPart = nodeRefKey(work.whole) === nodeRefKey(part);
  return prepareCompositionCreateEdge(
    ctx,
    target,
    lock,
    work,
    part.id,
    work.edgeWindow,
    {
      endpoints:
        wholeIsPart ?
          { source: "wholeInFrame" }
        : {
            source: "primedWhole",
            wholeRow: await target.getNode(
              ctx.graphId,
              work.whole.kind,
              work.whole.id,
            ),
          },
      validateRelations: true,
    },
  );
}

/**
 * The READ half of a node batch's composition edges, run BEFORE the batch's
 * node rows are written — one owner reached from every prepared row, so a
 * mixed batch of required/optional/no-`partOf` items each prepares exactly the
 * edge it owes, and every refusal an attachment can reach precedes the
 * batch's first statement (see {@link prepareCompositionEdgeForCreate} for why
 * that order is load-bearing, and why a lost claim cannot reopen it). Shared
 * by both batch create paths so neither re-spells the join, the loop, or the
 * probe below.
 *
 * - The WHOLE rows are read once per kind ({@link readNodeRowsByRef})
 *   and judged per item by {@link assertCompositionWholeEndpointLive} — the
 *   same owner the fenced attachment decision uses, so a dead or missing
 *   whole refuses with the identical `EndpointNotFoundError` on the identical
 *   endpoint side, in input order. A whole that is itself an item of this
 *   batch has no row yet and is not read: the batch's own insert (or
 *   resurrection) is its proof, exactly as it is the part's.
 * - CARDINALITY is judged per item against the in-batch accounting every edge
 *   batch uses ({@link createEdgeBatchValidationBackend}), so a later item's
 *   probe counts the earlier items' edges although none is inserted yet.
 * - ACYCLICITY is probed ONCE for the whole batch
 *   ({@link assertPreparedEdgeCreateRelations}), as an overlay of the prepared
 *   edges on the stored relation, so a cycle that runs through more than one
 *   of the batch's own edges (an item naming another item as its whole, or
 *   restoring a tombstone that still carries edges of its own) is refused
 *   too. The refusal names a concrete offending edge: a self-loop is
 *   attributed to the item that states it, and a cycle to the first of the
 *   batch's own edges that lies on it.
 *
 * `operation` is the batch shape that reached here, carried into the probe's
 * diagnostics (an `EdgeAcyclicityIndeterminateError` names the operation whose
 * statement the engine cut short). Supplied by the caller rather than spelled
 * here, because this one function serves both batch executors.
 */
async function prepareBatchCompositionCreateEdges<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  operation: string,
  preparedCreates: readonly NodeCreatePrepared[],
  compositionWorks: readonly (CompositionCreateWork | undefined)[],
): Promise<readonly EdgeCreatePrepared[]> {
  const attachments = batchCompositionAttachments(
    preparedCreates,
    compositionWorks,
  );
  if (attachments.length === 0) return [];

  const batchRowKeys = new Set(
    preparedCreates.map((prepared) => nodeRefKey(prepared)),
  );
  const wholeIsBatchRow = (work: CompositionCreateWork): boolean =>
    batchRowKeys.has(nodeRefKey(work.whole));
  // One round trip per distinct whole kind, through the owner the
  // `compositionExistence` audit reads as well. `nodeRefKey` below is the tuple
  // key that read returns its rows under.
  const wholeRows = await readNodeRowsByRef(
    target,
    ctx.graphId,
    attachments
      .filter(({ work }) => !wholeIsBatchRow(work))
      .map(({ work }) => work.whole),
    ctx.batchPointRead,
  );
  const { backend: validationTarget, registerPendingEdgeForCardinality } =
    createEdgeBatchValidationBackend(target);
  const preparedEdges: EdgeCreatePrepared[] = [];
  for (const { prepared, work } of attachments) {
    const preparedEdge = await prepareCompositionCreateEdge(
      ctx,
      validationTarget,
      lock,
      work,
      prepared.id,
      work.edgeWindow,
      {
        endpoints:
          wholeIsBatchRow(work) ?
            { source: "wholeInFrame" }
          : {
              source: "primedWhole",
              wholeRow: wholeRows.get(nodeRefKey(work.whole)),
            },
        validateRelations: false,
      },
    );
    registerPendingEdgeForCardinality(
      preparedEdge.insertParams,
      preparedEdge.declarations,
    );
    preparedEdges.push(preparedEdge);
  }
  await assertPreparedEdgeCreateRelations(
    ctx,
    target,
    lock,
    operation,
    preparedEdges,
  );
  return preparedEdges;
}

/**
 * The WRITE half of a node batch's composition edges, after every node row of
 * the batch exists: one insert per prepared edge, each carrying the claims
 * its preparation decided.
 */
async function insertPreparedCompositionEdges<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: WriteSession,
  preparedEdges: readonly EdgeCreatePrepared[],
): Promise<void> {
  for (const preparedEdge of preparedEdges) {
    await insertPreparedCompositionEdge(ctx, session, preparedEdge);
  }
}

/**
 * THE write every attachment surface performs once it holds the per-graph
 * fence and a fenced DECISION to apply (`decideCompositionAttachmentUnderFence`,
 * `composition-create.ts`): write at most one retire and one attach. Returns
 * whether it wrote.
 *
 * One owner, reached by every surface that can attach a part to a whole
 * against a row that already exists — `reparent`
 * ({@link executeNodeReparent}, `onIncumbent: "replace"`), the
 * get-or-create `partOf` postcondition
 * ({@link applyExistingPartOfPostcondition}) and the get-or-create
 * update/resurrection leg ({@link executeNodeUpsertUpdate}), both
 * `onIncumbent: "refuse"`. The disposition is the ONLY dimension that
 * differs, and it is applied to the incumbent the DECIDE half read on this
 * same frame's target: a verdict from a lock-free read is never what decides
 * the write, which is what keeps two racing callers requesting different
 * wholes from ending in a silent move (one wins, one refuses).
 *
 * The write is split from its reads
 * ({@link prepareCompositionAttachmentMoves}, then
 * {@link writeCompositionAttachmentMoves}) so a frame applying several
 * decisions reaches every verdict before its first statement. A frame that
 * owes OTHER statements sequences its reads first in the same way: the
 * get-or-create update leg ({@link executeNodeUpsertUpdate}) decides, then
 * prepares the edge ({@link prepareCompositionAttachmentDecision}), updates
 * properties, and only then inserts — it never reaches the `"replace"` arm,
 * which is `reparent`'s alone.
 *
 * How the incumbent retires follows the population declared on the INCUMBENT
 * row's own pair, resolved through the realizing edge that actually holds
 * the attachment — not `compositionPopulation(partKind)`, which re-derives
 * it from the part kind and agrees only because
 * `ONTOLOGY_COMPOSITION_POPULATION_MIXED` forbids a part kind's pairs from
 * disagreeing. The lookup runs through {@link requireCompositionPairVia},
 * which owns that resolution and its should-be-impossible invariant for
 * every composition read. A `population: "one"` edge is DELETED (a `one` binding persists for the
 * row's whole life, ended or not, so an ended row would still read as an
 * attachment), while a `population: "oneActive"` edge has its window ENDED
 * at the move instant, leaving the previous membership readable as
 * valid-time history.
 *
 * The move instant is read ONCE and is both the incumbent window's `validTo`
 * and the new edge's `validFrom`. For a `oneActive` pair this makes the two
 * halves of the move abut in valid time: no `store.asOf(t)` coordinate shows
 * the part with zero wholes, and none shows it with two. A second clock read
 * would open a real gap (the first on any clock, the second on a
 * non-monotonic one — issue #242's failure mode), and neither is fenceable:
 * each write is legal at the instant it samples.
 */
type AttachmentApplyResult = Readonly<{
  wrote: boolean;
  edge: Edge | undefined;
}>;

async function readHeldEdge(
  target: WriteTarget,
  graphId: string,
  id: string,
): Promise<Edge> {
  const row = await target.getEdge(graphId, id);
  return rowToEdge(
    requireDefined(
      row,
      `composition edge "${id}" was written but not readable`,
    ),
  );
}

function attachmentWindow(
  work: CompositionCreateWork,
  moveAt: string | undefined,
): Readonly<{ validFrom?: string | null; validTo?: string }> {
  return moveAt === undefined ? work.edgeWindow : { validFrom: moveAt };
}

/** One fenced decision a frame is about to apply, with its move instant. */
type DecidedAttachmentMove = Readonly<{
  partId: string;
  decided: FencedCompositionAttachment;
  /**
   * `reparent`'s move instant, stated or defaulted. Absent on every other
   * surface, none of which can decide `"replace"`.
   */
  moveAt: CompositionMoveInstant | undefined;
  /**
   * What the frame already knows about the two endpoint rows
   * ({@link CompositionEndpointEvidence}): `"restoredByUpdate"` for a tombstone
   * a later statement of the same frame restores (a get-or-create
   * resurrection, the fact the decision itself was reached under —
   * `decideCompositionAttachmentUnderFence`'s `partRowRestoredByUpdate`), and
   * `"primedWhole"` for a row this frame is about to create, whose whole was
   * read by the caller.
   */
  endpoints: CompositionEndpointEvidence;
}>;

/**
 * One decision with every verdict its write can reach already passed.
 * `replacement` is absent for a `"satisfied"` decision, which writes nothing;
 * `retire` is present for a `"replace"` decision.
 */
type PreparedAttachmentMove = Readonly<{
  partId: string;
  decided: FencedCompositionAttachment;
  replacement?: EdgeCreatePrepared;
  retire?: Readonly<{
    incumbent: BackendEdgeRow;
    population: "one" | "oneActive";
    moveInstant: ResolvedCompositionMoveInstant;
  }>;
}>;

/**
 * The READ half of applying a SET of fenced decisions: every refusal any of
 * them can reach, with no statement issued. A frame that moves several parts
 * (`bulkReparent`) therefore refuses before its first move, and a caller that
 * catches the refusal inside an enclosing `store.transaction(...)` — where
 * there is no nested frame to roll back — is left with no part moved.
 *
 * The set is judged as the state it produces, not one move at a time:
 *
 * - CARDINALITY is counted with every incumbent the set retires already gone
 *   ({@link createRetiringEdgeValidationBackend}) and every earlier
 *   replacement already present ({@link createEdgeBatchValidationBackend}).
 * - ACYCLICITY is probed once, as an overlay of every replacement on the
 *   stored relation less the retired incumbents
 *   ({@link assertPreparedEdgeCreateRelations}), so two moves that close a
 *   cycle between them are refused, and a move under a part that the same
 *   set moves out of the way is not.
 * - The composition WINDOWS are judged once too, over every replacement and
 *   every retire's after-state (`retireTransition`), so a backdated `at` on a
 *   part with no incumbent is refused when it lands inside the part's
 *   history, while a move that splits its incumbent's window reads nothing.
 * - Each RETIRE's own verdict is reached here too: a `oneActive` incumbent's
 *   window end ({@link assertCompositionEdgeWindowEndable}) and a `one`
 *   incumbent's delete ({@link assertCompositionExistencePreserved}).
 *
 * `"replace"` decides ONE instant per move ({@link incumbentRetire}) — the
 * instant the incumbent window ends is the instant the new attachment begins,
 * and the instant both edge writes judge their window against.
 */
async function prepareCompositionAttachmentMoves<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  operation: string,
  moves: readonly DecidedAttachmentMove[],
): Promise<readonly PreparedAttachmentMove[]> {
  const retires = moves.map((move) => incumbentRetire(ctx, move));
  const { backend: validationTarget, registerPendingEdgeForCardinality } =
    createEdgeBatchValidationBackend(
      createRetiringEdgeValidationBackend(
        target,
        retires.flatMap((retire) =>
          retire === undefined ? [] : [retiringEdgeOf(retire)],
        ),
      ),
    );

  const prepared: PreparedAttachmentMove[] = [];
  for (const [index, move] of moves.entries()) {
    const { partId, decided, endpoints } = move;
    if (decided.disposition === "satisfied") {
      if (move.moveAt !== undefined) {
        assertSatisfiedMoveInstantHonored(
          decided.request.work.partKind,
          partId,
          move.moveAt,
          requireDefined(
            decided.incumbent,
            'decideCompositionIncumbent answered "satisfied" with no incumbent read',
          ).edge,
        );
      }
      prepared.push({ partId, decided });
      continue;
    }
    const { work } = decided.request;
    const part = { kind: work.partKind, id: partId };
    const retire = retires[index];
    const moveInstant = retire?.moveInstant ?? unretiringMoveInstant(move);
    const replacement = await prepareCompositionCreateEdge(
      ctx,
      validationTarget,
      lock,
      work,
      partId,
      attachmentWindow(work, moveInstant),
      {
        endpoints,
        validateRelations: false,
        moveInstant,
      },
    );
    registerPendingEdgeForCardinality(
      replacement.insertParams,
      replacement.declarations,
    );
    if (retire === undefined) {
      prepared.push({ partId, decided, replacement });
      continue;
    }
    if (retire.population === "oneActive") {
      await assertCompositionEdgeWindowEndable(
        ctx,
        retire.incumbent,
        part,
        retire.moveInstant,
        target,
        lock,
      );
    } else {
      // For this arm the exemption's own match is unconditional: the edge
      // retired is always the part's own current edge, so the function
      // returns at its `reattachedPart` early return. Reached anyway so a
      // rule added ABOVE that return applies to a `population: "one"` move
      // too, as it does to the `oneActive` arm through the edge update body.
      await assertCompositionExistencePreserved(
        {
          graphId: ctx.graphId,
          registry: ctx.registry,
          lock,
          reattachedPart: part,
        },
        retire.incumbent,
        target,
      );
    }
    prepared.push({ partId, decided, replacement, retire });
  }

  await assertPreparedEdgeCreateRelations(
    ctx,
    target,
    lock,
    operation,
    prepared.flatMap((move) =>
      move.replacement === undefined ? [] : [move.replacement],
    ),
    {
      acyclicRelationExits: retires.flatMap((retire) =>
        retire !== undefined && retireRemovesFromAcyclicRelation(ctx, retire) ?
          [retire.incumbent.id]
        : [],
      ),
      transitions: retires.flatMap((retire) =>
        retire === undefined ? [] : [retireTransition(retire)],
      ),
    },
  );
  return prepared;
}

/** How one `"replace"` decision retires its incumbent. */
type IncumbentRetire = NonNullable<PreparedAttachmentMove["retire"]>;

/**
 * How a decided move retires its incumbent, or `undefined` for a decision
 * that retires nothing. The population is the one declared on the
 * incumbent's OWN pair, resolved through the realizing edge that holds the
 * attachment: a `one` incumbent is deleted, a `oneActive` one has its window
 * ended at the move instant — one instant, shared by the ended window and the
 * new one, decided against the incumbent by `resolveCompositionMoveInstant`.
 */
function incumbentRetire<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  { partId, decided, moveAt }: DecidedAttachmentMove,
): IncumbentRetire | undefined {
  if (decided.disposition !== "replace") return undefined;
  const incumbent = requireDefined(
    decided.incumbent,
    'decideCompositionIncumbent answered "replace" with no incumbent read',
  );
  const { population } = requireCompositionPairVia(
    ctx.registry,
    decided.request.work.partKind,
    incumbent.whole.kind,
    incumbent.edge.kind,
  );
  const moveInstant = resolveCompositionMoveInstant(
    {
      part: { kind: decided.request.work.partKind, id: partId },
      whole: decided.request.work.whole,
      moveAt: requireDefined(
        moveAt,
        'a composition attachment decided "replace" outside reparent, which alone states a move instant',
      ),
    },
    population === "oneActive" ? incumbent.edge : undefined,
  );
  return { incumbent: incumbent.edge, population, moveInstant };
}

/**
 * The instant of a decided move that retires nothing: a `reparent` of a part
 * with no incumbent attaches at its own `at` (or clock read), through the same
 * owner as a move that ends one. Every other surface states no move instant.
 */
function unretiringMoveInstant(
  move: DecidedAttachmentMove,
): ResolvedCompositionMoveInstant | undefined {
  if (move.moveAt === undefined) return undefined;
  return resolveCompositionMoveInstant(
    {
      part: { kind: move.decided.request.work.partKind, id: move.partId },
      whole: move.decided.request.work.whole,
      moveAt: move.moveAt,
    },
    undefined,
  );
}

/**
 * The composition window transition one retire makes: the incumbent's window
 * ended at the move instant, or the row deleted. The instant a deleted row
 * carries is never read — a deleted row counts at no coordinate.
 */
function retireTransition(
  retire: IncumbentRetire,
): CompositionWindowTransition {
  return {
    before: retire.incumbent,
    after:
      retire.population === "oneActive" ?
        { ...retire.incumbent, valid_to: retire.moveInstant }
      : { ...retire.incumbent, deleted_at: retire.moveInstant },
  };
}

/** The incumbent's row and the state its retire leaves it in. */
function retiringEdgeOf(retire: IncumbentRetire): RetiringEdge {
  return retire.population === "oneActive" ?
      {
        row: retire.incumbent,
        retire: "endWindow",
        validTo: retire.moveInstant,
      }
    : { row: retire.incumbent, retire: "delete" };
}

/**
 * Whether retiring the incumbent takes it out of the acyclic relation its kind
 * is probed against. A delete always does. A window end does only when that
 * relation counts open rows alone ({@link acyclicRelationCountsRow}): an
 * ended row of a composition kind is history, but the same row of a kind
 * also declared `acyclic: true` stays in the relation, so the probe must
 * still walk it.
 */
function retireRemovesFromAcyclicRelation<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  retire: IncumbentRetire,
): boolean {
  return (
    retire.population === "one" ||
    !acyclicRelationCountsRow(ctx.graph, ctx.registry, {
      edgeKind: retire.incumbent.kind,
      validTo: retire.moveInstant,
    })
  );
}

/**
 * The WRITE half of {@link prepareCompositionAttachmentMoves}: every retire,
 * then every insert. Retiring first is what lets two moves exchange a slot
 * the realizing edge kind bounds — each replacement's claim is taken only
 * after the row that held it has let go — and is the order the preparation's
 * counts assumed.
 *
 * A `population: "one"` incumbent is DELETED (a `one` binding persists for
 * the row's whole life, ended or not, so an ended row would still read as an
 * attachment); a `population: "oneActive"` incumbent has its window ENDED at
 * the move instant, leaving the previous membership readable as valid-time
 * history.
 */
async function writeCompositionAttachmentMoves<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: WriteSession,
  target: WriteTarget,
  lock: GraphWriteLock,
  moves: readonly PreparedAttachmentMove[],
): Promise<readonly AttachmentApplyResult[]> {
  for (const { partId, decided, retire } of moves) {
    if (retire === undefined) continue;
    if (retire.population === "oneActive") {
      await endCompositionEdgeWindow(
        ctx,
        retire.incumbent,
        { kind: decided.request.work.partKind, id: partId },
        retire.moveInstant,
        session,
        target,
        lock,
      );
    } else {
      await session.retireEdge({
        id: retire.incumbent.id,
        kind: retire.incumbent.kind,
      });
    }
  }
  for (const { replacement } of moves) {
    if (replacement !== undefined) {
      await insertPreparedCompositionEdge(ctx, session, replacement);
    }
  }
  const results: AttachmentApplyResult[] = [];
  for (const { decided, replacement } of moves) {
    results.push(
      replacement === undefined ?
        {
          wrote: false,
          edge:
            decided.incumbent === undefined ?
              undefined
            : rowToEdge(decided.incumbent.edge),
        }
      : {
          wrote: true,
          edge: await readHeldEdge(
            target,
            ctx.graphId,
            replacement.insertParams.id,
          ),
        },
    );
  }
  return results;
}

/**
 * The READ half of applying a get-or-create leg's fenced decision, run
 * BEFORE that frame's property update so every refusal the attachment can
 * reach — a dead or missing part on the update leg, cardinality, acyclicity,
 * the required-existence rule — precedes the update's first statement. The
 * one statement left after the update is {@link insertPreparedCompositionEdge}.
 *
 * The order is load-bearing because the leg may run ON a caller's enclosing
 * `store.transaction(...)`, which has no nested frame of its own to roll
 * back: any statement already issued stays committed with it when the
 * caller catches the refusal. Reads-then-writes is the only atomicity this
 * layer has (no savepoints — see `claims/node-claims.ts`), so every
 * refusal must be reached before the first write. The insert's claim rows
 * remain the database backstop for verdicts the fenced reads already
 * reached; no writer holding the fence can contradict them.
 *
 * `"satisfied"` prepares nothing (the arm writes nothing). `"replace"` is
 * unreachable here: a get-or-create request is resolved with
 * `onIncumbent: "refuse"` (`resolveGetOrCreateAttachmentRequest`), so
 * `decideCompositionIncumbent` refuses a different incumbent instead of
 * answering `"replace"`; a move is `reparent`'s
 * ({@link prepareCompositionAttachmentMoves}). Reaching it is an invariant
 * failure, not a supported path.
 *
 * `partRowRestoredByUpdate` names the resurrection leg: the part row is a
 * tombstone until the update restores it, so the endpoint read is skipped
 * there (the whole was already refused-or-passed at decide time, and the
 * restoring update is the part's own liveness proof). On the update leg the
 * part row is re-read under the fence like any other edge create's endpoint.
 */
async function prepareCompositionAttachmentDecision<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  lock: GraphWriteLock,
  partId: string,
  decided: FencedCompositionAttachment,
  options: Readonly<{ partRowRestoredByUpdate: boolean }>,
): Promise<EdgeCreatePrepared | undefined> {
  switch (decided.disposition) {
    case "satisfied": {
      return undefined;
    }
    case "attach": {
      return prepareCompositionCreateEdge(
        ctx,
        target,
        lock,
        decided.request.work,
        partId,
        decided.request.work.edgeWindow,
        {
          endpoints:
            options.partRowRestoredByUpdate ?
              { source: "restoredByUpdate" }
            : { source: "read" },
          validateRelations: true,
        },
      );
    }
    case "replace": {
      throw new CompilerInvariantError(
        `A get-or-create attachment for "${decided.request.work.partKind}" "${partId}" decided "replace", but its request is resolved with onIncumbent "refuse" and can only be satisfied, attached, or refused.`,
        { partKind: decided.request.work.partKind, partId },
      );
    }
  }
}

/**
 * The fenced attachment of parts in one call — re-read, decide, prepare,
 * write — for a frame whose only statements are the attachments' own: one
 * part's ({@link runCompositionAttachmentWritePlan}) or a reparent's
 * ({@link executeNodeReparentBatch}). A frame that owes other statements
 * calls the halves separately so its refusals come first
 * ({@link executeNodeUpsertUpdate}).
 */
async function applyCompositionAttachmentsUnderFence<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: WriteSession,
  target: WriteTarget,
  lock: GraphWriteLock,
  operation: "nodes.attach" | "nodes.reparent",
  partKind: string,
  items: readonly Readonly<{
    id: string;
    request: CompositionAttachmentRequest;
    moveAt: CompositionMoveInstant | undefined;
  }>[],
): Promise<readonly AttachmentApplyResult[]> {
  // Every item is decided, then every move prepared, before the first
  // write: see `prepareCompositionAttachmentMoves`.
  const decisions: DecidedAttachmentMove[] = [];
  for (const item of items) {
    // Re-read under the lock: the caller's gate is lock-free, and a
    // concurrent delete between the two must not leave this frame
    // attaching a tombstoned part to a live whole.
    await assertLiveNodeRow(target, ctx.graphId, partKind, item.id);
    decisions.push({
      partId: item.id,
      moveAt: item.moveAt,
      endpoints: { source: "read" },
      decided: await decideCompositionAttachmentUnderFence(
        ctx.registry,
        target,
        ctx.graphId,
        item.id,
        item.request,
        lock,
        { partRowRestoredByUpdate: false },
      ),
    });
  }
  return writeCompositionAttachmentMoves(
    ctx,
    session,
    target,
    lock,
    await prepareCompositionAttachmentMoves(
      ctx,
      target,
      lock,
      operation,
      decisions,
    ),
  );
}

/**
 * THE `partOf` POSTCONDITION a `getOrCreateByConstraint` call owes for a
 * match that resolved to `"found"`: when this returns, the resolved node
 * holds exactly the stated attachment.
 *
 * The attachment is RESOLVED before this is reached
 * (`resolveGetOrCreateAttachmentRequest`), so an undeclared whole kind, an
 * unknown `via`, and an ambiguous omitted `via` are refused identically
 * whether the constraint matched an existing node or created one.
 *
 * Every verdict and every write comes from the fenced re-read
 * ({@link applyCompositionAttachmentsUnderFence} inside
 * {@link runCompositionAttachmentWritePlan}, `onIncumbent: "refuse"`): an
 * already-held attachment is satisfied (idempotent, stated `props`
 * honored), no live whole has the attachment written now — so an optional
 * part found unattached is attached rather than told to attach itself, and a
 * REQUIRED part found unattached (only reachable through rows written
 * outside the store's write path) is repaired on the same terms — and a
 * DIFFERENT whole, or the same whole through a different realizing edge, is
 * refused with `CompositionError` (`situation: "existing"`). Moving
 * a part is `reparent`'s decision, never a side effect of a lookup.
 *
 * The lock-free read below is a PRE-CHECK and nothing more: its only effect
 * is to let the overwhelmingly common already-satisfied call stay read-only
 * instead of opening a write transaction to discover it has nothing to do.
 * It can therefore skip work but never decide it — a stale "no incumbent"
 * verdict acted on directly is exactly how a refusing caller would perform
 * the silent move this disposition exists to prevent.
 *
 * The skip reads the SAME conjunction the fenced verdict's satisfied arm does
 * (`incumbentSatisfiesRequestedAttachment`), stated `props` included: the
 * whole and the realizing edge come off the row this read returned, so
 * trusting those two and not the third would be inconsistent, and a restated
 * `partOf.props` — what an idempotent ingest passes every time — would
 * otherwise take the per-graph write fence on every call for a verdict of
 * "nothing to do" (graph-wide serialization on Postgres, for a no-op). A
 * DISAGREEMENT is never decided here: it escalates to the fence, which owns
 * the `situation: "props"` refusal.
 */
async function applyExistingPartOfPostcondition<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: OperationEntry,
  concreteKind: string,
  concreteId: string,
  request: CompositionAttachmentRequest,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  if (
    await existingPartOfPostconditionHeld(
      ctx,
      backend,
      concreteKind,
      concreteId,
      request,
    )
  ) {
    return;
  }

  await runCompositionAttachmentWritePlan(
    ctx,
    concreteKind,
    concreteId,
    request,
    entry,
  );
}

/**
 * The lock-free PRE-CHECK of {@link applyExistingPartOfPostcondition}: whether
 * the part already holds exactly the stated attachment, read without the
 * fence. It can only ever SKIP work — anything else escalates to the fence,
 * which owns every refusal and every write. One spelling, read by the
 * postcondition itself and by the batch that counts how many of its matched
 * items still owe a write ({@link partitionExistingGetOrCreateLegs}).
 */
async function existingPartOfPostconditionHeld<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  concreteKind: string,
  concreteId: string,
  request: CompositionAttachmentRequest,
): Promise<boolean> {
  const current = await findLiveCompositionAttachment(
    ctx.registry,
    backend,
    ctx.graphId,
    concreteKind,
    concreteId,
  );
  return (
    current !== undefined &&
    incumbentSatisfiesRequestedAttachment(ctx.registry, request, current)
  );
}

/**
 * What `onIncumbent` every `getOrCreateByConstraint` leg's `partOf` states,
 * for a match that resolved to an EXISTING row (found, updated, or
 * resurrected): `"refuse"`. A lookup resolves an attachment; it never moves a
 * part. The resolution itself is `resolveCompositionAttachmentRequest`'s
 * (`composition-create.ts`), the one owner every attachment surface shares,
 * so a `partOf` naming an undeclared or ambiguous pair refuses before any row
 * is read.
 *
 * `undefined` means this leg owes no attachment at all. Resolving against a
 * resurrection's TOMBSTONE kind/id (never the requested `kind`: a subclass
 * scope can resurrect under a sibling/parent kind) is the caller's to pass;
 * a required-existence kind resurrected with no `partOf` refuses in that
 * owner, as it would on a fresh create.
 */
function resolveGetOrCreateAttachmentRequest<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  concreteKind: string,
  concreteId: string,
  partOf: CompositionAttachment | undefined,
): CompositionAttachmentRequest | undefined {
  const part = { kind: concreteKind, id: concreteId };
  return resolveCompositionAttachmentRequest(
    ctx.registry,
    part,
    partOf === undefined ? undefined : readCompositionAttachment(partOf, part),
    "refuse",
  );
}

/**
 * `getOrCreateByConstraint`'s (single-item and bulk) six create
 * fallbacks each forward the caller's `partOf` onto the underlying
 * `executeNodeCreate` input — one spelling of that optional-field forward
 * instead of six copies of the same conditional spread.
 */
function createInputWithPartOf(
  kind: string,
  props: Record<string, unknown>,
  partOf: CompositionAttachment | undefined,
): CreateNodeInput {
  return { kind, props, ...(partOf === undefined ? {} : { partOf }) };
}

/**
 * What a `getOrCreateByConstraint` call owes a constraint match that resolved
 * to an EXISTING row — the one decision the single-item entry, the bulk entry
 * and the bulk entry's preflight all read, so none can classify a row
 * differently from the write that follows:
 *
 * - `"found"` — the row is live and the caller did not ask to update it. It
 *   is returned as it is; a stated `partOf` is discharged as a postcondition
 *   ({@link applyExistingPartOfPostcondition}).
 * - `"revise"` — the row is a tombstone (`restoresRow`), or `ifExists:
 *   "update"` asked for the properties to be written. The attachment and the
 *   property update land in ONE write plan ({@link executeNodeUpsertUpdate}),
 *   so an update this row refuses leaves ownership untouched.
 *
 * `request` is resolved against the EXISTING row's own kind and id, never the
 * requested kind — a subclass scope can match (and resurrect) under a
 * sibling/parent kind — and unconditionally on a restoring leg, which brings
 * the part back alone and owes the same required-existence refusal a fresh
 * create owes. `undefined` means the leg owes no attachment.
 */
type ExistingGetOrCreateLeg =
  | Readonly<{
      leg: "found";
      request: CompositionAttachmentRequest | undefined;
    }>
  | Readonly<{
      leg: "revise";
      restoresRow: boolean;
      request: CompositionAttachmentRequest | undefined;
    }>;

function resolveExistingGetOrCreateLeg<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  existing: BackendNodeRow,
  options: Readonly<{
    ifExists: IfExistsMode;
    partOf: CompositionAttachment | undefined;
  }>,
): ExistingGetOrCreateLeg {
  const restoresRow = existing.deleted_at !== undefined;
  const resolveRequest = (): CompositionAttachmentRequest | undefined =>
    resolveGetOrCreateAttachmentRequest(
      ctx,
      existing.kind,
      existing.id,
      options.partOf,
    );
  if (restoresRow || options.ifExists === "update") {
    return {
      leg: "revise",
      restoresRow,
      request:
        restoresRow || options.partOf !== undefined ?
          resolveRequest()
        : undefined,
    };
  }
  return {
    leg: "found",
    request: options.partOf === undefined ? undefined : resolveRequest(),
  };
}

/**
 * One constraint match on an existing row, with the leg it resolved to.
 * `updateProps` is the patch a revising leg applies: the props as the caller
 * stated them (`patchFromCreateInput`), not the schema's output for them,
 * because the update parses its patch through the kind's schema and a
 * transform would be applied twice. A match on a sibling kind takes that
 * output, since what was stated is input for the requested kind's schema.
 */
type ExistingGetOrCreateMatch = Readonly<{
  existing: BackendNodeRow;
  updateProps: Record<string, unknown>;
  leg: ExistingGetOrCreateLeg;
}>;

type GetOrCreateResult = Readonly<{ node: Node; action: GetOrCreateAction }>;

/**
 * The WRITE of one existing-row leg that owes one, in its own write plan —
 * every refusal the leg can reach precedes its own first statement
 * ({@link executeNodeUpsertUpdate}, {@link runCompositionAttachmentWritePlan}).
 * The caller has already established that the leg owes a write: a `"found"`
 * leg owes it only when its attachment is not held
 * ({@link existingPartOfPostconditionHeld}).
 */
async function writeOwedExistingGetOrCreateLeg<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: OperationEntry,
  match: ExistingGetOrCreateMatch,
): Promise<GetOrCreateResult> {
  const { existing, updateProps, leg } = match;
  if (leg.leg === "found") {
    await runCompositionAttachmentWritePlan(
      ctx,
      existing.kind,
      existing.id,
      requireDefined(
        leg.request,
        "a found get-or-create leg owes a write only for a stated attachment",
      ),
      entry,
    );
    return { node: rowToNode(existing), action: "found" };
  }
  const node = await executeNodeUpsertUpdate(
    ctx,
    {
      kind: existing.kind,
      id: existing.id as UpdateNodeInput["id"],
      props: updateProps,
    },
    entry,
    {
      clearDeleted: leg.restoresRow,
      ...(leg.request === undefined ?
        {}
      : { compositionAttachment: leg.request }),
    },
  );
  return { node, action: leg.restoresRow ? "resurrected" : "updated" };
}

/**
 * One existing-row leg of the SINGLE-item entry: a `"found"` leg discharges
 * its stated attachment as a postcondition
 * ({@link applyExistingPartOfPostcondition}, whose lock-free pre-check keeps an
 * already-satisfied call read-only); any other leg is written
 * ({@link writeOwedExistingGetOrCreateLeg}).
 */
async function applyExistingGetOrCreateLeg<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: OperationEntry,
  match: ExistingGetOrCreateMatch,
): Promise<GetOrCreateResult> {
  const { existing, leg } = match;
  if (leg.leg !== "found") {
    return writeOwedExistingGetOrCreateLeg(ctx, entry, match);
  }
  if (leg.request !== undefined) {
    await applyExistingPartOfPostcondition(
      ctx,
      entry,
      existing.kind,
      existing.id,
      leg.request,
    );
  }
  return { node: rowToNode(existing), action: "found" };
}

/**
 * The matches of a batch split by whether they owe a write, each judged ONCE.
 * A `"found"` leg owes one only when its stated attachment is not already held
 * (the lock-free pre-check, {@link existingPartOfPostconditionHeld}); a
 * revising leg (an update or a resurrection) always does. The batch writes the
 * `owed` ones and returns the rest as found, so the pre-check is not read
 * again per item at write time.
 */
async function partitionExistingGetOrCreateLegs<
  G extends GraphDef,
  M extends ExistingGetOrCreateMatch,
>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  matches: readonly M[],
): Promise<Readonly<{ owed: readonly M[]; held: readonly M[] }>> {
  const owed: M[] = [];
  const held: M[] = [];
  for (const match of matches) {
    const { existing, leg } = match;
    if (
      leg.leg === "found" &&
      (leg.request === undefined ||
        (await existingPartOfPostconditionHeld(
          ctx,
          backend,
          existing.kind,
          existing.id,
          leg.request,
        )))
    ) {
      held.push(match);
    } else {
      owed.push(match);
    }
  }
  return { owed, held };
}

/**
 * Whether a batch of get-or-create items must have its verdicts reached before
 * its first write: at least one matched item owes a write that something else
 * in the batch could still refuse after — another owed matched item, or a row
 * the batch creates after the matched items are written (its unique keys, its
 * attachment). With exactly one owed leg and no create, that leg's own write
 * plan already reaches every verdict before its first statement, and the
 * batch needs no frame of its own; with no owed leg, the create batch is the
 * only write and its own plan does the same.
 */
function getOrCreateBatchDecidesBeforeWriting(
  owedCount: number,
  createCount: number,
): boolean {
  return owedCount > 0 && (owedCount > 1 || createCount > 0);
}

/**
 * The READ half of a BATCH of get-or-create writes: every refusal any of them
 * can reach by reading, under the fence, before the batch's first statement.
 *
 * Each leg runs in its own write plan ({@link writeOwedExistingGetOrCreateLeg})
 * and orders its own reads before its own writes, which is enough for one
 * leg and not for several: on a caller's enclosing `store.transaction(...)`
 * there is no nested frame to roll back, so a leg refused after an earlier
 * leg wrote would leave that earlier attachment, update or resurrection
 * committed with a batch that threw. This frame is what makes the batch
 * all-or-nothing there — it writes nothing, and the legs that follow it
 * re-reach, on the same transaction and under the same fence, verdicts this
 * frame already passed.
 *
 * The set is judged as the state the batch produces, by the owners each leg
 * itself decides through:
 *
 * - every stated attachment is DECIDED
 *   ({@link decideCompositionAttachmentUnderFence}: satisfied, attach, or the
 *   refusal for a different whole, a different realizing edge, differing
 *   `props` or window, a dead whole) and the attachments PREPARED together
 *   ({@link prepareCompositionAttachmentMoves}: part liveness, cardinality
 *   counting the batch's earlier edges, and one acyclicity probe over all of
 *   them) — the attachments of the rows the batch is about to CREATE among
 *   them, counted after the matched ones in the order the batch writes them,
 *   so a whole-side bound the matched and the new rows exceed together is
 *   refused here and not after the matched items wrote;
 * - a restoring leg that states no attachment may only bring back a part
 *   that still holds a live whole
 *   ({@link assertRestoredRequiredPartsAttached}), and may not bring back a
 *   row whose id a disjoint kind now holds ({@link checkDisjointnessConstraint},
 *   the very read a create answers it by);
 * - every property update is validated against the row it will merge over
 *   ({@link resolveNodeUpdateProps}) and its uniqueness claims probed in
 *   order, a later row seeing the keys an earlier row gives up or takes
 *   ({@link assertNodeClaimTransitionsAvailable}) — the rows the batch is
 *   about to CREATE among them, after the matched ones as the batch writes
 *   them ({@link newRowClaimTransitions}), so a new row's key that a matched
 *   update hands it is free and one an earlier row holds or takes is refused
 *   here, not when the create batch prepares it after the matched items wrote;
 * - a restoring leg's identity fold is read too (the identity hook
 *   `assertFoldable`), against the identity state as stored.
 *
 * What stays with the write: a peer that is not excluded by the fence (a kind
 * whose unique keys are enforced by the claim row's primary key alone takes
 * none) can still claim a key, or remove a row, between this frame and a
 * leg's statement; and an identity refusal that depends on another row this
 * same batch restores is judged when the restore lands. A new row's id is
 * generated, so no disjoint kind can hold it.
 */
async function assertGetOrCreateBatchApplicable<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entry: OperationEntry,
  batch: Readonly<{
    owed: readonly ExistingGetOrCreateMatch[];
    creates: readonly CreateNodeInput[];
    attachingCreates: readonly CreateNodeInput[];
    createWorks: readonly (CompositionCreateWork | undefined)[];
  }>,
): Promise<void> {
  const { owed, creates, attachingCreates, createWorks } = batch;
  const revisions = owed.flatMap((match) =>
    match.leg.leg === "revise" ? [{ ...match, leg: match.leg }] : [],
  );
  await runWritePlan(
    nodeWritePlanContext(ctx),
    mixedBatchWritePlan(
      [
        ...nodeUpdateConstraintProbes(
          ctx,
          revisions.map(({ existing, leg }) => ({
            input: existing,
            clearDeleted: leg.restoresRow,
          })),
        ),
        ...owed.map(({ leg }) =>
          leg.request === undefined ? undefined : COMPOSITION_EDGE_FENCE,
        ),
        ...nodeBatchConstraintProbes(ctx, creates, "create"),
        ...compositionBatchConstraintProbes(createWorks),
      ],
      revisions.some(({ leg }) => leg.restoresRow) &&
        nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({ target, lock, frame }) => {
      // Hold every existing row before the first revising leg can claim a key.
      await holdNodeRowsByKind(
        frame,
        ctx.graphId,
        groupNodeRowsByKind(revisions.map(({ existing }) => existing)),
        ctx.batchPointRead,
      );
      await assertRestoredRequiredPartsAttached(
        { graphId: ctx.graphId, registry: ctx.registry, lock },
        target,
        revisions
          .filter(({ leg }) => leg.restoresRow && leg.request === undefined)
          .map(({ existing }) => ({ kind: existing.kind, id: existing.id })),
      );

      const moves: DecidedAttachmentMove[] = [];
      const transitions: NodeClaimTransition[] = [];
      for (const { existing, updateProps, leg } of owed) {
        const { kind, id } = existing;
        // Re-read under the lock: the row the leg was resolved from was read
        // lock-free.
        const current = await target.getNode(ctx.graphId, kind, id);
        const restoresRow = leg.leg === "revise" && leg.restoresRow;
        if (current === undefined || (!restoresRow && !isLiveNodeRow(current)))
          throw new NodeNotFoundError(kind, id);
        if (restoresRow) {
          await checkDisjointnessConstraint(
            { graphId: ctx.graphId, registry: ctx.registry, backend: target },
            kind,
            id,
          );
        }
        if (leg.request !== undefined) {
          moves.push({
            partId: id,
            moveAt: undefined,
            endpoints:
              restoresRow ? { source: "restoredByUpdate" } : { source: "read" },
            decided: await decideCompositionAttachmentUnderFence(
              ctx.registry,
              target,
              ctx.graphId,
              id,
              leg.request,
              lock,
              { partRowRestoredByUpdate: restoresRow },
            ),
          });
        }
        if (leg.leg === "revise") {
          const { registration, existingProps, validatedProps } =
            resolveNodeUpdateProps(ctx, current, updateProps);
          transitions.push(
            nodeClaimTransition(
              current,
              existingProps,
              validatedProps,
              registration.unique ?? [],
            ),
          );
        }
      }
      // A restoring leg re-runs the identity fold when it lands; what that
      // fold would refuse is read here, for every restoring leg at once.
      await ctx.identity?.assertFoldable(
        frame,
        target,
        revisions
          .filter(({ leg }) => leg.restoresRow)
          .map(({ existing }) => ({ kind: existing.kind, id: existing.id })),
      );
      moves.push(
        ...(await newRowAttachmentMoves(ctx, target, attachingCreates)),
      );
      await prepareCompositionAttachmentMoves(
        ctx,
        target,
        lock,
        "nodes.bulkGetOrCreateByConstraint",
        moves,
      );
      await assertNodeClaimTransitionsAvailable(
        createUniquenessContext(ctx, target),
        [...transitions, ...newRowClaimTransitions(ctx, creates)],
      );
    },
    { didWrite: () => false, readOnlyPreview: true },
  );
}

/**
 * The claim transitions of the rows a batch is about to create, judged after
 * the matched items' ({@link assertNodeClaimTransitionsAvailable}). A row that
 * does not exist yet holds no reservation going in and re-reserves every key
 * it owes — the shape {@link nodeClaimTransition} gives a restored tombstone,
 * which holds none either. The id is a stand-in, as in
 * {@link newRowAttachmentMoves}: the create batch assigns the real one, and
 * no other node can own a freshly generated id.
 */
function newRowClaimTransitions<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  creates: readonly CreateNodeInput[],
): readonly NodeClaimTransition[] {
  return creates.map((input) => ({
    kind: input.kind,
    id: generateId(),
    restores: true,
    props: input.props,
    constraints: getNodeRegistration(ctx.graph, input.kind).unique ?? [],
  }));
}

/**
 * The attachments of the rows a batch is about to create, as the moves
 * {@link prepareCompositionAttachmentMoves} counts alongside the matched
 * items' — each an `"attach"` of a part the frame has no row for yet, judged
 * against its whole's row exactly as the create batch will judge it. Each
 * request resolves its own row's `partOf`; the wholes they name are read once
 * each ({@link readNodeRowsByRef}). The part's id is a stand-in: the created
 * row's real id is assigned when the create batch prepares it, and nothing
 * the frame counts depends on it.
 */
async function newRowAttachmentMoves<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  target: WriteTarget,
  attachingCreates: readonly CreateNodeInput[],
): Promise<readonly DecidedAttachmentMove[]> {
  const requests = attachingCreates.map(({ kind, partOf }) => {
    const id = generateId();
    const request = requireDefined(
      resolveGetOrCreateAttachmentRequest(ctx, kind, id, partOf),
      "a create that owes a composition attachment resolved to no request",
    );
    return { id, request };
  });
  if (requests.length === 0) return [];
  const wholeRows = await readNodeRowsByRef(
    target,
    ctx.graphId,
    requests.map(({ request }) => request.work.whole),
    ctx.batchPointRead,
  );
  return requests.map(({ id, request }) => ({
    partId: id,
    moveAt: undefined,
    endpoints: {
      source: "primedWhole",
      wholeRow: wholeRows.get(nodeRefKey(request.work.whole)),
    },
    decided: { request, disposition: "attach" },
  }));
}

/** Every key {@link NodeBulkGetOrCreateByConstraintOptions} accepts. */
const BULK_GET_OR_CREATE_OPTION_KEYS = ["ifExists"] as const;

/**
 * Refuses an option `bulkGetOrCreateByConstraint` does not take — above all a
 * batch-level `partOf`, which is per item (as on `bulkCreate`): a caller that
 * still passes it in the options would otherwise have every attachment
 * silently dropped.
 */
function assertBulkGetOrCreateOptionKeys(
  kind: string,
  options: Readonly<Record<string, unknown>> | undefined,
): void {
  if (options === undefined) return;
  const issues = unrecognizedOptionKeyIssues(
    options,
    "options",
    BULK_GET_OR_CREATE_OPTION_KEYS,
  );
  if (issues.length === 0) return;
  throw new ValidationError(
    `bulkGetOrCreateByConstraint on ${kind} does not accept ${issues.map((issue) => issue.path).join(", ")}.`,
    { entityType: "node", kind, issues },
    {
      suggestion:
        "State `partOf` on each item: `[{ props, partOf: { whole } }, ...]`.",
    },
  );
}

/**
 * Refuses a `bulkGetOrCreateByConstraint` batch in which two items resolve to
 * the same constraint key but state different attachments. Such items resolve
 * to ONE node, which holds one whole, so honoring both postconditions is
 * impossible, and the later item's would otherwise be dropped silently (it
 * reuses the earlier item's result). The attachments are compared as the
 * caller stated them, canonically — whole, `via` kind, `props` and window.
 *
 * @throws ValidationError naming both items' `partOf` paths.
 */
function assertDuplicateKeysStateOneAttachment(
  kind: string,
  validated: readonly Readonly<{ key: string | undefined }>[],
  items: readonly Readonly<{ partOf?: CompositionAttachment }>[],
): void {
  const firstIndexByKey = new Map<string, number>();
  for (const [index, { key }] of validated.entries()) {
    if (key === undefined) continue;
    const firstIndex = firstIndexByKey.get(key);
    if (firstIndex === undefined) {
      firstIndexByKey.set(key, index);
      continue;
    }
    const first = items[firstIndex]?.partOf;
    const repeated = items[index]?.partOf;
    if (
      canonicalEqual(
        statedAttachmentIdentity(first),
        statedAttachmentIdentity(repeated),
      )
    ) {
      continue;
    }
    throw new ValidationError(
      `bulkGetOrCreateByConstraint items ${String(firstIndex)} and ${String(index)} resolve to the same ${kind} but state different partOf attachments.`,
      {
        entityType: "node",
        kind,
        issues: [
          {
            path: `items[${String(index)}].partOf`,
            message: `Item ${String(index)} matches the same constraint key as item ${String(firstIndex)}, which states a different attachment; one node holds one whole.`,
          },
        ],
      },
      {
        suggestion:
          "State the same partOf (or none) on every item that names the same key, or split the batch.",
      },
    );
  }
}

/** A stated attachment reduced to what it asks for, for comparison. */
function statedAttachmentIdentity(
  partOf: CompositionAttachment | undefined,
): unknown {
  if (partOf === undefined) return undefined;
  return {
    whole: { kind: partOf.whole.kind, id: partOf.whole.id },
    via: partOf.via === undefined ? undefined : compositionViaKind(partOf.via),
    props: partOf.props,
    validFrom: partOf.validFrom,
    validTo: partOf.validTo,
  };
}

// ============================================================
// Node Reparent Operations
// ============================================================

/**
 * Moves one composition part to a new whole, atomically: one write plan, one
 * per-graph fence, the old attachment retired and the new one created inside
 * the SAME transaction.
 *
 * Why a first-class operation rather than "delete the edge, then create the
 * other one": those two writes cannot both hold. One whole per part gives a
 * part exactly one
 * whole, so the create refuses (`COMPOSITION_WHOLE_OCCUPIED`) while the old
 * edge still holds the claim; and `existence: "required"` refuses the delete
 * (`CompositionExistenceError`, `situation: "detach"`) while the part is
 * live. Between them a caller has no legal order — this operation is the
 * order, with both invariants validated against the frame's FINAL state:
 *
 * - **one whole** — the new edge takes the composition claim only after the
 *   old row stopped holding it, so a concurrent attach still loses;
 * - **acyclicity over the oriented composition union** — the probe
 *   `validateAndPrepareEdgeCreate` runs sees the post-retire graph, so
 *   moving a subtree under one of its own former siblings is judged on where
 *   the part actually ends up, not on a transient state;
 * - **required existence never violated mid-way** — either retire arm (the
 *   window end and the delete) carries the part as `reattachedPart` evidence
 *   ({@link assertCompositionExistencePreserved}), so the refusal is applied
 *   with the frame's real end state rather than bypassed.
 *
 * The part keeps its id, its properties, and every descendant beneath it:
 * nothing below the part is rewritten, because a descendant's own
 * composition edge names its immediate whole, which this move does not
 * change.
 *
 * How the old attachment is retired follows the population declared on the
 * INCUMBENT row's own pair (resolved through the realizing edge that holds
 * the attachment, `KindRegistry.compositionPairVia`), so the row's meaning
 * survives the move: a `population: "one"` edge is DELETED (a `one` binding
 * persists for the row's whole life, ended or not, so an ended row would
 * still read as an attachment), while a `population: "oneActive"` edge has
 * its window ENDED at the move instant, leaving the previous membership
 * readable as valid-time history.
 *
 * The move instant is read ONCE and is both the incumbent window's `validTo`
 * and the new edge's `validFrom`. For a `oneActive` pair this makes the two
 * halves of the move abut in valid time: no `store.asOf(t)` coordinate shows
 * the part with zero wholes, and none shows it with two. A `one` pair instead
 * DELETES the incumbent row (see above), so that guarantee does not apply to
 * it — a `one` move removes the previous membership from valid-time reads
 * entirely, at every coordinate before the move, which is what deleting a
 * `one` binding means. Either way a second clock read would open a real gap
 * (the first on any clock, the second on a non-monotonic one — issue #242's
 * failure mode), and neither is fenceable: each write is legal at the instant
 * it samples.
 *
 * Attaching to the whole the part already holds (through the same realizing
 * edge) is accepted as a NO-OP (no write, no history), not refused: reparent
 * states a destination, and a caller converging on one should not have to
 * first ask where the part is. A stated `attachment.props` is still checked
 * on this no-op (`assertSatisfiedAttachmentHonored`) — schema-invalid
 * refuses as it would on a fresh attach, and valid-but-different from the
 * edge's live stored props refuses with `situation: "props"` rather than
 * being silently kept, since no write happens here to apply it.
 *
 * `onIncumbent` is stated by the CALLER, never defaulted: this is also the
 * write plan the get-or-create `partOf` postcondition runs
 * ({@link applyExistingPartOfPostcondition}), and the only difference between
 * "move this part" and "make sure this part holds this whole" is what a
 * DIFFERENT incumbent means — `"replace"` for `nodes.<Kind>.reparent(...)`,
 * `"refuse"` for a lookup. Everything else (the fence, the locked re-read,
 * the single move instant, the retire's population rule, the final-state
 * validation) is one owner:
 * {@link applyCompositionAttachmentsUnderFence}.
 */
export async function executeNodeReparent<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  options: NodeReparentOptions,
  entry: OperationEntry,
  disposition: Readonly<{ onIncumbent: CompositionIncumbentDisposition }>,
): Promise<NodeReparentResult> {
  const [result] = await reparentParts(
    ctx,
    kind,
    [{ id, options }],
    entry,
    disposition,
    { kind: "single", id },
  );
  return requireDefined(
    result,
    "reparentParts returned no result for a single reparent",
  );
}

/**
 * `bulkReparent`: every move decided and prepared before the first write,
 * in one frame. Like every other batch method it fires no operation hooks —
 * a hook names one entity, and a batch is not one — so a caller observing
 * each move calls `reparent` per part.
 */
export async function executeNodeReparentBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  items: readonly Readonly<{ id: string; options: NodeReparentOptions }>[],
  entry: OperationEntry,
  disposition: Readonly<{ onIncumbent: CompositionIncumbentDisposition }>,
): Promise<readonly NodeReparentResult[]> {
  return reparentParts(ctx, kind, items, entry, disposition, {
    kind: "batch",
  });
}

/**
 * Refuses a reparent of a part with no live row — absent or tombstoned — with
 * the `NodeNotFoundError` every reparent surface reports, both at the
 * lock-free gate and at the re-read under the lock.
 */
async function assertLiveNodeRow(
  reader: Readonly<Pick<GraphBackend, "getNode">>,
  graphId: string,
  kind: string,
  id: string,
): Promise<void> {
  const row = await reader.getNode(graphId, kind, id);
  if (!isLiveNodeRowPresent(row)) throw new NodeNotFoundError(kind, id);
}

/**
 * Which surface a reparent frame serves, and so whether it fires operation
 * hooks: the single-part `reparent` does, for its one part; a batch does not.
 */
type ReparentSurface =
  Readonly<{ kind: "single"; id: string }> | Readonly<{ kind: "batch" }>;

async function reparentParts<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  items: readonly Readonly<{ id: string; options: NodeReparentOptions }>[],
  entry: OperationEntry,
  disposition: Readonly<{ onIncumbent: CompositionIncumbentDisposition }>,
  surface: ReparentSurface,
): Promise<readonly NodeReparentResult[]> {
  const backend = operationEntryBackend(entry);
  if (items.length === 0) return [];
  if (!ctx.registry.isCompositionPart(kind)) {
    throw new CompositionConfigurationError(
      `Node kind "${kind}" is not a composition part: it declares no partOf/hasPart pair toward any whole.`,
      { code: "COMPOSITION_NOT_A_PART", partKind: kind },
      {
        suggestion: `Declare \`partOf(${kind}, <Whole>, { via: ... })\` (or the mirrored \`hasPart\`) in the ontology, or move the relationship with an ordinary edge write.`,
      },
    );
  }
  const resolved = items.map((item) => {
    const part = { kind, id: item.id };
    const { attachment, moveAt } = readReparentOptions(item.options, part);
    return {
      id: item.id,
      moveAt,
      request: resolveCompositionAttachmentRequest(
        ctx.registry,
        part,
        attachment,
        disposition.onIncumbent,
      ),
    };
  });
  const seenIds = new Set<string>();
  for (const item of resolved) {
    // One part holds one whole, so two moves of one part in one batch have no
    // final state to judge.
    if (seenIds.has(item.id)) {
      throw new ValidationError(
        `bulkReparent requires distinct part ids; received "${item.id}" more than once.`,
        {
          entityType: "node",
          kind,
          operation: "update",
          id: item.id,
          issues: [],
        },
        {
          suggestion:
            "List each part once, with the whole it should end up under.",
        },
      );
    }
    seenIds.add(item.id);
  }
  const gates = await readNodeRowsByRef(
    backend,
    ctx.graphId,
    resolved.map((item) => ({ kind, id: item.id })),
    ctx.batchPointRead,
  );
  for (const item of resolved) {
    if (!isLiveNodeRowPresent(gates.get(nodeRefKey({ kind, id: item.id })))) {
      throw new NodeNotFoundError(kind, item.id);
    }
  }
  const plan = mixedWritePlan(COMPOSITION_EDGE_FENCE, false);
  const rowWork: WriteRowWork<"mixed", readonly NodeReparentResult[]> = async ({
    session,
    target,
    lock,
  }) => {
    const applied = await applyCompositionAttachmentsUnderFence(
      ctx,
      session,
      target,
      lock,
      "nodes.reparent",
      kind,
      resolved,
    );
    return applied.map((result) => ({
      moved: result.wrote,
      edge: requireDefined(
        result.edge,
        "a reparent that did not refuse produced no holding edge",
      ),
    }));
  };
  const planOptions = {
    didWrite: (results: readonly NodeReparentResult[]) =>
      results.some((result) => result.moved),
  };
  return surface.kind === "single" ?
      runHookedWritePlan(
        nodeWritePlanContext(ctx),
        ctx.createOperationContext("update", "node", kind, surface.id),
        plan,
        entry,
        rowWork,
        planOptions,
      )
    : runWritePlan(
        nodeWritePlanContext(ctx),
        plan,
        entry,
        rowWork,
        planOptions,
      );
}

/**
 * THE write plan one attachment runs when it is the frame's ONLY work:
 * `reparent`'s own surface ({@link executeNodeReparent}) and the
 * get-or-create `partOf` postcondition
 * ({@link applyExistingPartOfPostcondition}) both reach it with a request
 * their caller already resolved, so neither re-resolves the pair the other
 * one just decided. The get-or-create `ifExists: "update"` / resurrection leg
 * does NOT come here: it owes a property update in the same transaction, so
 * it runs the two halves of the attachment around that update itself
 * ({@link executeNodeUpsertUpdate}).
 */
async function runCompositionAttachmentWritePlan<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  request: CompositionAttachmentRequest,
  entry: OperationEntry,
): Promise<AttachmentApplyResult> {
  const backend = operationEntryBackend(entry);
  await assertLiveNodeRow(backend, ctx.graphId, kind, id);

  const opContext = ctx.createOperationContext("update", "node", kind, id);
  return runHookedWritePlan(
    nodeWritePlanContext(ctx),
    opContext,
    // `entity: "mixed"`: this frame writes only edges, but it writes TWO of
    // them through a session that must be able to reach both surfaces (the
    // retire uses the edge session, the attach the node frame's composition
    // helper). The probe is the composition edge's own — a backend that
    // cannot hold the fence refuses the move rather than retiring an
    // attachment it cannot replace.
    mixedWritePlan(COMPOSITION_EDGE_FENCE, false),
    entry,
    async ({ session, target, lock }) => {
      const [applied] = await applyCompositionAttachmentsUnderFence(
        ctx,
        session,
        target,
        lock,
        "nodes.attach",
        kind,
        [{ id, request, moveAt: undefined }],
      );
      return requireDefined(
        applied,
        "writeCompositionAttachmentMoves returned no result for its one move",
      );
    },
    { didWrite: (applied) => applied.wrote },
  );
}

/** Refuses additional frame writes when no rollback boundary was acquired. */
function assertCreateBoundary<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  creates: readonly NodeCreatePrepared[],
  pairedUpdate: boolean,
): void {
  const first = creates[0];
  if (first === undefined) return;
  if (
    ctx.revisionTrackingEnabled ||
    pairedUpdate ||
    (creates.length > 1 && creates.some((item) => item.tombstone !== undefined))
  )
    throw new UnsupportedBackendCapabilityError(
      "node.create",
      "interactive transactions",
      { kind: first.kind, graphId: ctx.graphId },
    );
  if (first.tombstone !== undefined)
    assertAtomicNodeMutation(ctx, "reopen", first.kind, false);
}

/** What decides whether a create of `kind` may commit itself, if it is declared. */
function nodeAutocommitCandidate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  backend: StatementBackend,
  kind: string,
  idGenerated: boolean,
): NodeAutocommitSingleStatementCandidate | undefined {
  if (!hasOwnKey(ctx.graph.nodes, kind)) return undefined;
  const registration = getNodeRegistration(ctx.graph, kind);
  return {
    backend,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    identityEnabled: ctx.identity !== undefined,
    idGenerated,
    kindRegistered: true,
    uniqueConstraintCount: registration.unique?.length ?? 0,
    uniqueClaimsAreLocal: (registration.unique ?? []).every((constraint) =>
      uniquenessProbeKinds(kind, constraint.scope, ctx.registry).every(
        (probeKind) => probeKind === kind,
      ),
    ),
    disjointKindCount: ctx.registry.getDisjointKinds(kind).length,
    schema: registration.type.schema,
  };
}

async function executeNodeCreateInternal<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: CreateNodeInput,
  entry: OperationEntry,
  options?: Readonly<{ returnRow?: boolean }> & NodeCreateInternalOptions,
): Promise<Node | undefined> {
  const backend = operationEntryBackend(entry);
  const kind = input.kind;
  const id = input.id ?? generateId();
  // Synchronous and read-free — throws BEFORE any row is touched
  // for the two refusal arms (required-existence with no `partOf`; a
  // `partOf` naming an undeclared pair), which is what makes cases where no
  // node row survives provable rather than merely likely.
  const compositionWork = resolveCompositionCreate(
    ctx.registry,
    input,
    backend,
  );
  const opContext = ctx.createOperationContext("create", "node", kind, id);
  const shouldReturnRow = options?.returnRow ?? true;
  const candidate = nodeAutocommitCandidate(
    ctx,
    backend,
    kind,
    input.id === undefined,
  );
  const schemaFenceInFirstWrite =
    candidate !== undefined &&
    canFuseSchemaFenceInFirstWrite({ kind: "node", candidate });
  // A composition create writes a second row (the edge) that must
  // land in the SAME transaction as the node — never a candidate for a
  // single-statement autocommit write, which has no transaction to share.
  const recordedAutocommit =
    compositionWork === undefined && candidate !== undefined ?
      recordedAutocommitForNodeCreate(candidate)
    : undefined;
  const autocommitBackend =
    recordedAutocommit?.root ??
    ((
      compositionWork === undefined &&
      candidate !== undefined &&
      isBundledRootAutocommitEligible(backend) &&
      isAutocommitSingleStatementWrite({ kind: "node", candidate })
    ) ?
      backend
    : undefined);
  const autocommitSingleStatement = autocommitBackend !== undefined;
  // A mixed plan unconditionally — `entity` only widens the
  // STATIC session type `rowWork` receives (`createWriteSession` always
  // mints the full node+edge session; see `write-executor.ts`'s
  // `planFrame`), so this has no runtime effect on the ordinary,
  // no-`partOf` create. When this create owes a composition edge, the
  // constraint probe folds the node's own with the edge's
  // ({@link COMPOSITION_EDGE_FENCE}), so a backend that cannot hold
  // the fence refuses the WHOLE create, naming the composition declaration,
  // rather than writing a node it cannot attach.
  const plan = mixedBatchWritePlan(
    [
      nodeFencesConstraintProbe(ctx, kind, "create"),
      compositionWork === undefined ? undefined : COMPOSITION_EDGE_FENCE,
    ],
    nodeCreateRequiresIdentityLock(ctx, input),
  );

  return executeWriteProgram(
    nodeWritePlanContext(ctx),
    autocommitBackend === undefined ?
      { kind: "managed", entry, opContext }
    : {
        kind: "autocommit",
        entry: autocommitBackend,
        transactional: entry,
        opContext,
      },
    plan,
    executeNodeCreateRows<G>,
    {
      ctx,
      input,
      id,
      kind,
      shouldReturnRow,
      schemaFenceInFirstWrite:
        autocommitSingleStatement || schemaFenceInFirstWrite,
      autocommitSingleStatement,
      recordedAutocommit,
      options,
      compositionWork,
    },
    // A transactional retry after a declined node insert fences before
    // re-entering validation. Preserve that boundary even for a fused plan.
    {
      schemaFenceInFirstWrite:
        !autocommitSingleStatement && schemaFenceInFirstWrite,
      didWrite: writeResultAlwaysChanges,
    },
  );
}

function registeredUniqueConstraints(
  graph: GraphDef,
  kind: string,
): readonly UniqueConstraint[] {
  if (!hasOwnKey(graph.nodes, kind)) return [];
  return getNodeRegistration(graph, kind).unique ?? [];
}

function sameConstraints(
  left: readonly UniqueConstraint[],
  right: readonly UniqueConstraint[],
): boolean {
  return (
    left.length === right.length &&
    left.every((constraint, index) => constraint === right[index])
  );
}

async function executeNodeCreateRows<G extends GraphDef>(
  { session, target, lock, transactionMode, frame }: WriteAttempt<"mixed">,
  {
    ctx,
    input,
    id,
    kind,
    shouldReturnRow,
    schemaFenceInFirstWrite: isFenceInFirstWrite,
    autocommitSingleStatement,
    recordedAutocommit,
    options,
    compositionWork,
  }: Readonly<{
    ctx: NodeOperationContext<G>;
    input: CreateNodeInput;
    id: string;
    kind: string;
    shouldReturnRow: boolean;
    schemaFenceInFirstWrite: boolean;
    autocommitSingleStatement: boolean;
    /** How a history store's statement records what it creates. */
    recordedAutocommit: RecordedAutocommit | undefined;
    options: NodeCreateInternalOptions | undefined;
    compositionWork: CompositionCreateWork | undefined;
  }>,
): Promise<Node | undefined> {
  // The outer backend's mark chooses the optimistic plan, but a custom
  // transaction wrapper can replace its callback target. Re-check the
  // factory-owned origin at the actual write receiver before letting that
  // receiver carry the schema fence; otherwise a wrapper that dropped the
  // ordinary diagnostic fence could silently write a verified store.
  const targetBackend = unfencedTarget(target);
  // A transaction that takes over from a recorded statement has fenced already.
  const schemaFenceInFirstWrite =
    isFenceInFirstWrite &&
    (recordedAutocommit === undefined || transactionMode === "none");
  // A composition create declines EVERY fused single-statement
  // shape (schema-fence fusion, projection fusion) — none has a slot for
  // the second row this write also owes, and a fused command is an
  // optimization attempt, not evidence its dimensions ran (the same
  // principle the BATCH fused programs follow, generalized here to this
  // function's own single-create fusions). It still takes the
  // ordinary portable schema-version lock below when the kind is
  // schema-fenced.
  // A kind with a uniqueness constraint fuses its claim beside the fence only
  // in the autocommit statement that takes the claim before the row
  // (`isAutocommitSingleStatementWrite`); its transactional attempt fences
  // first and claims in the insert that follows.
  // Copied, because the registration's own array can change in place.
  const admittedConstraints = [...registeredUniqueConstraints(ctx.graph, kind)];
  const hasUniqueConstraints = admittedConstraints.length > 0;
  const claimsInFirstWrite =
    autocommitSingleStatement &&
    transactionMode === "none" &&
    hasUniqueConstraints;
  const fuseSchemaFenceInFirstWrite =
    compositionWork === undefined &&
    schemaFenceInFirstWrite &&
    (claimsInFirstWrite || !hasUniqueConstraints) &&
    isSchemaFencedInsertEligible(targetBackend) &&
    !hasLeasedSchemaFence(ctx, frame);
  if (schemaFenceInFirstWrite && !fuseSchemaFenceInFirstWrite) {
    await lockSchemaVersionForStoreWrite(ctx, frame);
  }
  const draft = draftNodeCreate(ctx, input, id, options);
  const claimPlan = planNodeCreateClaims(ctx, {
    kind: draft.kind,
    id: draft.id,
    props: draft.validatedProps,
    constraints: draft.uniqueConstraints,
  });
  const projections = resolveNodeInsertProjections(
    draft.nodeKind.schema,
    draft.validatedProps,
  );
  // A recorded statement settles the id and the key itself, and a decline sends
  // the create to a transaction, which probes.
  const recordsClaim =
    claimsInFirstWrite &&
    recordedAutocommit !== undefined &&
    claimPlan.claims.length > 0;
  const preparationMode: NodeCreatePreparationMode =
    recordsClaim ? "atomic-batch"
    : (
      (claimsInFirstWrite ||
        (shouldReturnRow && !fuseSchemaFenceInFirstWrite)) &&
      (claimPlan.claims.length > 0 || projections.length > 0) &&
      supportsNodeCreatePlan(target, {
        params: buildInsertNodeParams(
          ctx.graphId,
          draft.kind,
          draft.id,
          draft.validatedProps,
          draft.validFrom,
          draft.validTo,
        ),
        idGenerated: !draft.idProvided,
        mode: { kind: "ordinary" },
        claims: claimPlan.claims,
        projections,
        allowNonTransactionalClaims:
          ctx.identity === undefined &&
          !ctx.historyEnabled &&
          !ctx.revisionTrackingEnabled,
      })
    ) ?
      "authoritative-plan"
    : "probe";
  // A create that owes a composition edge learns whether its id is taken
  // from the read, not from the insert: the edge is prepared before the
  // node row is written, and against a live incumbent of the same id that
  // preparation would find the incumbent's own attachment and report a
  // composition refusal for what is an id collision.
  const prepared = await finishNodeCreatePreparation(
    ctx,
    draft,
    target,
    compositionWork === undefined,
    preparationMode,
    claimPlan,
  );
  // Validation may have started a sibling write. Preserve both preparation
  // boundaries before dispatch even when the graph needs neither feature.
  // The sibling must be able to enter its start hook before this insert.
  const foldCreated = await (ctx.identity === undefined ?
    undefined
  : prepareNodeCreatesFold(ctx, frame, target, [prepared]));
  const projectionFusionEligible =
    compositionWork === undefined &&
    shouldReturnRow &&
    !prepared.idProvided &&
    projections.length > 0;
  const fuseProjections =
    projectionFusionEligible &&
    supportsNodeInsertProjections(target, projections);
  const fuseSchemaFenceProjections =
    fuseSchemaFenceInFirstWrite &&
    projectionFusionEligible &&
    supportsNodeInsertProjections(target, projections);

  // Every refusal the composition edge can reach, before this frame's
  // first statement — see `prepareCompositionEdgeForCreate`. The realizing
  // edge's window is the attachment's own (`compositionWork.edgeWindow`),
  // never the part node's insert params.
  const preparedCompositionEdge = await (compositionWork === undefined ?
    undefined
  : prepareCompositionEdgeForCreate(ctx, target, lock, compositionWork, {
      kind: prepared.kind,
      id,
    }));
  const completeCreate: PreparedNodeFold | undefined =
    foldCreated === undefined && preparedCompositionEdge === undefined ?
      undefined
    : async (cause) => {
        if (foldCreated !== undefined) await foldCreated(cause);
        if (preparedCompositionEdge !== undefined)
          await insertPreparedCompositionEdge(
            ctx,
            session,
            preparedCompositionEdge,
          );
      };

  // The admission decision predates hooks, validation and any queued
  // work they start. A fenced insert carries the claims planned for the
  // constraints it was admitted with, or none. If the graph changed, the plan
  // may miss a claim and this frame may lack the required pre-insert lock.
  // Refuse before either a fresh insert or a tombstone resurrection.
  if (
    fuseSchemaFenceInFirstWrite &&
    ((!claimsInFirstWrite && prepared.claimPlan.entries.length > 0) ||
      !sameConstraints(prepared.uniqueConstraints, admittedConstraints) ||
      !sameConstraints(
        registeredUniqueConstraints(ctx.graph, kind),
        admittedConstraints,
      ))
  ) {
    throw new ConfigurationError(
      "Node constraints changed during schema-fenced creation.",
      { graphId: ctx.graphId, kind },
      { suggestion: "Keep graph constraints stable throughout a write." },
    );
  }

  const existing = prepared.tombstone;
  // A recorded statement advances the revision this boundary has no frame for.
  if (transactionMode === "none" && recordedAutocommit === undefined)
    assertCreateBoundary(ctx, [prepared], false);
  if (existing !== undefined) {
    const resurrected = await resurrectPreparedNode(
      ctx,
      session,
      target,
      prepared,
    );
    if (completeCreate !== undefined) await completeCreate("restore");
    return shouldReturnRow ? rowToNode(resurrected) : undefined;
  }

  if (fuseSchemaFenceInFirstWrite) {
    const schemaFence = {
      graphId: ctx.graphId,
      expectedVersion: requireDefined(ctx.schemaVersion),
    };
    const recordsItself =
      transactionMode === "none" && recordedAutocommit !== undefined;
    const work =
      fuseSchemaFenceProjections ?
        nodeCreateWork(prepared, projections, false)
      : nodeCreateWork(prepared, [], false);
    const inserted =
      recordsItself ?
        await session.createRecordedNode(work, schemaFence, recordedAutocommit)
      : prepared.insertIfAbsent ?
        await session.createNodeIfAbsentWithSchemaFence(work, schemaFence)
      : await session.createNodeWithSchemaFence(work, schemaFence);
    if (inserted !== undefined) {
      memoizeLeasedSchemaFence(ctx, frame);
      return shouldReturnRow ? rowToNode(inserted) : undefined;
    }
    // Whatever made it decline, the transaction decides from what is current.
    if (recordsItself) throw new AutocommitWriteRequiresTransaction();

    // The fused statement's empty result is intentionally ambiguous. Its
    // ordinary active-schema diagnostic preserves the settled version in
    // StaleVersionError.details.actual without a second PostgreSQL lock.
    await diagnoseFusedSchemaFenceNoRow(ctx, targetBackend);
    // An empty INSERT result does not prove PostgreSQL evaluated the nested
    // locking subquery: an ON CONFLICT or other zero-row branch can make the
    // executor skip it. Acquire the portable fence before any fallback read
    // or later write relies on this transaction's lease.
    const directInteractiveAutocommit =
      autocommitSingleStatement &&
      transactionMode === "none" &&
      targetBackend.capabilities.execution.interactiveTransactions;
    if (directInteractiveAutocommit) {
      throw new AutocommitWriteRequiresTransaction();
    }
    if (!prepared.insertIfAbsent) {
      if (transactionMode !== "none") {
        await lockSchemaVersionForStoreWrite(ctx, frame);
      }
      throw new DatabaseOperationError(
        `Fresh node insert returned no row: ${prepared.kind} ${prepared.id}`,
        { operation: "insert", entity: "node" },
      );
    }
    // A supplied id's fused statement returned no row because the id is
    // already occupied (the stale-version case already threw above) — the
    // occupancy check below re-reads to report the duplicate. On a
    // transaction this re-fences before that read, matching the
    // fresh-id branch above; a `"none"`-mode target (a batch engine's
    // fused statement already carried its own fence) has no ordinary
    // lock to take here.
    if (transactionMode !== "none") {
      await lockSchemaVersionForStoreWrite(ctx, frame);
    }
  }

  if (fuseProjections && !fuseSchemaFenceProjections) {
    const row = await withAlreadyExistsTranslation("node", () =>
      session.createNode(
        nodeCreateWork(
          prepared,
          projections,
          ctx.identity === undefined &&
            !ctx.historyEnabled &&
            !ctx.revisionTrackingEnabled,
        ),
      ),
    );
    return rowToNode(row);
  }

  if (prepared.insertIfAbsent) {
    const inserted =
      fuseSchemaFenceInFirstWrite ? undefined : (
        await session.createNodeIfAbsent(nodeCreateWork(prepared))
      );
    if (inserted !== undefined) {
      if (completeCreate !== undefined) await completeCreate("fold");
      return shouldReturnRow ? rowToNode(inserted) : undefined;
    }

    // `ON CONFLICT DO NOTHING` leaves PostgreSQL's transaction usable. A
    // single read now classifies the occupied slot, rather than paying it
    // on every successful caller-supplied-id create.
    const occupied = await target.getNode(
      ctx.graphId,
      prepared.kind,
      prepared.id,
    );
    if (occupied === undefined) {
      throw new DatabaseOperationError(
        `Node disappeared after insert-if-absent conflict: ${prepared.kind} ${prepared.id}`,
        { operation: "insert", entity: "node" },
      );
    }
    if (occupied.deleted_at === undefined) {
      throw createAlreadyExistsError("node", prepared.kind, prepared.id);
    }
    // The tombstone-slot classification above is a read; resurrecting it is
    // a genuine write (`session.reviseNode`) outside the fused INSERT's
    // atomicity. When that INSERT's own no-row diagnosis left the schema
    // fence untaken for a `"none"`-mode target (see above), fail closed
    // here before the write, matching edge create's identical point.
    // `lockSchemaVersionForStoreWrite` throws the plain
    // `SCHEMA_WRITE_FENCE_UNSUPPORTED` limitation here, not
    // `BATCH_WRITE_UNSUPPORTED`: a tombstone resurrection needs a second
    // write outside the fused INSERT regardless of `unitOfWork`, which is
    // not one of `BatchWriteRefusalReason`'s five proven needs (an
    // interactive callback, a constraint probe, identity, history, or a
    // schema commit) — it is simply a write shape that cannot fuse, the
    // same plain limitation an ineligible write kind or a derived backend
    // reaches through this same call.
    if (transactionMode === "none") {
      if (fuseSchemaFenceInFirstWrite) {
        await lockSchemaVersionForStoreWrite(ctx, frame);
      }
      assertAtomicNodeMutation(ctx, "reopen", prepared.kind, false);
    }
    const resurrected = await resurrectPreparedNode(
      ctx,
      session,
      target,
      prepared,
    );
    if (completeCreate !== undefined) await completeCreate("restore");
    return shouldReturnRow ? rowToNode(resurrected) : undefined;
  }

  // The existence probe above is not the last word: on an engine that does
  // not serialize the two writers, a concurrent create of the same new id
  // can commit between the probe and this INSERT, and only the engine's
  // refusal reports it. Both routes to that conclusion raise the same error.
  //
  // The claims are the session's, at their declared placements: the
  // pre-insert group gates the row and is compensated away if it does not
  // land, the post-insert group follows it. The translation spans the fused
  // unit — claims, row AND sidecars — because the session applies them
  // together. That widening is inert: `isDuplicateKeyInsertError` fires only
  // on a classified node-INSERT duplicate, which no claim, fulltext or
  // embedding write raises. The alternative — the session owning the
  // translation — would change import's create-leg error type on a lost
  // race, which it must not.
  const row = await withAlreadyExistsTranslation("node", async () => {
    const work = nodeCreateWork(
      prepared,
      [],
      ctx.identity === undefined &&
        !ctx.historyEnabled &&
        !ctx.revisionTrackingEnabled,
    );
    if (shouldReturnRow) return session.createNode(work);
    await session.createNodeNoReturn(work);
    return;
  });

  if (completeCreate !== undefined) await completeCreate("fold");

  if (row === undefined) return;
  return rowToNode(row);
}

export async function executeNodeCreate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: CreateNodeInput,
  entry: OperationEntry,
  options?: NodeCreateInternalOptions,
): Promise<Node> {
  const result = await executeNodeCreateInternal(ctx, input, entry, {
    returnRow: true,
    ...options,
  });
  if (!result) {
    throw new DatabaseOperationError(
      "Node create failed: expected created node row",
      { operation: "insert", entity: "node" },
    );
  }
  return result;
}

export async function executeNodeCreateNoReturn<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: CreateNodeInput,
  entry: OperationEntry,
): Promise<void> {
  await executeNodeCreateInternal(ctx, input, entry, { returnRow: false });
}

function repeatsNodeReference(inputs: readonly CreateNodeInput[]): boolean {
  const seen = new Set<string>();
  for (const { kind, id } of inputs) {
    if (id === undefined) continue;
    const key = nodeRefKey({ kind, id });
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * Creates a history store's batch and its history in one statement that commits
 * itself, and returns the rows in the order of `inputs`. It returns nothing,
 * having written nothing, where the statement does not carry the batch or
 * declined it. The batch then runs in a transaction, which decides from what is
 * current.
 */
async function createRecordedNodeBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  compositionWorks: readonly (CompositionCreateWork | undefined)[],
  entry: OperationEntry,
  options?: NodeCreateInternalOptions,
): Promise<readonly BackendNodeRow[] | undefined> {
  if (
    !ctx.historyEnabled ||
    compositionWorks.some((work) => work !== undefined) ||
    // The transaction reports a repeated id, or an earlier one that is taken.
    repeatsNodeReference(inputs)
  )
    return undefined;
  const backend = operationEntryBackend(entry);
  const candidates: NodeAutocommitSingleStatementCandidate[] = [];
  for (const kind of new Set(inputs.map((input) => input.kind))) {
    // Whether an id is generated matters only to a kind with search or
    // embedding rows, which no batch carries.
    const candidate = nodeAutocommitCandidate(ctx, backend, kind, false);
    if (candidate === undefined) return undefined;
    candidates.push(candidate);
  }
  const autocommit = recordedAutocommitForNodeBatchCreate(candidates);
  if (autocommit === undefined) return undefined;
  const preparedCreates = await prepareAtomicBatchCreates(
    ctx,
    inputs,
    backend,
    options,
  );
  const rows = await autocommit.createNodes(
    preparedCreates.map((prepared) => prepared.insertParams),
    {
      graphId: ctx.graphId,
      expectedVersion: requireDefined(ctx.schemaVersion),
    },
  );
  if (rows === undefined) return undefined;
  memoizeLeasedSchemaFence(ctx, entry);
  return restoreAtomicNodeBatchRows(ctx.graphId, preparedCreates, rows);
}

/**
 * Executes batched node creates without returning inserted node payloads.
 *
 * Note: `withOperationHooks` is intentionally skipped for batch throughput.
 * Per-item hooks would negate the performance benefit of batching.
 */
export async function executeNodeCreateNoReturnBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  if (inputs.length === 0) return;

  // See `resolveBatchCompositionWorks`'s docblock.
  const compositionWorks = resolveBatchCompositionWorks(ctx, inputs, backend);

  const atomicExecutor = resolveAtomicNodeBatchExecutor({
    backend,
    graph: ctx.graph,
    registry: ctx.registry,
    inputs,
    schemaVersion: ctx.schemaVersion,
    identityEnabled: ctx.identity !== undefined,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  });

  if (atomicExecutor !== undefined) {
    const preparedCreates = await prepareAtomicBatchCreates(
      ctx,
      inputs,
      backend,
    );
    const entries = atomicNodeBatchEntries(
      preparedCreates,
      atomicExecutor.claimSupport,
    );
    if (entries !== undefined) {
      const schemaFence = {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      };
      const insertedCount = await withAtomicNodeClaimTranslation(
        backend,
        "node.bulkInsert",
        preparedCreates,
        () =>
          withAlreadyExistsTranslation("node", () =>
            atomicExecutor({ entries, resultMode: "count", schemaFence }),
          ),
      );
      if (insertedCount === 0) {
        await diagnoseAtomicNodeBatchNoRow(
          ctx,
          backend,
          preparedCreates,
          "create",
        );
      }
      if (insertedCount !== inputs.length) {
        throw new DatabaseOperationError(
          `Atomic node batch returned ${insertedCount} rows, expected ${inputs.length}`,
          {
            operation: "insert",
            entity: "node",
            attempted: preparedCreates.map((prepared) => ({
              kind: prepared.kind,
              id: prepared.id,
            })),
          },
        );
      }
      memoizeLeasedSchemaFence(ctx, entry);
      return;
    }
  }

  const recorded = await createRecordedNodeBatch(
    ctx,
    inputs,
    compositionWorks,
    entry,
  );
  if (recorded !== undefined) return;

  await runWritePlan(
    nodeWritePlanContext(ctx),
    mixedBatchWritePlan(
      [
        ...nodeBatchConstraintProbes(ctx, inputs, "create"),
        ...compositionBatchConstraintProbes(compositionWorks),
      ],
      nodeBatchCreateRequiresIdentityLock(ctx, inputs),
    ),
    entry,
    async ({ session, target, lock, transactionMode, frame }) => {
      const preparedCreates = await prepareBatchCreates(ctx, inputs, target);
      const partition = partitionCreates(preparedCreates);
      if (transactionMode === "none") {
        assertCreateBoundary(ctx, preparedCreates, false);
      }
      // A resurrection is a node update planned from the tombstone it read:
      // refused here, before the insert unit writes, on a target that cannot
      // bind it to that row (`assertNodeUpdatePreconditionSupported`).
      if (partition.resurrections.length > 0) {
        assertNodeUpdatePreconditionSupported(
          operationEntryBackend(frame),
          nodeKindsClaimReads(
            ctx,
            partition.resurrections.map((prepared) => prepared.kind),
          ),
        );
      }
      // The tombstones it lands on, held before the insert unit's claims.
      await holdCreateBatchRows(ctx, frame, partition.resurrections, [], true);
      const foldInserts = await prepareNodeCreatesFold(
        ctx,
        frame,
        target,
        partition.inserts,
      );
      const foldResurrections = await prepareNodeCreatesFold(
        ctx,
        frame,
        target,
        partition.resurrections,
      );

      // See `prepareBatchCompositionCreateEdges`'s docblock.
      const preparedCompositionEdges = await prepareBatchCompositionCreateEdges(
        ctx,
        target,
        lock,
        "nodes.bulkInsert",
        preparedCreates,
        compositionWorks,
      );

      // ## Resurrections follow the whole insert unit
      //
      // The batch INSERT, its claim groups and its sidecar batch are ONE session
      // call, so the resurrection updates that used to run BETWEEN the insert and
      // the fans now run after all of them. That is the one statement-order
      // difference this migration makes, and it is safe because the two groups
      // touch disjoint rows: a prepared create is either an insert or a
      // resurrection, never both, and the embedding/fulltext rows are
      // node-id-keyed. Their only shared resource is the claim relation — and two
      // batch members claiming one key are already refused during preparation,
      // which registers each row's pending claims so a later row sees an earlier
      // one ({@link prepareBatchCreates}). So no error this batch can raise
      // depends on which of the two groups writes first.
      await withAlreadyExistsTranslation("node", () =>
        session.createNodesNoReturn(
          partition.inserts.map((prepared) => nodeCreateWork(prepared)),
          claimsToReserve(
            target,
            partition.inserts.length,
            resurrectionClaims(ctx, partition.resurrections),
          ),
        ),
      );
      for (const prepared of partition.resurrections) {
        await resurrectPreparedNode(ctx, session, target, prepared);
      }
      await foldInserts("fold");
      await foldResurrections("restore");
      await insertPreparedCompositionEdges(
        ctx,
        session,
        preparedCompositionEdges,
      );
    },
    { didWrite: writeResultAlwaysChanges },
  );
}

/**
 * Executes batched node creates and returns the inserted node payloads.
 *
 * Uses batch validation caching and a single multi-row INSERT with RETURNING
 * when the backend supports it. Falls back to sequential inserts otherwise.
 *
 * Note: `withOperationHooks` is intentionally skipped for batch throughput.
 * Per-item hooks would negate the performance benefit of batching.
 */
export async function executeNodeCreateBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  inputs: readonly CreateNodeInput[],
  entry: OperationEntry,
  options?: NodeCreateBatchOptions,
): Promise<readonly Node[]> {
  const backend = operationEntryBackend(entry);
  if (inputs.length === 0) return [];

  // See `executeNodeCreateNoReturnBatch`'s identical preamble.
  const compositionWorks = resolveBatchCompositionWorks(ctx, inputs, backend);

  const pairedUpdates = options?.pairedUpdates ?? [];
  // The native program issues its inserts in the statement that decides
  // them, leaving no point at which the paired updates could be decided
  // first, so a batch that has any takes the portable frame.
  const atomicExecutor =
    pairedUpdates.length > 0 ?
      undefined
    : resolveAtomicNodeBatchExecutor({
        backend,
        graph: ctx.graph,
        registry: ctx.registry,
        inputs,
        schemaVersion: ctx.schemaVersion,
        identityEnabled: ctx.identity !== undefined,
        historyEnabled: ctx.historyEnabled,
        revisionTrackingEnabled: ctx.revisionTrackingEnabled,
      });

  if (atomicExecutor !== undefined) {
    const preparedCreates = await prepareAtomicBatchCreates(
      ctx,
      inputs,
      backend,
      options,
    );
    const entries = atomicNodeBatchEntries(
      preparedCreates,
      atomicExecutor.claimSupport,
    );
    if (entries !== undefined) {
      const schemaFence = {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      };
      const returnedRows = await withAtomicNodeClaimTranslation(
        backend,
        "node.bulkCreate",
        preparedCreates,
        () =>
          withAlreadyExistsTranslation("node", () =>
            atomicExecutor({ entries, resultMode: "rows", schemaFence }),
          ),
      );
      if (returnedRows.length === 0) {
        await diagnoseAtomicNodeBatchNoRow(
          ctx,
          backend,
          preparedCreates,
          "create",
        );
      }
      if (returnedRows.length !== preparedCreates.length) {
        throw new DatabaseOperationError(
          `Atomic node batch returned ${returnedRows.length} rows, expected ${preparedCreates.length}`,
          {
            operation: "insert",
            entity: "node",
            attempted: preparedCreates.map((prepared) => ({
              kind: prepared.kind,
              id: prepared.id,
            })),
          },
        );
      }
      memoizeLeasedSchemaFence(ctx, entry);
      return restoreAtomicNodeBatchRows(
        ctx.graphId,
        preparedCreates,
        returnedRows,
      ).map((row) => rowToNode(row));
    }
  }

  const recorded =
    pairedUpdates.length > 0 ?
      undefined
    : await createRecordedNodeBatch(
        ctx,
        inputs,
        compositionWorks,
        entry,
        options,
      );
  if (recorded !== undefined) return recorded.map((row) => rowToNode(row));

  return runWritePlan(
    nodeWritePlanContext(ctx),
    mixedBatchWritePlan(
      [
        ...nodeBatchConstraintProbes(ctx, inputs, "create"),
        ...compositionBatchConstraintProbes(compositionWorks),
        // The paired updates are decided under this frame's fence.
        ...nodeUpdateConstraintProbes(ctx, pairedUpdates),
      ],
      nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({ session, target, lock, transactionMode, frame }) => {
      const preparedCreates = await prepareBatchCreates(
        ctx,
        inputs,
        target,
        options,
      );
      const partition = partitionCreates(preparedCreates);
      if (transactionMode === "none") {
        assertCreateBoundary(ctx, preparedCreates, pairedUpdates.length > 0);
      }
      // A resurrection, or an update paired with this create batch, is a node
      // update planned from a read row: refused here, before the insert unit
      // writes, on a target that cannot bind it to that row
      // (`assertNodeUpdatePreconditionSupported`).
      if (partition.resurrections.length > 0 || pairedUpdates.length > 0) {
        assertNodeUpdatePreconditionSupported(
          operationEntryBackend(frame),
          nodeKindsClaimReads(ctx, [
            ...partition.resurrections.map((prepared) => prepared.kind),
            ...pairedUpdates.map((update) => update.input.kind),
          ]),
        );
      }
      const foldInserts = await prepareNodeCreatesFold(
        ctx,
        frame,
        target,
        partition.inserts,
      );
      const foldResurrections = await prepareNodeCreatesFold(
        ctx,
        frame,
        target,
        partition.resurrections,
      );
      // The tombstones and paired-update rows this frame writes, held
      // before any claim and planned from as held.
      const held = await holdCreateBatchRows(
        ctx,
        frame,
        partition.resurrections,
        pairedUpdates,
        options?.pairedUpdatesHeld === true,
      );
      const creates = {
        createCount: partition.inserts.length,
        writes: resurrectionClaims(ctx, partition.resurrections),
      };
      let reserved = claimsToReserve(
        target,
        creates.createCount,
        creates.writes,
      );
      if (held.pairedUpdates.length > 0) {
        const paired = await prepareNodeUpdateSet(
          ctx,
          held.pairedUpdates,
          frame,
          target,
          lock,
          {
            storedRows: new Map(
              held.pairedUpdates.flatMap((entry) =>
                entry.existing === undefined ?
                  []
                : [[entry.input.id, entry.existing]],
              ),
            ),
            pendingCreates: preparedCreates,
          },
        );
        reserved = updateClaimsToReserve(
          target,
          held.pairedUpdates,
          paired,
          creates,
        );
      }

      // See `prepareBatchCompositionCreateEdges`'s docblock.
      const preparedCompositionEdges = await prepareBatchCompositionCreateEdges(
        ctx,
        target,
        lock,
        "nodes.bulkCreate",
        preparedCreates,
        compositionWorks,
      );

      // One call for claims + row + sidecars, so the resurrections follow the
      // whole unit — same reasoning as {@link executeNodeCreateNoReturnBatch}.
      const inserted = await withAlreadyExistsTranslation("node", () =>
        session.createNodes(
          partition.inserts.map((prepared) => nodeCreateWork(prepared)),
          reserved,
        ),
      );
      const resurrected: BackendNodeRow[] = [];
      for (const prepared of partition.resurrections) {
        resurrected.push(
          await resurrectPreparedNode(ctx, session, target, prepared),
        );
      }
      const byReference = new Map(
        [...inserted, ...resurrected].map((row) => [
          nodeRefKey({ kind: row.kind, id: row.id }),
          row,
        ]),
      );
      const rows = preparedCreates.map((prepared) =>
        requireDefined(
          byReference.get(nodeRefKey({ kind: prepared.kind, id: prepared.id })),
          `Missing written row for ${prepared.kind} ${prepared.id}`,
        ),
      );
      await foldInserts("fold");
      await foldResurrections("restore");
      await insertPreparedCompositionEdges(
        ctx,
        session,
        preparedCompositionEdges,
      );

      return rows.map((row) => rowToNode(row));
    },
    { didWrite: writeResultAlwaysChanges },
  );
}

// ============================================================
// Node Update Operations
// ============================================================

/** The one identity hook {@link applyIdentityWindowEnd} reads off a context. */
export type IdentityWindowEndContext = Readonly<{
  identity?: Pick<
    NonNullable<NodeOperationContext<GraphDef>["identity"]>,
    "requireValidityEndCompatible"
  >;
}>;

/** Whether a node write states a new valid-time window end — set or cleared. */
function nodeWriteMovesWindowEnd(
  input: Readonly<{ validTo?: string; clearValidTo?: true }>,
): boolean {
  return input.validTo !== undefined || input.clearValidTo === true;
}

/**
 * Whether identity participates in an update of an existing node: when it
 * RESURRECTS (the restored row folds), and when it moves its validity end (an
 * end reads the identity's other members). A live-row update cannot change a
 * node's kind, so nothing else folds.
 */
function nodeUpdateTouchesIdentity(
  input: Readonly<{ validTo?: string; clearValidTo?: true }>,
  clearDeleted: boolean,
): boolean {
  return clearDeleted || nodeWriteMovesWindowEnd(input);
}

/**
 * The identity half of a node write that moves its own window end, inside the
 * write frame and before the row write: every update path that can carry
 * `validTo` or `clearValidTo` runs this one owner — the store's own updates
 * and interchange import's `onConflict: "update"` (through
 * `StoreRuntime.applyImportedNodeWindowEnd`) — so a narrowed, widened or
 * cleared end is refused or noted the same way whichever path writes it.
 */
export async function applyIdentityWindowEnd(
  ctx: IdentityWindowEndContext,
  frame: OperationEntry,
  target: IdentityTarget,
  input: Readonly<{
    kind: string;
    id: string;
    validTo?: string;
    clearValidTo?: true;
  }>,
): Promise<void> {
  const validTo = validateOptionalCanonicalIsoDate(input.validTo, "validTo");
  const identity = ctx.identity;
  if (identity === undefined || !nodeWriteMovesWindowEnd(input)) return;
  await identity.requireValidityEndCompatible(
    frame,
    target,
    { kind: input.kind, id: input.id },
    validTo,
  );
}

/**
 * A node row write that moves its window end, with its identity half, as one
 * unit: {@link applyIdentityWindowEnd} refuses or notes, then `writeRow` runs.
 * The note describes that write, so it stands only if the write does: when
 * `writeRow` is refused the note is withdrawn before the refusal propagates.
 * A caller that catches the refusal inside `store.transaction(...)` and
 * commits therefore records no `window-end` transition, and allocates no
 * recorded revision, for an update that never happened.
 *
 * `writeRow` covers every statement up to and including the row write, so a
 * refusal any of them raises withdraws the note too.
 */
async function writeNodeRowMovingWindowEnd<G extends GraphDef, T>(
  ctx: NodeOperationContext<G>,
  frame: OperationEntry,
  target: IdentityTarget,
  input: Parameters<typeof applyIdentityWindowEnd>[3],
  writeRow: () => Promise<T>,
): Promise<T> {
  const withdrawWindowEndNote = await collectRecordedIdentityTransitionNotes(
    frame,
    target,
    () => applyIdentityWindowEnd(ctx, frame, target, input),
  );
  try {
    return await writeRow();
  } catch (error) {
    withdrawWindowEndNote();
    throw error;
  }
}

/** Whether an update replaces a live row's props and states nothing else. */
function replacesPropsOnly({
  input,
  clearDeleted,
}: Pick<NodeUpsertUpdateBatchEntry, "input" | "clearDeleted">): boolean {
  return (
    !clearDeleted &&
    input.validFrom === undefined &&
    !nodeWriteMovesWindowEnd(input)
  );
}

function resolveAtomicNodeUpdateExecutor<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  backend: StatementBackend,
): AtomicNodeResolvedUpdateBatchExecutor | undefined {
  const first = entries[0];
  if (first === undefined) return;
  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  if (
    distinctIds.size !== entries.length ||
    !entries.every((entry) => replacesPropsOnly(entry))
  ) {
    return;
  }
  return resolveAtomicNodeResolvedUpdateBatchExecutor({
    backend,
    graph: ctx.graph,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    kind: first.input.kind,
    entryCount: entries.length,
    identityEnabled: ctx.identity !== undefined,
    registry: ctx.registry,
  });
}

export async function executeNodeUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  entry: OperationEntry,
  options?: Readonly<{ clearDeleted?: boolean }>,
): Promise<Node> {
  const backend = operationEntryBackend(entry);
  // The capability refusals are taken on the backend the CALLER handed in,
  // before the frame opens: a stated `clearValidTo` a backend does not promise
  // to apply must be refused, never accepted and dropped, and no transaction is
  // needed to read a capability. Same placement as `executeNodeUpsertUpdate`'s.
  // A kind with uniqueness claims is refused here too, on the transaction
  // target itself when the caller runs inside `store.transaction()`, unless it
  // holds the read (`assertNodeUpdatePreconditionSupported`).
  assertNodeUpdatePreconditionSupported(
    backend,
    nodeKindsClaimReads(ctx, [input.kind]),
  );
  if (input.clearValidTo === true) {
    assertClearValidToSupported(backend, "node");
  }
  const atomicEntry = {
    input,
    clearDeleted: options?.clearDeleted === true,
  } satisfies NodeUpsertUpdateBatchEntry;
  const atomicExecutor = resolveAtomicNodeUpdateExecutor(
    ctx,
    [atomicEntry],
    backend,
  );
  const opContext = ctx.createOperationContext(
    "update",
    "node",
    input.kind,
    input.id,
  );
  const recordedAutocommit = recordedAutocommitForNodeUpdate({
    backend,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    schema: getNodeRegistration(ctx.graph, input.kind).type.schema,
    replacesPropsOnly: replacesPropsOnly(atomicEntry),
  });
  const plan = nodeBatchWritePlan(
    nodeUpdateConstraintProbes(ctx, [atomicEntry]),
    nodeUpdateTouchesIdentity(input, options?.clearDeleted === true) &&
      nodeRequiresIdentityLock(ctx),
  );
  const work = { ctx, input, options, recordedAutocommit };
  if (recordedAutocommit !== undefined) {
    return executeWriteProgram(
      nodeWritePlanContext(ctx),
      {
        kind: "autocommit",
        entry: recordedAutocommit.root,
        transactional: entry,
        opContext,
      },
      plan,
      executeNodeUpdateRows<G>,
      work,
      { didWrite: writeResultAlwaysChanges },
    );
  }
  return runWritePlanPreferringProgram(
    nodeWritePlanContext(ctx),
    { entry, opContext },
    atomicExecutor === undefined ? undefined : (
      async () => {
        const nodes = await executeAtomicNodeResolvedUpdates(
          ctx,
          [atomicEntry],
          entry,
          atomicExecutor,
        );
        return requireDefined(nodes[0]);
      }
    ),
    plan,
    (attempt) => executeNodeUpdateRows(attempt, work),
    { didWrite: writeResultAlwaysChanges },
  );
}

/**
 * Reads the row outside any transaction and replaces it in the statement that
 * records the change. A row that is not there, and whatever the statement does
 * not carry or finds changed, is left to a transaction, which decides from what
 * is current.
 */
async function recordNodeUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  { session, target, frame }: WriteAttempt<"node">,
  autocommit: RecordedAutocommit,
): Promise<Node> {
  const existing = await target.getNode(ctx.graphId, input.kind, input.id);
  if (!isLiveNodeRowPresent(existing)) {
    throw new AutocommitWriteRequiresTransaction();
  }
  const { work } = await prepareNodeUpdate(
    ctx,
    input,
    target,
    undefined,
    existing,
  );
  const revised = await session.reviseRecordedNode(
    work,
    {
      graphId: ctx.graphId,
      expectedVersion: requireDefined(ctx.schemaVersion),
    },
    autocommit,
  );
  if (revised === undefined) throw new AutocommitWriteRequiresTransaction();
  memoizeLeasedSchemaFence(ctx, frame);
  return rowToNode(revised);
}

async function executeNodeUpdateRows<G extends GraphDef>(
  attempt: WriteAttempt<"node">,
  {
    ctx,
    input,
    options,
    recordedAutocommit,
  }: Readonly<{
    ctx: NodeOperationContext<G>;
    input: UpsertUpdateNodeInput;
    options: Readonly<{ clearDeleted?: boolean }> | undefined;
    /** How a history store's statement records the update. */
    recordedAutocommit: RecordedAutocommit | undefined;
  }>,
): Promise<Node> {
  const { session, target, lock, frame, transactionMode } = attempt;
  if (recordedAutocommit !== undefined && transactionMode === "none") {
    return recordNodeUpdate(ctx, input, attempt, recordedAutocommit);
  }
  const restoring = options?.clearDeleted === true;
  if (restoring) {
    await assertRestoredRequiredPartsAttached(
      { graphId: ctx.graphId, registry: ctx.registry, lock },
      target,
      [{ kind: input.kind, id: input.id }],
    );
  }
  const foldRestored =
    restoring ?
      await prepareNodeFold(ctx, frame, target, [
        { kind: input.kind, id: input.id },
      ])
    : undefined;
  const node = await writeNodeRowMovingWindowEnd(
    ctx,
    frame,
    target,
    input,
    () =>
      performNodeUpdateWithResurrectionRecovery(
        ctx,
        input,
        session,
        target,
        frame,
        options,
      ),
  );
  await foldRestored?.("restore");
  return node;
}

/** Bounds one kind's subset schemas. An application patches a handful of subsets. */
const MAX_PROPERTY_SUBSET_SCHEMAS = 64;

const propertySubsetSchemas = new WeakMap<KindSchema, Map<string, z.ZodType>>();

/**
 * The schema of one subset of a kind's properties, all optional, derived once
 * per kind schema and subset: deriving it and compiling its parser costs more
 * than the parse. The subset's order is part of its identity because Zod
 * returns the parsed properties in the order they were picked.
 */
function propertySubsetSchema(
  schema: KindSchema,
  properties: readonly string[],
): z.ZodType {
  let subsets = propertySubsetSchemas.get(schema);
  if (subsets === undefined) {
    subsets = new Map();
    propertySubsetSchemas.set(schema, subsets);
  }
  return getOrCreateLru(
    subsets,
    JSON.stringify(properties),
    MAX_PROPERTY_SUBSET_SCHEMAS,
    () => {
      // Reconstruct from the object shape so object-level refinements stay on
      // the complete after-image. Zod 4 throws if `schema.partial()` is called
      // on a refined object. Pick before parsing: Zod 4 applies defaults even
      // inside optional fields, so a partial schema alone would inject values
      // for omitted properties.
      const shape = (objectSchemaShape(schema) ?? {}) as z.ZodRawShape;
      const picked = Object.fromEntries(
        properties.map((property) => [property, true as const]),
      );
      return z.object(shape).pick(picked).partial();
    },
  );
}

function validateNodePropertySubset(
  schema: KindSchema,
  properties: Record<string, unknown>,
  context: Readonly<{ kind: string; operation: "update" }>,
) {
  // Parsed only: the storability of a `Date` is decided by the encoder, from
  // the one rendering it writes (`encodeSetUpdateValue`).
  return parseNodeProps(
    propertySubsetSchema(schema, Object.keys(properties)),
    properties,
    context,
  );
}

/**
 * A set update's validated patch or expectation value, encoded as the JSON the
 * backend receives (`encodeStoredDatesFor`). A `Date` its property's schema
 * would not read back as a `Date` is refused: the after-image would hold a
 * string where the caller stated a `Date`, and the uniqueness claim rebuilt
 * from it would not match the one a create takes for that `Date`.
 */
function encodeSetUpdateValue(
  schema: KindSchema,
  kind: string,
  property: string,
  value: unknown,
): unknown {
  // Encoded as a one-property props object, so the kind schema states the
  // property's position and the reported path starts at the property.
  const encoding = encodeStoredDatesFor(schema, { [property]: value }, "");
  if (encoding.kind === "encoded") {
    return (encoding.value as Record<string, unknown>)[property];
  }
  if (encoding.kind === "unstorable") {
    throwUnstorableDate(unstorableDateIssueOf(encoding.unstorable), {
      entityType: "node",
      kind,
      operation: "update",
    });
  }
  throw new ValidationError(
    `Set update property "${property}" holds a Date at ${encoding.path} that its schema does not read back as a Date`,
    {
      entityType: "node",
      kind,
      operation: "update",
      issues: [
        {
          path: encoding.path,
          message:
            "A set update stores a Date as its ISO text, which only a position whose schema accepts nothing but a Date reads back as a Date",
        },
      ],
    },
  );
}

/**
 * The stored text a `compareAndSet()` expectation's `Date` compares as: the
 * instant the caller stated, encoded by the encoder every write uses
 * (`encodeSetUpdateValue`). Only its type is validated: it must be a
 * storable `Date` (`unstorableDateIssue`, the decision every write makes)
 * at a position the store reads back as a `Date`. A schema's transforms and
 * `.overwrite()` checks decide what a WRITE stores; applying one here would
 * compare a different instant than the caller stated, so an expectation of
 * noon matched a row holding the midnight a normalizing schema writes.
 */
function expectedDateText(
  schema: KindSchema,
  kind: string,
  property: string,
  value: Date,
): JsonScalar {
  const unstorable = unstorableDateIssue({ [property]: value });
  if (unstorable !== undefined) {
    throw new ValidationError(
      `compareAndSet() expected property "${property}": ${unstorable.path}: ${unstorable.message}`,
      { entityType: "node", kind, operation: "update", issues: [unstorable] },
    );
  }
  return encodeSetUpdateValue(schema, kind, property, value) as JsonScalar;
}

function normalizeCompareAndSetExpectations(
  schema: KindSchema,
  kind: string,
  inputExpected: Record<string, unknown>,
): Readonly<Record<string, NodePropertyExpectation>> {
  if (Object.keys(inputExpected).length === 0) {
    throw new ValidationError("compareAndSet() expected must not be empty", {
      entityType: "node",
      kind,
      operation: "update",
      issues: [{ path: "expected", message: "Provide at least one property" }],
    });
  }
  const shape = objectSchemaShape(schema) ?? {};
  const unknownExpectedProperty = Object.keys(inputExpected).find(
    (property) => !Object.hasOwn(shape, property),
  );
  if (unknownExpectedProperty !== undefined) {
    throw new ValidationError(
      `Unknown ${kind} property in compareAndSet() expected state: ${unknownExpectedProperty}`,
      {
        entityType: "node",
        kind,
        operation: "update",
        issues: [
          {
            path: unknownExpectedProperty,
            message: "Property is not declared by the node schema",
          },
        ],
      },
    );
  }

  const expected = createDataKeyedBag<NodePropertyExpectation>();
  const scalarExpectedInput = createDataKeyedBag<unknown>();
  for (const [property, value] of Object.entries(inputExpected)) {
    if (value === compareAndSetAbsent) {
      expected[property] = { kind: "absent" };
      continue;
    }
    // A `Date` is the one object an expectation may state. It names an
    // instant to compare, not a value to write, so it is not parsed through
    // the property's schema: a transform or `.overwrite()` there would turn
    // it into a different instant than the caller stated.
    if (value instanceof Date) {
      expected[property] = {
        kind: "value",
        value: expectedDateText(schema, kind, property, value),
      };
      continue;
    }
    if (value === undefined || (typeof value === "object" && value !== null)) {
      throw new ValidationError(
        `compareAndSet() expected property "${property}" must be a JSON scalar, a Date, or compareAndSetAbsent`,
        {
          entityType: "node",
          kind,
          operation: "update",
          issues: [
            {
              path: property,
              message:
                "Expected a string, number, boolean, null, Date, or compareAndSetAbsent",
            },
          ],
        },
      );
    }
    scalarExpectedInput[property] = value;
  }

  if (Object.keys(scalarExpectedInput).length === 0) return expected;
  const parsedExpected = validateNodePropertySubset(
    schema,
    scalarExpectedInput,
    { kind, operation: "update" },
  );
  for (const property of Object.keys(scalarExpectedInput)) {
    const value = encodeSetUpdateValue(
      schema,
      kind,
      property,
      parsedExpected[property],
    );
    if (value === undefined || (typeof value === "object" && value !== null)) {
      throw new ValidationError(
        `compareAndSet() expected property "${property}" did not resolve to a JSON scalar`,
        {
          entityType: "node",
          kind,
          operation: "update",
          issues: [{ path: property, message: "Expected a JSON scalar" }],
        },
      );
    }
    assertJsonValue(
      value,
      property,
      `Node "${kind}" compareAndSet expected state`,
    );
    expected[property] = { kind: "value", value: value as JsonScalar };
  }
  return expected;
}

/**
 * Executes an atomic, set-based update of current nodes. The backend returns
 * every after-image so the Store can validate the complete rows before
 * rebuilding all derived sidecars inside the same transaction.
 */
/**
 * Reads the row that meets the expectations, with its patched props, outside any
 * transaction, and replaces it in the statement that records the change. No such
 * row is the answer, and costs no lock.
 *
 * The statement declines when the row changed meanwhile. Another writer has then
 * usually taken what this one expected, so the expectations are read once more. A
 * row that still meets them is left to a transaction, which locks it.
 *
 * Specified by specs/RecordedUpdate.tla.
 */
async function recordNodeCompareAndSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  work: NodeCompareAndSetWork,
  { session, frame }: WriteAttempt<"node">,
  autocommit: RecordedAutocommit,
): Promise<NodeSetUpdateResult> {
  const { kind, schema, uniqueConstraints } = work;
  const params = compareAndSetParams(ctx.graphId, work);
  const schemaFence = {
    graphId: ctx.graphId,
    expectedVersion: requireDefined(ctx.schemaVersion),
  };
  const read = await autocommit.readCompareAndSet(params, schemaFence);
  if (read.kind === "unmatched") return { affectedCount: 0 };
  if (read.kind === "undecided" || !isLiveNodeRowPresent(read.existing))
    throw new AutocommitWriteRequiresTransaction();

  const { existing } = read;
  const [patched] = validateReturnedSetRows(kind, schema, uniqueConstraints, [
    { id: existing.id, props: read.props },
  ]);
  const revised = await session.reviseRecordedNode(
    {
      existing,
      schema,
      claimTransition: nodeClaimTransition(
        existing,
        rowPropsToObject(existing.props),
        requireDefined(patched).props,
        uniqueConstraints,
      ),
    },
    schemaFence,
    autocommit,
  );
  if (revised !== undefined) {
    memoizeLeasedSchemaFence(ctx, frame);
    return { affectedCount: 1 };
  }
  const current = await autocommit.readCompareAndSet(params, schemaFence);
  if (current.kind === "unmatched") return { affectedCount: 0 };
  throw new AutocommitWriteRequiresTransaction();
}

export async function executeNodeSetUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  inputPatch: Record<string, unknown>,
  candidateIds: CompiledSelectSql,
  candidateIdColumn: string,
  entry: OperationEntry,
  request: NodeSetUpdateRequest,
): Promise<Readonly<{ affectedCount: number }>> {
  const backend = operationEntryBackend(entry);
  const operation = request.operation;
  const registration = getNodeRegistration(ctx.graph, kind);
  const schema = registration.type.schema;
  const uniqueConstraints = registration.unique ?? [];

  if (!backend.capabilities.execution.interactiveTransactions) {
    throw new ConfigurationError(
      `${operation}() requires a transactional backend so validation and sidecars are atomic`,
      { code: "SET_UPDATE_TRANSACTIONS_REQUIRED", kind },
    );
  }
  const unitRefusal = resolveWriteUnitRefusal(ctx, backend);
  if (unitRefusal !== undefined) refuseNodeSetUpdateUnit(kind, unitRefusal);
  if (operation === "updateWhere" && backend.updateNodeSet === undefined) {
    throw new ConfigurationError(
      "This backend does not support set-based node updates",
      { code: "SET_UPDATE_UNSUPPORTED", kind },
    );
  }
  if (
    operation === "compareAndSet" &&
    backend.compareAndSetNode === undefined
  ) {
    throw new ConfigurationError(
      "This backend does not support node compare-and-set",
      { code: "COMPARE_AND_SET_UNSUPPORTED", kind },
    );
  }
  if (Object.keys(inputPatch).length === 0) {
    throw new ValidationError(`${operation}() patch must not be empty`, {
      entityType: "node",
      kind,
      operation: "update",
      issues: [{ path: "patch", message: "Provide at least one property" }],
    });
  }
  const shape = objectSchemaShape(schema) ?? {};
  const unknownProperty = Object.keys(inputPatch).find(
    (property) => !Object.hasOwn(shape, property),
  );
  if (unknownProperty !== undefined) {
    throw new ValidationError(
      `Unknown ${kind} property in ${operation}() patch: ${unknownProperty}`,
      {
        entityType: "node",
        kind,
        operation: "update",
        issues: [
          {
            path: unknownProperty,
            message: "Property is not declared by the node schema",
          },
        ],
      },
    );
  }

  const parsedPatch = validateNodePropertySubset(schema, inputPatch, {
    kind,
    operation: "update",
  });
  // Data-keyed: `property` comes from the caller's patch object.
  const patch = createDataKeyedBag<JsonValue>();
  const unsetProperties: string[] = [];
  for (const [property, value] of Object.entries(parsedPatch)) {
    if (value === undefined) {
      unsetProperties.push(property);
      continue;
    }
    // The backend receives JSON, so a validated `Date` is encoded here as the
    // text every other write stores for it; anything else non-JSON is refused.
    const encoded = encodeSetUpdateValue(schema, kind, property, value);
    assertJsonValue(encoded, property, `Node "${kind}" ${operation} patch`);
    patch[property] = encoded as JsonValue;
  }
  if (Object.keys(patch).length === 0 && unsetProperties.length === 0) {
    throw new ValidationError(
      `${operation}() patch has no recognized properties`,
      {
        entityType: "node",
        kind,
        operation: "update",
        issues: [
          { path: "patch", message: "Provide a declared node property" },
        ],
      },
    );
  }

  const expected =
    request.operation === "compareAndSet" ?
      normalizeCompareAndSetExpectations(schema, kind, request.expected)
    : createDataKeyedBag<NodePropertyExpectation>();

  if (
    uniqueConstraints.length > 0 &&
    missingRequiredExtras(
      UNIQUE_SIDECAR_BATCH,
      ctx.uniqueSidecarBatch,
      "set-based node update",
    ).length > 0
  ) {
    throw new ConfigurationError(
      "updateWhere() requires batched uniqueness sidecar operations for constrained nodes",
      { code: "SET_UPDATE_UNIQUENESS_UNSUPPORTED", kind },
    );
  }
  assertNodeSetUpdateSidecars(kind, schema, backend);

  const work: NodeSetUpdateWork = {
    kind,
    schema,
    uniqueConstraints,
    patch,
    unsetProperties,
    candidateIds,
    candidateIdColumn,
    ...(operation === "compareAndSet" ?
      { operation, expected }
    : { operation }),
  };
  const hookContext = ctx.createBulkOperationContext(operation, kind);
  const recordedAutocommit =
    work.operation === "compareAndSet" ?
      recordedAutocommitForNodeUpdate({
        backend,
        schemaVersion: ctx.schemaVersion,
        historyEnabled: ctx.historyEnabled,
        schema,
        replacesPropsOnly: true,
      })
    : undefined;
  let execute: ReturnType<typeof refuseNodeSetUpdateTarget> | undefined;
  return runOperationUnit(entry, () =>
    ctx.withBulkOperationHooks(hookContext, () =>
      executeWriteProgram(
        nodeWritePlanContext(ctx),
        recordedAutocommit === undefined ?
          { kind: "managed", entry, opContext: undefined }
        : {
            kind: "autocommit",
            entry: recordedAutocommit.root,
            transactional: entry,
            opContext: undefined,
          },
        nodeWritePlan(nodeFencesConstraintProbe(ctx, kind, "update"), false),
        (attempt, setUpdate: NodeSetUpdateWork) =>
          (
            setUpdate.operation === "compareAndSet" &&
            recordedAutocommit !== undefined &&
            attempt.transactionMode === "none"
          ) ?
            recordNodeCompareAndSet(ctx, setUpdate, attempt, recordedAutocommit)
          : attempt.session.reviseNodeSet(
              setUpdate,
              { validityLowerBound: {} },
              requireDefined(execute, "set update target was not checked"),
            ),
        work,
        {
          preflight: (target, mode) => {
            const refusal = resolveWriteUnitRefusal(ctx, target);
            if (mode === "existing" && refusal !== undefined) {
              refuseNodeSetUpdateUnit(kind, refusal);
            }
            execute = refuseNodeSetUpdateTarget(ctx, work, target);
          },
          advanceRevisionInsideUnit: true,
          didWrite: (result) => result.affectedCount > 0,
        },
      ),
    ),
  );
}

/**
 * Executes a node update for upsert — bypasses operation hooks
 * and allows updating soft-deleted nodes when clearDeleted is set.
 */
export async function executeNodeUpsertUpdate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  input: UpsertUpdateNodeInput,
  entry: OperationEntry,
  options?: Readonly<{
    clearDeleted?: boolean;
    /**
     * Present only from the get-or-create entries' existing-row
     * leg (`executeNodeGetOrCreateByConstraint` and its bulk twin): the
     * stated `partOf` is decided, prepared, and written in the SAME
     * transaction as this property update, reads first and writes last
     * (decide, prepare, update, insert). A refusal from any read leaves
     * nothing written, and a refused update never reaches the insert — see
     * {@link prepareCompositionAttachmentDecision} for why the order is
     * load-bearing. The request is resolved with `onIncumbent: "refuse"`, so
     * this leg attaches or is satisfied; a move is `reparent`'s decision.
     */
    compositionAttachment?: CompositionAttachmentRequest;
  }>,
): Promise<Node> {
  const backend = operationEntryBackend(entry);
  assertNodeUpdatePreconditionSupported(
    backend,
    nodeKindsClaimReads(ctx, [input.kind]),
  );
  if (input.clearValidTo === true) {
    assertClearValidToSupported(backend, "node");
  }
  const compositionAttachment = options?.compositionAttachment;
  return runWritePlan(
    nodeWritePlanContext(ctx),
    // A mixed plan unconditionally — see `executeNodeCreateInternal`'s
    // identical note: `entity` only widens the STATIC session type, with no
    // runtime effect on a call that carries no `compositionAttachment`.
    mixedBatchWritePlan(
      [
        ...nodeUpdateConstraintProbes(ctx, [
          { input, clearDeleted: options?.clearDeleted === true },
        ]),
        compositionAttachment === undefined ? undefined : (
          COMPOSITION_EDGE_FENCE
        ),
      ],
      nodeUpdateTouchesIdentity(input, options?.clearDeleted === true) &&
        nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({ session, target, lock, frame }) => {
      // A resurrection that states an attachment is decided below; one that
      // states none may only restore a part that still holds a live whole.
      if (
        options?.clearDeleted === true &&
        compositionAttachment === undefined
      ) {
        await assertRestoredRequiredPartsAttached(
          { graphId: ctx.graphId, registry: ctx.registry, lock },
          target,
          [{ kind: input.kind, id: input.id }],
        );
      }
      const restoresPartRow = options?.clearDeleted === true;
      const foldRestored =
        restoresPartRow ?
          await prepareNodeFold(ctx, frame, target, [
            { kind: input.kind, id: input.id },
          ])
        : undefined;
      const { node, preparedAttachment } = await writeNodeRowMovingWindowEnd(
        ctx,
        frame,
        target,
        input,
        async () => {
          // Reads first, then writes — `prepareCompositionAttachmentDecision`
          // owns the reason.
          const decided =
            compositionAttachment === undefined ? undefined : (
              await decideCompositionAttachmentUnderFence(
                ctx.registry,
                target,
                ctx.graphId,
                input.id,
                compositionAttachment,
                lock,
                { partRowRestoredByUpdate: restoresPartRow },
              )
            );
          const prepared =
            decided === undefined ? undefined : (
              await prepareCompositionAttachmentDecision(
                ctx,
                target,
                lock,
                input.id,
                decided,
                { partRowRestoredByUpdate: restoresPartRow },
              )
            );
          return {
            preparedAttachment: prepared,
            node: await performNodeUpdateWithResurrectionRecovery(
              ctx,
              input,
              session,
              target,
              frame,
              options,
            ),
          };
        },
      );
      await foldRestored?.("restore");
      if (preparedAttachment !== undefined) {
        await insertPreparedCompositionEdge(ctx, session, preparedAttachment);
      }
      return node;
    },
    { didWrite: writeResultAlwaysChanges },
  );
}

/**
 * Executes an already-resolved set of node upsert updates under one write plan.
 *
 * Collection-level resolution still owns input order, repeated-id running
 * state, and create/update partitioning. This boundary owns the database work:
 * one graph fence and one write session cover the complete update set instead
 * of opening a managed frame for every member.
 */
export async function executeNodeResolvedMutationSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  creates: readonly CreateNodeInput[],
  updates: readonly NodeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
): Promise<
  ResolvedMutationSetAttempt<
    Readonly<{ created: readonly Node[]; updated: readonly Node[] }>
  >
> {
  const backend = operationEntryBackend(entry);
  if (creates.length === 0 || updates.length === 0) {
    return unsupportedResolvedMutationSet();
  }
  const firstUpdate = requireDefined(updates[0]);
  const executor = resolveAtomicNodeResolvedMutationSetExecutor({
    backend,
    graph: ctx.graph,
    schemaVersion: ctx.schemaVersion,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
    kind: firstUpdate.input.kind,
    creates,
    updateCount: updates.length,
    identityEnabled: ctx.identity !== undefined,
    registry: ctx.registry,
  });
  if (executor === undefined) return unsupportedResolvedMutationSet();
  const ids = new Set([
    ...creates.map((input) => requireDefined(input.id)),
    ...updates.map((entry) => entry.input.id),
  ]);
  if (ids.size !== creates.length + updates.length) {
    return unsupportedResolvedMutationSet();
  }
  if (
    updates.some(
      (entry) =>
        entry.clearDeleted ||
        entry.existing === undefined ||
        entry.input.validFrom !== undefined ||
        entry.input.validTo !== undefined ||
        entry.input.clearValidTo === true,
    )
  ) {
    return unsupportedResolvedMutationSet();
  }

  // The eligibility owner above excludes every node kind whose create planner
  // can emit claims. Preparation is allowed to normalize that proven shape,
  // not to reopen eligibility after the operation has committed to this
  // executor. A claim here therefore means those two owners drifted.
  const preparedCreates = await prepareAtomicBatchCreates(
    ctx,
    creates,
    backend,
  );
  const createEntries = atomicNodeBatchEntries(preparedCreates, undefined);
  if (createEntries === undefined) {
    throw new CompilerInvariantError(
      "An eligible resolved node mutation set produced unsupported create claims.",
    );
  }
  const resolvedUpdates = updates.map((entry) => {
    const existing = requireDefined(entry.existing);
    const validatedProps = settledNodeUpdateProps(ctx, entry, existing);
    return {
      graphId: ctx.graphId,
      kind: entry.input.kind,
      id: entry.input.id,
      props: validatedProps,
      ...nodeRowPrecondition(
        backend,
        existing,
        nodeKindsClaimReads(ctx, [existing.kind]),
      ),
      projections: resolveAtomicNodeProjections(
        getNodeRegistration(ctx.graph, entry.input.kind).type.schema,
        validatedProps,
      ),
    };
  });
  const result = await withAlreadyExistsTranslation("node", () =>
    executor({
      creates: createEntries,
      updates: resolvedUpdates,
      schemaFence: {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    }),
  );
  if (result.created.length === 0 && result.updated.length === 0) {
    await diagnoseFusedSchemaFenceNoRow(ctx, backend);
    throw new ResolvedMutationSetMoved("node", executor);
  }
  if (
    result.created.length !== creates.length ||
    result.updated.length !== updates.length
  ) {
    throw new CompilerInvariantError(
      "Atomic resolved node mutation set returned a partial result.",
    );
  }
  memoizeLeasedSchemaFence(ctx, entry);
  const created = restoreAtomicNodeBatchRows(
    ctx.graphId,
    preparedCreates,
    result.created,
  ).map((row) => rowToNode(row));
  const updatedById = new Map(result.updated.map((row) => [row.id, row]));
  return appliedResolvedMutationSet({
    created,
    updated: updates.map((entry) =>
      rowToNode(requireDefined(updatedById.get(entry.input.id))),
    ),
  });
}

export async function executeNodeUpsertUpdateBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
): Promise<readonly Node[]> {
  const backend = operationEntryBackend(entry);
  // Every write this entry point makes is a node update planned from a read
  // row: refused before any statement on a backend that cannot bind it to
  // that row, or cannot hold the read a claimed kind's plan is decided from
  // (`assertNodeUpdatePreconditionSupported`).
  assertNodeUpdatePreconditionSupported(
    backend,
    nodeKindsClaimReads(
      ctx,
      entries.map((entry) => entry.input.kind),
    ),
  );
  if (entries.length === 0) return [];
  for (const entry of entries) {
    if (entry.input.clearValidTo === true) {
      assertClearValidToSupported(backend, "node");
    }
  }

  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  const atomicExecutor = resolveAtomicNodeUpdateExecutor(ctx, entries, backend);
  return runWritePlanPreferringProgram(
    nodeWritePlanContext(ctx),
    { entry, opContext: undefined },
    atomicExecutor === undefined ? undefined : (
      () =>
        executeAtomicNodeResolvedUpdates(ctx, entries, entry, atomicExecutor)
    ),
    nodeBatchWritePlan(
      nodeUpdateConstraintProbes(ctx, entries),
      entries.some((entry) =>
        nodeUpdateTouchesIdentity(entry.input, entry.clearDeleted),
      ) && nodeRequiresIdentityLock(ctx),
    ),
    async (unit) => {
      const nodes = await writeNodeUpsertUpdates(
        ctx,
        entries,
        distinctIds,
        unit,
      );
      await releaseReplannedClaims(ctx, unit.session, entries);
      return nodes;
    },
    { didWrite: writeResultAlwaysChanges },
  );
}

/** The portable frame of {@link executeNodeUpsertUpdateBatch}. */
async function writeNodeUpsertUpdates<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  distinctIds: ReadonlySet<string>,
  {
    session,
    target,
    lock,
    frame,
  }: Parameters<WriteRowWork<"node", readonly Node[]>>[0],
): Promise<readonly Node[]> {
  const first = requireDefined(entries[0]);
  // The set's planning read, every row locked in id order until the
  // write transaction ends (`lockNodeRowsById`), a repeated id's once.
  const storedRows =
    target.capabilities.execution.interactiveTransactions ?
      await lockNodeRowsById(
        target,
        ctx.graphId,
        first.input.kind,
        [...distinctIds],
        "update",
        () =>
          getNodeRowsByIds(
            target,
            ctx.batchPointRead,
            ctx.graphId,
            first.input.kind,
            [...distinctIds],
          ),
        ctx.batchPointRead,
      )
    : undefined;
  // A repeated id is written over what an earlier entry leaves, so only a set
  // without one is resolved from the stored rows alone.
  const resolvedRows =
    distinctIds.size === entries.length ? storedRows : undefined;
  const canBatchResolvedUpdates =
    resolvedRows !== undefined &&
    resolvedNodeUpdateBatchFitsBindBudget(
      entries.length,
      target.capabilities.maxBindParameters,
    ) &&
    entries.every(
      (entry) =>
        !entry.clearDeleted &&
        entry.input.validFrom === undefined &&
        entry.input.validTo === undefined &&
        entry.input.clearValidTo !== true,
    );
  if (
    resolvedRows !== undefined &&
    entries.some((entry) => entry.clearDeleted)
  ) {
    return writeRestoringNodeUpdateSet(
      ctx,
      entries,
      session,
      frame,
      target,
      lock,
      resolvedRows,
    );
  }
  let batchMissed = false;
  if (canBatchResolvedUpdates) {
    const resolvedEntries = entries.map((entry) => {
      const existing = resolvedRows.get(entry.input.id);
      if (!isLiveNodeRowPresent(existing)) {
        throw new NodeNotFoundError(entry.input.kind, entry.input.id);
      }
      const props = settledNodeUpdateProps(ctx, entry, existing);
      return {
        graphId: ctx.graphId,
        kind: entry.input.kind,
        id: entry.input.id,
        props,
        ...nodeRowPrecondition(
          operationEntryBackend(frame),
          existing,
          nodeKindsClaimReads(ctx, [existing.kind]),
        ),
      };
    });
    const registration = getNodeRegistration(ctx.graph, first.input.kind);
    const uniqueConstraints = registration.unique ?? [];
    const claimMoves = liveNodeClaimMoves(
      ctx.registry,
      resolvedEntries.map(({ kind, id, props }) => ({
        kind,
        id,
        props,
        constraints: uniqueConstraints,
        restores: false,
        storedProps: rowPropsToObject(
          requireDefined(resolvedRows.get(id)).props,
        ),
      })),
    );
    if (
      claimMoves !== undefined &&
      resolvedNodeBatchCanMoveClaims(createUniquenessContext(ctx, target), {
        uniqueConstraints,
        claimMoves,
      })
    ) {
      const rows = await session.reviseResolvedNodes({
        schema: registration.type.schema,
        uniqueConstraints,
        claimMoves,
        entries: resolvedEntries,
      });
      if (rows !== undefined) {
        const byId = new Map(rows.map((row) => [row.id, row]));
        return entries.map((entry) =>
          rowToNode(requireDefined(byId.get(entry.input.id))),
        );
      }
      batchMissed = true;
    }
  }
  // A zero-row version-gated batch means a peer changed at least one row
  // after the shared preimage read. The portable recovery below must start
  // from the rows that are CURRENT now: carrying the old preimage would
  // turn a partial upsert into a stale full replacement.
  const fallbackRows = batchMissed ? undefined : storedRows;
  return writeNodeUpdateSet(
    ctx,
    entries,
    session,
    frame,
    target,
    lock,
    fallbackRows,
  );
}

/**
 * Writes a set of updates of distinct nodes, at least one of which restores a
 * soft-deleted node. The set is judged as {@link writeNodeUpdateSet} judges it,
 * and then written by the resolved batch where that leaves what writing one row
 * at a time leaves. Entries the batch did not write go to that writer, which
 * judges them again from the rows that are there now: a peer may have moved
 * one, and its old preimage must not become a full replacement.
 */
async function writeRestoringNodeUpdateSet<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  lock: GraphWriteLock,
  storedRows: ReadonlyMap<string, BackendNodeRow>,
): Promise<readonly Node[]> {
  const prepared = await prepareNodeUpdateSet(
    ctx,
    entries,
    frame,
    target,
    lock,
    { storedRows },
  );
  const registration = getNodeRegistration(
    ctx.graph,
    requireDefined(entries[0]).input.kind,
  );
  const uniqueConstraints = registration.unique ?? [];
  const claimMoves = new Map(
    prepared.entries.flatMap(({ prepared: { work } }) => {
      const move = nodeClaimMove(ctx.registry, work.claimTransition);
      return move === undefined ?
          []
        : [[work.claimTransition.id, move] as const];
    }),
  );
  if (
    // Asked before the batch is tried, so the set judged here is the one that
    // is written: preparing it again would evaluate each schema twice.
    operationEntryBackend(frame).updateResolvedNodesBatch === undefined ||
    !restoringSetMayBeBatched(ctx, entries, prepared, storedRows) ||
    !resolvedNodeBatchCanMoveClaims(createUniquenessContext(ctx, target), {
      uniqueConstraints,
      claimMoves,
    })
  ) {
    return writeNodeUpdateSet(
      ctx,
      entries,
      session,
      frame,
      target,
      lock,
      storedRows,
      prepared,
    );
  }

  const rows =
    (await session.reviseResolvedNodes({
      schema: registration.type.schema,
      uniqueConstraints,
      claimMoves,
      claimsJudged: true,
      entries: prepared.entries.map(({ prepared: { work, rowAfter } }) => {
        const { existing, claimTransition } = work;
        return {
          graphId: ctx.graphId,
          kind: existing.kind,
          id: existing.id,
          props: claimTransition.props,
          ...nodeRowPrecondition(
            operationEntryBackend(frame),
            existing,
            nodeKindsClaimReads(ctx, [existing.kind]),
          ),
          ...(claimTransition.restores ?
            {
              restoredWindow: {
                validFrom: rowAfter.valid_from,
                validTo: rowAfter.valid_to,
              },
            }
          : {}),
        };
      }),
    })) ?? [];
  const rowsById = new Map(rows.map((row) => [row.id, row]));
  const written = entries.slice(0, rows.length);
  const nodes = written.map((entry) =>
    rowToNode(requireDefined(rowsById.get(entry.input.id))),
  );
  if (nodes.length === entries.length) return nodes;
  return [
    ...nodes,
    ...(await writeNodeUpdateSet(
      ctx,
      entries.slice(nodes.length),
      session,
      frame,
      target,
      lock,
      undefined,
    )),
  ];
}

/**
 * Whether the resolved batch leaves what writing a judged, restoring set one
 * row at a time leaves. It does not where
 *
 * - an entry moves the window of a live row, which the statement cannot state;
 * - a restored row joins an identity class: each fold is decided against, and
 *   recorded after, the folds of the restores before it;
 * - an entry of a graph with identity moves its window end, which is judged and
 *   recorded with that entry's own row write.
 */
function restoringSetMayBeBatched<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  prepared: PreparedNodeUpdateSet,
  storedRows: ReadonlyMap<string, BackendNodeRow>,
): boolean {
  if (prepared.foldsRestoredRows) return false;
  return entries.every(({ input }) => {
    if (ctx.identity !== undefined && nodeWriteMovesWindowEnd(input)) {
      return false;
    }
    return (
      storedRows.get(input.id)?.deleted_at !== undefined ||
      (input.validFrom === undefined && !nodeWriteMovesWindowEnd(input))
    );
  });
}

async function executeAtomicNodeResolvedUpdates<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  entries: readonly NodeUpsertUpdateBatchEntry[],
  entry: OperationEntry,
  atomicExecutor: AtomicNodeResolvedUpdateBatchExecutor,
): Promise<readonly Node[]> {
  const backend = operationEntryBackend(entry);
  const maxAttempts = atomicResolvedUpdateAttemptBudget(
    backend,
    entries.length,
    NODE_UPDATE_ATTEMPTS,
  );
  const first = requireDefined(entries[0]);
  const distinctIds = new Set(entries.map((entry) => entry.input.id));
  const supplied = entries.flatMap((entry) =>
    entry.existing === undefined ? [] : [entry.existing],
  );
  const fetched =
    supplied.length === entries.length ?
      undefined
    : await getNodeRowsByIds(
        backend,
        ctx.batchPointRead,
        ctx.graphId,
        first.input.kind,
        [...distinctIds],
      );
  let existing = fetched === undefined ? supplied : [...fetched.values()];
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const byId = new Map(existing.map((row) => [row.id, row]));
    const missing = entries.find((entry) => {
      const row = byId.get(entry.input.id);
      return row === undefined || row.deleted_at !== undefined;
    });
    if (missing !== undefined) {
      // This update-only partition was resolved from live rows. Once a
      // refreshed preimage is absent or tombstoned, the requested update
      // target no longer exists; do not reinterpret it as a create or fall
      // through to a transactionless portable write.
      throw new NodeNotFoundError(first.input.kind, missing.input.id);
    }
    const resolved = entries.map((entry) => {
      const row = requireDefined(byId.get(entry.input.id));
      const validatedProps = settledNodeUpdateProps(ctx, entry, row);
      return {
        graphId: ctx.graphId,
        kind: entry.input.kind,
        id: entry.input.id,
        props: validatedProps,
        ...nodeRowPrecondition(
          backend,
          row,
          nodeKindsClaimReads(ctx, [row.kind]),
        ),
        projections: resolveAtomicNodeProjections(
          getNodeRegistration(ctx.graph, entry.input.kind).type.schema,
          validatedProps,
        ),
      };
    });
    const rows = await atomicExecutor({
      entries: resolved,
      schemaFence: {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    });
    if (rows.length === entries.length) {
      memoizeLeasedSchemaFence(ctx, entry);
      const returned = new Map(rows.map((row) => [row.id, row]));
      return entries.map((entry) =>
        rowToNode(requireDefined(returned.get(entry.input.id))),
      );
    }
    if (rows.length > 0) {
      throw new CompilerInvariantError(
        "Atomic resolved node update returned a partial result.",
        { expected: entries.length, actual: rows.length },
      );
    }
    // The write plan takes the schema fence itself, so a stale schema is
    // diagnosed there when the operation goes on in a transaction.
    if (attempt === maxAttempts) requireTransactionForContendedUpdate(backend);
    await diagnoseFusedSchemaFenceNoRow(ctx, backend);
    if (attempt === maxAttempts) {
      throw new DatabaseOperationError(
        `Atomic node update could not be applied to stable rows after ${maxAttempts} attempts.`,
        {
          operation: "update",
          entity: "node",
          attempted: entries.map((entry) => ({
            kind: entry.input.kind,
            id: entry.input.id,
          })),
        },
      );
    }
    const refreshed = await getNodeRowsByIds(
      backend,
      ctx.batchPointRead,
      ctx.graphId,
      first.input.kind,
      [...distinctIds],
    );
    existing = [...refreshed.values()];
  }
  throw new CompilerInvariantError(
    "Atomic resolved node update exhausted its retry loop.",
  );
}

// ============================================================
// Node Delete Operations
// ============================================================

/**
 * One node delete's row-work result: whether it wrote, and which composition
 * parts its cascade removed.
 *
 * Carried on the RESULT rather than captured in a mutable local, because
 * `runInWriteTransaction` may retry the whole frame under the
 * `"optimistic-retry"` tier: a local would accumulate a rolled-back
 * attempt's parts alongside the surviving attempt's, while the result is
 * always the last attempt's alone.
 */
type NodeDeleteOutcome = Readonly<{
  wrote: boolean;
  /** Leaf-first, empty when the kind declares no composition parts. */
  cascadedParts: readonly CompositionCascadedPart[];
}>;

const NODE_DELETE_NOT_WRITTEN: NodeDeleteOutcome = {
  wrote: false,
  cascadedParts: [],
};

/**
 * One batch node delete's row-work result: how many items it actually
 * retired, and every composition part their cascades removed, leaf-first
 * within each item and in the batch's own item order.
 *
 * On the RESULT for {@link NodeDeleteOutcome}'s reason — an
 * `"optimistic-retry"` replay of the frame must report the surviving
 * attempt's parts alone.
 */
type NodeDeleteBatchOutcome = Readonly<{
  affectedCount: number;
  cascadedParts: readonly CompositionCascadedPart[];
}>;

function nodeDeleteWrote(outcome: NodeDeleteOutcome): boolean {
  return outcome.wrote;
}

/**
 * THE delete-operation facts its `onOperationEnd` context carries — see
 * {@link OperationOutcomeFacts}. Shared by the soft and hard single-delete
 * paths so the two cannot report the cascade differently.
 */
function nodeDeleteOperationFacts(
  outcome: NodeDeleteOutcome,
): OperationOutcomeFacts {
  return { cascadedParts: outcome.cascadedParts };
}

/** A transactionless mutation may submit only the single primary write. */
function assertAtomicNodeMutation<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  operation: "delete" | "reopen",
  kind: string,
  hasOtherRows: boolean,
): void {
  const registration = getNodeRegistration(ctx.graph, kind);
  if (
    !hasOtherRows &&
    (registration.unique?.length ?? 0) === 0 &&
    nodeProjectionFamilies(registration).length === 0 &&
    ctx.identity === undefined &&
    !ctx.revisionTrackingEnabled
  )
    return;
  throw new UnsupportedBackendCapabilityError(
    `node.${operation}`,
    "interactive transactions",
    { kind, graphId: ctx.graphId },
  );
}

function nodeDeleteProgramCandidate<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  backend: StatementBackend,
): AtomicNodeDeleteBatchEligibilityInput {
  return {
    backend,
    graph: ctx.graph,
    kind,
    ids,
    schemaVersion: ctx.schemaVersion,
    identityEnabled: ctx.identity !== undefined,
    registry: ctx.registry,
    historyEnabled: ctx.historyEnabled,
    revisionTrackingEnabled: ctx.revisionTrackingEnabled,
  };
}

/**
 * The delete of a history store as a program that commits itself, resolving to
 * the number of nodes it deleted. Where the program declines it asks for the
 * transaction, which also finds the edge that restricts a delete.
 */
function recordedNodeDeleteProgram<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  candidate: AtomicNodeDeleteBatchEligibilityInput,
  entry: OperationEntry,
): (() => Promise<number>) | undefined {
  const autocommit = recordedAutocommitForNodeDelete(candidate);
  if (autocommit === undefined) return undefined;
  return async () => {
    const deleted = await autocommit.deleteNodes(
      candidate.kind,
      candidate.ids,
      {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    );
    if (deleted === undefined) throw new AutocommitWriteRequiresTransaction();
    memoizeLeasedSchemaFence(ctx, entry);
    return deleted;
  };
}

/**
 * Soft-deletes one node, cascading through its composition parts.
 *
 * `request.policy` is an internal caller's narrowed enforcement (merge apply,
 * provenance). `request.expect` is the public `delete(id, { expect })` guard:
 * the delete's own plan, read in its frame under its lock, must equal it, or
 * the delete refuses before its first write — an absent or tombstoned node
 * included, which is otherwise a no-op.
 */
export async function executeNodeDelete<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  entry: OperationEntry,
  request: NodeDeleteRequest = {},
): Promise<void> {
  const backend = operationEntryBackend(entry);
  const { policy, expect } = request;
  // Gate outside hooks and execution (matching edge deletes): an absent or
  // already-tombstoned node is a no-op, so it neither fires hooks nor submits
  // a write. Eligible plain deletes carry the live/restrict/schema verdicts in
  // one closed program. The portable cascade re-reads inside its transaction,
  // so a node concurrently deleted between this gate and the write lock is
  // still handled correctly.
  const gate = await backend.getNode(ctx.graphId, kind, id);
  if (!gate || gate.deleted_at) {
    if (expect !== undefined) {
      assertNodeDeletePlanExpected({ kind, id }, expect, undefined);
    }
    return;
  }

  const opContext = ctx.createOperationContext("delete", "node", kind, id);

  // The fused atomic executor has no notion of `policy` or `expect`: its
  // restrict check is a single, read-free SQL shape that cannot narrow the
  // edges it counts, cannot skip its own enforcement, and plans nothing to
  // compare. A request stating a dimension it cannot honor therefore always
  // takes the portable path below, the only path that reads and honors them
  // — the fused command is an optimization attempt, not evidence its
  // dimensions ran, and must not be reached when a dimension it cannot honor
  // is in play. `nodeDeleteRequiresPortablePath` is the one owner of that
  // decision across every request dimension.
  const candidate =
    nodeDeleteRequiresPortablePath(request) ? undefined : (
      nodeDeleteProgramCandidate(ctx, kind, [id], backend)
    );
  const atomicExecutor =
    candidate === undefined ? undefined : (
      resolveAtomicNodeDeleteBatchExecutor(candidate)
    );
  if (atomicExecutor !== undefined) {
    await runAtomicProgramWithHooks(
      ctx,
      opContext,
      () => executeAtomicNodeDeletes(ctx, kind, [id], backend, atomicExecutor),
      (affectedCount) => affectedCount > 0,
    );
    return;
  }

  const recordedDelete =
    candidate === undefined ? undefined : (
      recordedNodeDeleteProgram(ctx, candidate, entry)
    );
  const outcome = await runWritePlanPreferringProgram(
    nodeWritePlanContext(ctx),
    { entry, opContext },
    recordedDelete === undefined ? undefined : (
      async (): Promise<NodeDeleteOutcome> => ({
        wrote: (await recordedDelete()) > 0,
        cascadedParts: [],
      })
    ),
    nodeWritePlan(
      nodeDeleteConstraintProbe(ctx, kind),
      nodeRequiresIdentityLock(ctx),
    ),
    async ({
      session,
      target,
      lock,
      transactionMode,
      frame,
    }): Promise<NodeDeleteOutcome> => {
      // This preflight is NOT removable round-trip fat: the soft-delete
      // pipeline consumes the pre-image (uniqueness entries are keyed by
      // props-derived constraint keys), and this in-transaction read is
      // the concurrency-correct source for it. It takes the delete lock
      // before the pipeline reads connected edges, so an edge write that
      // holds this node as a locked endpoint commits first and is seen.
      const preflight = await lockNodeRow(
        target,
        ctx.graphId,
        kind,
        id,
        "delete",
      );
      if (!isLiveNodeRowPresent(preflight)) {
        if (expect !== undefined) {
          assertNodeDeletePlanExpected({ kind, id }, expect, undefined);
        }
        return NODE_DELETE_NOT_WRITTEN;
      }

      // Composition parts, leaf-first, BEFORE the whole itself — under the
      // per-graph write lock this write plan already fenced for a
      // composition whole (`nodeDeleteConstraintProbe`). A guarded delete
      // judges its root here too: the root's own removed edges belong to the
      // plan it compares, and the comparison must precede every write.
      const effects = noPlannedDeleteEffects();
      const cascadePlan = await planCascadingNodeDelete(
        ctx,
        { kind, id },
        target,
        lock,
        policy,
        effects,
        {
          judgeRoot: expect !== undefined || transactionMode === "none",
          lockMembers: true,
        },
      );
      if (expect !== undefined) {
        assertNodeDeletePlanExpected(
          { kind, id },
          expect,
          nodeDeletePlanOf(cascadePlan, effects),
        );
      }
      if (transactionMode === "none") {
        assertAtomicNodeMutation(
          ctx,
          "delete",
          kind,
          effects.removedEdgeIds.size > 0 ||
            cascadeWritesBeforeRoot(cascadePlan),
        );
      }
      return {
        wrote: true,
        cascadedParts: await deleteRootWithCascade(
          ctx,
          session,
          frame,
          target,
          "soft",
          { kind, id },
          policy,
          cascadePlan,
          preflight,
        ),
      };
    },
    {
      didWrite: nodeDeleteWrote,
      operationFacts: nodeDeleteOperationFacts,
    },
  );
  ctx.recordCascadedParts?.(outcome.cascadedParts);
}

/**
 * What {@link executeNodeDelete} would do to one live node, without writing:
 * the read half of its portable frame — the live-row gate, then
 * {@link planCascadingNodeDelete} with the root always judged — and none of
 * the writes. `undefined` for an absent or tombstoned node, where the delete
 * is a no-op. A refusal the planner reaches propagates as the delete's own
 * error.
 *
 * Inside a transaction the caller owns (`"existing"`), the plan is read in a
 * write frame under the delete's own plan: the same constraint fence, so the
 * per-graph write lock a composition whole's delete takes is taken here and
 * held to the end of the caller's transaction. The frame reports
 * `didWrite: false`, so it advances no revision. Identity is not locked: the
 * plan folds nothing. Anywhere else there is no transaction to hold that lock
 * in, so the plan is a best-effort unlocked read, as merge plan time reads
 * the cascade (`uncapturedGraphWriteLock`).
 *
 * That lock is a write (on PostgreSQL a composition whole's delete advances
 * the per-graph fence row), so a read-only transaction refuses the preview
 * before any statement, on every backend, rather than leave the engine to
 * reject it for some kinds and dialects only.
 */
export async function executeNodeDeletePlan<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  entry: OperationEntry,
): Promise<NodeDeletePlan | undefined> {
  const backend = operationEntryBackend(entry);
  if (ctx.isReadOnlyTransaction?.() === true) {
    refuseReadOnlyTransactionWrite(
      `tx.nodes.${kind}.planDelete()`,
      ctx.graphId,
      `Call store.nodes.${kind}.planDelete(id) outside the transaction for an unlocked preview, or remove accessMode: "read_only" so the preview holds the delete's lock.`,
    );
  }
  if (resolveWriteTransactionMode(backend) !== "existing") {
    return planLiveNodeDelete(
      ctx,
      kind,
      id,
      backend,
      uncapturedGraphWriteLock(),
    );
  }
  return runWritePlan(
    nodeWritePlanContext(ctx),
    nodeWritePlan(nodeDeleteConstraintProbe(ctx, kind), false),
    entry,
    ({ target, lock }) => planLiveNodeDelete(ctx, kind, id, target, lock),
    { didWrite: () => false, readOnlyPreview: true },
  );
}

async function planLiveNodeDelete<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  target: WriteTarget,
  lock: GraphWriteLock,
): Promise<NodeDeletePlan | undefined> {
  const existing = await target.getNode(ctx.graphId, kind, id);
  if (!isLiveNodeRowPresent(existing)) return undefined;
  const effects = noPlannedDeleteEffects();
  const cascadePlan = await planCascadingNodeDelete(
    ctx,
    { kind, id },
    target,
    lock,
    undefined,
    effects,
    { judgeRoot: true, lockMembers: false },
  );
  return nodeDeletePlanOf(cascadePlan, effects);
}

/**
 * THE projection of one delete's planning into a {@link NodeDeletePlan}: what
 * `planDelete` answers and what a guarded delete compares against `expect`.
 * `effects` must come from a {@link planCascadingNodeDelete} call that judged
 * the root, so the root's own removed edges are in it.
 */
function nodeDeletePlanOf(
  cascadePlan: CompositionCascadePlan,
  effects: PlannedDeleteEffects,
): NodeDeletePlan {
  return {
    cascadedParts: cascadedPartReferences(cascadePlan),
    removedEdgeIds: [...effects.removedEdgeIds].toSorted((left, right) =>
      compareStrings(left, right),
    ),
  };
}

/**
 * Revives one soft-deleted node with its stored props, under the node's
 * "update" operation hooks — a currency reopen (provenance), not a create: no
 * input is validated and the validity window is left as it was. A no-op when
 * the node is absent or live.
 *
 * @throws {UniquenessError} when a unique key the node held was taken by
 *   another node while it was tombstoned.
 */
export async function executeNodeRevive<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  // Every write this entry point makes is a node update planned from a read
  // row: refused before any statement on a backend that cannot bind it to
  // that row, or cannot hold the read a claimed kind's plan is decided from
  // (`assertNodeUpdatePreconditionSupported`).
  assertNodeUpdatePreconditionSupported(
    backend,
    nodeKindsClaimReads(ctx, [kind]),
  );
  const gate = await backend.getNode(ctx.graphId, kind, id);
  if (gate === undefined || !isTombstonedNodeRow(gate)) return;

  await runHookedWritePlan(
    nodeWritePlanContext(ctx),
    ctx.createOperationContext("update", "node", kind, id),
    nodeWritePlan(
      nodeFencesConstraintProbe(ctx, kind, "update"),
      nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({ session, target, transactionMode, frame }): Promise<boolean> => {
      // The revival writes the tombstone's stored props back, bound to the
      // version and props it read (`nodeRowPrecondition`). A peer that wrote the row in between makes
      // that write match nothing; the revival then converges on the row that
      // is there: gone or live means there is nothing left to revive, and a
      // tombstone still is revived with the props it holds now.
      for (let attempt = 1; ; attempt += 1) {
        // The revival's planning read, locked as every node update's is.
        const existing = await lockNodeRow(
          target,
          ctx.graphId,
          kind,
          id,
          "update",
        );
        if (existing === undefined || !isTombstonedNodeRow(existing)) {
          return false;
        }
        if (transactionMode === "none")
          assertAtomicNodeMutation(ctx, "reopen", kind, false);
        try {
          await reviveNodeRowInFrame(ctx, session, frame, target, existing);
          return true;
        } catch (error) {
          if (
            !isNodeUpdateNoRowError(error) ||
            attempt >= NODE_UPDATE_ATTEMPTS
          ) {
            throw nodeUpdateRaceError({ kind, id }, error);
          }
        }
      }
    },
    { didWrite: (revived) => revived },
  );
}

async function findConnectedEdgesForNodeBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  backend: StatementBackend,
): Promise<ReadonlyMap<string, readonly BackendEdgeRow[]> | undefined> {
  const setRead = backend.findEdgesByHeterogeneousEndpointSet;
  if (setRead === undefined) return;

  const uniqueIds = [...new Set(ids)];
  const edgeKinds = Object.keys(ctx.graph.edges);
  const connectedByNode = new Map<string, Map<string, BackendEdgeRow>>();
  for (const id of uniqueIds) connectedByNode.set(id, new Map());
  if (edgeKinds.length === 0) return;

  const endpoints = uniqueIds.map((id) => ({ kind, id }));
  const [fromRows, toRows] = await settleAll([
    () =>
      setRead({
        graphId: ctx.graphId,
        side: "from",
        endpoints,
        edgeKinds,
        excludeDeleted: true,
      }),
    () =>
      setRead({
        graphId: ctx.graphId,
        side: "to",
        endpoints,
        edgeKinds,
        excludeDeleted: true,
      }),
  ]);
  // The closed program deliberately checks every stored edge kind, while the
  // heterogeneous set port is licensed by the reconciled graph's kind set.
  // No licensed rows after a refusal is therefore insufficient evidence: let
  // the caller recover through the kind-blind scalar authority.
  if (fromRows.length === 0 && toRows.length === 0) return;
  for (const row of fromRows) {
    connectedByNode.get(row.from_id)?.set(row.id, row);
  }
  for (const row of toRows) {
    connectedByNode.get(row.to_id)?.set(row.id, row);
  }
  return new Map(
    [...connectedByNode].map(([id, rows]) => [id, [...rows.values()]]),
  );
}

/**
 * Soft-deletes a batch without per-item operation hooks.
 *
 * Batch collection methods deliberately omit per-item hooks for throughput.
 * Owning the write transaction here also prevents a per-item success from
 * being reported before the batch's outer COMMIT.
 *
 * Takes no {@link NodeDeletePolicy} — every item's delete-behavior
 * enforcement always runs unnarrowed by a caller-supplied
 * `consumedEdgeIds` — but a composition whole in the batch still cascades to
 * its own parts: `applyCompositionCascade` per item, under the one write
 * lock this batch's plan fences for when `kind` declares composition parts.
 *
 * Every item's cascaded parts are reported to the transaction receipt
 * (`ctx.recordCascadedParts`), accumulated on the row-work RESULT for the
 * reason {@link NodeDeleteOutcome} states: an `"optimistic-retry"` replay of
 * the frame must report the surviving attempt's parts alone, which a mutable
 * local spanning the retry could not. Per-item operation HOOKS stay absent,
 * as they are for every other dimension of a batch delete — the receipt is
 * transaction-scoped, not per-item.
 */
export async function executeNodeDeleteBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  entry: OperationEntry,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  const candidate = nodeDeleteProgramCandidate(ctx, kind, ids, backend);
  const atomicExecutor = resolveAtomicNodeDeleteBatchExecutor(candidate);
  if (atomicExecutor !== undefined) {
    await executeAtomicNodeDeletes(ctx, kind, ids, backend, atomicExecutor);
    return;
  }

  const recordedDelete = recordedNodeDeleteProgram(ctx, candidate, entry);
  const outcome = await runWritePlanPreferringProgram(
    nodeWritePlanContext(ctx),
    { entry, opContext: undefined },
    recordedDelete === undefined ? undefined : (
      async (): Promise<NodeDeleteBatchOutcome> => ({
        affectedCount: await recordedDelete(),
        cascadedParts: [],
      })
    ),
    nodeWritePlan(
      nodeDeleteConstraintProbe(ctx, kind),
      nodeRequiresIdentityLock(ctx),
    ),
    async ({
      session,
      target,
      lock,
      transactionMode,
      frame,
    }): Promise<NodeDeleteBatchOutcome> => {
      // Reads first, for the WHOLE batch: every item's live pre-image, its
      // cascade plan and every delete-behavior verdict, so a refusal on a
      // later item is reached before an earlier one is deleted — see
      // `planCascadingNodeDelete`. An item an earlier item's cascade already
      // deletes is skipped here exactly as its own in-order read would have
      // found it gone.
      //
      // One delete-lock statement for the whole batch, in id order, before
      // any item's connected-edge read: concurrent batches with overlapping
      // ids then lock in one order instead of deadlocking item by item.
      const preflights = await lockNodeRowsById(
        target,
        ctx.graphId,
        kind,
        ids,
        "delete",
      );
      const effects = noPlannedDeleteEffects();
      const plannedDeletes: Readonly<{
        id: string;
        // Both the existence gate and the concurrency-correct pre-image
        // consumed by uniqueness cleanup, read inside the batch transaction
        // after the graph write lock is held.
        preflight: LiveNodeRow;
        cascadePlan: CompositionCascadePlan;
      }>[] = [];
      for (const id of ids) {
        if (effects.deletedNodeKeys.has(nodeRefKey({ kind, id }))) continue;
        const preflight = preflights.get(id);
        if (!isLiveNodeRowPresent(preflight)) continue;
        plannedDeletes.push({
          id,
          preflight,
          cascadePlan: await planCascadingNodeDelete(
            ctx,
            { kind, id },
            target,
            lock,
            undefined,
            effects,
            {
              judgeRoot: ids.length > 1 || transactionMode === "none",
              lockMembers: true,
            },
          ),
        });
      }

      if (transactionMode === "none" && plannedDeletes.length > 0) {
        assertAtomicNodeMutation(
          ctx,
          "delete",
          kind,
          plannedDeletes.length > 1 ||
            effects.removedEdgeIds.size > 0 ||
            plannedDeletes.some(({ cascadePlan }) =>
              cascadeWritesBeforeRoot(cascadePlan),
            ),
        );
      }

      let affectedCount = 0;
      const cascadedParts: CompositionCascadedPart[] = [];
      for (const { id, preflight, cascadePlan } of plannedDeletes) {
        cascadedParts.push(
          ...(await deleteRootWithCascade(
            ctx,
            session,
            frame,
            target,
            "soft",
            { kind, id },
            undefined,
            cascadePlan,
            preflight,
          )),
        );
        affectedCount += 1;
      }

      return { affectedCount, cascadedParts };
    },
    {
      didWrite: (result) => result.affectedCount > 0,
    },
  );
  ctx.recordCascadedParts?.(outcome.cascadedParts);
}

async function executeAtomicNodeDeletes<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  backend: StatementBackend,
  atomicExecutor: AtomicNodeDeleteBatchExecutor,
): Promise<number> {
  try {
    const result = await atomicExecutor({
      graphId: ctx.graphId,
      kind,
      ids,
      schemaFence: {
        graphId: ctx.graphId,
        expectedVersion: requireDefined(ctx.schemaVersion),
      },
    });
    await assertAtomicDeleteSchemaFenceMatched(
      result.schemaFenceMatched,
      ctx,
      backend,
      "node",
    );
    return result.affectedCount;
  } catch (error) {
    if (!(error instanceof AtomicNodeDeleteRestrictedRefusalError)) throw error;
    const connectedById = await findConnectedEdgesForNodeBatch(
      ctx,
      kind,
      ids,
      backend,
    );
    for (const id of ids) {
      const connectedEdges =
        connectedById?.get(id) ??
        (await backend.findEdgesConnectedTo({
          graphId: ctx.graphId,
          nodeKind: kind,
          nodeId: id,
        }));
      if (connectedEdges.length === 0) continue;
      throw new RestrictedDeleteError({
        nodeKind: kind,
        nodeId: id,
        edgeCount: connectedEdges.length,
        edgeKinds: [...new Set(connectedEdges.map((edge) => edge.kind))],
      });
    }
    throw new DatabaseOperationError(
      "Atomic node delete refused a connected edge, but no current " +
        "restriction could be diagnosed. The connected edge may have " +
        "changed concurrently after the atomic program aborted.",
      { operation: "delete", entity: "node" },
      { cause: error.cause },
    );
  }
}

/**
 * Executes a node hard delete operation (permanent removal).
 *
 * Unlike soft delete, this permanently removes the node and all
 * associated data (uniqueness entries, embeddings) from the database. A
 * composition whole still cascades to its parts first, leaf-first, through
 * their own hard-delete pipeline — the mirror of the soft-delete cascade in
 * {@link executeNodeDelete}.
 */
export async function executeNodeHardDelete<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  id: string,
  entry: OperationEntry,
  policy?: NodeDeletePolicy,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  // Gate outside hooks and transaction so an absent node neither fires hooks
  // nor opens an empty transaction (see executeNodeDelete). The cascade
  // re-reads inside the transaction.
  const gate = await backend.getNode(ctx.graphId, kind, id);
  if (!gate) return;

  const opContext = ctx.createOperationContext("delete", "node", kind, id);

  const outcome = await runHookedWritePlan(
    nodeWritePlanContext(ctx),
    opContext,
    nodeWritePlan(
      nodeDeleteConstraintProbe(ctx, kind),
      nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({
      session,
      target,
      lock,
      transactionMode,
      frame,
    }): Promise<NodeDeleteOutcome> => {
      // The portable hard-delete member itself removes dependents in
      // separate statements. It needs a transaction even without a cascade.
      if (transactionMode === "none") {
        throw new UnsupportedBackendCapabilityError(
          "node.hardDelete",
          "interactive transactions",
          { kind, graphId: ctx.graphId },
        );
      }

      // The delete lock, before the delete-behavior check reads connected
      // edges. Its row is not needed (unlike soft delete, whose pipeline
      // consumes the pre-image for uniqueness-key cleanup): every hard
      // cascade member is id-keyed and idempotent — the delete-behavior
      // check re-reads edges itself, `hardDeleteNode` deletes by primary
      // key, and embeddings clean up by id — so a node concurrently
      // removed between the gate and the write lock makes each statement
      // a 0-row no-op. A backend whose declared write fence admits one
      // writer has nothing to lock, so it pays no statement for it.
      if (!serializesWriters(resolveWriteFencePlan(target))) {
        await lockNodeRow(target, ctx.graphId, kind, id, "delete");
      }

      // Composition parts, leaf-first, BEFORE the whole itself.
      const cascadePlan = await planCascadingNodeDelete(
        ctx,
        { kind, id },
        target,
        lock,
        policy,
        noPlannedDeleteEffects(),
        { judgeRoot: false, lockMembers: true },
      );
      // Embeddings live in strategy-owned per-`(kind, field)` tables, so
      // they are cleaned up here rather than in the backend's graph-agnostic
      // `hardDeleteNode` cascade.
      return {
        wrote: true,
        cascadedParts: await deleteRootWithCascade(
          ctx,
          session,
          frame,
          target,
          "hard",
          { kind, id },
          policy,
          cascadePlan,
        ),
      };
    },
    // No `didWrite`: a hard delete reports no authoritative mutation verdict
    // (its statements are id-keyed and idempotent), so `onOperationEnd`'s
    // outcome stays `"unknown"` exactly as it always has.
    { operationFacts: nodeDeleteOperationFacts },
  );
  ctx.recordCascadedParts?.(outcome.cascadedParts);
}

/**
 * One node of a batch hard delete, judged: either a node that needs neither a
 * composition cascade nor an identity detach, with the edges its
 * delete-behavior verdict removes, or a node that takes the single-node hard
 * delete path with its judged cascade plan.
 */
type PlannedNodeHardDelete =
  | Readonly<{ path: "batched"; id: string; removedEdgeIds: readonly string[] }>
  | Readonly<{
      path: "single";
      id: string;
      cascadePlan: CompositionCascadePlan;
    }>;

/**
 * Hard-deletes a batch of one collection's nodes as ONE write frame: the state
 * {@link executeNodeHardDelete} leaves when called once per id, in
 * first-occurrence order, inside one transaction — without per-item operation
 * hooks — and the same first refusal, with nothing deleted.
 *
 * Every node is judged before the first write, in that order, each against
 * the graph the earlier nodes' deletes leave ({@link PlannedDeleteEffects}).
 * A composition whole whose delete cascades to parts, or a node that takes
 * part in Operational Identity, is planned exactly as the single path plans it
 * ({@link planCascadingNodeDelete}); every other node is judged by
 * {@link decideNodeDeleteBehavior} over one set-wise connected-edge read. The
 * writes then run in the same order behind the frame's savepoint seam
 * ({@link runBulkHardDeleteWrites}): each consecutive run of the second kind as
 * set-wise statements (`session.purgeNodes`), each node of the first kind
 * through {@link deleteRootWithCascade}, the single path's own write half.
 *
 * Ids absent under this kind are ignored, as single `hardDelete` ignores them;
 * an all-absent batch opens no transaction.
 */
export async function executeNodeHardDeleteBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  entry: OperationEntry,
): Promise<void> {
  await executeNodeHardDeleteGroups(ctx, [{ kind, ids }], entry);
}

type NodeDeleteReference = Readonly<{ kind: string; id: string }>;

/** The nodes of one kind that a hard delete names. */
export type NodeHardDeleteGroup = Readonly<{
  kind: string;
  ids: readonly string[];
}>;

/**
 * {@link executeNodeHardDeleteBatch} over several kinds: every row of every
 * group is locked, in the order stated, and every node is judged before the
 * first write. Groups in code-point order of their kinds keep the order every
 * other multi-kind write locks rows in.
 *
 * `beforeWrites` receives every node the call deletes, the composition parts
 * it cascades to included, once all of them are judged.
 */
export async function executeNodeHardDeleteGroups<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  groups: readonly NodeHardDeleteGroup[],
  entry: OperationEntry,
  beforeWrites?: (nodes: readonly NodeDeleteReference[]) => Promise<void>,
): Promise<void> {
  // Reserve an eligible savepoint unit before the gate read.
  await runFrameWriteCall(ctx, entry, () =>
    hardDeleteNodeGroups(ctx, groups, entry, beforeWrites),
  );
}

/** {@link executeNodeHardDeleteGroups} once its unit is held. */
async function hardDeleteNodeGroups<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  groups: readonly NodeHardDeleteGroup[],
  entry: OperationEntry,
  beforeWrites:
    ((nodes: readonly NodeDeleteReference[]) => Promise<void>) | undefined,
): Promise<void> {
  const backend = operationEntryBackend(entry);
  // Gate outside the frame, as single hardDelete gates each id: a batch that
  // names no present node takes no lock and opens no transaction.
  const present: NodeHardDeleteGroup[] = [];
  for (const { kind, ids } of groups) {
    const statedIds = [...new Set(ids)];
    const gate = await getNodeRowsByIds(
      backend,
      ctx.batchPointRead,
      ctx.graphId,
      kind,
      statedIds,
    );
    if (gate.size > 0) present.push({ kind, ids: statedIds });
  }
  const [first] = present;
  if (first === undefined) return;

  const outcome = await runWritePlan(
    nodeWritePlanContext(ctx),
    nodeBatchWritePlan(
      present.map(({ kind }) => nodeDeleteConstraintProbe(ctx, kind)),
      nodeRequiresIdentityLock(ctx),
    ),
    entry,
    async ({
      session,
      target,
      lock,
      transactionMode,
      frame,
      revisionAdvance,
    }): Promise<NodeDeleteBatchOutcome> => {
      // One delete-lock statement per kind, in id order, before any
      // connected-edge read — as the soft batch takes it.
      const locked: NodeHardDeleteGroup[] = [];
      for (const { kind, ids } of present) {
        const rows = await lockNodeRowsById(
          target,
          ctx.graphId,
          kind,
          ids,
          "delete",
        );
        locked.push({ kind, ids: ids.filter((id) => rows.has(id)) });
      }
      const effects = noPlannedDeleteEffects();
      const plannedByKind: Readonly<{
        kind: string;
        planned: readonly PlannedNodeHardDelete[];
      }>[] = [];
      for (const { kind, ids } of locked) {
        const planned = await planNodeHardDeleteBatch(
          ctx,
          kind,
          ids,
          target,
          lock,
          effects,
        );
        if (planned.length > 0) plannedByKind.push({ kind, planned });
      }
      // Every refusal is behind us. What is left are writes a caller catching
      // a failure among them inside its own transaction must keep none of.
      if (plannedByKind.length === 0)
        return { affectedCount: 0, cascadedParts: [] };
      await beforeWrites?.(
        plannedByKind.flatMap(({ kind, planned }) =>
          planned.flatMap((item) => [
            { kind, id: item.id },
            ...(item.path === "single" ?
              cascadedPartReferences(item.cascadePlan)
            : []),
          ]),
        ),
      );
      const cascadedParts = await runBulkHardDeleteWrites(
        ctx,
        frame,
        transactionMode,
        "node.bulkHardDelete",
        first.kind,
        async () => {
          const cascaded: CompositionCascadedPart[] = [];
          for (const { kind, planned } of plannedByKind) {
            cascaded.push(
              ...(await applyPlannedNodeHardDeletes(
                ctx,
                session,
                frame,
                target,
                kind,
                planned,
              )),
            );
          }
          await revisionAdvance?.();
          return cascaded;
        },
      );
      return {
        affectedCount: plannedByKind.reduce(
          (count, { planned }) => count + planned.length,
          0,
        ),
        cascadedParts,
      };
    },
    {
      advanceRevisionInsideUnit: true,
      didWrite: (result) => result.affectedCount > 0,
    },
  );
  ctx.recordCascadedParts?.(outcome.cascadedParts);
}

/**
 * The read half of {@link executeNodeHardDeleteBatch}: judges `ids` (present,
 * distinct, in stated order) without writing, reaching every refusal the
 * per-id loop would reach first. `effects` carries what the deletes planned
 * before this kind leave, and gains this kind's.
 */
async function planNodeHardDeleteBatch<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  ids: readonly string[],
  target: WriteTarget,
  lock: GraphWriteLock,
  effects: PlannedDeleteEffects,
): Promise<readonly PlannedNodeHardDelete[]> {
  if (ids.length === 0) return [];
  const isWholeKind = ctx.registry.isCompositionWhole(kind);
  // The parts closure is a lock-only read, so the connected edges the
  // classification below reads must be a snapshot taken behind the same
  // fence every single-path cascade of this kind takes.
  if (isWholeKind)
    await fenceCompositionCascadeSnapshot({ ...ctx, lock }, target);
  const connectedEdges = await readEdgesConnectedToNodes(
    ctx.graphId,
    target,
    kind,
    ids,
  );
  const participants =
    ctx.identity === undefined ?
      new Set<string>()
    : await ctx.identity.participants(target, kind, ids);
  const singlePathIds = new Set(
    ids.filter(
      (id) =>
        participants.has(id) ||
        (isWholeKind &&
          wholeCascadesToParts(
            ctx.registry,
            { kind, id },
            requireDefined(connectedEdges.get(id)),
          )),
    ),
  );
  const onDelete = getNodeRegistration(ctx.graph, kind).onDelete;
  // Every plain node is judged against the edges the earlier deletes remove.
  // The policy reads the accumulated set itself, read-only, as it grows: a
  // copy per node would make planning quadratic in the batch.
  const earlierDeletesPolicy: NodeDeletePolicy = {
    enforceDeleteBehavior: true,
    consumedEdgeIds: effects.removedEdgeIds,
  };
  const planned: PlannedNodeHardDelete[] = [];
  for (const id of ids) {
    const node = { kind, id };
    // An earlier node's cascade already deletes it: its own turn in the loop
    // would find it gone.
    if (effects.deletedNodeKeys.has(nodeRefKey(node))) continue;
    if (singlePathIds.has(id)) {
      planned.push({
        path: "single",
        id,
        // `judgeRoot`, so the root's own verdict joins `effects` and a later
        // node is judged against the graph this delete leaves.
        cascadePlan: await planCascadingNodeDelete(
          ctx,
          node,
          target,
          lock,
          undefined,
          effects,
          { judgeRoot: true, lockMembers: true },
        ),
      });
      continue;
    }
    const verdict = decideNodeDeleteBehavior(
      ctx,
      { kind, id, onDelete },
      requireDefined(connectedEdges.get(id)),
      earlierDeletesPolicy,
    );
    for (const edgeId of verdict.removedEdgeIds) {
      effects.removedEdgeIds.add(edgeId);
    }
    effects.deletedNodeKeys.add(nodeRefKey(node));
    planned.push({
      path: "batched",
      id,
      removedEdgeIds: verdict.removedEdgeIds,
    });
  }
  return planned;
}

/**
 * The write half of {@link executeNodeHardDeleteBatch}, in planned order:
 * each consecutive run of batched nodes through `session.purgeNodes`, each
 * single-path node through {@link deleteRootWithCascade}. Returns the parts the
 * cascades deleted, in deletion order.
 */
async function applyPlannedNodeHardDeletes<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  session: NodeWriteSession,
  frame: OperationEntry,
  target: WriteTarget,
  kind: string,
  planned: readonly PlannedNodeHardDelete[],
): Promise<readonly CompositionCascadedPart[]> {
  const schema = getNodeRegistration(ctx.graph, kind).type.schema;
  const cascadedParts: CompositionCascadedPart[] = [];
  for (const segment of consecutiveHardDeleteSegments(planned)) {
    if (segment.path === "single") {
      cascadedParts.push(
        ...(await deleteRootWithCascade(
          ctx,
          session,
          frame,
          target,
          "hard",
          { kind, id: segment.delete.id },
          undefined,
          segment.delete.cascadePlan,
        )),
      );
      continue;
    }
    await session.purgeNodes({
      kind,
      schema,
      ids: segment.deletes.map((batchedDelete) => batchedDelete.id),
      removedEdgeIds: segment.deletes.flatMap(
        (batchedDelete) => batchedDelete.removedEdgeIds,
      ),
    });
  }
  return cascadedParts;
}

type BatchedNodeHardDelete = Extract<
  PlannedNodeHardDelete,
  { path: "batched" }
>;

type NodeHardDeleteSegment =
  | Readonly<{ path: "batched"; deletes: readonly BatchedNodeHardDelete[] }>
  | Readonly<{
      path: "single";
      delete: Extract<PlannedNodeHardDelete, { path: "single" }>;
    }>;

/**
 * `planned`, in order, with each maximal run of consecutive batched nodes
 * gathered into one segment and each single-path node a segment of its own.
 */
function consecutiveHardDeleteSegments(
  planned: readonly PlannedNodeHardDelete[],
): readonly NodeHardDeleteSegment[] {
  const segments: NodeHardDeleteSegment[] = [];
  // The run being gathered; a single-path node closes it.
  const run: BatchedNodeHardDelete[] = [];
  const closeRun = (): void => {
    if (run.length === 0) return;
    segments.push({ path: "batched", deletes: run.splice(0) });
  };
  for (const item of planned) {
    if (item.path === "batched") {
      run.push(item);
      continue;
    }
    closeRun();
    segments.push({ path: "single", delete: item });
  }
  closeRun();
  return segments;
}

// ============================================================
// Get-Or-Create Operations
// ============================================================

export async function executeNodeGetOrCreateByConstraint<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  constraintName: string,
  props: Record<string, unknown>,
  entry: OperationEntry,
  options?: NodeGetOrCreateByConstraintOptions,
): Promise<Readonly<{ node: Node; action: GetOrCreateAction }>> {
  const backend = operationEntryBackend(entry);
  const ifExists = options?.ifExists ?? "return";
  const partOf = options?.partOf;

  const registration = getNodeRegistration(ctx.graph, kind);
  const nodeKind = registration.type;
  const { stored: validatedProps, output } = parseStoredNodeProps(
    nodeKind.schema,
    props,
    { kind, operation: "create" },
  );

  const constraint = resolveConstraint(ctx.graph, kind, constraintName);

  const key = uniqueConstraintKey(constraint, nodeKind.schema, validatedProps);
  if (key === undefined) {
    const node = await executeNodeCreate(
      ctx,
      createInputWithPartOf(kind, validatedProps, partOf),
      entry,
      { propsPreValidated: true },
    );
    return { node, action: "created" };
  }

  const kindsToCheck = uniquenessProbeKinds(
    kind,
    constraint.scope,
    ctx.registry,
  );

  // The probe runs outside any transaction (the found path is a pure read),
  // and each write leg opens its own hooked transaction. A concurrent create
  // can therefore reserve the key between the probe and the create — that
  // surfaces as UniquenessError, and the caller retries the probe once to
  // converge on the row the winner created. An arrow, not a declaration, so
  // it keeps the narrowing of `key` above.
  const attempt = async (): Promise<
    Readonly<{ node: Node; action: GetOrCreateAction }>
  > => {
    const existingByKey = await findNodesByConstraintKeys(ctx, backend, {
      constraintName: constraint.name,
      keys: [key],
      kindsToCheck,
      includeDeleted: true,
    });
    // The row's own kind may differ from the requested kind when the scope
    // is "kindWithSubClasses" and the match is on a sibling/parent kind.
    const existingRow = existingByKey.get(key);

    if (existingRow === undefined) {
      const node = await executeNodeCreate(
        ctx,
        createInputWithPartOf(kind, validatedProps, partOf),
        entry,
        { propsPreValidated: true },
      );
      return { node, action: "created" };
    }

    return applyExistingGetOrCreateLeg(ctx, entry, {
      existing: existingRow,
      updateProps:
        existingRow.kind === kind ?
          patchFromCreateInput(props, output)
        : output,
      leg: resolveExistingGetOrCreateLeg(ctx, existingRow, {
        ifExists,
        partOf,
      }),
    });
  };

  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof UniquenessError)) throw error;
    return attempt();
  }
}

// ============================================================
// Find-By-Constraint Operations
// ============================================================

export async function executeNodeFindByConstraint<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  constraintName: string,
  props: Record<string, unknown>,
  backend: StatementBackend,
): Promise<Node | undefined> {
  const registration = getNodeRegistration(ctx.graph, kind);
  const nodeKind = registration.type;
  const validatedProps = validateStoredNodeProps(nodeKind.schema, props, {
    kind,
    operation: "create",
  });

  const constraint = resolveConstraint(ctx.graph, kind, constraintName);
  const key = uniqueConstraintKey(constraint, nodeKind.schema, validatedProps);
  if (key === undefined) return undefined;

  const kindsToCheck = uniquenessProbeKinds(
    kind,
    constraint.scope,
    ctx.registry,
  );

  const existingByKey = await findNodesByConstraintKeys(ctx, backend, {
    constraintName: constraint.name,
    keys: [key],
    kindsToCheck,
    includeDeleted: false,
  });
  const existingRow = existingByKey.get(key);
  if (existingRow === undefined || existingRow.deleted_at !== undefined)
    return undefined;

  return rowToNode(existingRow);
}

// ============================================================
// Bulk Find-By-Constraint
// ============================================================

/**
 * Validates all items and computes unique constraint keys.
 * Shared by both bulk find and bulk getOrCreate.
 */
function validateAndComputeKeys(
  nodeKind: AnyNodeType,
  kind: string,
  constraint: UniqueConstraint,
  items: readonly Readonly<{ props: Record<string, unknown> }>[],
): {
  validatedProps: Record<string, unknown>;
  output: Record<string, unknown>;
  key: string | undefined;
}[] {
  const validated: {
    validatedProps: Record<string, unknown>;
    output: Record<string, unknown>;
    key: string | undefined;
  }[] = [];

  for (const item of items) {
    const { stored: validatedProps, output } = parseStoredNodeProps(
      nodeKind.schema,
      item.props,
      { kind, operation: "create" },
    );
    const key = uniqueConstraintKey(
      constraint,
      nodeKind.schema,
      validatedProps,
    );
    validated.push({ validatedProps, output, key });
  }

  return validated;
}

function collectUniqueKeys(
  validated: readonly { key: string | undefined }[],
): string[] {
  return [
    ...new Set(
      validated
        .map((entry) => entry.key)
        .filter((key): key is string => key !== undefined),
    ),
  ];
}

export async function executeNodeBulkFindByConstraint<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  constraintName: string,
  items: readonly Readonly<{ props: Record<string, unknown> }>[],
  backend: StatementBackend,
): Promise<(Node | undefined)[]> {
  if (items.length === 0) return [];

  const registration = getNodeRegistration(ctx.graph, kind);
  const nodeKind = registration.type;
  const constraint = resolveConstraint(ctx.graph, kind, constraintName);

  const validated = validateAndComputeKeys(nodeKind, kind, constraint, items);
  const uniqueKeys = collectUniqueKeys(validated);

  const kindsToCheck = uniquenessProbeKinds(
    kind,
    constraint.scope,
    ctx.registry,
  );

  const existingByKey = await findNodesByConstraintKeys(ctx, backend, {
    constraintName: constraint.name,
    keys: uniqueKeys,
    kindsToCheck,
    includeDeleted: false,
  });

  // Assemble results, deduplicating keys seen within the batch
  const results: (Node | undefined)[] = Array.from({ length: items.length });
  const seenKeys = new Map<string, number>();

  for (const [index, { key }] of validated.entries()) {
    if (key === undefined) {
      results[index] = undefined;
      continue;
    }

    const previousIndex = seenKeys.get(key);
    if (previousIndex !== undefined) {
      results[index] = results[previousIndex];
      continue;
    }
    seenKeys.set(key, index);

    const existingRow = existingByKey.get(key);
    if (existingRow === undefined || existingRow.deleted_at !== undefined) {
      results[index] = undefined;
      continue;
    }

    results[index] = rowToNode(existingRow);
  }

  return results;
}

// ============================================================
// Bulk Find-By-Index
// ============================================================

/**
 * Resolves a declared node index by name, validating the kind first.
 *
 * @throws {KindNotFoundError} when the node kind is not registered
 * @throws {NodeIndexNotFoundError} when no node index of that name exists
 */
function resolveNodeIndex<G extends GraphDef>(
  graph: G,
  kind: string,
  indexName: string,
): NodeIndexDeclaration {
  getNodeRegistration(graph, kind);

  const declaration = graph.indexes?.find(
    (candidate) =>
      candidate.entity === "node" &&
      candidate.kind === kind &&
      candidate.name === indexName,
  );

  if (declaration?.entity !== "node") {
    throw new NodeIndexNotFoundError(indexName, kind);
  }

  // GIN-family indexes serve containment / substring predicates, not the
  // equality probes bulkFindByIndex compiles — targeting one here would
  // silently probe with the wrong extraction semantics.
  if (declaration.method !== undefined) {
    throw new ConfigurationError(
      `bulkFindByIndex cannot probe index "${indexName}" (method ` +
        `"${declaration.method}"): only btree indexes serve equality probes.`,
      { indexName, kind, method: declaration.method },
    );
  }

  return declaration;
}

const INDEX_PROBE_EXPECTED_TYPEOF: Partial<Record<ValueType, string>> = {
  string: "string",
  number: "number",
  boolean: "boolean",
};

/**
 * Validates a single probe value against its declared index-field type.
 * Missing/null values are valid (null probes); only a present, scalar
 * value of the wrong type is rejected. A date key takes what a date predicate
 * takes ({@link isCanonicalDateOperand}): a `Date` or its canonical text, in
 * the years 0001 to 9999.
 */
function validateIndexProbeValue(
  value: unknown,
  valueType: ValueType | undefined,
  pointer: JsonPointer,
  kind: string,
): void {
  if (value === undefined || value === null) return;

  // Index keys are scalar; a non-scalar probe can't be bound and must fail
  // with a typed error rather than a cryptic driver bind error downstream.
  if (
    typeof value !== "string" &&
    typeof value !== "number" &&
    typeof value !== "boolean" &&
    !(value instanceof Date)
  ) {
    throw indexProbeTypeError(
      pointer,
      kind,
      "a scalar (string, number, boolean, or Date)",
      value,
    );
  }

  if (valueType === "date") {
    if (isCanonicalDateOperand(value)) return;
    throw indexProbeTypeError(
      pointer,
      kind,
      "a Date or canonical UTC ISO-8601 text in the years 0001 to 9999",
      value,
    );
  }

  const expected = INDEX_PROBE_EXPECTED_TYPEOF[valueType ?? "unknown"];
  if (expected === undefined) return;
  if (typeof value !== expected) {
    throw indexProbeTypeError(pointer, kind, expected, value);
  }
}

function indexProbeTypeError(
  pointer: JsonPointer,
  kind: string,
  expected: string,
  value: unknown,
): ValidationError {
  return new ValidationError(
    `Index probe value for "${pointer}" on node kind "${kind}" has an incompatible type`,
    {
      entityType: "node",
      kind,
      issues: [
        {
          path: pointer,
          message: `Expected ${expected}, received ${typeof value}`,
          code: "invalid_type",
        },
      ],
    },
  );
}

/** Coerces a non-null probe value into a driver-bindable scalar. */
function coerceIndexProbeBind(
  value: unknown,
  adapter: DialectAdapter,
): unknown {
  return adapter.bindValue(normalizeProbeScalar(value as ProbeScalar));
}

type ProbeScalar = string | number | boolean | Date;

/**
 * Canonical scalar form of a validated probe value, shared by the dedup key
 * and the bound SQL value so the two can never drift (a Date and its ISO
 * string normalize identically — and produce identical predicates).
 */
function normalizeProbeScalar(value: ProbeScalar): string | number | boolean {
  return value instanceof Date ? dateInstantText(value) : value;
}

const PROBE_NULL_TAG = 0;
const PROBE_VALUE_TAG = 1;

/**
 * Stable dedup key for a probe tuple. Each slot is tagged so a null/undefined
 * value can never collide with a string that happens to equal a sentinel -
 * null maps to [0], a present scalar to [1, normalized].
 */
function canonicalIndexProbeKey(probe: readonly unknown[]): string {
  return JSON.stringify(
    probe.map((value) =>
      value === undefined || value === null ?
        [PROBE_NULL_TAG]
      : [PROBE_VALUE_TAG, normalizeProbeScalar(value as ProbeScalar)],
    ),
  );
}

/**
 * Batched candidate retrieval against a declared node index.
 *
 * Emits a single query against the nodes table: each input's indexed-field
 * values become a probe predicate (null-safe equality, reusing the index's
 * own extraction expressions so the planner can use the physical index), and
 * a `CASE` selector tags each matched row with the deduped probe group it
 * satisfies. Rows are grouped back to input positions in order; each input's
 * candidate set is ordered by node id.
 */
export async function executeNodeBulkFindByIndex<G extends GraphDef>(
  ctx: NodeOperationContext<G>,
  kind: string,
  indexName: string,
  items: readonly Readonly<{ props: Record<string, unknown> }>[],
  backend: StatementBackend,
  options?: NodeBulkFindByIndexOptions,
): Promise<Node[][]> {
  if (items.length === 0) return [];

  const index = resolveNodeIndex(ctx.graph, kind, indexName);

  if (index.fields.length === 0) {
    throw new ConfigurationError(
      `bulkFindByIndex requires an index with at least one prop-based field on index "${indexName}" (node kind "${kind}")`,
      { indexName, kind },
      {
        suggestion:
          "bulkFindByIndex probes by legacy prop fields from each item; an index declared with ordered keys, keySystemColumns, or coveringFields but no fields has nothing to probe by.",
      },
    );
  }

  const lookupFields = pairIndexFieldValueTypes(index).filter(
    (field) => field.position === "key",
  );
  const limitPerInput = options?.limitPerInput;
  if (
    limitPerInput !== undefined &&
    (!Number.isInteger(limitPerInput) || limitPerInput <= 0)
  ) {
    throw new ValidationError(
      "bulkFindByIndex limitPerInput must be a positive integer",
      {
        entityType: "node",
        kind,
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

  const adapter = getDialect(backend.dialect);

  // 1. Extract + validate each input's indexed-field probe tuple.
  const probes: unknown[][] = items.map((item) =>
    lookupFields.map(({ pointer, valueType }) => {
      const value = resolveJsonPointer(item.props, pointer);
      validateIndexProbeValue(value, valueType, pointer, kind);
      return value;
    }),
  );

  // 2. Dedupe probe tuples; map each distinct tuple to its input positions.
  const groupByKey = new Map<string, number>();
  const groupProbes: unknown[][] = [];
  const groupToInputs: number[][] = [];
  for (const [inputIndex, probe] of probes.entries()) {
    const key = canonicalIndexProbeKey(probe);
    const existing = groupByKey.get(key);
    if (existing === undefined) {
      groupByKey.set(key, groupProbes.length);
      groupProbes.push(probe);
      groupToInputs.push([inputIndex]);
      continue;
    }
    groupToInputs[existing]?.push(inputIndex);
  }

  // 3. Build probe predicates shared by the CASE selector and WHERE filter.
  const schema =
    backend.tableNames ?
      createSqlSchema(backend.tableNames)
    : DEFAULT_SQL_SCHEMA;
  const compileContext: IndexCompilationContext = {
    dialect: backend.dialect,
    propsColumn: sql.raw(`"props"`),
    systemColumn: (column) => sql.raw(`"${column}"`),
  };
  const fieldKeys = compileNodeIndexFieldKeys(index, compileContext);

  const groupPredicates = groupProbes.map(
    (probe) =>
      sql`(${sql.join(
        fieldKeys.map((fieldKey, position) => {
          const value = probe[position];
          if (value === undefined || value === null) {
            return sql`${fieldKey} IS NULL`;
          }
          // The value is present, so `=` matches the same rows as a null-safe
          // comparison, and PostgreSQL can seek an index only with `=`.
          return sql`${fieldKey} = ${coerceIndexProbeBind(value, adapter)}`;
        }),
        sql` AND `,
      )})`,
  );

  const caseBranches = groupPredicates.map(
    (predicate, group) => sql`WHEN ${predicate} THEN ${sql.raw(String(group))}`,
  );
  const probeIndexExpr = sql`CASE ${sql.join(caseBranches, sql` `)} ELSE NULL END`;

  const conditions: SqlFragment[] = [
    sql`"graph_id" = ${ctx.graphId}`,
    compileScannedKindFilter(
      {
        dialect: adapter,
        spellScannedKind: indexNeedsOwnKind(index, backend.dialect),
      },
      sql.raw(`"kind"`),
      [kind],
    ),
    sql`"deleted_at" IS NULL`,
  ];
  if (index.where !== undefined) {
    conditions.push(compileIndexWhere(compileContext, index.where));
  }
  conditions.push(sql`(${sql.join(groupPredicates, sql` OR `)})`);
  const whereClause = sql.join(conditions, sql` AND `);

  // The probe matching runs against the nodes table; rows are hydrated
  // separately via the backend's normalized node reads so the returned
  // shape is identical to every other node API (props/timestamp
  // normalization is backend-owned, not re-derived from raw driver rows).
  const probedSelect = sql`SELECT "id", ${probeIndexExpr} AS probe_idx FROM ${schema.nodesTable} WHERE ${whereClause}`;

  // limitPerInput caps each input's candidates per probe group. When the
  // backend supports window functions we cap in SQL (`ROW_NUMBER()`), which
  // also avoids transferring excess ids on low-selectivity keys. Otherwise we
  // degrade gracefully: fetch all matching ids and cap per group in JS before
  // hydration — the cap stays correct, only the id transfer is unbounded.
  const capInSql =
    limitPerInput !== undefined && backend.capabilities.windowFunctions;

  const query =
    capInSql ?
      sql`SELECT "id", probe_idx FROM (SELECT "id", probe_idx, ROW_NUMBER() OVER (PARTITION BY probe_idx ORDER BY "id") AS probe_rank FROM (${probedSelect}) AS probed) AS ranked WHERE probe_rank <= ${limitPerInput} ORDER BY probe_idx, "id"`
    : sql`${probedSelect} ORDER BY probe_idx, "id"`;

  // 4. Execute, hydrate matched nodes, and group back to input positions.
  const rawMatches = await backend.execute<ProbeMatch>(
    asCompiledReadRowsSql(query),
  );
  const matches =
    limitPerInput !== undefined && !capInSql ?
      capMatchesPerGroup(rawMatches, limitPerInput)
    : rawMatches;

  const nodesById = await hydrateNodesById(
    backend,
    ctx.batchPointRead,
    ctx.graphId,
    kind,
    matches.map((match) => match.id),
  );

  const results: Node[][] = Array.from({ length: items.length }, () => []);
  for (const match of matches) {
    const node = nodesById.get(match.id);
    if (node === undefined) continue;
    const inputs = groupToInputs[match.probe_idx];
    if (inputs === undefined) continue;
    for (const inputIndex of inputs) {
      results[inputIndex]?.push(node);
    }
  }

  return results;
}

type ProbeMatch = Readonly<{ id: string; probe_idx: number }>;

/**
 * Caps matches to the first `limitPerInput` per probe group (the JS-side
 * equivalent of the `ROW_NUMBER()` window). Relies on `matches` already being
 * ordered by `(probe_idx, id)`, so the kept rows are the lowest ids per group.
 */
function capMatchesPerGroup(
  matches: readonly ProbeMatch[],
  limitPerInput: number,
): ProbeMatch[] {
  const perGroupCount = new Map<number, number>();
  const capped: ProbeMatch[] = [];
  for (const match of matches) {
    const count = perGroupCount.get(match.probe_idx) ?? 0;
    if (count >= limitPerInput) continue;
    perGroupCount.set(match.probe_idx, count + 1);
    capped.push(match);
  }
  return capped;
}

/** Hydrates live nodes by id via the backend's normalized node reads. */
async function hydrateNodesById(
  backend: StatementBackend,
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
  graphId: string,
  kind: string,
  ids: readonly string[],
): Promise<Map<string, Node>> {
  const rowsById = await getNodeRowsByIds(
    backend,
    batchPointRead,
    graphId,
    kind,
    ids,
  );
  const nodesById = new Map<string, Node>();
  for (const [id, row] of rowsById) {
    if (row.deleted_at !== undefined) continue;
    nodesById.set(id, rowToNode(row));
  }
  return nodesById;
}

// ============================================================
// Bulk Get-Or-Create-By-Constraint
// ============================================================

export async function executeNodeBulkGetOrCreateByConstraint<
  G extends GraphDef,
>(
  ctx: NodeOperationContext<G>,
  kind: string,
  constraintName: string,
  items: readonly NodeBulkGetOrCreateByConstraintItem<
    Record<string, unknown>
  >[],
  entry: OperationEntry,
  options?: NodeBulkGetOrCreateByConstraintOptions,
): Promise<Readonly<{ node: Node; action: GetOrCreateAction }>[]> {
  const backend = operationEntryBackend(entry);
  if (items.length === 0) return [];

  assertBulkGetOrCreateOptionKeys(kind, options);
  const ifExists = options?.ifExists ?? "return";
  const partOfAt = (index: number): CompositionAttachment | undefined =>
    items[index]?.partOf;
  const registration = getNodeRegistration(ctx.graph, kind);
  const nodeKind = registration.type;
  const constraint = resolveConstraint(ctx.graph, kind, constraintName);

  // Step 1: Validate all props and compute keys
  const validated = validateAndComputeKeys(nodeKind, kind, constraint, items);
  const uniqueKeys = collectUniqueKeys(validated);
  assertDuplicateKeysStateOneAttachment(kind, validated, items);

  const kindsToCheck = uniquenessProbeKinds(
    kind,
    constraint.scope,
    ctx.registry,
  );

  type Result = Readonly<{ node: Node; action: GetOrCreateAction }>;

  // Steps 2-7 are one convergence attempt, in one transaction: the legs are
  // nested writes of it, and a leg that attaches a composition part decides
  // under the per-graph write fence, so a transaction the store opens here
  // it also replays (`runOwnedMutationSetTransaction`). A concurrent create
  // the fence does not exclude can still reserve a key between the batch
  // probe and a leg; the uniques primary key catches that and raises
  // `UniquenessError`, and re-running the whole attempt converges on the
  // winner's row. Without this the single-item path retried and the batch
  // failed outright, which is the asymmetry #428 called out.
  //
  // Every verdict the batch can reach by reading precedes its first write
  // (step 4), so a refusal after a leg wrote is such a race, and the retry
  // runs only where nothing the failed attempt wrote survives it: the
  // attempt opened its own transaction (the refusal rolled it back), or it
  // wrote nothing (`progress`). Inside a caller's transaction, or on a
  // backend without one, re-running would apply the written legs a second
  // time.
  const transactionMode = resolveWriteTransactionMode(backend);
  const runAttempt = (progress: { wrote: boolean }): Promise<Result[]> =>
    runOwnedMutationSetTransaction(entry, (frame) => attempt(frame, progress));
  async function attempt(
    frame: OperationEntry,
    progress: { wrote: boolean },
  ): Promise<Result[]> {
    const target = operationEntryBackend(frame);
    // Step 2: Read the node each key resolves to
    const existingByKey = await findNodesByConstraintKeys(ctx, target, {
      constraintName: constraint.name,
      keys: uniqueKeys,
      kindsToCheck,
      includeDeleted: true,
    });

    // Step 3: Partition into toCreate, matches, and duplicates, resolving every
    // match to the leg it owes and writing nothing.
    //
    // The leg is read from the NODE ROW, not from its claim — one decision,
    // one owner (`resolveExistingGetOrCreateLeg`), shared with the single-item
    // path. A claim whose node row is gone leaves its item among the creates.
    const toCreate: { index: number; input: CreateNodeInput }[] = [];
    const matches: (ExistingGetOrCreateMatch & { index: number })[] = [];
    const duplicateOf: { index: number; sourceIndex: number }[] = [];
    const seenKeys = new Map<string, number>();
    const results: Result[] = Array.from({ length: items.length });

    for (const [
      index,
      { validatedProps, output, key },
    ] of validated.entries()) {
      const previousIndex = key === undefined ? undefined : seenKeys.get(key);
      if (previousIndex !== undefined) {
        duplicateOf.push({ index, sourceIndex: previousIndex });
        continue;
      }
      if (key !== undefined) seenKeys.set(key, index);

      const existing = key === undefined ? undefined : existingByKey.get(key);
      if (existing === undefined) {
        toCreate.push({
          index,
          input: createInputWithPartOf(kind, validatedProps, partOfAt(index)),
        });
        continue;
      }
      matches.push({
        index,
        existing,
        updateProps:
          existing.kind === kind ?
            patchFromCreateInput(requireDefined(items[index]).props, output)
          : output,
        leg: resolveExistingGetOrCreateLeg(ctx, existing, {
          ifExists,
          partOf: partOfAt(index),
        }),
      });
    }
    const createInputs = toCreate.map((entry) => entry.input);
    // The creates' read-free refusals (a required part with no `partOf`, an
    // undeclared or ambiguous pair) are reached here, before any matched item
    // writes, rather than when the create batch runs in step 5.
    const createWorks = resolveBatchCompositionWorks(ctx, createInputs, target);
    const attachingCreates = createInputs.filter(
      (_input, position) => createWorks[position] !== undefined,
    );

    // Step 4: Write the matched items that owe a write — after the verdicts
    // of the whole batch, when it owes any. See
    // `assertGetOrCreateBatchApplicable` for why those precede the first write.
    const { owed, held } = await partitionExistingGetOrCreateLegs(
      ctx,
      target,
      matches,
    );
    // A revising leg (an update, or a resurrection under any `ifExists`) is a
    // node update planned from a read row: refused here, once the legs are
    // partitioned and before any of them writes, on a target that cannot bind
    // it to that row (`assertNodeUpdatePreconditionSupported`), so a found
    // leg's attachment written first cannot survive a caught refusal.
    if (owed.some((match) => match.leg.leg === "revise")) {
      assertNodeUpdatePreconditionSupported(
        target,
        nodeKindsClaimReads(ctx, [kind]),
      );
    }
    if (
      getOrCreateBatchDecidesBeforeWriting(owed.length, createInputs.length)
    ) {
      await assertGetOrCreateBatchApplicable(ctx, frame, {
        owed,
        creates: createInputs,
        attachingCreates,
        createWorks,
      });
    }
    for (const match of held) {
      results[match.index] = {
        node: rowToNode(match.existing),
        action: "found",
      };
    }
    for (const match of owed) {
      results[match.index] = await writeOwedExistingGetOrCreateLeg(
        ctx,
        frame,
        match,
      );
      progress.wrote = true;
    }

    // Step 5: Execute creates
    //
    // After the matched items, the order the batch frame above judged them
    // in: a matched update may hand a new row a unique key, and the frame
    // already reached every refusal these rows' preparation can (their unique
    // keys, their attachments), so none of them is raised here after the
    // matched items wrote.
    if (createInputs.length > 0) {
      const createdNodes = await executeNodeCreateBatch(
        ctx,
        createInputs,
        frame,
        {
          propsPreValidated: true,
        },
      );
      for (const [batchIndex, entry] of toCreate.entries()) {
        results[entry.index] = {
          node: requireDefined(createdNodes[batchIndex]),
          action: "created",
        };
      }
    }

    // Step 6: Resolve within-batch duplicates by copying the first occurrence's result.
    //
    // No `partOf` postcondition call belongs here. A duplicate resolves to
    // the SAME node as its source, and the source already had the
    // postcondition discharged: steps 5/6 either wrote the attachment with
    // the row (`"created"`, `resolveCompositionCreate`'s work), inside the
    // row's own write plan (`"resurrected"`/`"updated"`,
    // `resolveGetOrCreateAttachmentRequest`'s fenced request), or ran
    // `applyExistingPartOfPostcondition` against it (`"found"`), which
    // returned only once the node provably held the stated attachment.
    // Re-checking the same node once per duplicate would re-read the same
    // rows for the same verdict.
    for (const { index, sourceIndex } of duplicateOf) {
      const sourceResult = requireDefined(results[sourceIndex]);
      results[index] = { node: sourceResult.node, action: "found" };
    }

    return results;
  }

  const progress = { wrote: false };
  try {
    return await runAttempt(progress);
  } catch (error) {
    if (!(error instanceof UniquenessError)) throw error;
    if (progress.wrote && transactionMode !== "opened") throw error;
    return runAttempt({ wrote: false });
  }
}
