/**
 * Composable edge write steps — the edge counterpart of
 * `node-write-pipeline.ts`.
 *
 * An edge mutation is a row write plus the CLAIM its declared cardinality owes.
 * Edges reserve no uniqueness entries, carry no fulltext rows and hold no
 * embeddings, so there are no sync fans to keep in step with the row — but the
 * cardinality claim is a sidecar in every sense that matters: it is written to a
 * different relation, in a fixed position relative to the row (before the write
 * it fences, after the write it cleans up), and a path that applied the row
 * without it would leave the constraint enforced by nothing but a probe. That is
 * why the claim travels ON the work record and is issued HERE rather than by the
 * operations module that decided it: the decision is a pure function of the
 * verdict the caller reached, and the write is a backend member only a step may
 * spell.
 *
 * The insert shapes are NOT here: `insert-dispatch.ts` already owns "which of
 * the four insert members this backend supports", for edges as much as for
 * nodes, and a pass-through step would be a second owner of that decision.
 *
 * The steps assume they run inside a write transaction (see
 * {@link runInWriteTransaction}); they perform no transaction management of
 * their own.
 */
import { type ClaimsVerdictThunk } from "../../backend/capabilities/resolve";
import {
  type BackendValidityEndMutation,
  type ClaimEdgeCardinalityParams,
  type EdgeRow,
  type UpdateEdgeParams,
  type UpdateEdgePropsBatchParams,
} from "../../backend/types";
import { DatabaseOperationError } from "../../errors";
import { claimEdgeCardinalities, purgeEdgeClaims } from "../claims/edge-claims";
import type { StatementBackend } from "../operation-scope";
import { type GraphWriteLock } from "../recorded-capture/clock";
import { type WriteParamsDraft } from "./write-fences";

type Backend = StatementBackend;

/**
 * The graph-scoped state the edge write steps need.
 *
 * `lock` is compile-time evidence that the per-graph write-lock discipline was
 * satisfied BEFORE any row work (see {@link GraphWriteLock}), exactly as
 * {@link NodeWriteContext} requires it: the pipeline performs no locking of its
 * own, so requiring the token here makes "row write before lock" a type error
 * at the call site instead of a lock-order inversion in review. The frame supplies
 * the same context to node and edge steps. Only the node steps need the
 * registry, so this projection keeps it out of the edge contract.
 *
 * `claimsVerdict` is the `claims` bundle's memoized, at-most-once verdict
 * thunk (ruling B7 refinement 2), called at each site below that issues or
 * releases an edge-cardinality claim.
 */
export type EdgeWriteContext = Readonly<{
  graphId: string;
  lock: GraphWriteLock;
  claimsVerdict: ClaimsVerdictThunk;
}>;

/**
 * One edge update, minus every predicate the write's verdicts read.
 *
 * The asserted identity components and the asserted validity lower bound are
 * NOT here: they are the write's fences, applied by
 * `EDGE_UPDATE_FENCE_APPLIERS` into the draft this step is handed alongside
 * the work. An update that forgot to carry a bound its verdict consumed
 * therefore cannot be spelled — the fence record's keys are required — while
 * the work stays exactly "what this write intends to change".
 */
export type EdgeUpdateWork = Readonly<{
  id: string;
  props: Record<string, unknown>;
  /** See {@link UpdateEdgeParams.validFrom}: stored on the resurrecting leg. */
  validFrom?: string | null;
  clearDeleted?: boolean;
  /**
   * Every cardinality claim this update owes, empty unless the write
   * RE-ADMITS the row to a population its declaration constrains — a
   * resurrection, or a reopened `oneActive`-shaped window, on either axis.
   * Built by the caller (a pure function of the verdict it reached) and
   * ISSUED here, at its PRE-INSERT placement: the probe that authorised the
   * write read a population no key fences, so the claim rows are what refuse
   * a peer that read the same population, and a claim issued after the row
   * it fences is not a fence.
   */
  claims: readonly ClaimEdgeCardinalityParams[];
}> &
  // The window END is the SAME discriminated pair `UpdateEdgeParams` declares,
  // not a re-spelling with two independent optionals: "state an end" and "clear
  // the end" are mutually exclusive, and reusing the union is what makes the
  // spread below type-check without the step re-asserting the exclusivity.
  BackendValidityEndMutation;

/**
 * Applies an edge update: the fenced UPDATE, and nothing else.
 *
 * Both halves of the statement's `WHERE` arrive as the draft — the identity
 * components the caller ASSERTED and, when its verdict read one, the stored
 * lower bound — so the row this writes is provably the row that was judged.
 * The step does not decide which of them to carry; the appliers did, from the
 * fence record the caller had to state.
 *
 * A zero-row result is NOT interpreted here. The backend's
 * `DatabaseOperationError` propagates unchanged, because the two callers of
 * this step read "matched nothing" differently — the store re-reads and either
 * converges or refuses ({@link withUnmatchedEdgeUpdateRefusal}), interchange
 * import records a per-row conflict and continues — and a fused unit owns row
 * plus fences plus sidecars, not one error policy for every caller.
 */
export async function applyEdgeUpdate(
  ctx: EdgeWriteContext,
  args: EdgeUpdateWork & WriteParamsDraft,
  backend: Backend,
): Promise<EdgeRow> {
  const { claims, ...rowWork } = args;
  await claimEdgeCardinalities(backend, ctx.claimsVerdict(), claims);
  // Every key of the work record and of the fence draft is a field of
  // `UpdateEdgeParams`, and both are built with the same "present only when
  // stated" discipline the call site used to apply field by field, so the
  // spread emits exactly the params the hand-built object emitted.
  const updateParams: UpdateEdgeParams = { graphId: ctx.graphId, ...rowWork };
  return backend.updateEdge(updateParams);
}

/**
 * One edge delete, soft or hard.
 *
 * `kind` is the identity this delete ASSERTS the target row already carries
 * (see {@link UpdateEdgeParams.kind}); it rides in the work rather than in a
 * fence record because a delete states nothing else and has no verdict to
 * fence — the statement IS its own recheck.
 */
export type EdgeDeleteWork = Readonly<{
  id: string;
  kind: string;
}>;

/** Tombstones one edge, asserting the kind the caller resolved it under. */
export function applyEdgeSoftDelete(
  ctx: EdgeWriteContext,
  work: EdgeDeleteWork,
  backend: Backend,
): Promise<void> {
  return backend.deleteEdge({
    graphId: ctx.graphId,
    id: work.id,
    kind: work.kind,
  });
}

/**
 * Applies one resolved soft-delete set: a single-kind set through
 * {@link softDeleteEdgeRows}, asserting that kind; a set mixing kinds one
 * {@link applyEdgeSoftDelete} per member, each asserting its own.
 */
export async function applyEdgeSoftDeleteBatch(
  ctx: EdgeWriteContext,
  work: readonly EdgeDeleteWork[],
  backend: Backend,
): Promise<void> {
  const kind = work[0]?.kind;
  if (kind === undefined) return;
  if (work.some((item) => item.kind !== kind)) {
    for (const item of work) {
      await applyEdgeSoftDelete(ctx, item, backend);
    }
    return;
  }
  await softDeleteEdgeRows(
    ctx.graphId,
    backend,
    work.map((item) => item.id),
    kind,
  );
}

/**
 * One edge hard delete: the row, plus whether this kind holds a cardinality
 * claim to give back.
 *
 * The flag is DATA the caller decides from the kind's declaration, not a
 * capability probe: an unconstrained kind never claimed the axis and must pay no
 * statement for releasing one, which is the same rule its create follows.
 */
export type EdgeHardDeleteWork = EdgeDeleteWork &
  Readonly<{ holdsCardinalityClaim: boolean }>;

/**
 * Permanently removes one edge, asserting the same kind, and releases the claim
 * it held — only when the DELETE reports removing the row.
 *
 * The release is POST-write housekeeping, not a fence: the claim's liveness
 * predicate already reads a row that is about to be gone, so the axis is
 * takeable either way. Dropping the row keeps the relation from growing by one
 * row per hard-deleted constrained edge. It is keyed by the removal the
 * statement reported, not by the id the caller resolved: when the
 * kind-asserting DELETE matches nothing because a concurrent writer replaced
 * the edge under the same id, the claim rows under that id are the
 * replacement's, and releasing them would leave a live constrained edge no
 * claim fences.
 */
export async function applyEdgeHardDelete(
  ctx: EdgeWriteContext,
  work: EdgeHardDeleteWork,
  backend: Backend,
): Promise<void> {
  const removed = await backend.hardDeleteEdge({
    graphId: ctx.graphId,
    id: work.id,
    kind: work.kind,
  });
  if (removed && work.holdsCardinalityClaim) {
    await purgeEdgeClaims(backend, ctx.claimsVerdict(), ctx.graphId, [work.id]);
  }
}

/**
 * Replaces the props of a set of edges through the backend's optional
 * `updateEdgePropsBatch`, and returns the rows by id. Returns `undefined`
 * without having written anything when the backend has no such member.
 *
 * The caller holds the rows it planned from, so no other session can have
 * moved one of them: a missing or unexpected row is a backend that broke the
 * member's contract, and the throw rolls the partial write back.
 */
export async function applyHeldEdgePropsUpdate(
  ctx: EdgeWriteContext,
  kind: string,
  entries: UpdateEdgePropsBatchParams["entries"],
  backend: Backend,
): Promise<ReadonlyMap<string, EdgeRow> | undefined> {
  const updateEdgePropsBatch = backend.updateEdgePropsBatch;
  if (updateEdgePropsBatch === undefined) return undefined;
  const rows = await updateEdgePropsBatch({
    graphId: ctx.graphId,
    kind,
    entries,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (
    rows.length !== entries.length ||
    entries.some(({ id }) => byId.get(id)?.kind !== kind)
  ) {
    throw new DatabaseOperationError(
      "The backend's updateEdgePropsBatch did not return each edge it was asked to update.",
      { operation: "update", entity: "edge" },
    );
  }
  return byId;
}

/**
 * Tombstones a set of edge rows: one statement per bind-budget chunk through
 * the backend's optional `deleteEdgesBatch`, or one `deleteEdge` per edge
 * without it. When `kind` is stated, every statement asserts it (see
 * {@link UpdateEdgeParams.kind}), so an id re-pointed at another kind's edge
 * matches zero rows; the node delete cascade states none, because it removes
 * every connected edge whatever its kind.
 *
 * The one owner of "how does a soft edge-delete set reach the backend", for
 * the collection's batch soft delete and the node cascade alike.
 */
export async function softDeleteEdgeRows(
  graphId: string,
  backend: Backend,
  ids: readonly string[],
  kind?: string,
): Promise<void> {
  if (ids.length === 0) return;
  const asserted = kind === undefined ? {} : { kind };
  const deleteEdgesBatch = backend.deleteEdgesBatch;
  if (deleteEdgesBatch === undefined) {
    for (const id of ids) {
      await backend.deleteEdge({ graphId, id, ...asserted });
    }
    return;
  }
  await deleteEdgesBatch({ graphId, ids: [...ids], ...asserted });
}

/**
 * Permanently removes a set of edge rows, with the same dispatch and the same
 * kind assertion as {@link softDeleteEdgeRows}, through
 * `hardDeleteEdgesBatch` or one `hardDeleteEdge` per edge.
 *
 * Returns the ids of the rows the statements actually removed — an absent id,
 * or one whose row no longer carries the asserted kind, is not among them. It
 * writes rows only: every caller releases claims for exactly these ids (see
 * {@link applyEdgeHardDelete} for why the resolved ids are the wrong key).
 *
 * The one owner of "how does a hard edge-delete set reach the backend", for
 * the collection's batch hard delete and the node cascade alike.
 */
export async function hardDeleteEdgeRows(
  graphId: string,
  backend: Backend,
  ids: readonly string[],
  kind?: string,
): Promise<readonly string[]> {
  if (ids.length === 0) return [];
  const asserted = kind === undefined ? {} : { kind };
  const hardDeleteEdgesBatch = backend.hardDeleteEdgesBatch;
  if (hardDeleteEdgesBatch !== undefined) {
    return hardDeleteEdgesBatch({ graphId, ids: [...ids], ...asserted });
  }
  const removedIds: string[] = [];
  for (const id of ids) {
    if (await backend.hardDeleteEdge({ graphId, id, ...asserted })) {
      removedIds.push(id);
    }
  }
  return removedIds;
}

/**
 * Applies one resolved hard-delete set: the rows of each kind through
 * {@link hardDeleteEdgeRows}, asserting that kind, then ONE claim release for
 * every REMOVED member whose kind holds a claim.
 *
 * Each member removes exactly the row {@link applyEdgeHardDelete} would and
 * releases exactly the claims it would, so a set and the same members applied
 * one by one leave identical state.
 */
export async function applyEdgeHardDeleteBatch(
  ctx: EdgeWriteContext,
  work: readonly EdgeHardDeleteWork[],
  backend: Backend,
): Promise<void> {
  const workByKind = new Map<string, EdgeHardDeleteWork[]>();
  for (const item of work) {
    const members = workByKind.get(item.kind);
    if (members === undefined) workByKind.set(item.kind, [item]);
    else members.push(item);
  }
  const claimHolderIds: string[] = [];
  for (const [kind, members] of workByKind) {
    const removedIds = await hardDeleteEdgeRows(
      ctx.graphId,
      backend,
      members.map((item) => item.id),
      kind,
    );
    const removed = new Set(removedIds);
    for (const item of members) {
      if (item.holdsCardinalityClaim && removed.has(item.id)) {
        claimHolderIds.push(item.id);
      }
    }
  }
  await purgeEdgeClaims(
    backend,
    ctx.claimsVerdict(),
    ctx.graphId,
    claimHolderIds,
  );
}
