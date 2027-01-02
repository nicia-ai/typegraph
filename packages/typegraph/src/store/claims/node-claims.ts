/**
 * Node claims — what a node row reserves, and how each reservation moves.
 *
 * A declared constraint is a CLAIM on an axis (see {@link file://./axis.ts}):
 * the write reserves the row `(graph_id, axis, constraint_name, key)` and is
 * refused when that reservation comes back owned by somebody else. This module
 * decides which claims a row owes, probes them, writes them, releases them, and
 * sequences each of those against the primary row write it gates.
 *
 * Two families reserve in that one relation — a uniqueness constraint at its
 * scope's axis, and a `disjointWith` pair at the pair's axis with the node's id
 * as the key — so every path that already maintained uniqueness reservations
 * maintains disjointness reservations too, by reading one list rather than by
 * being edited twice.
 */
import { type z } from "zod";

import { bindExtraIfReachable } from "../../backend/capabilities/bind";
import { UNIQUE_SIDECAR_BATCH } from "../../backend/capabilities/bundle-registry";
import {
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
} from "../../backend/capabilities/resolve";
import { mayContinueOn } from "../../backend/transaction-decision";
import {
  type InsertUniqueParams,
  type KeptUniqueClaim,
  type NodeInsertClaim,
  type NodeRow,
  type UniqueConstraintBackend,
  type UniqueRow,
} from "../../backend/types";
import {
  uniqueConstraintKey,
  uniqueConstraintKeyMoves,
} from "../../constraints";
import { type GraphDef } from "../../core/define-graph";
import { type UniqueConstraint } from "../../core/types";
import {
  type ConfigurationError,
  DisjointError,
  KindNotFoundError,
  UniquenessError,
} from "../../errors";
import { type KindRegistry } from "../../registry/kind-registry";
import { requireDefined } from "../../utils/presence";
import { isPostgresFailedTransactionError } from "../../utils/sql-errors";
import { encodeTupleKey } from "../../utils/tuple-key";
import {
  type OperationEntry,
  operationEntrySession,
  type StatementBackend,
} from "../operation-scope";
import { constraintFenceRefusal } from "../operations/write-transaction";
import { type GraphWriteLock } from "../recorded-capture/clock";
import {
  type ClaimAcquisition,
  type ClaimOwner,
  compareClaimAcquisitions,
  isSameClaimOwner,
  uniquenessProbeKinds,
} from "./axis";
import { type ConstraintFenceReason } from "./backing";
import {
  type ClaimPlacement,
  type ClaimRefusal,
  type NodeClaimOperation,
  nodeClaimSites,
} from "./sites";
import {
  graphUniquenessScopeConflicts,
  uniquenessScopeConflictError,
} from "./uniqueness-scope-conflict";

/**
 * Context for node claim operations.
 */
export type UniquenessContext = Readonly<{
  graph: GraphDef;
  graphId: string;
  registry: KindRegistry;
  backend: StatementBackend;
  /** The threaded `uniqueSidecarBatch` verdict — never re-resolved here. */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
}>;

/**
 * Context for the claim PROBE, whose single backend member is the read.
 *
 * Stated separately because the probe runs on handles that cannot write: a
 * write frame's row work holds the read-only `WriteTarget`, and pre-checking a
 * key there is the whole point of the probe. Every {@link UniquenessContext}
 * satisfies this one, so a writer passes its own context unchanged.
 */
export type UniquenessProbeContext = Readonly<{
  graph: GraphDef;
  graphId: string;
  registry: KindRegistry;
  backend: Pick<UniqueConstraintBackend, "checkUnique">;
}>;

/**
 * Builds a claim context — the one constructor every call site shares.
 *
 * Generic in the handle so it yields exactly what it was given: a full backend
 * produces a {@link UniquenessContext} that can also write the claim rows, and
 * a read-only projection produces a {@link UniquenessProbeContext}, which is
 * all the probe needs and all row work can offer.
 */
export function createUniquenessContext<
  T extends Pick<UniqueConstraintBackend, "checkUnique">,
>(
  {
    graph,
    graphId,
    registry,
    uniqueSidecarBatch,
  }: Omit<UniquenessContext, "backend">,
  backend: T,
) {
  return { graph, graphId, registry, backend, uniqueSidecarBatch } as const;
}

/** One claim a node row owes, decided but not written. */
export type NodeClaimEntry = Readonly<{
  /** `uniques.node_kind` — the axis the primary key fences on. */
  axis: string;
  /** `uniques.constraint_name`. */
  constraintName: string;
  /** `uniques.key`. */
  key: string;
  /**
   * WHEN this claim is issued relative to the row write it gates — carried
   * through from the entry's claim site, which is the one owner of
   * the decision. The claim seam issues the two groups on either side of its
   * gated write, and {@link claimFenceRefusal} is keyed on the pre-insert group
   * alone.
   */
  placement: ClaimPlacement;
  /**
   * The class a refusal names when this claim cannot be rolled back — carried
   * through from the site, so no consumer re-derives it.
   */
  refusalReason: ConstraintFenceReason;
  /** Which typed error a foreign owner produces — carried through from the site. */
  refusal: ClaimRefusal;
}>;

/**
 * The key one site reserves for THIS row, or `undefined` when the site does not
 * apply to it.
 *
 * A uniqueness site applies when its `where` predicate holds, and its key is
 * the constraint's own composite key. A disjointness site always applies, and
 * its key is the node's ID — which is the axis `disjointWith` declares: "no two
 * live nodes of these two kinds share an id" is a reservation on the id, taken
 * at the pair.
 */
function claimKeyFor(
  refusal: ClaimRefusal,
  schema: z.ZodType,
  id: string,
  props: Record<string, unknown>,
): string | undefined {
  if (refusal.kind === "disjointness") return id;
  return uniqueConstraintKey(refusal.constraint, schema, props);
}

/**
 * The props schema a node of `kind` keys its claims through: the registered
 * kind's own, so the key owner (`uniqueConstraintKey`) reads each unique
 * field through the schema that declares it. A kind the registry does not
 * know has no claims to key, and is refused rather than keyed as given.
 */
export function nodeClaimKeySchema(
  registry: KindRegistry,
  kind: string,
): z.ZodType {
  const nodeType = registry.nodeKinds.get(kind);
  if (nodeType === undefined) throw new KindNotFoundError(kind, "node");
  return nodeType.schema;
}

/**
 * THE single owner of "what claims does THIS ROW owe, and when is each due?":
 * the kind's claim sites ({@link nodeClaimSites}, the declaration-level extent
 * for this operation) filtered to the ones that apply to this row and completed
 * with each one's key. `placement`, `refusalReason` and `refusal` are carried
 * through unchanged; this function decides none of them.
 *
 * Every path that maintains a node's reservations — create, update diff,
 * resurrect, delete, batch, import — reads its work from this one list, so no
 * path can compute a key one way and an axis another, and no path that
 * remembers one family can forget the other.
 *
 * `operation` is threaded rather than assumed because the sites function needs
 * it twice: to place each claim (a transition claims before the row it gates for
 * every scope, while a create only does so for an axis spanning kinds beyond its
 * own) and to decide the disjointness arm, which only a write bringing a node
 * into existence under a kind owes — `"create"` and `"resurrect"` alike, never
 * `"update"`.
 */
export function nodeClaimEntries(
  registry: KindRegistry,
  kind: string,
  id: string,
  props: Record<string, unknown>,
  constraints: readonly UniqueConstraint[],
  operation: NodeClaimOperation,
): readonly NodeClaimEntry[] {
  const sites = nodeClaimSites(registry, kind, constraints, operation);
  if (sites.length === 0) return [];
  const schema = nodeClaimKeySchema(registry, kind);
  return sites.flatMap((site) => {
    const key = claimKeyFor(site.refusal, schema, id, props);
    return key === undefined ?
        []
      : [
          {
            axis: site.axis,
            constraintName: site.constraintName,
            key,
            placement: site.placement,
            refusalReason: site.refusalReason,
            refusal: site.refusal,
          },
        ];
  });
}

/** Only proposed acquisitions consult scope compatibility. Existing claims can
 * still be read and released while an operator corrects a legacy schema. */
export function nodeClaimsToAcquire(
  ctx: Pick<NodeClaimContext, "graph" | "registry">,
  kind: string,
  id: string,
  props: Record<string, unknown>,
  constraints: readonly UniqueConstraint[],
  operation: NodeClaimOperation,
): readonly NodeClaimEntry[] {
  const entries = nodeClaimEntries(
    ctx.registry,
    kind,
    id,
    props,
    constraints,
    operation,
  );
  if (constraints.length === 0 || entries.length === 0) return entries;
  const conflict = graphUniquenessScopeConflicts(ctx.graph, ctx.registry).find(
    (pair) =>
      pair.kinds.includes(kind) &&
      entries.some(
        (entry) =>
          entry.refusal.kind === "uniqueness" &&
          entry.constraintName === pair.constraintName,
      ),
  );
  if (conflict !== undefined) throw uniquenessScopeConflictError(conflict);
  return entries;
}

/** An entry whose family is disjointness — the one family that needs mapping. */
type DisjointnessClaimEntry = NodeClaimEntry &
  Readonly<{ refusal: Extract<ClaimRefusal, { kind: "disjointness" }> }>;

/**
 * THE one place a backend claim refusal becomes the refusal its FAMILY
 * declares.
 *
 * Both families reserve in the `uniques` relation, and `insertUnique` /
 * `insertUniqueBatch` report every foreign owner the same way — as a
 * `UniquenessError` naming the constraint, the holder's concrete kind and the
 * two ids. That contract is deliberately unchanged (a third-party backend
 * implementing it keeps working), so the translation happens here, once, where
 * the entries that produced the claim are still in hand.
 *
 * The reserved `constraintName` alone locates the FAMILY (any entry it matches
 * is a disjointness entry, never a declared constraint's — `assertClaimAxisSafe`
 * makes the name unspellable by one), but not the PAIR: every `disjointWith`
 * pair shares that one literal, so a batch carrying disjointness entries for
 * two different pairs that happen to claim the same id (`Person "X"` disjoint
 * with `Company`, `Vehicle "X"` disjoint with `Boat`, same batch) would match
 * either indiscriminately on `(constraintName, key)` alone. The entry is
 * additionally required to have written the SAME claim axis the backend
 * reports — the row's actual primary key, and therefore unambiguous — so the
 * one located is provably the one that lost. `error.details.axis` is optional
 * (a third-party backend need not carry it to keep working); when a backend
 * omits it the match falls back to `(constraintName, key)` alone, which is
 * HEAD's behavior and no worse than today's. The payload is built from what
 * the BACKEND reported — the holder's own concrete kind — so the fence's error
 * is identical to the probe's, which is what makes a caller unable to tell
 * which layer refused.
 */
function mapClaimRefusal(
  error: UniquenessError,
  entries: readonly NodeClaimEntry[],
  verdicts: readonly NodeCreateClaimVerdict[] = [],
): never {
  const verdict = verdicts.find(
    (candidate) =>
      candidate.claim.constraintName === error.details.constraintName &&
      (candidate.refusal.kind === "uniqueness" ||
        candidate.claim.key === error.details.newId) &&
      (error.details.axis === undefined ||
        candidate.claim.axis === error.details.axis ||
        (candidate.claim.verdict.kind === "uniqueness" &&
          candidate.claim.verdict.probeAxes.includes(error.details.axis))),
  );
  const uniquenessVerdict =
    verdict !== undefined && isNodeCreateUniquenessVerdict(verdict) ?
      verdict
    : undefined;
  if (uniquenessVerdict !== undefined && error.details.fields.length === 0) {
    throw new UniquenessError(
      {
        ...error.details,
        fields: uniquenessVerdict.refusal.constraint.fields,
      },
      { cause: error },
    );
  }
  const owed = entries.find(
    (entry): entry is DisjointnessClaimEntry =>
      entry.refusal.kind === "disjointness" &&
      entry.constraintName === error.details.constraintName &&
      entry.key === error.details.newId &&
      (error.details.axis === undefined || entry.axis === error.details.axis),
  );
  if (owed === undefined) throw error;
  throw new DisjointError(
    {
      nodeId: error.details.newId,
      attemptedKind: owed.refusal.ownKind,
      conflictingKind: error.details.kind,
    },
    { cause: error },
  );
}

/** Re-raises a planned claim failure through the claim family's typed error. */
export function refuseNodeCreateClaimError(
  error: unknown,
  plan: NodeCreateClaimPlan,
): never {
  if (error instanceof UniquenessError) {
    mapClaimRefusal(error, plan.entries, plan.verdicts);
  }
  throw error;
}

/**
 * Runs a claim statement, re-raising a foreign owner as the declared refusal of
 * whichever family owed the claim.
 *
 * One wrapper around every claim write, rather than a translation at each of
 * them: a claim statement that skipped it would report a `disjointWith`
 * violation as a uniqueness violation on a constraint name no caller ever
 * declared. Both the CREATE seam's `withNodeCreateClaimsIssuedBy` and the
 * transition seam's {@link claimUniqueKeysThen} reuse it — a resurrect's plan
 * can carry a disjointness entry exactly as a create's claim list does (see
 * {@link planNodeClaimTransition}), so the transition seam needs the same
 * translation the create seam always did. For a plan whose claims are all
 * uniqueness (an in-place update's), `mapClaimRefusal` finds no
 * disjointness entry to remap and rethrows the original `UniquenessError`
 * unchanged, so this is a no-op there.
 */
async function issuingClaims(
  entries: readonly NodeClaimEntry[],
  issue: () => Promise<void>,
): Promise<void> {
  try {
    await issue();
  } catch (error) {
    if (error instanceof UniquenessError) mapClaimRefusal(error, entries);
    throw error;
  }
}

/**
 * THE refusal for "this write owes a claim it must issue BEFORE the row that
 * claim gates, and this backend cannot roll that pair back together".
 *
 * A claim row that outlives the write it was taken for is invisible to every
 * read path and blocks its key forever, with no repair path: `deleteUnique` is
 * reached only by a node whose row exists. So a write that would open that
 * window on a backend with no transactions is refused, exactly as a write whose
 * fence is the per-graph lock has been since the lock became the fence. A
 * claim that follows its row opens no such window — a leaked ENTITY row is
 * visible, deletable, and is what that backend already does today — which is
 * why the subject is the pre-insert group and not the claim set.
 *
 * Takes the ENTRIES this write is about to issue rather than the kind's sites:
 * a row whose `where` predicates all fail writes no claim and must not be
 * refused. For a batch, any member's non-empty pre-insert group makes the batch
 * constrained — the same "any member" shape the batch lock probe uses.
 *
 * Delegates the error itself to {@link constraintFenceRefusal}, so there is one
 * refusal body, one code and one advice map.
 */
function claimFenceRefusal(
  ctx: Readonly<{ graphId: string }>,
  backend: StatementBackend,
  entries: readonly NodeClaimEntry[],
): ConfigurationError | undefined {
  const gating = entries.find((entry) => entry.placement === "pre-insert");
  if (gating === undefined) return undefined;
  return constraintFenceRefusal(ctx, backend, gating.refusalReason);
}

/** An entry whose family is uniqueness — the only family a claim probe reads. */
export type UniquenessClaimEntry = NodeClaimEntry &
  Readonly<{ refusal: Extract<ClaimRefusal, { kind: "uniqueness" }> }>;

/**
 * THE narrowing to the uniqueness family, for every path that probes claim rows.
 *
 * Disjointness entries have their own probe (`checkDisjointnessConstraint`,
 * which reads the NODE rows the constraint is declared over) and deliberately
 * do not get a second one here: a claim-row read would be a second spelling of
 * that verdict, and the two would drift.
 *
 * Exported because it is also what "an ingestion branch defers node UNIQUENESS
 * and nothing else" means, operationally: the clone's registrations produce
 * claim entries and this predicate is false for every one of them, while the
 * disjointness entries the same list carries are unaffected (see
 * {@link file://../../graph-merge/working-copy.ts graphWithoutNodeUniqueness}).
 */
export function isUniquenessClaimEntry(
  entry: NodeClaimEntry,
): entry is UniquenessClaimEntry {
  return entry.refusal.kind === "uniqueness";
}

/** One set-oriented uniqueness read shared by every batch probe consumer. */
export type NodeUniquenessProbeGroup = Readonly<{
  nodeKind: string;
  constraintName: string;
  keys: readonly string[];
}>;

/**
 * THE owner of grouping node uniqueness entries into backend batch reads.
 *
 * Preparation-cache priming and post-rollback diagnosis consume the same
 * groups, including every canonical and legacy axis covered by a scoped claim.
 * Keeping the grouping here prevents one path from silently probing a narrower
 * hierarchy than the other.
 */
export function groupNodeUniquenessProbes(
  registry: KindRegistry,
  items: readonly Readonly<{
    kind: string;
    entries: readonly NodeClaimEntry[];
  }>[],
): readonly NodeUniquenessProbeGroup[] {
  type MutableProbeGroup = Readonly<{
    nodeKind: string;
    constraintName: string;
    keys: Set<string>;
  }>;
  const groups = new Map<string, MutableProbeGroup>();
  for (const item of items) {
    for (const entry of item.entries) {
      if (!isUniquenessClaimEntry(entry)) continue;
      for (const nodeKind of uniquenessProbeKinds(
        item.kind,
        entry.refusal.constraint.scope,
        registry,
      )) {
        const identity = encodeTupleKey([nodeKind, entry.constraintName]);
        const group = groups.get(identity) ?? {
          nodeKind,
          constraintName: entry.constraintName,
          keys: new Set<string>(),
        };
        group.keys.add(entry.key);
        groups.set(identity, group);
      }
    }
  }
  return [...groups.values()].map((group) => ({
    nodeKind: group.nodeKind,
    constraintName: group.constraintName,
    keys: [...group.keys],
  }));
}

/**
 * Probes ONE entry's key across every kind its scope covers, the axis first.
 *
 * THE SINGLE OWNER of "is this key available to this node?" — the conflict
 * verdict and the ownership reading are one read, so no caller can consult one
 * without the other. {@link checkUniquenessConstraints} is this probe run for
 * its refusal alone; the plan builders below additionally keep what it read.
 *
 * Ownership is the pair `(concrete_kind, node_id)`, never the id alone: ids are
 * unique only per kind, so a namesake under another kind holds a DIFFERENT
 * node's reservation and must be refused — which is exactly what a scope
 * spanning kinds exists to catch. The refusal reports the holder's concrete
 * kind rather than the axis it was found at, because the axis need not be that
 * node's kind and, after this move, usually is not.
 *
 * @returns whether THIS node already holds the key live AT THE AXIS it is about
 *   to claim, in which case a claim would be a no-op and a compensating release
 *   would strip a reservation the node is entitled to. A row this node owns at
 *   a LEGACY axis deliberately does not suppress the claim: the axis row is a
 *   genuinely new reservation whose compensation must run.
 * @throws UniquenessError when a DIFFERENT node holds the key under any kind in
 *   scope.
 */
export async function probeUniqueKey(
  ctx: UniquenessProbeContext,
  kind: string,
  id: string,
  entry: UniquenessClaimEntry,
  lookup: (
    nodeKind: string,
    entry: UniquenessClaimEntry,
  ) => UniqueRow | undefined | Promise<UniqueRow | undefined> = async (
    nodeKind,
    claimEntry,
  ) =>
    ctx.backend.checkUnique({
      graphId: ctx.graphId,
      nodeKind,
      constraintName: claimEntry.constraintName,
      key: claimEntry.key,
    }),
): Promise<boolean> {
  // `let` earns its place: the loop must visit EVERY kind in scope to reach its
  // refusal, so the ownership reading cannot be an early return.
  let heldByThisNode = false;
  for (const kindToCheck of uniquenessProbeKinds(
    kind,
    entry.refusal.constraint.scope,
    ctx.registry,
  )) {
    const existing = await lookup(kindToCheck, entry);

    if (existing === undefined) continue;
    const refusal = uniquenessClaimRefusal(kind, id, entry, existing);
    if (refusal !== undefined) throw refusal;
    if (kindToCheck === entry.axis) heldByThisNode = true;
  }
  return heldByThisNode;
}

/**
 * THE owner of the conflict verdict for one uniqueness probe result.
 *
 * The scalar probe and post-rollback batch diagnosis both call this function,
 * so owner-pair equality and the public error payload cannot drift between the
 * portable preflight and the native program's exceptional diagnostic path.
 */
function uniquenessClaimRefusal(
  kind: string,
  id: string,
  entry: UniquenessClaimEntry,
  existing: UniqueRow,
): UniquenessError | undefined {
  const proposedOwner: ClaimOwner = { concreteKind: kind, nodeId: id };
  if (
    isSameClaimOwner(
      { concreteKind: existing.concrete_kind, nodeId: existing.node_id },
      proposedOwner,
    )
  ) {
    return;
  }
  return new UniquenessError({
    constraintName: entry.constraintName,
    kind: existing.concrete_kind,
    existingId: existing.node_id,
    newId: id,
    fields: entry.refusal.constraint.fields,
  });
}

/**
 * Checks uniqueness constraints for a new or existing node.
 *
 * @throws ValidationError if any constraint is violated
 */
export async function checkUniquenessConstraints(
  ctx: UniquenessProbeContext,
  kind: string,
  id: string,
  props: Record<string, unknown>,
  constraints: readonly UniqueConstraint[],
): Promise<void> {
  // The create extent, which is the wider of the two: a probe wants every claim
  // this row could owe, and placement — the only thing the operation decides
  // for a uniqueness site — says nothing about what is read. The disjointness
  // entries the create extent also carries belong to the other probe, which
  // reads node rows rather than claim rows.
  for (const entry of nodeClaimsToAcquire(
    ctx,
    kind,
    id,
    props,
    constraints,
    "create",
  )) {
    if (isUniquenessClaimEntry(entry))
      await probeUniqueKey(ctx, kind, id, entry);
  }
}

/**
 * What the create claim seam needs from its caller.
 *
 * `lock` is compile-time evidence that the per-graph write-lock discipline was
 * satisfied BEFORE any row work (see {@link GraphWriteLock}); the seam performs
 * no locking of its own, so requiring the token here makes "claim before lock"
 * a type error at the call site instead of a lock-order inversion in review.
 *
 * `claimsVerdict` is the `claims` bundle's memoized, at-most-once verdict
 * thunk (ruling B7 refinement 2). This module's own uniqueness/disjointness
 * claims never read it — they are a different fence family, backed by the
 * `uniques` relation — but `node-write-pipeline.ts`'s hard-delete cascade
 * shares this same context and calls `purgeEdgeClaims` (the `claims` bundle's
 * edge-cardinality housekeeping) off it, so the field lives here rather than
 * on a second, parallel context only that one caller would build.
 */
export type NodeClaimContext = Readonly<{
  graph: GraphDef;
  graphId: string;
  registry: KindRegistry;
  lock: GraphWriteLock;
  /**
   * The operation the claims run in: the write frame's. A compensation that
   * finds the transaction failed marks the managed write session of that
   * operation's session (`markWriteTransactionAborted`).
   */
  operation: OperationEntry;
  claimsVerdict: ClaimsVerdictThunk;
  /** Threaded `uniqueSidecarBatch` verdict — never re-resolved here. */
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
}>;

/** One row whose claims a create-shaped write is about to issue. */
export type NodeClaimItem = Readonly<{
  kind: string;
  id: string;
  props: Record<string, unknown>;
  constraints: readonly UniqueConstraint[];
  /** What the write does to the row, when that is not creating it. */
  operation?: NodeClaimOperation;
}>;

/**
 * One claim a node is about to take, named without the row it belongs to: what
 * a frame that writes several nodes acquires ahead of their row writes. A
 * write that follows finds the claim its node's own and keeps it
 * ({@link planNodeClaimTransition}).
 */
export type NodeClaimReservation = Readonly<{
  owner: Readonly<{ kind: string; id: string }>;
  entry: NodeClaimEntry;
}>;

/** The claims the create of `item` owes, to be taken ahead of its write. */
export function nodeCreateClaimReservations(
  ctx: Pick<NodeClaimContext, "graph" | "graphId" | "registry">,
  created: NodeClaimItem,
): readonly NodeClaimReservation[] {
  return placedNodeCreateClaims(ctx, [created]).map(({ item, entry }) => ({
    owner: { kind: item.kind, id: item.id },
    entry,
  }));
}

/**
 * The ownership verdict metadata a planned claim would have produced if the
 * store had read the claim relation first.
 *
 * The authoritative insert uses the claim row's primary key instead of these
 * probe coordinates, but carrying the coordinates with the plan keeps the
 * typed refusal complete: uniqueness errors regain their declared fields, and
 * disjoint errors retain the exact partner kind that made the claim apply.
 */
type NodeCreateClaimVerdict =
  | Readonly<{
      claim: NodeInsertClaim;
      probeKinds: readonly string[];
      disjointOtherKind: undefined;
      refusal: Extract<ClaimRefusal, { kind: "uniqueness" }>;
    }>
  | Readonly<{
      claim: NodeInsertClaim;
      probeKinds: readonly string[];
      disjointOtherKind: string;
      refusal: Extract<ClaimRefusal, { kind: "disjointness" }>;
    }>;

function isNodeCreateUniquenessVerdict(
  verdict: NodeCreateClaimVerdict,
): verdict is Extract<
  NodeCreateClaimVerdict,
  { refusal: { kind: "uniqueness" } }
> {
  return verdict.refusal.kind === "uniqueness";
}

/** One row's claim, with the owner it will be written under. */
type PlacedClaim = ClaimAcquisition &
  Readonly<{
    item: Pick<NodeClaimItem, "kind" | "id">;
    entry: NodeClaimEntry;
  }>;

/** The complete, canonically ordered claim portion of one node insert plan. */
export type NodeCreateClaimPlan = Readonly<{
  entries: readonly NodeClaimEntry[];
  claims: readonly NodeInsertClaim[];
  verdicts: readonly NodeCreateClaimVerdict[];
}>;

/**
 * How one placement group.s statements are issued.
 *
 * `onIssued` reports which claims actually landed, and it is optional because
 * only the pre-insert group has a use for the answer: that group is compensated
 * when its gated write fails, while a post-insert claim belongs to a row that is
 * already written and has nothing to undo.
 */
type ClaimIssuer = (
  ctx: UniquenessContext,
  claims: readonly PlacedClaim[],
  onIssued?: (issued: readonly PlacedClaim[]) => void,
) => Promise<void>;

function claimAcquisition(
  graphId: string,
  entry: NodeClaimEntry,
): ClaimAcquisition {
  return {
    sharedAxis: entry.refusalReason !== "nodeUniquenessClaim",
    target: {
      relation: "uniques",
      graphId,
      axis: entry.axis,
      constraintName: entry.constraintName,
      key: entry.key,
    },
  };
}

function claimInsertParams(
  graphId: string,
  claim: PlacedClaim,
): InsertUniqueParams {
  return {
    graphId,
    nodeKind: claim.entry.axis,
    constraintName: claim.entry.constraintName,
    key: claim.entry.key,
    nodeId: claim.item.id,
    concreteKind: claim.item.kind,
  };
}

function placedNodeCreateClaims(
  ctx: Pick<NodeClaimContext, "graph" | "graphId" | "registry">,
  items: readonly NodeClaimItem[],
): readonly PlacedClaim[] {
  return items.flatMap((item) =>
    nodeClaimsToAcquire(
      ctx,
      item.kind,
      item.id,
      item.props,
      item.constraints,
      item.operation ?? "create",
    ).map((entry) => ({
      item,
      entry,
      ...claimAcquisition(ctx.graphId, entry),
    })),
  );
}

const NO_CREATE_CLAIMS: NodeCreateClaimPlan = Object.freeze({
  entries: Object.freeze([]),
  claims: Object.freeze([]),
  verdicts: Object.freeze([]),
});

/**
 * Resolves one create's claims once for either the atomic plan or fallback
 * seam. The returned list preserves the claim-site placement decision and the
 * same canonical target order standalone claim statements use.
 */
export function planNodeCreateClaims(
  ctx: Pick<NodeClaimContext, "graph" | "graphId" | "registry">,
  item: NodeClaimItem,
): NodeCreateClaimPlan {
  const placed = placedNodeCreateClaims(ctx, [item]);
  if (placed.length === 0) return NO_CREATE_CLAIMS;
  const ordered = placed.toSorted((left, right) =>
    compareClaimAcquisitions(left, right),
  );
  const verdicts = ordered.map((claim) => {
    const baseClaim = {
      axis: claim.entry.axis,
      constraintName: claim.entry.constraintName,
      key: claim.entry.key,
      placement: claim.entry.placement,
    };
    if (claim.entry.refusal.kind === "uniqueness") {
      const probeKinds = uniquenessProbeKinds(
        claim.item.kind,
        claim.entry.refusal.constraint.scope,
        ctx.registry,
      );
      return {
        claim: {
          ...baseClaim,
          verdict: {
            kind: "uniqueness" as const,
            probeAxes: probeKinds,
            fields: claim.entry.refusal.constraint.fields,
          },
        } satisfies NodeInsertClaim,
        probeKinds,
        disjointOtherKind: undefined,
        refusal: claim.entry.refusal,
      } satisfies NodeCreateClaimVerdict;
    }
    return {
      claim: {
        ...baseClaim,
        verdict: {
          kind: "disjointness" as const,
          conflictingKinds: [claim.entry.refusal.otherKind],
        },
      } satisfies NodeInsertClaim,
      probeKinds: [],
      disjointOtherKind: claim.entry.refusal.otherKind,
      refusal: claim.entry.refusal,
    } satisfies NodeCreateClaimVerdict;
  });
  return {
    entries: ordered.map((claim) => claim.entry),
    claims: verdicts.map((verdict) => verdict.claim),
    verdicts,
  };
}

/** One statement per claim — the shape the single-row create path ships. */
async function issueClaimsIndividually(
  ctx: UniquenessContext,
  claims: readonly PlacedClaim[],
  onIssued?: (issued: readonly PlacedClaim[]) => void,
): Promise<void> {
  for (const claim of claims) {
    await issuingClaims([claim.entry], () =>
      ctx.backend.insertUnique(claimInsertParams(ctx.graphId, claim)),
    );
    onIssued?.([claim]);
  }
}

/**
 * ONE statement for the whole group, which is also what makes it deadlock-free
 * against itself: a single multi-row statement takes its row locks in a fixed
 * order. Falls back to the per-claim shape on a backend with no batch
 * primitive.
 */
async function issueClaimsBatched(
  ctx: UniquenessContext,
  claims: readonly PlacedClaim[],
  onIssued?: (issued: readonly PlacedClaim[]) => void,
): Promise<void> {
  if (claims.length === 0) return;
  const bound = bindExtraIfReachable(
    ctx.backend,
    ctx.uniqueSidecarBatch.extras.insertUniqueBatch,
    UNIQUE_SIDECAR_BATCH.id,
  );
  if (bound === undefined) {
    await issueClaimsIndividually(ctx, claims, onIssued);
    return;
  }
  await issuingClaims(
    claims.map((claim) => claim.entry),
    async () => {
      await bound.insertUniqueBatch(
        claims.map((claim) => claimInsertParams(ctx.graphId, claim)),
      );
    },
  );
  onIssued?.(claims);
}

/**
 * Reserves the gating group, runs the row write it gates, and gives those
 * reservations back if the write does not land.
 *
 * Compensate, not swallow — the same give-back {@link withNodeClaimTransition}
 * makes, for the same reason: the reservations this write took are returned and
 * the original failure is rethrown, so the caller sees the error it would have
 * seen with no reservation attempted at all. Only rows that actually landed are
 * given back, and each is named in full (owner pair and claim axis), so nothing
 * a namesake under another kind or an older axis holds is touched.
 */
function canCompensateClaimWrite(operation: OperationEntry): boolean {
  const session = operationEntrySession(operation);
  return session === undefined || mayContinueOn(session.native);
}

async function claimGroupThenWrite<T>(
  ctx: UniquenessContext,
  operation: OperationEntry,
  issue: ClaimIssuer,
  gating: readonly PlacedClaim[],
  gatedWrite: () => Promise<T>,
): Promise<T> {
  const issued: PlacedClaim[] = [];
  try {
    await issue(ctx, gating, (landed) => {
      issued.push(...landed);
    });
    return await gatedWrite();
  } catch (error) {
    if (issued.length > 0 && canCompensateClaimWrite(operation)) {
      try {
        for (const claim of issued.toReversed()) {
          await releaseClaimedUniqueKeys(ctx, claim.item.kind, claim.item.id, [
            {
              axis: claim.entry.axis,
              constraintName: claim.entry.constraintName,
              key: claim.entry.key,
            },
          ]);
        }
      } catch (compensationError) {
        if (!isPostgresFailedTransactionError(compensationError))
          throw compensationError;
      }
    }
    throw error;
  }
}

/**
 * Issues a create's claims on the two sides of the row write they gate, and
 * compensates the PRE-INSERT ones away if that write does not land.
 *
 * The entries are partitioned by whether kinds share their axis, which is what
 * places a create's claim ({@link ClaimPlacement}), and the two groups are
 * issued around `gatedInsert`:
 *
 *  1. the `pre-insert` group — the create path's twin of
 *     {@link withNodeClaimTransition}, with the same claim → gated write →
 *     compensate sequence and the same reasoning: the claim is the only fence
 *     for that axis, and a fence issued after the write it fences is not a
 *     fence. A refusal here therefore happens with zero rows written, and a
 *     refusal from the write compensates the reservations away;
 *  2. `gatedInsert()`;
 *  3. the `post-insert` group — the position those entries ship in, unchanged,
 *     and with that position's failure behavior: a throw propagates and nothing
 *     compensates it, because the row it belongs to is already written and
 *     visible.
 *
 * Each group is sorted by {@link compareClaimAcquisitions} and the pre-insert
 * group, which is exactly the shared-axis one, is always issued first, so a
 * create acquires its claims in the order every other node write does. A row
 * owing claims in both groups therefore emits two claim statements where one
 * placement alone emits one.
 *
 * `reserved` are the claims of other nodes the same transaction writes after
 * these. They join the two groups, so that the transaction takes the claims of
 * all its nodes in that one order rather than one node's after another's
 * (`specs/LockOrder.tla`, `NodeCreateAndRestore`).
 */
async function withNodeCreateClaimsIssuedBy<T>(
  ctx: NodeClaimContext,
  items: readonly NodeClaimItem[],
  backend: StatementBackend,
  issue: ClaimIssuer,
  gatedInsert: () => Promise<T>,
  reserved: readonly NodeClaimReservation[],
): Promise<T> {
  const claims: readonly PlacedClaim[] = [
    ...placedNodeCreateClaims(ctx, items),
    ...reserved.map(({ owner, entry }) => ({
      item: owner,
      entry,
      ...claimAcquisition(ctx.graphId, entry),
    })),
  ];
  // Re-evaluate claims at dispatch, including after a command refusal. When
  // there are none, there is no fence, compensation or post-insert group.
  if (claims.length === 0) return gatedInsert();
  const claimContext = createUniquenessContext(ctx, backend);

  const refusal = claimFenceRefusal(
    ctx,
    backend,
    claims.map((claim) => claim.entry),
  );
  if (refusal !== undefined) throw refusal;

  const onAxis = (shared: boolean): readonly PlacedClaim[] =>
    claims
      .filter((claim) => claim.sharedAxis === shared)
      .toSorted((left, right) => compareClaimAcquisitions(left, right));

  const result = await claimGroupThenWrite(
    claimContext,
    ctx.operation,
    issue,
    onAxis(true),
    gatedInsert,
  );
  await issue(claimContext, onAxis(false));
  return result;
}

/**
 * The create claim seam for ONE row: one statement per claim, matching the
 * statement shape the single-row create path ships.
 */
export function withNodeCreateClaims<T>(
  ctx: NodeClaimContext,
  item: NodeClaimItem,
  backend: StatementBackend,
  gatedInsert: () => Promise<T>,
): Promise<T> {
  return withNodeCreateClaimsIssuedBy(
    ctx,
    [item],
    backend,
    issueClaimsIndividually,
    gatedInsert,
    [],
  );
}

/**
 * The create claim seam for a BATCH: one statement per placement group across
 * every row, instead of the per-row statement fan.
 */
export function withNodeCreateClaimsBatch<T>(
  ctx: NodeClaimContext,
  items: readonly NodeClaimItem[],
  backend: StatementBackend,
  gatedInsert: () => Promise<T>,
  reserved: readonly NodeClaimReservation[] = [],
): Promise<T> {
  return withNodeCreateClaimsIssuedBy(
    ctx,
    items,
    backend,
    issueClaimsBatched,
    gatedInsert,
    reserved,
  );
}

/**
 * The gate for a claim set whose row write has ALREADY been applied — a
 * re-claim after a set update, or a test seeding a reservation.
 *
 * Such a write reaches the seam with nothing left to gate, which is exactly why
 * it owes no pre-insert claim: there is no row write left for a claim to
 * precede. Naming it makes that reading explicit at the call site instead of
 * leaving an inline no-op for a reader to interpret.
 */
export function alreadyAppliedRowWrite(): Promise<undefined> {
  return Promise.resolve(undefined);
}

/**
 * Which live claims a node gives back: those it holds under
 * `constraintNames` other than the `keep` claims a write has just made its
 * own.
 *
 * It names the OWNER's claims, never a key: no release recomputes the key an
 * earlier write claimed, so a claim is given back whatever form it was keyed
 * in — a legacy raw-text date, an object whose stored key order differs from
 * the order the claiming write stated, or any form a future key derivation
 * stops producing.
 */
type OwnerClaimRelease = Readonly<{
  constraintNames: readonly string[];
  keep: readonly KeptUniqueClaim[];
}>;

/**
 * THE lifecycle release: gives back the live claims node `(kind, id)` holds,
 * as {@link OwnerClaimRelease} names them, at whatever axis each sits on.
 *
 * Every path that gives a claim back goes through here or through a hard
 * delete of the owner's claims (a node hard delete, a set update's or a
 * resolved write's purge, {@link hardDeleteClaimsByNodeIds}) — both select
 * claims by owner, so no release depends on how a key was formed. The only
 * key-addressed release left is the compensation in
 * {@link claimUniqueKeysThen}, which undoes the exact rows the same write just
 * took.
 */
async function releaseOwnerClaims(
  ctx: UniquenessContext,
  kind: string,
  id: string,
  release: OwnerClaimRelease,
): Promise<void> {
  if (release.constraintNames.length === 0) return;
  await ctx.backend.releaseUniquesByOwner({
    graphId: ctx.graphId,
    concreteKind: kind,
    nodeId: id,
    constraintNames: release.constraintNames,
    keep: release.keep,
  });
}

/**
 * Releases every claim a node being soft-deleted holds under the kind's claim
 * sites: a delete gives back everything a create wrote, both families, at
 * every axis, in whatever form an earlier write keyed it. Reads no props —
 * the sites name the constraints and the owner names the claims. A kind with
 * no claim site issues no statement.
 */
export async function releaseNodeClaims(
  ctx: UniquenessContext,
  kind: string,
  id: string,
  constraints: readonly UniqueConstraint[],
): Promise<void> {
  await releaseOwnerClaims(ctx, kind, id, {
    constraintNames: nodeClaimSites(
      ctx.registry,
      kind,
      constraints,
      "create",
    ).map((site) => site.constraintName),
    keep: [],
  });
}

/**
 * Drops EVERY claim a set of nodes holds under one concrete kind, key-blind, so
 * the rebuild that follows can re-claim from the after-images.
 *
 * Like {@link releaseNodeClaims} it selects the claims by owner, never by
 * key: the statement rewrote whole rows without reading their before-images,
 * and no release recomputes a key in any case. Unlike it, the drop is
 * permanent rather than a tombstone, and it drops BOTH families — every claim the owner pair holds —
 * which is why the rebuild must go back through {@link withNodeCreateClaimsBatch}
 * rather than a uniqueness-only reinsert.
 *
 * Requiring the member rather than probing it: the only caller
 * ({@link file://../operations/node-write-pipeline.ts applyNodeSetUpdate})
 * refuses the write up front when a constrained kind's backend lacks it, with a
 * code that names the operation. A second fallback here would be a quieter
 * answer to a question already asked.
 */
export async function hardDeleteClaimsByNodeIds(
  ctx: UniquenessContext,
  concreteKind: string,
  nodeIds: readonly string[],
  options: Readonly<{ liveOnly?: boolean }> = {},
): Promise<void> {
  await requireDefined(
    bindExtraIfReachable(
      ctx.backend,
      ctx.uniqueSidecarBatch.extras.hardDeleteUniquesByNodeIds,
      UNIQUE_SIDECAR_BATCH.id,
    )?.hardDeleteUniquesByNodeIds,
  )({
    graphId: ctx.graphId,
    concreteKind,
    nodeIds,
    ...options,
  });
}

/**
 * The sidecar transition a node write owes, decided but not yet performed.
 *
 * The two halves move at DIFFERENT times relative to the primary row write:
 * `claims` are reserved BEFORE the write (they are its conflict gate),
 * `release` is given up AFTER it (it is history the write supersedes).
 *
 * Opaque to its holder on purpose: the only thing a caller does with a plan is
 * hand it to {@link withNodeClaimTransition} together with the primary row
 * write it belongs to.
 */
export type UniquenessUpdatePlan = Readonly<{
  /**
   * The entries to reserve before the primary write: every applying key this
   * node does not already hold live ({@link probeUniqueKey}). Whole entries,
   * so the compensation names the rows this transition wrote instead of
   * re-deriving their axis, and the refusal reads the placement and class each
   * entry's site decided.
   */
  claims: readonly NodeClaimEntry[];
  /** The owner's claims to give up once the primary write lands. */
  release: OwnerClaimRelease;
}>;

/**
 * One existing node row's claim transition: the props it is about to hold
 * and what the row holds now.
 *
 * `restores` is `true` for a tombstone being revived and for a row that does
 * not exist yet: such a row owes the claims a create owes, disjointness
 * included, and every one of them is probed and claimed afresh.
 *
 * A live row (`restores: false`) owes its uniqueness claims alone, and
 * carries `storedProps`: its props as stored before the write, as read back
 * (the key owner renders a stored row and a parse output alike). A constraint
 * whose key
 * — or whether it applies at all — is the same under `storedProps` and
 * `props` ({@link uniqueConstraintKeyMoves}) keeps its claim as it stands,
 * with no statement. The comparison is between keys, not between the fields a
 * patch states: an update re-parses and rewrites the whole props object, so a
 * field the patch never names can still change value under a schema whose
 * parse does not reproduce its own output.
 *
 * What a moving constraint gave up is never recomputed from `storedProps`:
 * the release names the owner's claims, so a claim keyed in any earlier form
 * is given back.
 */
export type NodeClaimTransition = Readonly<{
  kind: string;
  id: string;
  props: Record<string, unknown>;
  constraints: readonly UniqueConstraint[];
}> &
  (
    | Readonly<{ restores: true }>
    | Readonly<{ restores: false; storedProps: Record<string, unknown> }>
  );

/**
 * THE claim transition one existing row's update owes, read off the row: a
 * tombstone being restored owes a create's claims, a live row its uniqueness
 * claims. Stated once by the caller that read the row, and handed to the
 * update itself and to a batch that judges several updates before writing any
 * of them, so the two cannot read a row differently. `props` are the props the
 * row is about to hold, which the claim keys are derived from. `storedProps`
 * are `existing.props` parsed: a live row carries them, so the transition compares the key the row holds with the key it is
 * about to hold, both rendered by the key owner (see
 * {@link NodeClaimTransition}).
 */
export function nodeClaimTransition(
  existing: NodeRow,
  storedProps: Record<string, unknown>,
  props: Record<string, unknown>,
  constraints: readonly UniqueConstraint[],
): NodeClaimTransition {
  const target = { kind: existing.kind, id: existing.id, props, constraints };
  if (existing.deleted_at !== undefined) return { ...target, restores: true };
  return { ...target, restores: false, storedProps };
}

/**
 * The constraints whose claims a transition moves: every one for a restored
 * row, and for a live row those whose key or applicability differs between
 * the props it stores and the props it is about to hold.
 */
function transitionConstraints(
  registry: KindRegistry,
  transition: NodeClaimTransition,
): readonly UniqueConstraint[] {
  if (transition.restores || transition.constraints.length === 0) {
    return transition.constraints;
  }
  const { storedProps, props } = transition;
  const schema = nodeClaimKeySchema(registry, transition.kind);
  return transition.constraints.filter((constraint) =>
    uniqueConstraintKeyMoves(constraint, schema, storedProps, props),
  );
}

/** The claim transition of an update to a row that stays live. */
export type LiveNodeClaimTransition = Extract<
  NodeClaimTransition,
  Readonly<{ restores: false }>
>;

/**
 * Whether a write leaves every claim of its row as it is. A restored row holds
 * none and owes a create's, a disjointness claim included, so it keeps them
 * only where its kind has no claim site.
 */
export function keepsEveryNodeClaim(
  registry: KindRegistry,
  transition: NodeClaimTransition,
): boolean {
  if (transition.restores) {
    const { kind, constraints } = transition;
    return (
      nodeClaimSites(registry, kind, constraints, "resurrect").length === 0
    );
  }
  return transitionConstraints(registry, transition).length === 0;
}

/**
 * The claims one node of a resolved batch moves. `whole` says that the node
 * keeps none it holds: it is restored, or every claim a live node holds moves.
 * Otherwise the rest stay as they are stored. A claim that does not move is
 * never written again, because its key may have been formed by another rule
 * than the props it is about to hold would form it by.
 */
export type NodeClaimMove = Readonly<{
  constraints: readonly UniqueConstraint[];
  whole: boolean;
}>;

/** What a transition moves, or `undefined` when it keeps every claim. */
export function nodeClaimMove(
  registry: KindRegistry,
  transition: NodeClaimTransition,
): NodeClaimMove | undefined {
  if (keepsEveryNodeClaim(registry, transition)) return undefined;
  const moving = transitionConstraints(registry, transition);
  const kept = transition.constraints.filter(
    (constraint) => !moving.includes(constraint),
  );
  const { kind, id, props } = transition;
  const keptClaims = nodeClaimEntries(
    registry,
    kind,
    id,
    props,
    kept,
    "update",
  );
  return keptClaims.length === 0 ?
      { constraints: transition.constraints, whole: true }
    : { constraints: moving, whole: false };
}

/**
 * Gives up what nodes hold under the constraints each of them moves: one
 * statement for the nodes that move the same constraints, or one per node on a
 * backend without the batch member.
 */
async function releaseMovedConstraints(
  ctx: UniquenessContext,
  kind: string,
  moved: readonly Readonly<{ id: string; move: NodeClaimMove }>[],
): Promise<void> {
  const nodeIdsByConstraints = new Map<
    string,
    Readonly<{ constraintNames: readonly string[]; nodeIds: string[] }>
  >();
  for (const { id, move } of moved) {
    const constraintNames = move.constraints.map(({ name }) => name);
    const key = encodeTupleKey(constraintNames);
    const group = nodeIdsByConstraints.get(key);
    if (group === undefined)
      nodeIdsByConstraints.set(key, { constraintNames, nodeIds: [id] });
    else group.nodeIds.push(id);
  }
  const bound = bindExtraIfReachable(
    ctx.backend,
    ctx.uniqueSidecarBatch.extras.hardDeleteUniquesByConstraints,
    UNIQUE_SIDECAR_BATCH.id,
  );
  for (const { constraintNames, nodeIds } of nodeIdsByConstraints.values()) {
    if (bound !== undefined) {
      await bound.hardDeleteUniquesByConstraints({
        graphId: ctx.graphId,
        concreteKind: kind,
        nodeIds,
        constraintNames,
      });
      continue;
    }
    for (const id of nodeIds)
      await releaseOwnerClaims(ctx, kind, id, { constraintNames, keep: [] });
  }
}

/**
 * Moves the claims of nodes of one kind whose rows a batch has written: gives
 * up what each move replaces, then takes the new claims of all of them in one
 * canonical order.
 */
export async function moveNodeClaimsBatch(
  ctx: NodeClaimContext,
  kind: string,
  moved: readonly Readonly<{
    id: string;
    props: Record<string, unknown>;
    move: NodeClaimMove;
  }>[],
  backend: StatementBackend,
): Promise<void> {
  if (moved.length === 0) return;
  const claimContext = createUniquenessContext(ctx, backend);
  const wholeIds = moved.flatMap(({ id, move }) => (move.whole ? [id] : []));
  if (wholeIds.length > 0) {
    await hardDeleteClaimsByNodeIds(claimContext, kind, wholeIds, {
      liveOnly: true,
    });
  }
  await releaseMovedConstraints(
    claimContext,
    kind,
    moved.filter(({ move }) => !move.whole),
  );
  await withNodeCreateClaimsBatch(
    ctx,
    moved.map(({ id, props, move }) => ({
      kind,
      id,
      props,
      constraints: move.constraints,
      operation: move.whole ? "create" : "update",
    })),
    backend,
    alreadyAppliedRowWrite,
  );
}

/**
 * Decides one row's claim transition, writing nothing.
 *
 * Every applying key is probed BEFORE anything is written: a key another node
 * holds is refused here with zero writes, and a key this node already holds
 * live is kept rather than claimed again (so an update that moves no key
 * issues no reservation, and a backend that cannot roll a claim back with its
 * row is not refused for it). The release then gives up every other claim the
 * owner holds under the constraints the transition moves — the key it moved
 * off, the claim of a constraint that stopped applying, and a claim an earlier
 * writer keyed in another form alike. A constraint whose key the write leaves
 * alone ({@link transitionConstraints}) is neither probed nor released, so an
 * update that moves no key issues no statement here.
 *
 * A restoring row additionally claims its disjointness entries fresh: its own
 * reservation was released when it was tombstoned, and nothing else could
 * have taken it under this node's OWN id/kind pair.
 *
 * @throws UniquenessError if an applying key is held by another node
 * @throws DisjointError if a disjoint partner holds this id (translated by
 *   {@link claimUniqueKeysThen} when the claim is issued)
 */
export async function planNodeClaimTransition(
  ctx: UniquenessProbeContext,
  transition: NodeClaimTransition,
): Promise<UniquenessUpdatePlan> {
  const { kind, id, props } = transition;
  const constraints = transitionConstraints(ctx.registry, transition);
  const claims: NodeClaimEntry[] = [];
  const keep: KeptUniqueClaim[] = [];
  for (const entry of nodeClaimsToAcquire(
    ctx,
    kind,
    id,
    props,
    constraints,
    transition.restores ? "resurrect" : "update",
  )) {
    if (!isUniquenessClaimEntry(entry)) {
      claims.push(entry);
      continue;
    }
    keep.push({ constraintName: entry.constraintName, key: entry.key });
    if (!(await probeUniqueKey(ctx, kind, id, entry))) claims.push(entry);
  }
  return {
    claims,
    release: {
      constraintNames: constraints.map((constraint) => constraint.name),
      keep,
    },
  };
}

/**
 * The READ half of a SET of row updates' claim transitions: every uniqueness
 * refusal any of them can reach, with nothing written — so a frame that
 * updates several rows refuses before its first statement.
 *
 * The set is judged in order, as the state it produces rather than one row at
 * a time against the stored claims alone: a later row's probe does not see a
 * claim an earlier row of the set gives up, and does see a key an earlier row
 * takes. Each row's verdict is {@link planNodeClaimTransition}'s own, reached
 * through a probe that reads the stored claims with the earlier rows'
 * decided transitions laid over them. A release is laid over by OWNER, as
 * {@link releaseOwnerClaims} performs it: a claim the owner gives up reads as
 * free whatever key it holds.
 *
 * Returns, for each transition, the claims it can take before the first row of
 * the set is written. A claim that an earlier row gives up, or takes first, is
 * not among them: its claim row is held through that earlier row.
 *
 * @throws UniquenessError when a row would hold a key that a node outside the
 *   set, or an earlier row of it, holds
 */
export async function assertNodeClaimTransitionsAvailable(
  ctx: UniquenessProbeContext,
  transitions: readonly NodeClaimTransition[],
): Promise<readonly (readonly NodeClaimReservation[])[]> {
  const reservations: (readonly NodeClaimReservation[])[] = [];
  const takenOrGivenUp = new Set<string>();
  // Per (constraint, owner) given up by an earlier row: the keys it keeps.
  const released = new Map<string, ReadonlySet<string>>();
  const claimed = new Map<string, UniqueRow>();
  // The pending claims indexed by (constraint, owner), so a release visits only
  // the claims its own owner took under its own constraint rather than every
  // claim the set has taken so far.
  const claimedByOwner = new Map<string, Set<string>>();
  const ownerKey = (row: UniqueRow): string =>
    encodeTupleKey([row.constraint_name, row.concrete_kind, row.node_id]);
  const releasedByOwner = (row: UniqueRow): boolean => {
    const kept = released.get(ownerKey(row));
    return kept !== undefined && !kept.has(row.key);
  };
  const pendingContext: UniquenessProbeContext = {
    ...ctx,
    backend: {
      checkUnique: async (params) => {
        const pending = claimed.get(
          encodeTupleKey([params.nodeKind, params.constraintName, params.key]),
        );
        if (pending !== undefined) return pending;
        const stored = await ctx.backend.checkUnique(params);
        if (stored === undefined) return;
        if (!releasedByOwner(stored)) return stored;
        takenOrGivenUp.add(
          encodeTupleKey([params.nodeKind, params.constraintName, params.key]),
        );
        return;
      },
    },
  };

  for (const transition of transitions) {
    const { kind, id } = transition;
    const plan = await planNodeClaimTransition(pendingContext, transition);
    // A disjointness claim's key is this row's own id at its pair's axis:
    // registered like any other, it can only ever answer this row.
    const reserved: NodeClaimReservation[] = [];
    for (const claim of plan.claims) {
      const row: UniqueRow = {
        graph_id: ctx.graphId,
        node_kind: claim.axis,
        constraint_name: claim.constraintName,
        key: claim.key,
        node_id: id,
        concrete_kind: kind,
        deleted_at: undefined,
      };
      const target = encodeTupleKey([
        claim.axis,
        claim.constraintName,
        claim.key,
      ]);
      if (!takenOrGivenUp.has(target)) {
        takenOrGivenUp.add(target);
        reserved.push({ owner: { kind, id }, entry: claim });
      }
      claimed.set(target, row);
      const owned = claimedByOwner.get(ownerKey(row));
      if (owned === undefined)
        claimedByOwner.set(ownerKey(row), new Set([target]));
      else owned.add(target);
    }
    reservations.push(reserved);
    const keptByConstraint = new Map<string, Set<string>>();
    for (const entry of plan.release.keep) {
      const keys = keptByConstraint.get(entry.constraintName);
      if (keys === undefined) {
        keptByConstraint.set(entry.constraintName, new Set([entry.key]));
      } else keys.add(entry.key);
    }
    for (const constraintName of plan.release.constraintNames) {
      const kept = keptByConstraint.get(constraintName) ?? new Set<string>();
      const owner = encodeTupleKey([constraintName, kind, id]);
      released.set(owner, kept);
      // A key an EARLIER row of the set claimed for this owner and this row
      // gives up is given up too. Only this owner's claims under this
      // constraint can be, and a target a later claim re-took for another
      // owner is that owner's, not this one's.
      const owned = claimedByOwner.get(owner);
      if (owned === undefined) continue;
      for (const target of owned) {
        const row = claimed.get(target);
        if (row === undefined || ownerKey(row) !== owner) {
          owned.delete(target);
        } else if (releasedByOwner(row)) {
          claimed.delete(target);
          owned.delete(target);
        }
      }
    }
  }
  return reservations;
}

/** One node's claims under one constraint. */
function ownedConstraintKey(
  owner: Readonly<{ kind: string; id: string }>,
  constraintName: string,
): string {
  return encodeTupleKey([owner.kind, owner.id, constraintName]);
}

/**
 * Of the claims `reserved` ahead of a set's writes, those the nodes do not hold
 * once `written`, the transitions as they were made, in order, are done.
 *
 * What a node holds under a constraint is what the last write that moved the
 * constraint claimed. It is not derived from the node's final props: a write
 * that leaves the constraint alone may have read the value back in another form
 * (a `Date` as text), which renders another key. Under a constraint no write
 * moved, a node holds what it held before the set, and that was never reserved
 * ({@link assertNodeClaimTransitionsAvailable} returns only claims to take). A
 * disjointness claim is keyed by the node, which the set leaves live, and stays.
 */
export function reservationsNotOwed(
  registry: KindRegistry,
  written: readonly NodeClaimTransition[],
  reserved: readonly NodeClaimReservation[],
): readonly NodeClaimReservation[] {
  const owed = new Map<string, ReadonlySet<string>>();
  for (const transition of written) {
    const { kind, id, props } = transition;
    for (const constraint of transitionConstraints(registry, transition)) {
      const claims = nodeClaimEntries(
        registry,
        kind,
        id,
        props,
        [constraint],
        "update",
      );
      owed.set(
        ownedConstraintKey(transition, constraint.name),
        new Set(claims.map((claim) => claimIdentity(claim))),
      );
    }
  }
  return reserved.filter(
    ({ owner, entry }) =>
      isUniquenessClaimEntry(entry) &&
      owed
        .get(ownedConstraintKey(owner, entry.constraintName))
        ?.has(claimIdentity(entry)) !== true,
  );
}

/** A reservation a write took, with the axis it was written at. */
type ClaimedKey = Readonly<{
  axis: string;
  constraintName: string;
  key: string;
}>;

/**
 * COMPENSATING release: undoes exactly the rows a failed write just claimed —
 * the owner's reservation AT the axis it claimed on, and nothing else.
 *
 * Deliberately narrower than {@link releaseOwnerClaims}: a rollback must
 * touch neither a reservation that predates this write nor one another node
 * holds. Conflating the two would make a refused write strip claims it never
 * took. It is keyed because it undoes rows this same write keyed a moment ago,
 * never a claim an earlier write took.
 */
async function releaseClaimedUniqueKeys(
  ctx: UniquenessContext,
  kind: string,
  id: string,
  keys: readonly ClaimedKey[],
): Promise<void> {
  for (const entry of keys) {
    await ctx.backend.deleteUnique({
      graphId: ctx.graphId,
      nodeKind: entry.axis,
      constraintName: entry.constraintName,
      key: entry.key,
      concreteKind: kind,
      nodeId: id,
    });
  }
}

/** Gives back reservations, each named in full and only if its node holds it. */
export async function releaseReservedNodeClaims(
  ctx: UniquenessContext,
  reserved: readonly NodeClaimReservation[],
): Promise<void> {
  for (const { owner, entry } of reserved)
    await releaseClaimedUniqueKeys(ctx, owner.kind, owner.id, [entry]);
}

/**
 * Reserves the plan's new keys, runs the primary row write they gate, and undoes
 * the reservations if that write does not land.
 *
 * Each claim statement runs through {@link issuingClaims} — a resurrect's plan
 * can carry a disjointness entry ({@link planNodeClaimTransition}), and a foreign
 * owner of THAT reservation must surface as `DisjointError`, not the raw
 * `UniquenessError` `insertUnique` reports for every family alike.
 */
/**
 * The claims the node's row holds as it stands now, read after its write
 * missed: every claim a live row with its props owes, keyed by the one key
 * owner; none for a row that is gone or tombstoned.
 */
export type ClaimsTheRowHolds = () => Promise<readonly NodeClaimEntry[]>;

function claimIdentity(
  claim: Readonly<{ axis: string; constraintName: string; key: string }>,
): string {
  return encodeTupleKey([claim.axis, claim.constraintName, claim.key]);
}

/**
 * The reservations a transition whose row write missed gives back: those it
 * claimed that the row, as it stands now, does not hold.
 *
 * A key the probe found free can be taken for THIS node by a peer that commits
 * a write of the same row before the claim statement runs (PostgreSQL READ
 * COMMITTED: two updates moving the node to the same key). The claim then
 * reports this node as the owner, and the write that follows misses on the
 * row version because the peer moved the row. Giving that key back would
 * release the claim the peer's committed row holds, leaving the row with a
 * unique value no claim reserves. Without `heldByRow` every claimed key is
 * given back, which is exact when no such peer can exist.
 */
async function claimsToGiveBack(
  claimed: readonly ClaimedKey[],
  heldByRow: ClaimsTheRowHolds | undefined,
): Promise<readonly ClaimedKey[]> {
  if (heldByRow === undefined || claimed.length === 0) return claimed;
  const heldEntries = await heldByRow();
  const held = new Set(heldEntries.map((entry) => claimIdentity(entry)));
  return claimed.filter((claim) => !held.has(claimIdentity(claim)));
}

async function claimUniqueKeysThen<T>(
  ctx: UniquenessContext,
  operation: OperationEntry,
  kind: string,
  id: string,
  plan: UniquenessUpdatePlan,
  gatedWrite: () => Promise<T>,
  heldByRow: ClaimsTheRowHolds | undefined,
): Promise<T> {
  const claimed: ClaimedKey[] = [];
  // The plan probed its keys in declaration order, which decides the refusal a
  // caller sees. They are acquired in the one order every node write takes.
  const claims = plan.claims.toSorted((left, right) =>
    compareClaimAcquisitions(
      claimAcquisition(ctx.graphId, left),
      claimAcquisition(ctx.graphId, right),
    ),
  );
  try {
    for (const claim of claims) {
      await issuingClaims([claim], () =>
        ctx.backend.insertUnique({
          graphId: ctx.graphId,
          nodeKind: claim.axis,
          constraintName: claim.constraintName,
          key: claim.key,
          nodeId: id,
          concreteKind: kind,
        }),
      );
      claimed.push({
        axis: claim.axis,
        constraintName: claim.constraintName,
        key: claim.key,
      });
    }
    return await gatedWrite();
  } catch (error) {
    // Compensate, not swallow: the reservations this transition took are given
    // back and the original failure is rethrown, so the caller sees the SAME
    // error it would have seen with no reservation attempted at all.
    //
    // The give-back names the exact rows this transition wrote — owner pair and
    // claim axis both — so it can strip neither a reservation at another axis
    // that predates this write nor one a namesake under a different kind holds.
    //
    // The give-back is exact because of what a claim can be. `probeUniqueKey`
    // refuses a key another node holds and reports one THIS node already holds
    // (which the plan then does not claim), so every claimed key was free or
    // tombstoned beforehand and releasing it restores precisely that. And no
    // peer can have taken it in between: this transaction holds the row.
    //
    // One detail is restored in kind rather than exactly: a claim that took over
    // a TOMBSTONED reservation rewrites its recorded owner, and the give-back
    // re-tombstones it under THIS node's id instead of the previous holder's.
    // The key reads as free either way — `checkUnique` skips tombstoned rows —
    // and the one reader that looks at them, `getOrCreateByConstraint`'s
    // resurrect-by-key lookup, writes the props it was called with onto whatever
    // row it revives, so the reservation and the row holding the value stay
    // consistent. Which tombstone that lookup revives can differ. If the
    // compensation itself fails the row is genuinely half-written, and the
    // error that then surfaces is a raw backend failure no per-row consumer
    // catches — the enclosing transaction aborts, which is the only honest
    // outcome left.
    if (claimed.length > 0 && canCompensateClaimWrite(operation)) {
      try {
        await releaseClaimedUniqueKeys(
          ctx,
          kind,
          id,
          await claimsToGiveBack(claimed, heldByRow),
        );
      } catch (compensationError) {
        if (!isPostgresFailedTransactionError(compensationError))
          throw compensationError;
      }
    }
    throw error;
  }
}

/**
 * Runs one node's primary row write with its claim transition wrapped around
 * it, so the pair commits or fails AS ONE UNIT.
 *
 * ## Why the sequence is claim, gate, release
 *
 * A node update is two independently fallible writes — the row itself and its
 * claim rows — with no rollback between them: nothing here is
 * savepoint-protected (see `operations/write-transaction.ts`), and the backends
 * this supports do not all have savepoints to reach for. Sequencing is the only
 * atomicity available, and only ONE sequence makes both failures leave zero net
 * effect:
 *
 *  - **Claim first.** `insertUnique` is an upsert that reports the key's final
 *    owner, so claiming IS the conflict gate — and once this transaction holds
 *    the row, no concurrent writer can take the key from under it. Probing and
 *    then claiming later leaves a window (wide open under PostgreSQL READ
 *    COMMITTED, where a peer commits between the two) in which the claim fails
 *    AFTER the row was already updated.
 *  - **Then the row write.** It can legitimately match nothing —
 *    `expectedValidFrom`, `deleted_at` — and callers that catch that per row and
 *    commit the rest (interchange import) must not be left with reservations for
 *    a row that never changed. A refusal here compensates the claims away.
 *  - **Release last.** Giving up the old key before the row write would free a
 *    value for a write that may never land; giving it up after is safe because
 *    nothing can fail on it.
 *
 * The predecessor of this helper ordered the whole sidecar transition after the
 * row write, which closed the second failure and left the first: a caught
 * `UniquenessError` then reported `updated: 0` for a row whose props HAD
 * changed, whose old reservation was gone, and whose new one belonged to someone
 * else.
 *
 * Because that sequence is claim-first for EVERY scope, every claim this seam
 * issues is `pre-insert`, and a backend that cannot roll the pair back together
 * is refused before the first of them — see {@link claimFenceRefusal}. The
 * subject is the plan's claims rather than the kind's constraints: an update
 * that does not move a key issues no reservation and must not be refused.
 *
 * `operation` is the write frame's: a compensation that finds the
 * transaction failed marks that operation's managed write session.
 */
export async function withNodeClaimTransition<T>(
  ctx: UniquenessContext,
  operation: OperationEntry,
  kind: string,
  id: string,
  plan: UniquenessUpdatePlan,
  gatedWrite: () => Promise<T>,
  heldByRow?: ClaimsTheRowHolds,
): Promise<T> {
  const refusal = claimFenceRefusal(ctx, ctx.backend, plan.claims);
  if (refusal !== undefined) throw refusal;

  const result = await claimUniqueKeysThen(
    ctx,
    operation,
    kind,
    id,
    plan,
    gatedWrite,
    heldByRow,
  );
  await releaseOwnerClaims(ctx, kind, id, plan.release);
  return result;
}
