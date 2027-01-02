/**
 * Node claims for a RESOLVED WRITE SET — a whole after-image validated at once,
 * then applied.
 *
 * Every other claim path in this directory decides one row at a time, which is
 * what an ordinary write is. Two callers instead know their complete final state
 * before writing any of it — a graph merge's resolved plan
 * ({@link file://../../graph-merge/merge.ts}) and a set update
 * ({@link file://../operations/node-operations.ts}) — and for them "one row at a
 * time" is the wrong verdict: an atomic SWAP of two nodes' keys, or a handoff of
 * one key from a node the set deletes to a node the set writes, is legal in the
 * final state and refused by every intermediate one.
 *
 * So this module reads the set's claims TOGETHER, decides them against each
 * other first and the persisted relation second, and treats every reservation
 * the set itself releases as available. It decides nothing on its own: the
 * entries come from {@link nodeClaimEntries}, the axis fold from
 * {@link uniquenessProbeKinds}, the ownership verdict from
 * {@link isSameClaimOwner} / {@link claimOwnerKey}, and the rebuild from the
 * same claim writer every create-shaped write uses.
 */
import { bindExtraIfReachable } from "../../backend/capabilities/bind";
import { UNIQUE_SIDECAR_BATCH } from "../../backend/capabilities/bundle-registry";
import { missingRequiredExtras } from "../../backend/capabilities/resolve";
import { type GraphBackend } from "../../backend/types";
import { type UniqueConstraint } from "../../core/types";
import { ConfigurationError, UniquenessError } from "../../errors";
import { requireDefined } from "../../utils/presence";
import { encodeTupleKey } from "../../utils/tuple-key";
import {
  type ClaimOwner,
  claimOwnerKey,
  isSameClaimOwner,
  uniquenessProbeKinds,
} from "./axis";
import {
  alreadyAppliedRowWrite,
  createUniquenessContext,
  isUniquenessClaimEntry,
  type LiveNodeClaimTransition,
  type NodeClaimContext,
  nodeClaimEntries,
  type NodeClaimMove,
  nodeClaimMove,
  nodeClaimsToAcquire,
  type UniquenessClaimEntry,
  type UniquenessContext,
  withNodeCreateClaimsBatch,
} from "./node-claims";

/** A complete node after-image whose claims belong to one resolved write set. */
export type ResolvedNodeUpsert = Readonly<{
  kind: string;
  id: string;
  props: Readonly<Record<string, unknown>>;
  constraints: readonly UniqueConstraint[];
}>;

/** A node whose current claims the resolved write set gives back. */
export type ResolvedNodeRelease = Readonly<{
  kind: string;
  id: string;
}>;

/**
 * One uniqueness claim the set proposes: who takes it, the row it writes, and
 * the rows its probe reads.
 *
 * `probeKinds` is carried rather than recomputed because it is BOTH halves of
 * the conflict test — the persisted probe issues one read per member, and the
 * in-set test asks whether one claim's write lands in another claim's read set.
 */
type ProposedClaim = Readonly<{
  owner: ClaimOwner;
  entry: UniquenessClaimEntry;
  probeKinds: readonly string[];
}>;

function resolvedNodeUniquenessOperationsRefusal(): ConfigurationError {
  return new ConfigurationError(
    "Resolved node writes require batched uniqueness operations",
    { code: "RESOLVED_NODE_UNIQUENESS_UNSUPPORTED" },
  );
}

/**
 * The one admission decision for a resolved node batch whose sidecars must
 * operate as a complete set. The root verdict and the concrete write port are
 * both required: a derived transaction port can legitimately narrow a member
 * that was available when the Store resolved its root verdict.
 */
function resolvedNodeUniqueSidecarBatchIsReachable(
  ctx: Readonly<{
    backend: Readonly<
      Partial<
        Pick<
          GraphBackend,
          | "checkUniqueBatch"
          | "hardDeleteUniquesByNodeIds"
          | "insertUniqueBatch"
        >
      >
    >;
    uniqueSidecarBatch: UniquenessContext["uniqueSidecarBatch"];
  }>,
): boolean {
  if (
    missingRequiredExtras(
      UNIQUE_SIDECAR_BATCH,
      ctx.uniqueSidecarBatch,
      "resolved node write",
    ).length > 0
  ) {
    return false;
  }
  return [
    ctx.uniqueSidecarBatch.extras.checkUniqueBatch,
    ctx.uniqueSidecarBatch.extras.hardDeleteUniquesByNodeIds,
    ctx.uniqueSidecarBatch.extras.insertUniqueBatch,
  ].every(
    (extra) =>
      bindExtraIfReachable(ctx.backend, extra, UNIQUE_SIDECAR_BATCH.id) !==
      undefined,
  );
}

/**
 * THE admission of a resolved row batch by its claims: whoever chooses the
 * batch asks it, and the batch itself asks it again before its first
 * statement. A set of a kind with unique constraints needs the batch members
 * whether or not it moves a claim; any other needs them for the disjointness
 * claims it moves.
 */
export function resolvedNodeBatchCanMoveClaims(
  ctx: Parameters<typeof resolvedNodeUniqueSidecarBatchIsReachable>[0],
  batch: Readonly<{
    uniqueConstraints: readonly UniqueConstraint[];
    claimMoves: ReadonlyMap<string, NodeClaimMove>;
  }>,
): boolean {
  return (
    (batch.uniqueConstraints.length === 0 && batch.claimMoves.size === 0) ||
    resolvedNodeUniqueSidecarBatchIsReachable(ctx)
  );
}

/**
 * The claims each node of a set of live-row updates moves, by id, or
 * `undefined` when the updates' order decides what the set stores.
 *
 * A set of updates is sequential by contract. Order matters only where a node
 * takes a key that another node of the set gives up: that succeeds after the
 * release and is refused before it. Every other set stores the same rows and
 * claims in any order, so it can be written as a whole.
 */
export function liveNodeClaimMoves(
  registry: UniquenessContext["registry"],
  updates: readonly LiveNodeClaimTransition[],
): ReadonlyMap<string, NodeClaimMove> | undefined {
  const moves = new Map(
    updates.flatMap((update) => {
      const move = nodeClaimMove(registry, update);
      return move === undefined ? [] : [[update.id, move] as const];
    }),
  );
  const moved = updates.filter(({ id }) => moves.has(id));
  const claimRowKeys = (
    { kind, id, constraints }: LiveNodeClaimTransition,
    props: Record<string, unknown>,
  ): readonly string[] =>
    nodeClaimEntries(registry, kind, id, props, constraints, "update").map(
      (entry) => claimRowKey(entry),
    );
  const holderByRow = new Map(
    moved.flatMap((update) =>
      claimRowKeys(update, update.storedProps).map(
        (row) => [row, update.id] as const,
      ),
    ),
  );
  const takesAnothersKey = moved.some((update) =>
    claimRowKeys(update, update.props).some((row) => {
      const holder = holderByRow.get(row);
      return holder !== undefined && holder !== update.id;
    }),
  );
  return takesAnothersKey ? undefined : moves;
}

/** The claim rows two proposals share a competition for. */
function claimRowKey(
  entry: Pick<UniquenessClaimEntry, "constraintName" | "key">,
): string {
  return encodeTupleKey([entry.constraintName, entry.key]);
}

/**
 * Whether two proposals in one set that share a claim row ({@link claimRowKey})
 * are competing — one writes a row the other reads. Proposals on different
 * rows never compete, so callers compare only within one row.
 *
 * Reachability in EITHER direction, not axis equality: after the axis fold a
 * `kind`-scoped constraint writes under the writer's own kind while a
 * `kindWithSubClasses` constraint of the same name writes under the component's
 * fold, so two claims can compete without sharing an axis. The wider scope's
 * probe is what would have caught the narrower one's row had it been persisted,
 * and inside one set neither row is persisted yet — which is the whole reason
 * this test exists rather than leaving it to the relation.
 */
function sameRowClaimsCompete(
  left: ProposedClaim,
  right: ProposedClaim,
): boolean {
  return (
    right.probeKinds.includes(left.entry.axis) ||
    left.probeKinds.includes(right.entry.axis)
  );
}

function proposedClaimRefusal(
  incumbent: ProposedClaim,
  challenger: ProposedClaim,
): UniquenessError {
  return new UniquenessError({
    constraintName: challenger.entry.constraintName,
    kind: incumbent.owner.concreteKind,
    existingId: incumbent.owner.nodeId,
    newId: challenger.owner.nodeId,
    fields: challenger.entry.refusal.constraint.fields,
  });
}

/**
 * The set's uniqueness claims, with every in-set competition already refused.
 *
 * Reads its work from {@link nodeClaimEntries} at the CREATE extent — the wider
 * of the two, exactly as {@link file://./node-claims.ts checkUniquenessConstraints}
 * does — and narrows to the uniqueness family. The disjointness entries the same
 * list carries are NOT probed here: they have their own probe over node rows,
 * and each write inside the set's `apply()` reaches it. Filtering rather than
 * asking for a narrower list is what keeps that omission a stated decision
 * instead of an absence nobody notices.
 *
 * @throws UniquenessError when two members of the set compete for one claim.
 */
function proposedClaims(
  ctx: UniquenessContext,
  upserts: readonly ResolvedNodeUpsert[],
): readonly ProposedClaim[] {
  const accepted: ProposedClaim[] = [];
  // Accepted proposals by claim row, in acceptance order. Only proposals that
  // share a row can compete (`sameRowClaimsCompete`), so a proposal is compared with
  // its own row's bucket instead of every earlier proposal — the set's
  // validation stays linear in its size — and the bucket's order makes the
  // reported incumbent the earliest competitor, as a scan of `accepted` would.
  const acceptedByRow = new Map<string, ProposedClaim[]>();
  for (const upsert of upserts) {
    const owner: ClaimOwner = {
      concreteKind: upsert.kind,
      nodeId: upsert.id,
    };
    // The props as given, never a copy: a stored rendering's key record
    // (`heldAnObjectValue`) belongs to the rendering object itself, so a copy
    // would key a `Date` field the stored text's way, not the way the claim
    // writer below keys it.
    const entries = nodeClaimsToAcquire(
      ctx,
      upsert.kind,
      upsert.id,
      upsert.props,
      upsert.constraints,
      "create",
    );
    for (const entry of entries) {
      if (!isUniquenessClaimEntry(entry)) continue;
      const proposal: ProposedClaim = {
        owner,
        entry,
        probeKinds: uniquenessProbeKinds(
          upsert.kind,
          entry.refusal.constraint.scope,
          ctx.registry,
        ),
      };
      const rowKey = claimRowKey(entry);
      const sameRow = acceptedByRow.get(rowKey) ?? [];
      const incumbent = sameRow.find(
        (candidate) =>
          !isSameClaimOwner(candidate.owner, proposal.owner) &&
          sameRowClaimsCompete(candidate, proposal),
      );
      if (incumbent !== undefined) {
        throw proposedClaimRefusal(incumbent, proposal);
      }
      sameRow.push(proposal);
      acceptedByRow.set(rowKey, sameRow);
      accepted.push(proposal);
    }
  }
  return accepted;
}

/** One `checkUniqueBatch` round trip: every key this set claims at one axis. */
type ClaimProbeGroup = Readonly<{
  probeKind: string;
  constraintName: string;
  claimsByKey: ReadonlyMap<string, ProposedClaim>;
}>;

/**
 * Folds the proposals into one probe per `(kind in scope, constraint)`.
 *
 * Keyed on {@link uniquenessProbeKinds} rather than on the axis alone for the
 * reason that function documents: rows written before the axis move sit under
 * their own concrete kind, so a probe that read only the axis would not see them
 * and the move would need a data migration.
 */
function groupClaimsForProbe(
  claims: readonly ProposedClaim[],
): readonly ClaimProbeGroup[] {
  const groups = new Map<
    string,
    {
      probeKind: string;
      constraintName: string;
      claimsByKey: Map<string, ProposedClaim>;
    }
  >();
  for (const claim of claims) {
    for (const probeKind of claim.probeKinds) {
      const groupKey = encodeTupleKey([probeKind, claim.entry.constraintName]);
      const existing = groups.get(groupKey);
      if (existing === undefined) {
        groups.set(groupKey, {
          probeKind,
          constraintName: claim.entry.constraintName,
          claimsByKey: new Map([[claim.entry.key, claim]]),
        });
        continue;
      }
      existing.claimsByKey.set(claim.entry.key, claim);
    }
  }
  return [...groups.values()];
}

/**
 * The batch probe this validation is defined in terms of, or a typed refusal.
 *
 * Keyed on this ONE extra's own presence, not the operation's full 3-extra
 * `requires` set: widening this to `missingRequiredExtras` would move
 * {@link prepareResolvedNodeClaims}'s refusal earlier for
 * `validateResolvedNodeClaims`'s direct caller
 * ({@link file://../operations/node-write-pipeline.ts applyNodeSetUpdate}),
 * which probes and refuses on the full set itself before reaching this call.
 *
 * Binds through {@link bindExtraIfReachable}, not {@link bindExtra}: this
 * refusal is keyed on "is the probe reachable at all" — the verdict says
 * present AND the port (`ctx.backend`, the transaction target the call
 * actually executes on) can serve it — and either failure mode collapses
 * into this SAME typed refusal, preserved byte-for-byte from before the
 * capability model existed
 * (`tests/graph-merge/ingestion-branch.test.ts`'s "refuses final validation
 * when the target transaction lacks batch uniqueness operations" pins a
 * transaction target narrower than the verdict it was resolved against, and
 * still expects this exact code). `bindExtra`'s generic
 * `BUNDLE_PORT_SURFACE_MISMATCH` would replace that pinned, operation-specific
 * message with the bundle's own — an acceptable disposition for a call site
 * with no existing refusal to preserve, but not for this one.
 */
export function requireBatchProbe(
  ctx: UniquenessContext,
): NonNullable<UniquenessContext["backend"]["checkUniqueBatch"]> {
  const bound = bindExtraIfReachable(
    ctx.backend,
    ctx.uniqueSidecarBatch.extras.checkUniqueBatch,
    UNIQUE_SIDECAR_BATCH.id,
  );
  if (bound === undefined) {
    throw new ConfigurationError(
      "Resolved node writes require batched uniqueness probes",
      { code: "RESOLVED_NODE_UNIQUENESS_UNSUPPORTED" },
    );
  }
  return bound.checkUniqueBatch;
}

/**
 * Validates node uniqueness against the FINAL state of a resolved write set.
 *
 * All proposed after-images are compared together before persisted claim rows
 * are consulted. Owners the set itself releases or replaces are ignored, which
 * permits atomic swaps and handoffs while still refusing every owner outside the
 * set. The probe is batch-only by contract: a caller that needs this set
 * semantic must not quietly degrade to sequential checks.
 */
export async function validateResolvedNodeClaims(
  ctx: UniquenessContext,
  upserts: readonly ResolvedNodeUpsert[],
  releases: readonly ResolvedNodeRelease[] = [],
): Promise<void> {
  const checkUniqueBatch = requireBatchProbe(ctx);
  const claims = proposedClaims(ctx, upserts);
  if (claims.length === 0) return;

  const affectedOwners = new Set(
    [...upserts, ...releases].map((reference) =>
      claimOwnerKey({ concreteKind: reference.kind, nodeId: reference.id }),
    ),
  );
  for (const group of groupClaimsForProbe(claims)) {
    const existingRows = await checkUniqueBatch({
      graphId: ctx.graphId,
      nodeKind: group.probeKind,
      constraintName: group.constraintName,
      keys: [...group.claimsByKey.keys()],
    });
    for (const existing of existingRows) {
      if (
        affectedOwners.has(
          claimOwnerKey({
            concreteKind: existing.concrete_kind,
            nodeId: existing.node_id,
          }),
        )
      ) {
        continue;
      }
      const claim = group.claimsByKey.get(existing.key);
      if (claim === undefined) continue;
      throw new UniquenessError({
        constraintName: group.constraintName,
        // The holder's own kind, never `group.probeKind`: that is the claim
        // AXIS, which a shared scope folds across kinds and which the caller
        // never wrote. The probe and the fence report the same value.
        kind: existing.concrete_kind,
        existingId: existing.node_id,
        newId: claim.owner.nodeId,
        fields: claim.entry.refusal.constraint.fields,
      });
    }
  }
}

/**
 * Prepares a transaction to apply a resolved write set row by row.
 *
 * Validation happens before any mutation. Once it succeeds, every affected
 * node's claims are batch-cleared so the later per-node upserts can take the
 * validated final keys in any order (including swaps and handoffs).
 */
async function prepareResolvedNodeClaims(
  ctx: UniquenessContext,
  upserts: readonly ResolvedNodeUpsert[],
  releases: readonly ResolvedNodeRelease[],
): Promise<void> {
  if (!resolvedNodeUniqueSidecarBatchIsReachable(ctx)) {
    throw resolvedNodeUniquenessOperationsRefusal();
  }
  const boundHardDelete = bindExtraIfReachable(
    ctx.backend,
    ctx.uniqueSidecarBatch.extras.hardDeleteUniquesByNodeIds,
    UNIQUE_SIDECAR_BATCH.id,
  );
  const { hardDeleteUniquesByNodeIds } = requireDefined(boundHardDelete);
  await validateResolvedNodeClaims(ctx, upserts, releases);

  const idsByKind = new Map<string, Set<string>>();
  for (const reference of [...upserts, ...releases]) {
    const ids = idsByKind.get(reference.kind) ?? new Set<string>();
    ids.add(reference.id);
    idsByKind.set(reference.kind, ids);
  }
  for (const [concreteKind, nodeIds] of idsByKind) {
    await hardDeleteUniquesByNodeIds({
      graphId: ctx.graphId,
      concreteKind,
      nodeIds: [...nodeIds],
    });
  }
}

/**
 * Applies a resolved write set between the set preflight and one final claim
 * rebuild.
 *
 * The rebuild is required even though ordinary upserts take their own claims: an
 * unchanged upsert may be coalesced and skip all of its normal side effects
 * after preparation cleared its reservations. Re-taking every approved claim is
 * idempotent and makes the transition independent of whether individual writes
 * were coalesced.
 *
 * It goes through {@link withNodeCreateClaimsBatch} — the claim writer every
 * create-shaped write uses — and not through a uniqueness-only insert, for a
 * reason the preparation step makes load-bearing: `hardDeleteUniquesByNodeIds`
 * clears every claim the affected nodes OWN, and that includes their
 * `disjointWith` reservations. A rebuild that restored only the uniqueness
 * family would leave each merged node unfenced against a disjoint namesake for
 * the rest of the graph's life. The claim writer restores what
 * {@link nodeClaimEntries} says the row owes, both families, so the set's claims
 * cannot fall out of step with an ordinary create's.
 *
 * `lock` is the caller's evidence that the per-graph write lock was taken before
 * any row work; this function performs no locking of its own.
 */
export async function applyResolvedNodeClaims<Output>(
  ctx: NodeClaimContext,
  backend: UniquenessContext["backend"],
  upserts: readonly ResolvedNodeUpsert[],
  releases: readonly ResolvedNodeRelease[],
  apply: () => Promise<Output>,
): Promise<Output> {
  const claimContext = createUniquenessContext(ctx, backend);
  await prepareResolvedNodeClaims(claimContext, upserts, releases);
  const result = await apply();
  await withNodeCreateClaimsBatch(
    ctx,
    upserts.map((upsert) => ({
      kind: upsert.kind,
      id: upsert.id,
      props: upsert.props,
      constraints: upsert.constraints,
    })),
    backend,
    alreadyAppliedRowWrite,
  );
  return result;
}
