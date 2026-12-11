/**
 * The composition cascade's read side: the parts closure of one whole,
 * planned under the per-graph write lock so a concurrent attach cannot slip
 * a part past it (see {@link planCompositionCascade}).
 *
 * This module owns exactly one decision, `compositionEdgeCounts`, and one
 * traversal, `planCompositionCascade`. Everything that deletes a composition
 * whole — the node-delete pipeline's runtime cascade and merge's plan-time
 * and apply-time orphan checks — reads the closure through this module, never
 * by re-walking composition edges itself.
 */
import {
  dispatch,
  hasStatement,
  type KeyedSource,
  type StatementSource,
} from "../../backend/statements";
import {
  type EdgeRow,
  isLiveNodeRowPresent,
  type NodeRow,
} from "../../backend/types";
import { CompilerInvariantError, CompositionCycleError } from "../../errors";
import {
  type CompositionPair,
  type CompositionPartSide,
  compositionPopulationMembership,
  orientCompositionEndpoints,
} from "../../registry/composition-relation";
import { type KindRegistry } from "../../registry/kind-registry";
import { compareStringTuples } from "../../utils/compare";
import { settleAll } from "../../utils/settle-all";
import { nodeRefKey } from "../../utils/tuple-key";
import { membershipCountsRow } from "../claims/edge-claims";
import {
  fenceLockOnlyDecision,
  type GraphWriteLock,
} from "../recorded-capture/clock";
import { type CompositionCascadedPart } from "../types";

/**
 * One node the walk discovered, with the composition edge that binds it.
 * {@link liveDiscoveredMembers} keeps it in `CompositionCascadePlan.members`
 * only while its node row is live.
 *
 * The plan carries no node row: the liveness read proves the member was there
 * when the plan was made, and each member's own delete reads its pre-image
 * again at the moment it writes. A writer that takes no per-graph lock (an
 * ordinary property update) can commit between the two, and a delete written
 * against the planned row would release the uniqueness entries of props the
 * node no longer has.
 *
 * Not exported beyond this module: every consumer reaches a member only
 * through `CompositionCascadePlan.members`, structurally.
 */
type DiscoveredCascadeMember = Readonly<{
  kind: string;
  id: string;
  /** The composition edge id binding this member to its whole in this cascade. */
  viaEdgeId: string;
  /** The composition edge KIND realizing this member's membership (`row.kind`). */
  viaEdgeKind: string;
  /**
   * This member's OWN immediate whole — the node it is directly a part of,
   * which for a depth >= 2 member is an intermediate part, not the cascade's
   * root. Consumers that need "which composition pair realizes this
   * membership" read `viaEdgeKind`/`whole` off the member rather than
   * re-deriving it via `registry.compositionPairsBetween(member.kind, root.kind)`
   * — that re-derivation is wrong past depth 1 (the root is not necessarily
   * the immediate whole) and is exactly the kind of second spelling this
   * module exists to avoid.
   */
  whole: CascadeNode;
}>;

export type CompositionCascadePlan = Readonly<{
  /**
   * LIVE parts in the cascade's delete order: LEAF-FIRST, then a
   * deterministic order by kind, then id, within one level of the closure
   * ({@link cascadeDeletionOrder}). Empty when the whole declares no parts.
   * A member whose node row is already dead (see {@link liveDiscoveredMembers})
   * is excluded — it is not something for a caller to retire/purge, nor a
   * composition orphan for merge to report.
   */
  members: readonly DiscoveredCascadeMember[];
  /** Every composition edge id the cascade consumes, including the roots'. */
  consumedEdgeIds: ReadonlySet<string>;
}>;

const EMPTY_COMPOSITION_CASCADE_PLAN: CompositionCascadePlan = {
  members: [],
  consumedEdgeIds: new Set(),
};

/**
 * The plan's members as {@link CompositionCascadedPart}s — each part with its
 * own immediate whole and the edge kind that bound it — in the cascade's own
 * delete order: leaf-first, then deterministically by kind, then id, within
 * each level ({@link cascadeDeletionOrder}). What a whole's delete reports to
 * its operation hook and to the transaction receipt (`cascadedParts`), and
 * what `planDelete` previews.
 *
 * A projection of the plan the cascade ALREADY computes, not a second walk.
 * A writing delete reports the members its cascade actually deleted
 * (`applyCompositionCascade`, `node-operations.ts`), so a consumer
 * invalidating a cache from `cascadedParts` can never be told about a part
 * the cascade did not delete (or miss one it did).
 */
export function cascadedPartReferences(
  plan: CompositionCascadePlan,
): readonly CompositionCascadedPart[] {
  return plan.members.map((member) => ({
    kind: member.kind,
    id: member.id,
    whole: { kind: member.whole.kind, id: member.whole.id },
    viaEdgeKind: member.viaEdgeKind,
  }));
}

/**
 * Whether one composition edge row still counts as a live membership under
 * its pair's declared whole-side population.
 *
 * {@link membershipCountsRow} under {@link compositionPopulationMembership}'s rule,
 * applied to a row already known non-deleted (every reader of this predicate
 * excludes deleted rows before calling it).
 *
 * `population: "one"` (`holderLiveness: "live"`) counts unconditionally: the
 * part/whole binding persists for the row's entire life, ended or not.
 * `population: "oneActive"` (`holderLiveness: "liveAndActive"`) counts only
 * an open-ended row (`valid_to === undefined`) — an ended row survives as
 * history for a reparented part and must not re-attach it to a whole that no
 * longer holds it.
 */
export function compositionEdgeCounts(
  pair: Pick<CompositionPair, "partSide" | "population">,
  row: Pick<EdgeRow, "valid_to">,
): boolean {
  return membershipCountsRow(compositionPopulationMembership(pair.population), {
    validTo: row.valid_to,
  });
}

type CascadeNode = Readonly<{ kind: string; id: string }>;

/** Which endpoint of `edgeKind` carries the WHOLE — the mirror of `compositionPartSide`. */
export function wholeSide(partSide: CompositionPartSide): "from" | "to" {
  return partSide === "from" ? "to" : "from";
}

/** A composition row's two endpoints, named by the role each one plays. */
type CompositionRowEndpoints = Readonly<{
  part: Readonly<{ kind: string; id: string }>;
  whole: Readonly<{ kind: string; id: string }>;
}>;

/**
 * THE owner of "which endpoint of this composition row is the part and which
 * is the whole", for one row and the orientation its edge kind declares.
 * Every consumer — the cascade's walk, the existence-preservation refusal,
 * the live-attachment reader — reads both roles from here rather than
 * re-spelling the orientation fold, so a change in how a row's part endpoint
 * is chosen has one place to land.
 */
export function compositionRowEndpoints(
  partSide: CompositionPartSide,
  row: Pick<EdgeRow, "from_kind" | "from_id" | "to_kind" | "to_id">,
): CompositionRowEndpoints {
  return orientCompositionEndpoints(
    partSide,
    { kind: row.from_kind, id: row.from_id },
    { kind: row.to_kind, id: row.to_id },
  );
}

/**
 * The declared composition pair a live row realizes, or a
 * should-be-impossible invariant refusal.
 *
 * The lookup is by `row.kind`, not "the first declared pair between these two
 * kinds": two realizing edges may hold the same (part, whole) pair, and the
 * pair a row is judged under must be the one the row itself realizes. The
 * refusal is unreachable from any registry-built graph — every endpoint pair
 * a composition edge kind admits must itself be a declared pair
 * (`ONTOLOGY_COMPOSITION_VIA_MIXED`) — which is what makes it an invariant
 * rather than a user-facing error. One owner so both the cascade's walk and
 * the attachment move raise the identical message and payload.
 */
export function requireCompositionPairVia(
  registry: KindRegistry,
  partKind: string,
  wholeKind: string,
  edgeKind: string,
): CompositionPair {
  const pair = registry.compositionPairVia(partKind, wholeKind, edgeKind);
  if (pair !== undefined) return pair;
  throw new CompilerInvariantError(
    `A composition read resolved composition edge "${edgeKind}" between "${partKind}" and "${wholeKind}", but the registry declares no composition pair between them realized by that edge kind.`,
    { edgeKind, partKind, wholeKind },
  );
}

/**
 * Whether `node` is the WHOLE endpoint of composition row `row`, by the
 * orientation `row.kind` declares. THE whole-side predicate of the cascade's
 * walk: a row passes it before anything else is asked of it — in particular
 * before its endpoint pair is looked up ({@link countedCompositionRow}), so a
 * stored row with `node` on its part side is never judged as a membership of
 * `node`'s, however stale its pair.
 */
function isWholeEndpointOf(
  registry: KindRegistry,
  row: EdgeRow,
  node: CascadeNode,
): boolean {
  const { whole } = compositionRowEndpoints(
    requirePartSide(registry, row.kind),
    row,
  );
  return whole.kind === node.kind && whole.id === node.id;
}

/** {@link readWholeSideEdges}'s result: the rows, and whether the set-read port answered. */
type WholeSideEdgesResult = Readonly<{
  rows: readonly EdgeRow[];
  /**
   * Whether `findEdgesByHeterogeneousEndpointSet` answered this round at
   * all — with rows, or with a caller-trusted empty result. `false` only
   * when the port is unavailable, or when this round paid the one-time
   * fallback confirmation itself. The caller uses this to stop asking for
   * that confirmation once the port has proven itself for this cascade.
   */
  setReadAnswered: boolean;
}>;

/**
 * Reads one round's whole-side composition edges: every live composition
 * edge (of the given kinds) whose WHOLE endpoint is a member of `frontier`.
 *
 * Prefers `findEdgesByHeterogeneousEndpointSet` — the same set read
 * `findConnectedEdgesForNodeBatch` (`node-operations.ts`) uses — split into
 * (at most) two calls, one per orientation, since one call's `side` applies
 * uniformly to every edge kind it names, and always combined into ONE
 * result before any trust decision: an empty result is judged on the
 * COMBINED rows across both orientations, never per-orientation, so a
 * nonempty `from`-side never short-circuits trust of an empty `to`-side (or
 * vice versa) — the same disposition applies uniformly to both.
 *
 * Falls back to the kind-blind `findEdgesConnectedTo`, filtered to this
 * round's edge kinds and their whole-side orientation, only when the set
 * read is unavailable, or when `trustEmptyResult` is `false` AND the set
 * read came back with no rows at all: no licensed rows is insufficient
 * evidence that none exist (the same disposition `findConnectedEdgesForNodeBatch`
 * states) until the caller has confirmed it once for this cascade.
 * `trustEmptyResult: true` (every round after the first has confirmed the
 * port) skips that confirmation — an unbounded closure would otherwise pay
 * one extra per-frontier-node read at EVERY childless round, not just the
 * first, for evidence the first round already established.
 * `findEdgesByHeterogeneousEndpointSet` itself applies no temporal filter
 * beyond `excludeDeleted` (see `buildTemporalConditions`), so it always
 * returns an ended-but-undeleted row exactly as `findEdgesConnectedTo`
 * does — the population decision is `compositionEdgeCounts`' alone, applied
 * to whichever read answered. See `tests/composition-cascade.test.ts`'s
 * direct assertion on the set read.
 */
async function readWholeSideEdges(
  ctx: Readonly<{ graphId: string; registry: KindRegistry }>,
  frontier: readonly CascadeNode[],
  edgeKinds: readonly string[],
  backend: CompositionEdgeReadSource,
  trustEmptyResult: boolean,
): Promise<WholeSideEdgesResult> {
  const combined = await readCompositionEdgesAtRole(
    ctx,
    backend,
    "whole",
    frontier,
    edgeKinds,
  );
  if (combined !== undefined && (combined.length > 0 || trustEmptyResult)) {
    return { rows: combined, setReadAnswered: true };
  }

  const edgeKindSet = new Set(edgeKinds);
  const rowsPerNode = await settleAll(
    frontier.map(
      (node) => () =>
        dispatch(backend, "findEdgesConnectedTo", {
          graphId: ctx.graphId,
          nodeKind: node.kind,
          nodeId: node.id,
        }),
    ),
  );
  const seenIds = new Set<string>();
  const filtered: EdgeRow[] = [];
  for (const [index, node] of frontier.entries()) {
    for (const row of rowsPerNode[index] ?? []) {
      if (row.deleted_at !== undefined) continue;
      if (!edgeKindSet.has(row.kind)) continue;
      if (!isWholeEndpointOf(ctx.registry, row, node)) continue;
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      filtered.push(row);
    }
  }
  // The set-read port (if any) is now confirmed for this cascade: this
  // round paid the fallback and it agreed with the port's empty verdict
  // (or there was no port to confirm), so future rounds may trust it.
  return {
    rows: filtered,
    setReadAnswered: hasStatement(
      backend,
      "findEdgesByHeterogeneousEndpointSet",
    ),
  };
}

/**
 * Every undeleted row of `edgeKinds` whose `role` endpoint is one of
 * `endpoints`, read with `findEdgesByHeterogeneousEndpointSet` — one statement
 * per orientation (an orientation no edge kind takes issues none), since one
 * call's `side` applies uniformly to every edge kind it names — and combined
 * from-side first. `undefined` when the backend omits that optional port,
 * which leaves the caller on its own fallback.
 *
 * The port applies no temporal filter beyond `excludeDeleted`, exactly like
 * the `findEdgesConnectedTo` read it stands in for, so the population
 * decision stays the caller's.
 */

/** The key the batched endpoint-set edge read sends. */
type EndpointSetEdgeReadKey = "findEdgesByHeterogeneousEndpointSet";

/** The key the per-node connected-edge read sends. */
export type ConnectedEdgeReadKey = "findEdgesConnectedTo";

/** A source the batched endpoint-set edge read goes through. */
export type EndpointSetEdgeReadSource = KeyedSource<EndpointSetEdgeReadKey>;

/**
 * A source the composition edge reads go through: the batched endpoint-set
 * read, and the per-node connected-edge read it falls back to.
 */
export type CompositionEdgeReadSource = KeyedSource<
  EndpointSetEdgeReadKey | ConnectedEdgeReadKey
>;

export async function readCompositionEdgesAtRole(
  ctx: Readonly<{ graphId: string; registry: KindRegistry }>,
  backend: EndpointSetEdgeReadSource,
  role: "part" | "whole",
  endpoints: readonly CascadeNode[],
  edgeKinds: readonly string[],
): Promise<readonly EdgeRow[] | undefined> {
  if (!hasStatement(backend, "findEdgesByHeterogeneousEndpointSet")) {
    return undefined;
  }
  const fromSideEdgeKinds: string[] = [];
  const toSideEdgeKinds: string[] = [];
  for (const edgeKind of edgeKinds) {
    const partSide = requirePartSide(ctx.registry, edgeKind);
    const side = role === "part" ? partSide : wholeSide(partSide);
    (side === "from" ? fromSideEdgeKinds : toSideEdgeKinds).push(edgeKind);
  }
  const endpointReferences = endpoints.map((node) => ({
    kind: node.kind,
    id: node.id,
  }));
  const readSide = (
    side: "from" | "to",
    sideEdgeKinds: readonly string[],
  ): Promise<readonly EdgeRow[]> =>
    sideEdgeKinds.length === 0 ?
      Promise.resolve([])
    : dispatch(backend, "findEdgesByHeterogeneousEndpointSet", {
        graphId: ctx.graphId,
        side,
        endpoints: endpointReferences,
        edgeKinds: sideEdgeKinds,
        excludeDeleted: true,
      });
  const [fromSideRows, toSideRows] = await settleAll([
    () => readSide("from", fromSideEdgeKinds),
    () => readSide("to", toSideEdgeKinds),
  ]);
  return [...fromSideRows, ...toSideRows];
}

function requirePartSide(
  registry: KindRegistry,
  edgeKind: string,
): CompositionPartSide {
  const partSide = registry.compositionPartSide(edgeKind);
  if (partSide === undefined) {
    throw new CompilerInvariantError(
      `planCompositionCascade read edge kind "${edgeKind}" as a composition edge, but the registry no longer classifies it as one.`,
      { edgeKind },
    );
  }
  return partSide;
}

/**
 * How a cascade reads its discovered members' node rows: one row (or
 * `undefined`) per member, index-aligned with `members`. A delete that goes on
 * to write supplies a reader that takes each member's delete lock as it reads
 * (`node-operations.ts`), so the liveness the plan keeps cannot change before
 * the member's own delete; a preview supplies {@link readCascadeMemberRows}.
 */
export type CascadeMemberRowReader = (
  members: readonly Readonly<{ kind: string; id: string }>[],
) => Promise<readonly (NodeRow | undefined)[]>;

/** The lock-free {@link CascadeMemberRowReader}: one `getNode` per member. */
export function readCascadeMemberRows(
  ctx: Readonly<{ graphId: string }>,
  source: StatementSource,
): CascadeMemberRowReader {
  return (members) =>
    settleAll(
      members.map(
        (member) => () =>
          dispatch(source, "getNode", ctx.graphId, member.kind, member.id),
      ),
    );
}

/**
 * Drops discovered members whose node row is no longer live.
 *
 * A composition edge row and its endpoint's node row can go stale relative
 * to each other: a direct part delete cleans up its OWN composition edges
 * (see `enforceNodeDeleteBehavior`'s restrict arm, `node-write-pipeline.ts`),
 * but an ended-but-undeleted `oneActive` reparent or a pre-fix write can
 * still leave a live composition edge pointing at an already-tombstoned
 * node. A dead node is not a composition ORPHAN — there is nothing left for
 * a caller to act on — so this is the ONE place that liveness is checked
 * before a member is reported: both the runtime cascade (which retires/
 * purges each `members` entry) and merge's plan/apply-time orphan reports
 * read the SAME filtered closure, rather than each re-deriving "is this
 * member actually still there" on its own.
 *
 * One batched read: `discoveryOrder` is already the complete, deduplicated
 * closure, so one call of `readMemberRows` suffices — no need to interleave
 * this with the round-by-round edge traversal above, which must still walk
 * THROUGH a dead member to find any live descendants beneath it (edge reads
 * are keyed by `(kind, id)`, not by the node's own liveness).
 */
async function liveDiscoveredMembers(
  readMemberRows: CascadeMemberRowReader,
  discoveryOrder: readonly DiscoveredCascadeMember[],
): Promise<readonly DiscoveredCascadeMember[]> {
  const nodeRows = await readMemberRows(discoveryOrder);
  return discoveryOrder.filter((_member, index) =>
    isLiveNodeRowPresent(nodeRows[index]),
  );
}

/**
 * THE order a cascade deletes its members in, and therefore the order every
 * consumer reports them in (`cascadedParts` on a receipt and on the delete's
 * operation-hook context, merge's orphan reports): LEAF-FIRST — every part
 * before the whole it belongs to — and, within one level of the closure, a
 * deterministic order by kind, then id.
 *
 * Leaf-first is the part of the order that carries meaning: a part's own
 * delete must run while its whole is still there. Two SIBLING parts of one
 * whole have no such relation, and the order the walk discovered them in is
 * the order the whole-side edge read happened to return — which is not a
 * promise any engine makes and, in practice, varies with the generated ids of
 * the rows involved. Sorting each level closes that: one whole's cascade
 * reports the same list on every run and on every backend, so a consumer may
 * compare `cascadedParts` for equality, and two concurrent cascades over
 * overlapping closures take their row locks in one agreed order.
 *
 * The order itself is {@link compareStringTuples}' — UTF-16 code-unit order on
 * `kind`, then `id`. Any total order would serve: nothing compares this list
 * against a SQL `ORDER BY`, so the cheaper comparator is the right one and
 * `compareCodePoints` (which exists for orders that must match an engine's)
 * would be a promise this list does not need to keep.
 *
 * Rounds arrive deepest-LAST (breadth-first discovery) and are reversed here;
 * each round is sorted on the way out, so the sort is ascending in the
 * FINAL order rather than in discovery order.
 *
 * Exported for the other writer that must respect composition when it closes
 * a set of nodes one at a time: the provenance transition, which groups the
 * facts it closes by composition depth (`compositionDepthRounds`,
 * `src/provenance/support.ts`) and closes them in this order — and reopens
 * them in its exact reverse, every whole before its parts.
 */
export function cascadeDeletionOrder<
  Member extends Readonly<{ kind: string; id: string }>,
>(discoveryRounds: readonly (readonly Member[])[]): readonly Member[] {
  return discoveryRounds
    .toReversed()
    .flatMap((round) =>
      round.toSorted((left, right) =>
        compareStringTuples([left.kind, left.id], [right.kind, right.id]),
      ),
    );
}

/**
 * The part and whole a composition row binds, when the row counts toward its
 * declared pair's population; `undefined` when it does not. THE per-row
 * decision of the cascade's walk ({@link planCompositionCascade}), shared with
 * the node batch hard delete, which asks it of each node's connected edges to
 * tell a whole the walk would expand from one it would find empty.
 */
function countedCompositionRow(
  registry: KindRegistry,
  row: EdgeRow,
): CompositionRowEndpoints | undefined {
  const endpoints = compositionRowEndpoints(
    requirePartSide(registry, row.kind),
    row,
  );
  // Population cannot differ between two pairs applicable to one concrete
  // part kind (`ONTOLOGY_COMPOSITION_POPULATION_MIXED` refuses that ontology),
  // so the verdict below is the same for either; the by-`via` lookup is what
  // keeps the invariant honest.
  const pair = requireCompositionPairVia(
    registry,
    endpoints.part.kind,
    endpoints.whole.kind,
    row.kind,
  );
  return compositionEdgeCounts(pair, row) ? endpoints : undefined;
}

/**
 * Whether deleting `whole` cascades at all: whether one of its live connected
 * edges is a composition row of a kind its walk follows, counted, with `whole`
 * as the whole — the first round of {@link planCompositionCascade}, decided
 * from edges the caller already read with a kind-blind connected-edge read
 * taken after {@link fenceCompositionCascadeSnapshot}. `false` is exactly the
 * case in which that walk returns an empty plan: no member to delete and no
 * consumed edge to remove.
 */
export function wholeCascadesToParts(
  registry: KindRegistry,
  whole: CascadeNode,
  connectedEdges: readonly EdgeRow[],
): boolean {
  if (!registry.isCompositionWhole(whole.kind)) return false;
  const edgeKinds = new Set(registry.compositionEdgeKindsUnder(whole.kind));
  // The walk's own filters, in the walk's order: live, of a kind it follows,
  // with `whole` on the whole side — and only then counted.
  return connectedEdges.some(
    (row) =>
      row.deleted_at === undefined &&
      edgeKinds.has(row.kind) &&
      isWholeEndpointOf(registry, row, whole) &&
      countedCompositionRow(registry, row) !== undefined,
  );
}

/**
 * The fence every read of a whole's parts closure sits behind: the closure is
 * a lock-only read — no claim row records "this whole has these parts" — so a
 * part attached while this session waited for the fence is found only by a
 * snapshot taken after the wait.
 */
export async function fenceCompositionCascadeSnapshot(
  ctx: Readonly<{ graphId: string; lock: GraphWriteLock }>,
  backend: Parameters<typeof fenceLockOnlyDecision>[0],
): Promise<void> {
  await fenceLockOnlyDecision(backend, ctx.graphId, ctx.lock, {
    code: "COMPOSITION_CASCADE_REQUIRES_FRESH_SNAPSHOT",
    subject: "Deleting a composition whole",
  });
}

/**
 * THE parts closure of one whole, under the per-graph write lock.
 *
 * `lock` is compile-time evidence the caller took the per-graph write lock
 * before any row read, so a concurrent attach cannot slip a part past the
 * cascade. Breadth-first, one round per level: each round reads the
 * frontier's whole-side composition edges, admits each row through
 * {@link compositionEdgeCounts}, and folds newly-discovered `(kind, id)`
 * pairs into the next frontier.
 *
 * Termination is the VISITED SET, not a kind-level depth bound: composition
 * may be reflexive, so a kind-level closure of one edge kind places no
 * bound on instance depth. The visited set is finite because the graph is; a
 * round that discovers no new member ends the walk normally. A row that
 * resolves to an ALREADY-visited member is an INSTANCE-level cycle. The
 * write path refuses one: every composition-realizing edge kind belongs to
 * the oriented composition union (`compositionAcyclicRelation`,
 * `src/store/acyclicity.ts`), probed at write time, so a cycle can only
 * reach this walk through rows written before the relation was declared, by
 * trusted import, or by direct SQL. The walk cannot silently truncate a
 * revisit — that would produce a silent orphan — so it stops and throws the
 * typed, user-facing {@link CompositionCycleError} instead.
 *
 * Deliberately not `buildReachableCte`: one CTE carries one temporal mode,
 * and a closure spanning a `one` level and an `oneActive` level needs both.
 * Level-by-level with the population predicate applied by its one owner is
 * exact on every backend and needs no recursive-traversal capability.
 *
 * `members` is ordered by {@link cascadeDeletionOrder} — leaf-first, then
 * deterministically by kind, then id, within each level — never in the order
 * the edge reads returned their rows. Their liveness is read through
 * `readMemberRows` once the closure is complete; a member whose row is locked
 * by that read stays exactly as live as the plan says until the frame ends.
 */
export async function planCompositionCascade(
  ctx: Readonly<{
    graphId: string;
    registry: KindRegistry;
    lock: GraphWriteLock;
  }>,
  wholeKind: string,
  wholeId: string,
  backend: StatementSource,
  readMemberRows: CascadeMemberRowReader = readCascadeMemberRows(ctx, backend),
): Promise<CompositionCascadePlan> {
  const edgeKinds = ctx.registry.compositionEdgeKindsUnder(wholeKind);
  if (edgeKinds.length === 0) return EMPTY_COMPOSITION_CASCADE_PLAN;

  await fenceCompositionCascadeSnapshot(ctx, backend);

  const root: CascadeNode = { kind: wholeKind, id: wholeId };
  const visited = new Set<string>([nodeRefKey(root)]);
  const discoveryRounds: DiscoveredCascadeMember[][] = [];
  const consumedEdgeIds = new Set<string>();

  let frontier: readonly CascadeNode[] = [root];
  let setReadTrusted = false;
  while (frontier.length > 0) {
    const { rows, setReadAnswered } = await readWholeSideEdges(
      ctx,
      frontier,
      edgeKinds,
      backend,
      setReadTrusted,
    );
    setReadTrusted ||= setReadAnswered;
    const nextFrontier: CascadeNode[] = [];
    const roundMembers: DiscoveredCascadeMember[] = [];
    for (const row of rows) {
      const counted = countedCompositionRow(ctx.registry, row);
      if (counted === undefined) continue;
      const { part, whole: wholeOfRow } = counted;

      const key = nodeRefKey(part);
      if (visited.has(key)) {
        throw new CompositionCycleError({
          wholeKind,
          wholeId,
          revisitedKind: part.kind,
          revisitedId: part.id,
        });
      }
      visited.add(key);
      nextFrontier.push(part);
      consumedEdgeIds.add(row.id);
      roundMembers.push({
        kind: part.kind,
        id: part.id,
        viaEdgeId: row.id,
        viaEdgeKind: row.kind,
        whole: wholeOfRow,
      });
    }
    if (roundMembers.length > 0) discoveryRounds.push(roundMembers);
    frontier = nextFrontier;
  }

  // Ordered BEFORE the liveness read, which preserves the order it is given,
  // so the plan's order is fixed by the closure alone — never by the order any
  // read returned its rows.
  const liveMembers = await liveDiscoveredMembers(
    readMemberRows,
    cascadeDeletionOrder(discoveryRounds),
  );
  return { members: liveMembers, consumedEdgeIds };
}
