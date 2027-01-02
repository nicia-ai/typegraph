/**
 * Composable node write steps — the integrity side effects that every node
 * mutation must apply, extracted so there is a single implementation instead of
 * one hand-stitched copy per write path.
 *
 * A node mutation is the core row write plus a fixed set of side effects:
 * uniqueness entries, embedding sync, fulltext sync, and — for deletes —
 * delete-behavior enforcement over connected edges. These steps are shared by
 * the canonical collection operations (create / update / delete) and by
 * provenance retraction, which drives the same close/reopen of a fact node's
 * currency but skips delete-behavior enforcement so every connected edge
 * survives for a later reopen.
 *
 * The steps assume they run inside a write transaction (see
 * {@link runInWriteTransaction}); they perform no transaction management of
 * their own.
 */
import { type z } from "zod";

import { resolveBackendFulltext } from "../../backend/capabilities/fulltext";
import {
  isBundledNodeSetUpdateMember,
  nodeSetUpdateBindParameterCount,
} from "../../backend/node-set-update-bindings";
import { resolvedNodeUpdateBatchCapacity } from "../../backend/resolved-node-update-batch";
import {
  type CompareAndSetNodeParams,
  type EdgeRow,
  type LiveNodeRow,
  type NodeInsertProjection,
  type NodePropertyExpectation,
  type NodeRow,
  type ResolvedNodeUpdateBatchEntry,
  rowPropsToObject,
  type TombstonedNodeRow,
  type UpdateNodeSetResult,
} from "../../backend/types";
import {
  type DeleteBehavior,
  type JsonValue,
  type UniqueConstraint,
} from "../../core/types";
import {
  ConfigurationError,
  RestrictedDeleteError,
  UniquenessError,
  ValidationError,
} from "../../errors";
import type { CompiledSelectSql } from "../../query/sql-intent";
import { canonicalEqual } from "../../schema/canonical";
import { chunk } from "../../utils/array";
import { assertsStoredLowerBound } from "../../utils/date";
import { requireDefined } from "../../utils/presence";
import { claimSupport } from "../claims/backing";
import { purgeEdgeClaims } from "../claims/edge-claims";
import {
  alreadyAppliedRowWrite,
  type ClaimsTheRowHolds,
  createUniquenessContext,
  hardDeleteClaimsByNodeIds,
  type NodeClaimContext,
  nodeClaimEntries,
  type NodeClaimTransition,
  planNodeClaimTransition,
  releaseNodeClaims,
  withNodeClaimTransition,
  withNodeCreateClaimsBatch,
} from "../claims/node-claims";
import {
  requireBatchProbe,
  resolvedNodeBatchCanMoveClaims,
  validateResolvedNodeClaims,
} from "../claims/resolved-node-claims";
import { checkDisjointnessConstraint } from "../constraints";
import {
  deleteNodeEmbeddings,
  deleteNodeEmbeddingsBatch,
  resolveNodeEmbeddingProjections,
  schemaHasEmbeddingFields,
  syncEmbeddings,
  syncEmbeddingsBatchForKind,
} from "../embedding-sync";
import {
  assertFulltextMember,
  deleteNodeFulltext,
  getSearchableFields,
  refuseFulltextUnavailable,
  resolveNodeFulltextProjection,
  syncFulltext,
  syncFulltextBatchForKind,
} from "../fulltext-sync";
import {
  type OperationEntry,
  operationEntryBackend,
  type StatementBackend,
} from "../operation-scope";
import { type GraphWriteLock } from "../recorded-capture/clock";
import { type NodeDeletePlan } from "../types";
import { resolveUpdateImage } from "../update-image";
import { hardDeleteEdgeRows, softDeleteEdgeRows } from "./edge-write-pipeline";
import {
  assertRowVersionHonored,
  nodeRowPrecondition,
  nodeUpdateClaimReads,
} from "./node-row-precondition";
import { type WriteUnitRefusalState } from "./write-transaction";

type Backend = StatementBackend;

/**
 * The graph-scoped state the node write steps need. `lock` is compile-time
 * evidence that the per-graph write-lock discipline was satisfied BEFORE any
 * row work (see {@link GraphWriteLock}): the pipeline performs no locking of
 * its own, so requiring the token here makes "sidecar write before lock" a
 * type error at the call site instead of a lock-order inversion in review.
 *
 * It is the claim seam's context by definition rather than by coincidence: a
 * write path hands the same value to {@link withNodeCreateClaims} and to the
 * sync fans, so the two halves of one insert cannot be given different graphs,
 * registries, or lock evidence.
 */
export type NodeWriteContext = NodeClaimContext;

/** Builds a {@link NodeWriteContext} — the one constructor every call site shares. */
export function createNodeWriteContext(
  {
    graph,
    graphId,
    registry,
    claimsVerdict,
    uniqueSidecarBatch,
  }: Omit<NodeWriteContext, "operation" | "lock">,
  lock: GraphWriteLock,
  operation: OperationEntry,
): NodeWriteContext {
  return {
    graph,
    graphId,
    registry,
    lock,
    operation,
    claimsVerdict,
    uniqueSidecarBatch,
  };
}

/** Whether a delete removes the node (`hard`) or tombstones it (`soft`). */
export type NodeDeleteMode = "soft" | "hard";

/**
 * Tunes how a delete treats the node's connected edges.
 *
 * By default delete behavior is enforced: connected edges block a `restrict`
 * node and are removed under `cascade` / `disconnect`. Provenance retraction
 * passes `enforceDeleteBehavior: false` — closing a fact's currency is a
 * belief-status change, not a domain delete, so its edges neither block the
 * close nor get removed; they survive untouched so a later reopen is an exact
 * inverse.
 */
export type NodeDeletePolicy = Readonly<{
  enforceDeleteBehavior: boolean;
  /**
   * Edges a caller has already decided to consume outside this delete's own
   * enforcement: excluded from both the `restrict` count and the `cascade` /
   * `disconnect` removal, so a consumed edge is evaluated and deleted exactly
   * once — by whichever caller planned the consumption, not a second time by
   * this delete's own delete-behavior enforcement.
   *
   * Populated by the composition cascade (`node-operations.ts`): every
   * composition edge id a whole's cascade consumes is folded into the
   * ROOT's own policy via `withCascadeConsumedEdges`, and each individual
   * MEMBER delete the cascade drives is itself given a policy naming the
   * edge that bound it to its (already-being-deleted) whole. Honored on
   * the SOFT-delete path (`applyNodeSoftDelete`), the HARD-delete path
   * (`applyNodeHardDelete`), and the batch delete path
   * (`executeNodeDeleteBatch`, which builds its own per-item policy from
   * that item's cascade plan internally) — all three route through
   * `enforceNodeDeleteBehavior`, the one place this field is read.
   */
  consumedEdgeIds?: ReadonlySet<string>;
  /**
   * Whether a whole delete cascades to its parts. Default `true`.
   * `planCascadingNodeDelete` (`node-operations.ts`) reads this: `false`
   * yields an empty plan without touching a single part row. Merge apply
   * passes `false` (`graph-merge/merge.ts`) because its plan already
   * carries every part deletion the cascade would otherwise recompute —
   * apply trusts the plan rather than re-walking the closure a second time
   * under its own lock.
   */
  cascadeComposition?: boolean;
  /**
   * The instant each named identity assertion over this node ends at, for
   * assertions the caller has decided end before the delete does. Merge apply
   * passes the instant the deleting branch ended each one, so the target's
   * history agrees with the branch's. Read by the identity cascade
   * (`detachIdentityForNode`), which still stamps the deleted node as the
   * cause; an assertion not named ends at the node's own deletion instant.
   */
  identityAssertionEnds?: ReadonlyMap<string, string>;
}>;

/**
 * What a caller states about one node delete beyond its target: the
 * {@link NodeDeletePolicy} an internal caller (merge apply, provenance)
 * narrows enforcement with, and the `expect` plan a public
 * `delete(id, { expect })` must still match (`node-delete-expectation.ts`).
 */
export type NodeDeleteRequest = Readonly<{
  policy?: NodeDeletePolicy | undefined;
  expect?: NodeDeletePlan | undefined;
}>;

/**
 * Whether a stated {@link NodeDeleteRequest} carries a REQUEST-SHAPED
 * dimension the fused atomic delete command cannot honor.
 *
 * The fused command is a single, read-free SQL shape: it has no notion of
 * `consumedEdgeIds`, cannot skip its own delete-behavior enforcement, ends
 * identity assertions only at the delete instant, and computes no plan to
 * compare an `expect` plan against. A request stating ANY of these —
 * `policy.enforceDeleteBehavior: false`, a non-empty `policy.consumedEdgeIds`
 * or `policy.identityAssertionEnds`, or an `expect` plan — must therefore
 * route around the fused command to the portable path, the only path that
 * reads and honors them (`enforceNodeDeleteBehavior` and the identity cascade
 * for the policy, `assertNodeDeletePlanExpected` for the plan). This is the ONE place that
 * decision is made for these fields: a caller choosing between the fused and
 * portable delete must call this rather than re-deriving the answer from any
 * field directly.
 *
 * This predicate does NOT own `cascadeComposition`, and is not the only
 * fused-vs-portable gate in the store. That dimension is registry-shaped,
 * not request-shaped — "does this kind participate in composition at all"
 * is knowable from the graph's declaration alone, before any request is
 * constructed — so it is decided statically by
 * `resolveAtomicNodeDeleteBatchExecutor`'s composition guard
 * (`atomic-mutation-program.ts`), which returns no executor for a kind that
 * is a composition whole (`registry.isCompositionWhole`) or part
 * (`registry.isCompositionPart`) on either side, unconditionally on the
 * caller's request. Together these are the two EXHAUSTIVE owners of "should
 * this delete run the portable path": one for request fields, one for static
 * composition participation. A future third dimension must extend one of
 * these two predicates (or, if neither shape fits, add and name a third
 * owner here) — never re-derive the routing decision inline at a call site.
 */
export function nodeDeleteRequiresPortablePath(
  request: NodeDeleteRequest,
): boolean {
  const { policy, expect } = request;
  if (expect !== undefined) return true;
  return (
    policy !== undefined &&
    (!policy.enforceDeleteBehavior ||
      (policy.consumedEdgeIds?.size ?? 0) > 0 ||
      (policy.identityAssertionEnds?.size ?? 0) > 0)
  );
}

function uniquenessContext(ctx: NodeWriteContext, backend: Backend) {
  return createUniquenessContext(ctx, backend);
}

/**
 * The `(graphId, nodeKind, nodeId, backend)` context shared by the embedding and
 * fulltext sync helpers — `EmbeddingSyncContext` and `FulltextSyncContext` are
 * structurally identical, so one builder serves both.
 */
function nodeSyncContext(
  ctx: NodeWriteContext,
  kind: string,
  id: string,
  backend: Backend,
) {
  return { graphId: ctx.graphId, nodeKind: kind, nodeId: id, backend };
}

/**
 * Enforces a node's delete behavior against its connected edges: they block
 * the delete (`restrict`) or are removed alongside the node (`cascade` /
 * `disconnect`). Skipped entirely when the caller's {@link NodeDeletePolicy}
 * disables enforcement.
 *
 * `policy.consumedEdgeIds` narrows the edges considered by EITHER arm before
 * the behavior switch runs: an edge a caller already consumed neither blocks
 * a `restrict` delete nor gets removed a second time by this delete's own
 * `cascade` / `disconnect` cleanup. The narrowing is the single seam a future
 * composition cascade plans against — see {@link NodeDeletePolicy}.
 *
 * A composition edge is a SEPARATE, unconditional exclusion from the
 * `restrict` OBSTACLE count only (by contract, a composition edge is never a
 * restrict obstacle, on either the part end — a part may always be deleted out of its whole — or an
 * intermediate whole's upward edge into ITS OWN whole). This holds whether
 * or not the edge is this delete's own `consumedEdgeIds`, so it is checked
 * independently via `registry.isCompositionEdge` rather than folded into
 * that set. Exclusion from the obstacle count is not exclusion from
 * removal: a `restrict` delete that clears (no non-composition obstacle
 * remains) still removes every unconsumed composition edge before
 * returning, through the same {@link deleteEdgesById} owner the
 * `cascade` / `disconnect` arm uses — otherwise the node would tombstone
 * while a composition edge still pointed at it, which is the state edges
 * can never be in (see that arm's own comment). The `cascade` / `disconnect`
 * arm is untouched by the obstacle exclusion: a composition edge not already
 * consumed by a policy is still removed alongside the node, exactly as any
 * other cascaded/disconnected edge is.
 */
async function enforceNodeDeleteBehavior(
  ctx: NodeWriteContext,
  args: Readonly<{
    kind: string;
    id: string;
    mode: NodeDeleteMode;
    onDelete: DeleteBehavior | undefined;
  }>,
  backend: Backend,
  policy?: NodeDeletePolicy,
): Promise<void> {
  const verdict = await judgeNodeDeleteBehavior(ctx, args, backend, policy);
  if (verdict.removedEdgeIds.length === 0) return;
  await deleteEdgesById(ctx, backend, args.mode, verdict.removedEdgeIds);
}

/**
 * What one node's delete behavior decides about its connected edges: the edge
 * rows the delete removes alongside the node. A `restrict` node with a
 * non-composition edge left has no verdict at all — it refuses.
 */
type NodeDeleteBehaviorVerdict = Readonly<{
  removedEdgeIds: readonly string[];
}>;

const NO_EDGES_REMOVED: NodeDeleteBehaviorVerdict = { removedEdgeIds: [] };

/**
 * THE delete-behavior decision, read-only: what {@link enforceNodeDeleteBehavior}
 * applies, and what a frame that deletes MORE than one node asks for every one
 * of them before its first statement (the composition cascade and the batch
 * delete, `node-operations.ts`), so a `restrict` refusal on a later node is
 * reached while nothing has been written.
 *
 * `policy.consumedEdgeIds` is how such a frame states the edges its EARLIER
 * deletes will already have removed by the time this node's turn comes: the
 * verdict is then the one the node's own delete reaches in sequence.
 *
 * @throws RestrictedDeleteError when a `restrict` node keeps a
 *   non-composition edge.
 */
export async function judgeNodeDeleteBehavior(
  ctx: Pick<NodeWriteContext, "graphId" | "registry">,
  args: Readonly<{
    kind: string;
    id: string;
    onDelete: DeleteBehavior | undefined;
  }>,
  backend: Pick<Backend, "findEdgesConnectedTo">,
  policy?: NodeDeletePolicy,
): Promise<NodeDeleteBehaviorVerdict> {
  if (policy?.enforceDeleteBehavior === false) return NO_EDGES_REMOVED;
  const connectedEdges = await backend.findEdgesConnectedTo({
    graphId: ctx.graphId,
    nodeKind: args.kind,
    nodeId: args.id,
  });
  return decideNodeDeleteBehavior(ctx, args, connectedEdges, policy);
}

/**
 * The pure half of {@link judgeNodeDeleteBehavior}: the verdict for one node
 * given the live edges connected to it, however they were read. The batch hard
 * delete (`node-operations.ts`) reads those edges for many nodes in one
 * set-wise statement and decides each node here, so the single and batched
 * paths share one owner of the delete-behavior decision.
 *
 * @throws RestrictedDeleteError when a `restrict` node keeps a
 *   non-composition edge.
 */
export function decideNodeDeleteBehavior(
  ctx: Pick<NodeWriteContext, "registry">,
  args: Readonly<{
    kind: string;
    id: string;
    onDelete: DeleteBehavior | undefined;
  }>,
  connectedEdges: readonly Pick<EdgeRow, "id" | "kind">[],
  policy?: NodeDeletePolicy,
): NodeDeleteBehaviorVerdict {
  if (policy?.enforceDeleteBehavior === false) return NO_EDGES_REMOVED;
  const behavior = args.onDelete ?? "restrict";
  if (connectedEdges.length === 0) return NO_EDGES_REMOVED;

  const { consumedEdgeIds } = policy ?? {};
  const unconsumedEdges =
    consumedEdgeIds === undefined ? connectedEdges : (
      connectedEdges.filter((edge) => !consumedEdgeIds.has(edge.id))
    );
  if (unconsumedEdges.length === 0) return NO_EDGES_REMOVED;
  const removedEdgeIds = unconsumedEdges.map((edge) => edge.id);

  switch (behavior) {
    case "restrict": {
      const restrictedEdges = unconsumedEdges.filter(
        (edge) => !ctx.registry.isCompositionEdge(edge.kind),
      );
      if (restrictedEdges.length === 0) {
        // Every unconsumed edge is a composition edge: none of them blocks
        // the delete, but they are not this delete's `cascade`/`disconnect`
        // arm's business either (that arm never runs for `restrict`), so
        // nothing else removes their rows. Leaving them live would point a
        // composition edge at the node this delete is about to tombstone —
        // the exact state the comment above the cascade/disconnect arm says
        // cannot exist. They are removed through the same owner that arm
        // uses, so a restrict-behaved delete leaves no dangling composition
        // edge on either the part or an intermediate whole's upward edge.
        return { removedEdgeIds };
      }
      throw new RestrictedDeleteError({
        nodeKind: args.kind,
        nodeId: args.id,
        edgeCount: restrictedEdges.length,
        edgeKinds: [...new Set(restrictedEdges.map((edge) => edge.kind))],
      });
    }

    case "cascade":
    case "disconnect": {
      // Both behaviors remove connected edges. "cascade" signals intent to
      // remove dependent data; "disconnect" signals intent to sever the
      // relationship. The effect is identical because edges cannot exist
      // without both endpoints.
      return { removedEdgeIds };
    }
  }
}

/**
 * Deletes a set of edges by id, in the given mode, through
 * {@link softDeleteEdgeRows} / {@link hardDeleteEdgeRows} (one batched
 * statement per bind-budget chunk, stating no kind), and releases the claims
 * of the rows a hard delete removed.
 *
 * The one owner of "how does a node delete remove an edge" for both
 * {@link enforceNodeDeleteBehavior}'s cascade/disconnect arm (unconsumed
 * edges) and the composition cascade's explicit cleanup of the edges it
 * consumed (`node-operations.ts`) — a composition edge is deliberately
 * excluded from every member's OWN `unconsumedEdges` pass, so nothing else
 * ever removes its row.
 */
export async function deleteEdgesById(
  ctx: Pick<NodeWriteContext, "graphId" | "claimsVerdict">,
  backend: Backend,
  mode: NodeDeleteMode,
  edgeIds: readonly string[],
): Promise<void> {
  // Soft-deleted edges retain their rows for resurrection and are not
  // reaped here.
  if (mode === "soft") {
    await softDeleteEdgeRows(ctx.graphId, backend, edgeIds);
    return;
  }
  const removedIds = await hardDeleteEdgeRows(ctx.graphId, backend, edgeIds);
  // Hard-deleted holders are already takeable through the liveness probe;
  // this is housekeeping so node cascades do not grow edgeClaims forever.
  // Keyed by the rows the delete removed, as every edge hard delete is.
  await purgeEdgeClaims(backend, ctx.claimsVerdict(), ctx.graphId, removedIds);
}

/**
 * The live edges connected to each of a set of one kind's nodes, keyed by node
 * id — what {@link judgeNodeDeleteBehavior} reads for one node, read for all of
 * them with one `findEdgesConnectedToNodes` statement per bind-budget chunk,
 * or one `findEdgesConnectedTo` per node on a backend without that member.
 *
 * Each node's list holds its source-side edges before its target-side ones and
 * a self-loop once, as `findEdgesConnectedTo` returns them, so a
 * {@link decideNodeDeleteBehavior} refusal names its edge kinds the same way
 * on both paths.
 */
export async function readEdgesConnectedToNodes(
  graphId: string,
  backend: Pick<Backend, "findEdgesConnectedTo" | "findEdgesConnectedToNodes">,
  kind: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, readonly EdgeRow[]>> {
  const connected = new Map<string, EdgeRow[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return connected;
  const setRead = backend.findEdgesConnectedToNodes;
  if (setRead === undefined) {
    for (const id of ids) {
      connected.set(id, [
        ...(await backend.findEdgesConnectedTo({
          graphId,
          nodeKind: kind,
          nodeId: id,
        })),
      ]);
    }
    return connected;
  }
  const rows = await setRead({ graphId, nodeKind: kind, nodeIds: ids });
  for (const row of rows) {
    if (row.from_kind === kind) connected.get(row.from_id)?.push(row);
  }
  for (const row of rows) {
    const isSelfLoop = row.from_kind === kind && row.from_id === row.to_id;
    if (row.to_kind === kind && !isSelfLoop) {
      connected.get(row.to_id)?.push(row);
    }
  }
  return connected;
}

/**
 * The hard delete of a run of one kind's nodes that need no composition
 * cascade and no identity detach, judged in deletion order before the frame's
 * first statement (`node-operations.ts`'s batch hard delete).
 */
export type NodeHardDeleteBatchWork = Readonly<{
  kind: string;
  schema: z.ZodType;
  /** The nodes, in deletion order. */
  ids: readonly string[];
  /** Every edge their delete-behavior verdicts remove, in deletion order. */
  removedEdgeIds: readonly string[];
}>;

/**
 * {@link applyNodeHardDelete} for a run of nodes, as set-wise statements: the
 * verdicts' edges through {@link deleteEdgesById} (claims released for the
 * rows removed), then the node rows with their uniqueness, fulltext and
 * remaining incident edge rows through `hardDeleteNodesBatch`, then their
 * embeddings. The state is the one applying {@link applyNodeHardDelete} to
 * each node in turn leaves: every statement is a set delete, and no node of
 * the run is an endpoint another node of the run still needs.
 *
 * A backend without `hardDeleteNodesBatch` gets one `hardDeleteNode` per node,
 * in order, inside the same frame.
 */
export async function applyNodeHardDeleteBatch(
  ctx: NodeWriteContext,
  work: NodeHardDeleteBatchWork,
  backend: Backend,
): Promise<void> {
  if (work.ids.length === 0) return;
  if (work.removedEdgeIds.length > 0) {
    await deleteEdgesById(ctx, backend, "hard", work.removedEdgeIds);
  }
  const removedNodeIds = await hardDeleteNodeRows(
    ctx,
    backend,
    work.kind,
    work.ids,
  );
  await deleteNodeEmbeddingsBatch(
    { graphId: ctx.graphId, nodeKind: work.kind, backend },
    work.schema,
    removedNodeIds,
  );
}

/**
 * Removes a set of one kind's node rows with their uniqueness, fulltext and
 * incident edge rows: `hardDeleteNodesBatch` when the backend has it, else one
 * `hardDeleteNode` per id. Resolves the ids whose embeddings are owed — the
 * rows the batch reports removed, or every id on the per-node path, which
 * reports nothing (exactly as single `hardDelete` cleans embeddings by id).
 */
async function hardDeleteNodeRows(
  ctx: Pick<NodeWriteContext, "graphId" | "claimsVerdict">,
  backend: Backend,
  kind: string,
  ids: readonly string[],
): Promise<readonly string[]> {
  const graphId = ctx.graphId;
  const releaseEdgeClaims = cascadeReleasesEdgeClaims(ctx, backend);
  const hardDeleteNodesBatch = backend.hardDeleteNodesBatch;
  if (hardDeleteNodesBatch !== undefined) {
    const removed = await hardDeleteNodesBatch({
      graphId,
      kind,
      ids,
      releaseEdgeClaims,
    });
    return removed.removedNodeIds;
  }
  for (const id of ids) {
    await backend.hardDeleteNode({ graphId, kind, id, releaseEdgeClaims });
  }
  return ids;
}

/**
 * Whether a node hard delete's backend cascade releases the claims of the
 * edges it removes: exactly when the target holds claims. A target whose
 * claims bundle resolves unsupported wrote none, and its database may lack the
 * claim relation the release would name.
 */
function cascadeReleasesEdgeClaims(
  ctx: Pick<NodeWriteContext, "claimsVerdict">,
  backend: Backend,
): boolean {
  return claimSupport(backend, ctx.claimsVerdict()).supported;
}

/** One inserted row, as the post-insert sync fans read it. */
export type NodeInsertSyncItem = Readonly<{
  kind: string;
  id: string;
  schema: z.ZodType;
  props: Record<string, unknown>;
  uniqueConstraints: readonly UniqueConstraint[];
}>;

/** Resolves every projection owed by a fresh generated-id node in one place. */
export function resolveNodeInsertProjections(
  schema: z.ZodType,
  props: Record<string, unknown>,
): readonly NodeInsertProjection[] {
  const fulltext = resolveNodeFulltextProjection(schema, props);
  return [
    ...(fulltext === undefined ? [] : [fulltext]),
    ...resolveNodeEmbeddingProjections(schema, props),
  ];
}

/** A missing value can still require removing a projection. Inspect the
 * declared fields even when the insert plan contains no upserts. */
export function hasPortableProjection({ schema }: NodeInsertSyncItem): boolean {
  return (
    getSearchableFields(schema).length > 0 || schemaHasEmbeddingFields(schema)
  );
}

/**
 * The sync fans that follow a node insert: embedding and fulltext.
 *
 * The claims this row owes are NOT here. They are issued by
 * {@link withNodeCreateClaims}, on the two sides of the insert their placement
 * names — a claim that is the only fence for its axis has to precede the row it
 * gates, and a function that runs entirely after the insert cannot issue one.
 * The fans have no such constraint: they are derived data, they fence nothing,
 * and they stay where they have always been.
 */
export async function applyNodeInsertSyncFans(
  ctx: NodeWriteContext,
  args: NodeInsertSyncItem,
  backend: Backend,
): Promise<void> {
  if (!hasPortableProjection(args)) return;
  const syncContext = nodeSyncContext(ctx, args.kind, args.id, backend);
  await syncEmbeddings(syncContext, args.schema, args.props);
  await syncFulltext(syncContext, args.schema, args.props);
}

/**
 * Batched {@link applyNodeInsertSyncFans}: one embedding batch per (kind,
 * field) and one fulltext batch per kind, instead of the per-row statement fan
 * the single-op path issues.
 */
export async function applyNodeInsertSyncFansBatch(
  ctx: NodeWriteContext,
  items: readonly NodeInsertSyncItem[],
  backend: Backend,
): Promise<void> {
  if (items.length === 0) return;

  interface KindGroup {
    schema: z.ZodType;
    rows: { nodeId: string; props: Record<string, unknown> }[];
  }
  const byKind = new Map<string, KindGroup>();
  for (const item of items) {
    const group = byKind.get(item.kind) ?? { schema: item.schema, rows: [] };
    group.rows.push({ nodeId: item.id, props: item.props });
    byKind.set(item.kind, group);
  }

  for (const [kind, group] of byKind) {
    const syncArguments = { graphId: ctx.graphId, nodeKind: kind, backend };
    await syncEmbeddingsBatchForKind(syncArguments, group.schema, group.rows);
    await syncFulltextBatchForKind(syncArguments, group.schema, group.rows);
  }
}

/**
 * The claims the node's row holds once its row-bound write missed, read
 * from the frame's own transaction target rather than the handle the write
 * ran through: the batched import leg writes through a validation overlay
 * whose rows were read before the peer that moved this one committed. Keyed by
 * the one key owner over the kind's whole claim list, so the compensation in
 * `withNodeClaimTransition` keeps a claim the peer's committed row holds.
 */
function claimsTheRowHolds(
  ctx: NodeWriteContext,
  kind: string,
  id: string,
  uniqueConstraints: readonly UniqueConstraint[],
): ClaimsTheRowHolds {
  return async () => {
    const current = await operationEntryBackend(ctx.operation).getNode(
      ctx.graphId,
      kind,
      id,
    );
    if (current === undefined || current.deleted_at !== undefined) return [];
    return nodeClaimEntries(
      ctx.registry,
      kind,
      id,
      rowPropsToObject(current.props),
      uniqueConstraints,
      "resurrect",
    );
  };
}

/**
 * The row a node update targets. A plain update runs live-row side effects
 * (uniqueness diff, embedding/fulltext sync), so it must be handed a
 * {@link LiveNodeRow}; only an explicit `clearDeleted: true` resurrecting
 * upsert may target a possibly-tombstoned row. Encoding the pairing as a
 * union makes "live-row update pipeline on a tombstoned row" a type error.
 */
export type NodeUpdateTarget =
  | Readonly<{ existing: LiveNodeRow; clearDeleted?: false }>
  | Readonly<{ existing: NodeRow; clearDeleted: true }>;

/**
 * Applies a node update: uniqueness maintenance (diff-based for a live row;
 * check-and-reinsert for a resurrecting update, whose entries the soft delete
 * removed), the core row update, then embedding and fulltext sync. Returns
 * the updated row.
 *
 * ## The row write and its uniqueness transition are ONE unit
 *
 * Both can fail — the row write matches nothing when `expectedValidFrom` or the
 * `deleted_at` fence stopped holding, the uniqueness claim loses a race for a
 * key — and a caller that catches either PER ROW and commits the rest of the
 * transaction (interchange import) must never be left with half of the pair
 * applied. {@link withNodeClaimTransition} owns that sequencing and documents
 * why claim/gate/release is the only order that works; this function just hands
 * it the plan and the write.
 *
 * The embedding and fulltext syncs stay AFTER the gate: they are derived data
 * with no claim to make, so a row write that lands on nothing must not rewrite
 * a fulltext row or re-embed props no row ever received.
 */
export async function applyNodeUpdate(
  ctx: NodeWriteContext,
  args: Readonly<{
    schema: z.ZodType;
    /** The props to write and the claims they move; {@link nodeClaimTransition}. */
    claimTransition: NodeClaimTransition;
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    /** See {@link UpdateNodeParams.expectedValidFrom}. */
    expectedValidFrom?: string | null;
  }> &
    NodeUpdateTarget,
  backend: Backend,
): Promise<NodeRow> {
  const { kind, id } = args.existing;
  const { props, constraints } = args.claimTransition;
  // What the write states of the row the plan below is read off; refused here,
  // before the plan's probes, on a backend that cannot apply it, or that
  // cannot hold the read a claim-dependent update is decided from.
  const precondition = nodeRowPrecondition(
    backend,
    args.existing,
    nodeUpdateClaimReads(ctx.graphId, ctx.registry, kind, constraints),
  );

  // Read-only phase: decide the sidecar changes, refuse a conflict, write
  // nothing.
  const plan = await planNodeClaimTransition(
    uniquenessContext(ctx, backend),
    args.claimTransition,
  );

  const updateParams: {
    graphId: string;
    kind: string;
    id: string;
    props: Record<string, unknown>;
    validFrom?: string | null;
    expectedValidFrom?: string | null;
    incrementVersion?: boolean;
    clearDeleted?: boolean;
  } = {
    graphId: ctx.graphId,
    kind,
    id,
    props,
    incrementVersion: true,
  };
  if (args.validFrom !== undefined) updateParams.validFrom = args.validFrom;
  // `assertsStoredLowerBound` owns "does this fence state anything?" — the same
  // predicate the fence appliers consult, so the step that CARRIES the fence
  // and the seam that VALIDATES it cannot disagree about what an empty fence is.
  if (assertsStoredLowerBound(args)) {
    updateParams.expectedValidFrom = args.expectedValidFrom;
  }
  if (args.clearDeleted) updateParams.clearDeleted = true;

  const row = await withNodeClaimTransition(
    uniquenessContext(ctx, backend),
    ctx.operation,
    kind,
    id,
    plan,
    () => {
      return backend.updateNode({
        ...updateParams,
        ...precondition,
        ...(args.clearValidTo === true ? { clearValidTo: true as const }
        : args.validTo === undefined ? {}
        : { validTo: args.validTo }),
      });
    },
    claimsTheRowHolds(ctx, kind, id, constraints),
  );
  assertRowVersionHonored(ctx.operation, args.existing, row);

  const syncContext = nodeSyncContext(ctx, kind, id, backend);
  await syncEmbeddings(syncContext, args.schema, props);
  await syncFulltext(syncContext, args.schema, props);

  return row;
}

/** Whether no node, in the set or outside it, holds a key `movers` take. */
async function resolvedClaimsAreAvailable(
  ctx: NodeWriteContext,
  constraints: readonly UniqueConstraint[],
  movers: readonly ResolvedNodeUpdateBatchEntry[],
  backend: Backend,
): Promise<boolean> {
  if (movers.length === 0) return true;
  try {
    await validateResolvedNodeClaims(
      createUniquenessContext(ctx, backend),
      movers.map(({ kind, id, props }) => ({ kind, id, props, constraints })),
    );
    return true;
  } catch (error) {
    if (error instanceof UniquenessError) return false;
    throw error;
  }
}

/**
 * Applies distinct, already-resolved node replacements, of live rows and of
 * soft-deleted ones to restore, as one row write per bind budget, moves the
 * claims of the nodes in `claimMovers`, and rebuilds the projections. A claim
 * that does not move is left as it stands, as a single update leaves it.
 *
 * A caller that has already judged every claim the set takes states
 * `claimsJudged`; the claims are otherwise probed here.
 *
 * The rows returned are those of a leading part of the entries: a statement
 * whose rows no longer hold their preimage writes none of them and ends the
 * set. `undefined` means that nothing was written, for that reason or because a
 * key is taken. Callers then write the entries left over row by row, which
 * recovers from the first and names the first conflict of the second.
 */
export async function applyResolvedNodeUpdateBatch(
  ctx: NodeWriteContext,
  args: Readonly<{
    schema: z.ZodType<Record<string, unknown>>;
    uniqueConstraints: readonly UniqueConstraint[];
    claimMovers: ReadonlySet<string>;
    claimsJudged?: boolean;
    entries: readonly ResolvedNodeUpdateBatchEntry[];
  }>,
  backend: Backend,
): Promise<readonly NodeRow[] | undefined> {
  if (!resolvedNodeBatchCanMoveClaims(uniquenessContext(ctx, backend), args)) {
    throw new ConfigurationError(
      "Resolved node writes require batched uniqueness operations",
      { code: "RESOLVED_NODE_UNIQUENESS_UNSUPPORTED" },
    );
  }
  const updateResolvedNodesBatch = backend.updateResolvedNodesBatch;
  if (updateResolvedNodesBatch === undefined) return;
  const movers = args.entries.filter((entry) => args.claimMovers.has(entry.id));
  if (
    args.claimsJudged !== true &&
    !(await resolvedClaimsAreAvailable(
      ctx,
      args.uniqueConstraints,
      movers,
      backend,
    ))
  )
    return;
  const capacity = resolvedNodeUpdateBatchCapacity(
    backend.capabilities.maxBindParameters,
    args.entries.some((entry) => entry.restoredWindow !== undefined),
  );
  if (capacity < 1) return;
  const rows: NodeRow[] = [];
  for (const entries of chunk(args.entries, capacity)) {
    const written = await updateResolvedNodesBatch({ entries });
    if (written.length === 0) break;
    if (written.length !== entries.length) {
      throw new ConfigurationError(
        "Resolved node update batch returned a partial result",
        { operation: "updateResolvedNodesBatch" },
      );
    }
    rows.push(...written);
  }
  if (rows.length === 0) return;
  const entriesById = new Map(
    args.entries.map((entry) => [entry.id, entry] as const),
  );
  const items = rows.map((row) => {
    const entry = entriesById.get(row.id);
    if (entry?.kind !== row.kind) {
      throw new ConfigurationError(
        "Resolved node update batch returned an unexpected row",
        { operation: "updateResolvedNodesBatch", rowId: row.id },
      );
    }
    if (row.deleted_at !== undefined) {
      throw new ConfigurationError(
        "Resolved node update batch returned a row that is still deleted",
        { operation: "updateResolvedNodesBatch", rowId: row.id },
      );
    }
    if (!canonicalEqual(entry.props, rowPropsToObject(row.props))) {
      throw new ConfigurationError(
        "Resolved node update batch returned props that differ from its input",
        { operation: "updateResolvedNodesBatch", rowId: row.id },
      );
    }
    return {
      kind: row.kind,
      id: row.id,
      // The props that were judged, never the returned text parsed again: only
      // they still know which values were dates, which decides the claim key.
      props: entry.props,
      constraints: args.uniqueConstraints,
      uniqueConstraints: args.uniqueConstraints,
      schema: args.schema,
    };
  });
  const moved = items.filter((item) => args.claimMovers.has(item.id));
  if (moved.length > 0) {
    await hardDeleteClaimsByNodeIds(
      uniquenessContext(ctx, backend),
      requireDefined(moved[0]).kind,
      moved.map((item) => item.id),
      { liveOnly: true },
    );
    await withNodeCreateClaimsBatch(
      ctx,
      moved,
      backend,
      alreadyAppliedRowWrite,
    );
  }
  await applyNodeInsertSyncFansBatch(ctx, items, backend);
  return rows;
}

/**
 * Applies a node soft delete: delete-behavior enforcement, the tombstone
 * write, then removal of uniqueness entries, embeddings, and fulltext.
 * Requires a {@link LiveNodeRow}: deleting an already-tombstoned row would
 * re-run sidecar cleanup against entries the first delete already removed.
 * The claims are released by owner ({@link releaseNodeClaims}), so the release
 * reads no props: whatever an update committed between the pre-image read and
 * the tombstone, the claims the row holds are the ones given back.
 */
export async function applyNodeSoftDelete(
  ctx: NodeWriteContext,
  args: Readonly<{
    existing: LiveNodeRow;
    schema: z.ZodType;
    uniqueConstraints: readonly UniqueConstraint[];
    onDelete: DeleteBehavior | undefined;
  }>,
  backend: Backend,
  policy?: NodeDeletePolicy,
): Promise<void> {
  const { kind, id } = args.existing;
  await enforceNodeDeleteBehavior(
    ctx,
    { kind, id, mode: "soft", onDelete: args.onDelete },
    backend,
    policy,
  );
  await backend.deleteNode({
    graphId: ctx.graphId,
    kind,
    id,
  });
  await releaseNodeClaims(
    uniquenessContext(ctx, backend),
    kind,
    id,
    args.uniqueConstraints,
  );
  await deleteNodeEmbeddings(
    nodeSyncContext(ctx, kind, id, backend),
    args.schema,
  );
  await deleteNodeFulltext(
    nodeSyncContext(ctx, kind, id, backend),
    args.schema,
  );
}

/**
 * Applies a node hard delete: delete-behavior enforcement, permanent removal,
 * then embedding cleanup. Uniqueness and fulltext rows are removed by the
 * backend's `hardDeleteNode` cascade; embeddings live in strategy-owned
 * per-`(kind, field)` tables the graph-agnostic cascade cannot reach, so they
 * are cleaned here.
 *
 * Takes an optional {@link NodeDeletePolicy}, honored exactly as the soft
 * delete path honors it (`enforceDeleteBehavior`, `consumedEdgeIds`): the
 * composition cascade's hard-delete arm narrows a member's restrict count by
 * the edges it is itself consuming, the same way the soft-delete arm does.
 */
export async function applyNodeHardDelete(
  ctx: NodeWriteContext,
  args: Readonly<{
    kind: string;
    id: string;
    schema: z.ZodType;
    onDelete: DeleteBehavior | undefined;
  }>,
  backend: Backend,
  policy?: NodeDeletePolicy,
): Promise<void> {
  await enforceNodeDeleteBehavior(
    ctx,
    { kind: args.kind, id: args.id, mode: "hard", onDelete: args.onDelete },
    backend,
    policy,
  );
  await backend.hardDeleteNode({
    graphId: ctx.graphId,
    kind: args.kind,
    id: args.id,
    releaseEdgeClaims: cascadeReleasesEdgeClaims(ctx, backend),
  });
  await deleteNodeEmbeddings(
    nodeSyncContext(ctx, args.kind, args.id, backend),
    args.schema,
  );
}

/**
 * Reopens a soft-deleted node with its stored props and validity window (no
 * merge, no re-validation): re-checks and re-inserts uniqueness entries (the
 * delete removed them), clears the tombstone, then re-syncs embeddings and
 * fulltext.
 * Used by provenance to reinstate a fact whose currency is restored. Returns
 * the reopened row.
 *
 * The claims are keyed from the value the row stores, by the key owner, which
 * keys its date text as a create of the same date does; nothing is re-parsed.
 *
 * @throws {UniquenessError} when a unique key the node held was taken by
 *   another node while it was tombstoned.
 */
export async function applyNodeResurrect(
  ctx: NodeWriteContext,
  args: Readonly<{
    existing: TombstonedNodeRow;
    schema: z.ZodType;
    uniqueConstraints: readonly UniqueConstraint[];
  }>,
  backend: Backend,
): Promise<NodeRow> {
  const { kind, id } = args.existing;
  const precondition = nodeRowPrecondition(
    backend,
    args.existing,
    nodeUpdateClaimReads(
      ctx.graphId,
      ctx.registry,
      kind,
      args.uniqueConstraints,
    ),
  );
  const props = rowPropsToObject(args.existing.props);
  // One unit, exactly as `applyNodeUpdate`, and for the same reason: the
  // resurrecting UPDATE carries `deleted_at IS NOT NULL`, so a peer that revived
  // this tombstone first makes it match zero rows — and the reservations that
  // revival is entitled to are the peer's, not this caller's.
  // `withNodeClaimTransition` gives them back when the gate refuses.
  await checkDisjointnessConstraint(
    { graphId: ctx.graphId, registry: ctx.registry, backend },
    kind,
    id,
  );
  const plan = await planNodeClaimTransition(uniquenessContext(ctx, backend), {
    kind,
    id,
    restores: true,
    props,
    constraints: args.uniqueConstraints,
  });
  const row = await withNodeClaimTransition(
    uniquenessContext(ctx, backend),
    ctx.operation,
    kind,
    id,
    plan,
    () =>
      backend.updateNode({
        graphId: ctx.graphId,
        kind,
        id,
        props,
        ...precondition,
        incrementVersion: true,
        clearDeleted: true,
        // A currency reopen restores the row as it was, window included: the
        // backend's resurrection leg rewrites `valid_from` and `valid_to`
        // from what it is given, so the stored bounds are given back (`null`
        // spells "no lower bound"). Left to its defaults it would stamp the
        // reopen instant and drop the upper bound, making a fact whose window
        // has ended or not begun current again.
        // eslint-disable-next-line unicorn/no-null -- `validFrom: null` means "store NULL"; omitting the key means "stamp the reopen instant". See UpdateNodeParams.validFrom.
        validFrom: args.existing.valid_from ?? null,
        ...(args.existing.valid_to === undefined ?
          {}
        : { validTo: args.existing.valid_to }),
      }),
    claimsTheRowHolds(ctx, kind, id, args.uniqueConstraints),
  );
  assertRowVersionHonored(ctx.operation, args.existing, row);
  const syncContext = nodeSyncContext(ctx, kind, id, backend);
  await syncEmbeddings(syncContext, args.schema, props);
  await syncFulltext(syncContext, args.schema, props);
  return row;
}

/**
 * The inputs of one set-based node update: the patch the statement applies and
 * the candidate query that selects the rows it applies to.
 *
 * There is no fence field. `UpdateNodeSetParams` has no `expectedValidFrom`,
 * so a validity lower bound cannot be carried here — it is refused by
 * `NODE_SET_UPDATE_FENCE_APPLIERS` before this step is reached, rather than
 * accepted into a record that would quietly drop it.
 */
type NodeSetUpdateCommonWork = Readonly<{
  kind: string;
  schema: z.ZodType<Record<string, unknown>>;
  uniqueConstraints: readonly UniqueConstraint[];
  patch: Readonly<Record<string, JsonValue>>;
  unsetProperties: readonly string[];
  candidateIds: CompiledSelectSql;
  candidateIdColumn: string;
}>;

export type NodeCompareAndSetWork = NodeSetUpdateCommonWork &
  Readonly<{
    operation: "compareAndSet";
    expected: Readonly<Record<string, NodePropertyExpectation>>;
  }>;

export type NodeSetUpdateWork =
  | (NodeSetUpdateCommonWork & Readonly<{ operation: "updateWhere" }>)
  | NodeCompareAndSetWork;

/** The part of a set update's work that reaches its statement, for every form. */
function nodeSetUpdateParams(graphId: string, work: NodeSetUpdateWork) {
  return {
    graphId,
    kind: work.kind,
    patch: work.patch,
    unsetProperties: work.unsetProperties,
    candidateIds: work.candidateIds,
    candidateIdColumn: work.candidateIdColumn,
  } as const;
}

export function compareAndSetParams(
  graphId: string,
  work: NodeCompareAndSetWork,
): CompareAndSetNodeParams {
  return {
    ...nodeSetUpdateParams(graphId, work),
    operation: "compareAndSet",
    expected: work.expected,
  };
}

/** What a set update reports: how many live rows it rewrote. */
export type NodeSetUpdateResult = Readonly<{ affectedCount: number }>;

/** The savepoint a set update runs behind inside an existing transaction. */
export const NODE_SET_UPDATE_SAVEPOINT = "typegraph_set_update";

/**
 * The rollback unit a set update's statements run in: a function that runs
 * `writes` so that a throw anywhere inside them leaves the transaction as the
 * call found it, then rethrows. The write session supplies it from the
 * boundary the executor opened the frame at
 * (`write-transaction.ts`'s `runWritesAsRollbackUnit`), and ends the unit
 * with the frame's revision-clock advance when `writes` rewrote a row.
 */
export type NodeSetUpdateRollbackUnit = (
  writes: () => Promise<NodeSetUpdateResult>,
) => Promise<NodeSetUpdateResult>;

/**
 * THE refusal of a set update that cannot run as one rollback unit where it
 * was called ({@link WriteUnitRefusalState}): raised at the entry point,
 * before any statement, and by the unit itself for a frame whose target lost
 * what the entry backend had. Never an unprotected write instead.
 */
export function refuseNodeSetUpdateUnit(
  kind: string,
  state: WriteUnitRefusalState,
): never {
  throw new ConfigurationError(
    "A set update must run as one rollback unit, which this transaction cannot provide",
    { code: "SET_UPDATE_UNIT_UNAVAILABLE", kind, state },
    {
      suggestion:
        state === "transaction-without-savepoints" ?
          "Run updateWhere() / compareAndSet() outside store.transaction() on this backend: a call that opens its own transaction needs no savepoint."
        : "Run the set update in a transaction whose port exposes statement execution, or outside the transaction so the store opens its own.",
    },
  );
}

/**
 * What {@link refuseNodeSetUpdateTarget} decides with: the graph and the
 * uniqueness verdict the probe, the purge and the re-claim bind off.
 */
export type NodeSetUpdateTargetContext = Pick<
  NodeWriteContext,
  "graph" | "graphId" | "registry" | "uniqueSidecarBatch"
>;

/** Checks the fulltext and vector members that set updates require. */
export function assertNodeSetUpdateSidecars(
  kind: string,
  schema: z.ZodType,
  backend: Backend,
): void {
  if (getSearchableFields(schema).length > 0) {
    // A fulltext-off backend (`resolveBackendFulltext` returns `false`) gets
    // the same typed capability refusal every other fulltext entry point
    // raises, rather than the member-presence assertions below — those are
    // for a backend that DOES have fulltext but lacks one of the four
    // members the write plan calls, mirroring the batched-uniqueness and
    // batched-vector checks around it.
    if (resolveBackendFulltext(backend) === false) {
      refuseFulltextUnavailable(backend, kind);
    }
    // Fulltext is available, so a missing batch member here is not an
    // availability decision but a backend contract violation — the same
    // invariant `syncFulltextBatchForKind` asserts on its own members.
    assertFulltextMember(backend.upsertFulltext, "upsertFulltext", backend);
    assertFulltextMember(backend.deleteFulltext, "deleteFulltext", backend);
    assertFulltextMember(
      backend.upsertFulltextBatch,
      "upsertFulltextBatch",
      backend,
    );
    assertFulltextMember(
      backend.deleteFulltextBatch,
      "deleteFulltextBatch",
      backend,
    );
  }
  if (
    schemaHasEmbeddingFields(schema) &&
    (backend.upsertEmbedding === undefined ||
      backend.deleteEmbedding === undefined ||
      backend.upsertEmbeddingBatch === undefined ||
      backend.deleteEmbeddingBatch === undefined)
  ) {
    throw new ConfigurationError(
      "The transaction backend lacks batched vector operations",
      { code: "SET_UPDATE_VECTOR_UNSUPPORTED", kind },
    );
  }
}

/**
 * THE refusals of a set update that the target it will run on decides: a
 * member the statement, the claims or the sidecars need that the target
 * lacks, and a statement that cannot fit the target's bound-parameter budget.
 * Each refuses with a typed error and issues no statement. Returns the
 * statement call bound off the target's set-update member, so the member is
 * read once, here.
 *
 * ## Why these refusals are decided on the frame's target
 *
 * The caller probes the backend it was handed before opening the transaction;
 * these probe the transaction target, which is a different object — a
 * backend may hand out a transaction handle that implements less than the
 * top-level one, or advertise a smaller budget. They keep the entry point's
 * error codes, so a caller that refuses before the transaction and one that
 * refuses inside it report the same class. The write frame runs this before
 * its first fence (`preflight`, `write-transaction.ts`), so a refused update
 * has sent nothing. The same bound statement reaches the session.
 *
 * ## The bound-parameter budget
 *
 * The count is that of the statement TypeGraph builds for this request on the
 * target's dialect (`nodeSetUpdateBindParameterCount`): the candidate query's
 * parameters, the patch's, the expectations' (a `null` or absent expectation
 * binds none on SQLite), and the statement's own. It is held to the budget the
 * target advertises (`capabilities.maxBindParameters`), the port the
 * statement executes on, on a bundled backend's target only: a custom port
 * that implements the set-update members itself compiles a statement of its
 * own, which this count does not describe, so it is not held to it; an engine
 * refusal of that statement fails inside the unit and is rolled back whole.
 *
 * On a call made on the store, the frame's target exists only once the
 * transaction is open, so these run right after its `BEGIN` (which on SQLite
 * takes the writer lock) and before the frame's first fence; inside a
 * transaction, before any statement of the call.
 */
export function refuseNodeSetUpdateTarget(
  ctx: NodeSetUpdateTargetContext,
  args: NodeSetUpdateWork,
  backend: Backend,
): () => Promise<UpdateNodeSetResult> {
  const { kind, schema, uniqueConstraints } = args;
  let executeStatement: () => Promise<UpdateNodeSetResult>;
  let bundledMember: object;
  if (args.operation === "compareAndSet") {
    const compareAndSetNode = backend.compareAndSetNode;
    if (compareAndSetNode === undefined) {
      throw new ConfigurationError(
        "The transaction backend does not support node compare-and-set",
        { code: "COMPARE_AND_SET_UNSUPPORTED", kind },
      );
    }
    bundledMember = compareAndSetNode;
    executeStatement = () =>
      compareAndSetNode(compareAndSetParams(ctx.graphId, args));
  } else {
    const updateNodeSet = backend.updateNodeSet;
    if (updateNodeSet === undefined) {
      throw new ConfigurationError(
        "The transaction backend does not support set-based node updates",
        { code: "SET_UPDATE_UNSUPPORTED", kind },
      );
    }
    bundledMember = updateNodeSet;
    executeStatement = () =>
      updateNodeSet({
        ...nodeSetUpdateParams(ctx.graphId, args),
        operation: "updateWhere",
      });
  }
  // The probe, the purge and the re-claim each bind their member off this
  // same target and verdict, so checking all three here leaves none of them
  // to be found missing after the row write. In particular the re-claim's
  // shared seam (`issueClaimsBatched`) would otherwise degrade silently to
  // per-row inserts when the port lacks `insertUniqueBatch` — right for a
  // plain create, not for this refuse operation.
  if (uniqueConstraints.length > 0) {
    const uniqueness = createUniquenessContext(ctx, backend);
    // The probe keeps its own pinned refusal code; it is bound first.
    requireBatchProbe(uniqueness);
    if (
      !resolvedNodeBatchCanMoveClaims(uniqueness, {
        uniqueConstraints,
        claimMovers: new Set(),
      })
    ) {
      throw new ConfigurationError(
        "The transaction backend lacks batched uniqueness operations",
        { code: "SET_UPDATE_UNIQUENESS_UNSUPPORTED", kind },
      );
    }
  }
  assertNodeSetUpdateSidecars(kind, schema, backend);
  const bindBudget = backend.capabilities.maxBindParameters;
  // The count describes TypeGraph's own statement, so it is held only on a
  // target a bundled adapter bound, an adopted caller transaction included; a
  // custom port compiles a statement of its own.
  if (
    bindBudget === undefined ||
    !isBundledNodeSetUpdateMember(bundledMember)
  ) {
    return executeStatement;
  }
  const bindCount = nodeSetUpdateBindParameterCount(backend.dialect, {
    candidateIds: args.candidateIds,
    patch: args.patch,
    unsetProperties: args.unsetProperties,
    ...(args.operation === "compareAndSet" ? { expected: args.expected } : {}),
  });
  if (bindCount <= bindBudget) return executeStatement;
  throw new ConfigurationError(
    `${args.operation}() cannot fit its statement in the backend's bound-parameter budget`,
    { code: "SET_UPDATE_BIND_BUDGET_EXCEEDED", kind, bindCount, bindBudget },
    {
      suggestion:
        "Reduce the number of predicates in the selection or the properties in the patch, or split the update into several calls.",
    },
  );
}

/**
 * Applies a set-based node update: one UPDATE over every candidate row, then
 * validation of the rows it returned and a full rebuild of the sidecars those
 * rows oblige — all inside one rollback unit. The target's refusals
 * ({@link refuseNodeSetUpdateTarget}) all come first, before the unit opens.
 *
 * ## Why the whole write is one unit, and validation follows the write
 *
 * The statement rewrites whole rows without reading their before-images, so
 * the rows it wrote are known only once it returns them. What the Store
 * validates is exactly those rows — the schema, the uniqueness keys the key
 * owner derives from their stored props, the sidecar inputs — not a preview:
 * a concurrent writer the statement wrote over, or a PostgreSQL BEFORE UPDATE
 * trigger, is judged by the row the statement returned. A SQLite trigger that
 * rewrites the row after RETURNING took its values is not seen (pinned in
 * `set-update-unit.ts`). A refusal or failure after the
 * statement (that validation, the resolved-set uniqueness verdict, a key
 * another writer takes between the claim purge and the rebuild, a sidecar
 * write) throws out of {@link NodeSetUpdateRollbackUnit}, which rolls back
 * the row, the claims, the sidecars, recorded history, the receipt and the
 * revision clock together. Nothing is compensated step by step.
 *
 * ## Why the claim order is row -> probe -> drop -> re-claim
 *
 * Unlike every other node write, the uniqueness claim happens AFTER the row
 * write, for the reason above. The cross-kind re-check below re-probes every
 * changed key across the constraint's scope before a single entry is
 * dropped. The per-graph write fence (which a shared-scope constraint forces
 * this write to take) keeps a concurrent claim from landing between the
 * probe and the reinsert; for a kind-scoped constraint, a claim that lands
 * there anyway makes the re-claim refuse, and the unit takes the whole update
 * back.
 *
 * ## What bounds the result
 *
 * The statement's after-images are mapped row by row into arrays; nothing
 * spreads them into a call's arguments or joins them into one string, so the
 * only bound on the set size is memory. Every follow-up statement (the probe,
 * the purge, the re-claim, the sidecar batches) chunks its rows by the
 * backend's own batch budget.
 */
export async function applyNodeSetUpdate(
  ctx: NodeWriteContext,
  args: NodeSetUpdateWork,
  backend: Backend,
  executeNodeSetUpdate: () => Promise<UpdateNodeSetResult>,
  rollbackUnit: NodeSetUpdateRollbackUnit,
): Promise<NodeSetUpdateResult> {
  const { kind, schema, uniqueConstraints } = args;

  // Every refusal that depends only on the request and the target is behind
  // us. From the statement on, everything is one unit.
  return rollbackUnit(async () => {
    const result = await executeNodeSetUpdate();
    if (result.affectedCount === 0) return { affectedCount: 0 };
    const sidecarItems = validateReturnedSetRows(
      kind,
      schema,
      uniqueConstraints,
      result.rows,
    );
    const claimItems = sidecarItems.map((item) => ({
      kind: item.kind,
      id: item.id,
      props: item.props,
      constraints: item.uniqueConstraints,
    }));
    if (uniqueConstraints.length > 0) {
      // The RESOLVED-SET verdict, not a row-at-a-time one: the statement
      // rewrote every candidate at once, so a swap or a handoff of one key
      // between two rows it touched is legal in the final state and refused
      // by every intermediate one. One owner of that verdict, shared with the
      // graph merge.
      await validateResolvedNodeClaims(
        createUniquenessContext(ctx, backend),
        claimItems,
        [],
      );
      await hardDeleteClaimsByNodeIds(
        uniquenessContext(ctx, backend),
        kind,
        sidecarItems.map((item) => item.id),
      );
    }
    // The same claim seam every create-shaped writer uses, with an
    // ALREADY-APPLIED row write as its gate: the rows landed above and their
    // old claims were dropped, so what is left is a re-claim and there is no
    // row write left for a claim to precede. A key another writer took
    // between the drop and this re-claim refuses here, and the unit takes the
    // rows back with it. What covers this site on a backend that cannot fence
    // is stated per kind shape: a kind whose scope spans siblings declares
    // `fencesConstraintProbe` at the entry point and is refused before this
    // body runs; a kind-scoped one relies on that refusal and the unit.
    await withNodeCreateClaimsBatch(
      ctx,
      claimItems,
      backend,
      alreadyAppliedRowWrite,
    );
    await applyNodeInsertSyncFansBatch(ctx, sidecarItems, backend);
    return { affectedCount: result.affectedCount };
  });
}

/**
 * Validates the rows a set update's statement returned, exactly as they were
 * stored, or the one a compare-and-set is about to store: each must parse under the kind's schema, and parse to itself — a
 * row the schema would normalize (a default it lacks, a coerced value) is
 * refused, since the Store would otherwise claim and index values the row
 * does not hold. Returns the sidecar inputs, built from those same rows.
 */
export function validateReturnedSetRows(
  kind: string,
  schema: z.ZodType<Record<string, unknown>>,
  uniqueConstraints: readonly UniqueConstraint[],
  rows: readonly Pick<NodeRow, "id" | "props">[],
): readonly NodeInsertSyncItem[] {
  return rows.map((row) => {
    const props = rowPropsToObject(row.props);
    const validatedProps = resolveUpdateImage({
      schema,
      stored: props,
      patch: {},
      context: {
        entityType: "node",
        kind,
        id: row.id,
        suggestion:
          "A set update stores each stated value and then reads the whole row back through the schema, so the schema's output must parse to itself. Update these nodes one at a time with update(), stating the property there.",
      },
    });
    if (!canonicalEqual(validatedProps, props)) {
      throw new ValidationError(
        `Set update would persist a non-canonical ${kind} row`,
        {
          entityType: "node",
          kind,
          operation: "update",
          id: row.id,
          issues: [
            {
              path: "props",
              message: "The complete row requires schema normalization",
            },
          ],
        },
      );
    }
    return {
      kind,
      id: row.id,
      schema,
      props: validatedProps,
      uniqueConstraints,
    };
  });
}
