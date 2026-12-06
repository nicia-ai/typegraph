/**
 * Edge claims — what an edge write reserves on a declared cardinality axis.
 *
 * A declared cardinality is a predicate over `(kind, from)` or
 * `(kind, from, to)`, and the edges relation's only uniqueness is its
 * `(graph_id, id)` primary key, so nothing in the schema re-decides at write
 * time what the probe decided at read time. This module is the reservation that
 * does: one row per `(graph_id, axis, key)` in `typegraph_edge_claims`, whose
 * primary key refuses a second concurrent claimant.
 *
 * The claim needs no release path. A claim whose holder is no longer live (or,
 * for `oneActive`, no longer active) fails the liveness predicate the takeover
 * statement carries and is taken over in place, so the fence never depends on
 * any delete path having run. `purgeEdgeClaims` exists to bound table growth,
 * not to make the fence correct.
 */
import type { CLAIMS } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import {
  type KeyedSource,
  type StatementCallable,
  statementMember,
} from "../../backend/statements";
import {
  type ClaimEdgeCardinalityParams,
  type EdgeClaimOutcome,
  type InsertEdgeParams,
} from "../../backend/types";
import { type Cardinality, type TargetCardinality } from "../../core/types";
import {
  CardinalityError,
  CompositionError,
  ConfigurationError,
} from "../../errors";
import { type RowMembership } from "../../registry/row-membership";
import { type ValidityWindow } from "../../utils/date";
import { requireDefined } from "../../utils/presence";
import { isMissingTableError } from "../../utils/sql-errors";
import { encodeTupleKey } from "../../utils/tuple-key";
import {
  type ClaimTarget,
  compareClaimTargets,
  COMPOSITION_RELATION_NAME,
  edgeCardinalityAxis,
} from "./axis";
import { type ClaimSupport, claimSupport } from "./backing";

/** A cardinality that declares something — `many` declares nothing. */
export type ConstrainedCardinality = Exclude<Cardinality, "many">;

/** A target-side cardinality that declares something. */
export type ConstrainedTargetCardinality = Exclude<TargetCardinality, "many">;

/** Which endpoint's population a declared cardinality bounds. */
export type EdgeCardinalityDirection = "source" | "target";

/**
 * ONE declared population: which endpoint it bounds and how.
 *
 * A discriminated pair rather than two independent fields, because
 * `{direction: "target", cardinality: "unique"}` is not a population this
 * library has — `unique` is a property of the endpoint PAIR, declared once
 * from the source side. Making it unspellable here is what keeps every
 * downstream `switch` total without a defensive arm for a state that cannot
 * exist.
 */
export type EdgeCardinalityAxisRef =
  | Readonly<{ direction: "source"; cardinality: ConstrainedCardinality }>
  | Readonly<{
      direction: "target";
      cardinality: ConstrainedTargetCardinality;
    }>;

/** The composite key of the spec table. */
export type EdgeCardinalityAxisName =
  `source:${ConstrainedCardinality}` | `target:${ConstrainedTargetCardinality}`;

export function edgeCardinalityAxisName(
  ref: EdgeCardinalityAxisRef,
): EdgeCardinalityAxisName {
  // A switch on the discriminant, not a bare template literal over
  // `ref.cardinality`: read off the union, that field's type is the union of
  // BOTH branches' cardinality (`unique` included), which would let the
  // template literal type widen to a `"target:unique"` string this module
  // must never produce.
  switch (ref.direction) {
    case "source": {
      return `source:${ref.cardinality}`;
    }
    case "target": {
      return `target:${ref.cardinality}`;
    }
  }
}

/**
 * What one declared cardinality means to every layer that has to agree about
 * it: which endpoints its axis key covers, whether an edge born already ended
 * claims at all, and what a holder must still BE for its claim to stand.
 */
export type EdgeCardinalitySpec = Readonly<{
  /** Which endpoint columns the axis key and the liveness predicate read. */
  keyShape: "from" | "to" | "fromAndTo";
  /** Whether a new edge that is born ENDED makes a claim at all. */
  claimsWhenBornEnded: boolean;
  /** What a holder must still be for its claim to stand. */
  holderLiveness: "live" | "liveAndActive";
}>;

/**
 * THE table every renderer of the cardinality predicate reads: the TypeScript
 * probe ({@link file://../constraints.ts checkEdgeCardinalityConstraints}),
 * the SQL takeover statement
 * ({@link file://../../backend/drizzle/operations/edge-claims.ts}), and the
 * fence audit
 * ({@link file://../../backend/drizzle/operations/constraint-fence-audit.ts}).
 *
 * Three renderers, one table, exhaustive by type: a new cardinality (on
 * either side) cannot be added without stating all three facts, and no
 * renderer can disagree about any of them — a disagreement is exactly the
 * shape where the probe accepts a write the fence then refuses forever (or
 * the reverse).
 */
const EDGE_CARDINALITY_SPECS = {
  "source:one": {
    keyShape: "from",
    claimsWhenBornEnded: true,
    holderLiveness: "live",
  },
  "source:unique": {
    keyShape: "fromAndTo",
    claimsWhenBornEnded: true,
    holderLiveness: "live",
  },
  "source:oneActive": {
    keyShape: "from",
    claimsWhenBornEnded: false,
    holderLiveness: "liveAndActive",
  },
  "target:one": {
    keyShape: "to",
    claimsWhenBornEnded: true,
    holderLiveness: "live",
  },
  "target:oneActive": {
    keyShape: "to",
    claimsWhenBornEnded: false,
    holderLiveness: "liveAndActive",
  },
} as const satisfies Record<EdgeCardinalityAxisName, EdgeCardinalitySpec>;

export function edgeCardinalitySpec(
  ref: EdgeCardinalityAxisRef,
): EdgeCardinalitySpec {
  return EDGE_CARDINALITY_SPECS[edgeCardinalityAxisName(ref)];
}

/**
 * Every ordinary cardinality axis this library has, as the refs themselves —
 * the same fixed set {@link EDGE_CARDINALITY_SPECS} is keyed by, so a caller
 * that needs the axes rather than their specs never parses a spec key back
 * into the ref it was built from.
 */
const EDGE_CARDINALITY_AXIS_REFS = [
  { direction: "source", cardinality: "one" },
  { direction: "source", cardinality: "unique" },
  { direction: "source", cardinality: "oneActive" },
  { direction: "target", cardinality: "one" },
  { direction: "target", cardinality: "oneActive" },
] as const satisfies readonly EdgeCardinalityAxisRef[];

/**
 * Every axis an edge kind's claims can sit on, for housekeeping reaps.
 *
 * Deliberately NOT extended to the reserved composition axis
 * ({@link COMPOSITION_RELATION_NAME}): unlike the five ordinary axes here,
 * that one is relation-wide rather than per-edge-kind, so sweeping it on
 * every removed edge kind would reap OTHER, still-live composition edge
 * kinds' rows too — over-broad in a way this function's callers (kind
 * removal) do not expect and this module's own zero-behavior-change golden
 * snapshot (`tests/claim-owner-sql-golden.test.ts`) pins against. Safe
 * either way — the composition claim's fence is a live ENTITY-relation
 * check (`competingLiveEdgePredicate`), never the claim row's mere
 * existence — but reaping a removed COMPOSITION edge kind's own rows
 * specifically is left as a known gap rather than widening this shared
 * function; `purgeEdgeClaims` (edge-id-keyed, axis-agnostic) already reaps
 * them correctly whenever the holding edges themselves are hard-deleted.
 */
export function edgeCardinalityAxesForKind(
  edgeKind: string,
): readonly string[] {
  return EDGE_CARDINALITY_AXIS_REFS.map((ref) =>
    edgeCardinalityAxis(ref, edgeKind),
  );
}

/**
 * THE claim row one edge write reserves: its axis, and the endpoint identity
 * the axis is keyed by.
 *
 * The key is {@link encodeTupleKey}, not a delimiter join: node ids are
 * arbitrary caller data (only kind names pass `assertClaimAxisSafe`), and a
 * delimiter that a value may contain makes two different endpoint tuples
 * collapse onto one key — which would refuse a write no constraint forbids.
 *
 * **Reservation scope, as the issue specifies it**: `axis` carries the edge
 * kind and the direction, `key` carries the constrained endpoint's identity
 * only. A target claim's key never mentions the source, so two permitted
 * source kinds contend for one target allowance by construction, and a target
 * claim's axis never mentions the opposite endpoint's kind, so an edge kind's
 * source and target populations cannot collide even when a node id repeats
 * under different kinds.
 *
 * **Composition (`params.scope`)**: the axis is the one reserved,
 * relation-wide string instead of `<cardinality>:<edgeKind>` — one whole per
 * part is a single invariant over every declared `partOf`/`hasPart` pair, so two different
 * realizing edge kinds must collide on one row. The key is unaffected: it is
 * still whichever endpoint {@link edgeCardinalitySpec}'s `keyShape` names,
 * which for a composition claim is always the PART endpoint (`direction:
 * "source"` when the part is `from`, `"target"` when it is `to`), so a
 * `from`-side pair and a `to`-side pair attaching the same part still compute
 * the same key.
 */
export function edgeCardinalityClaimTarget(
  params: ClaimEdgeCardinalityParams,
): ClaimTarget {
  const spec = edgeCardinalitySpec(params);
  return {
    relation: "edgeClaims",
    graphId: params.graphId,
    axis:
      params.scope === undefined ?
        edgeCardinalityAxis(params, params.edgeKind)
      : COMPOSITION_RELATION_NAME,
    key:
      spec.keyShape === "from" ?
        encodeTupleKey([params.fromKind, params.fromId])
      : spec.keyShape === "to" ? encodeTupleKey([params.toKind, params.toId])
      : encodeTupleKey([
          params.fromKind,
          params.fromId,
          params.toKind,
          params.toId,
        ]),
  };
}

/**
 * The fields a claim is decided from: the row's identity and the upper bound
 * that decides whether it joins an active-only population. Narrower than
 * {@link InsertEdgeParams} on purpose — a resurrect has no insert params to
 * hand over, and passing an invented `props` to satisfy a type would be a
 * fabricated value a reader has to check is unread.
 */
export type EdgeClaimSubject = Pick<
  InsertEdgeParams,
  "graphId" | "id" | "kind" | "fromKind" | "fromId" | "toKind" | "toId"
> &
  Readonly<{ validTo?: string }>;

/** The two options a registration may declare, narrowed to what decides. */
export type EdgeCardinalityDeclarations = Readonly<{
  cardinality?: Cardinality;
  targetCardinality?: TargetCardinality;
}>;

/**
 * THE axes one edge kind's declaration constrains, in probe order.
 *
 * Every layer that asks "is this write constrained, and by what?" folds
 * through here: the write-time probe, the claim set, the pending-batch
 * accounting, the write-fence predicate, the fast-path eligibility gates, the
 * fence-audit declarations and the schema-tightening probe. A layer that
 * re-derived the answer from `cardinality !== "many"` would be blind to a
 * target-only declaration — which is the exact silent bypass this fold exists
 * to make impossible.
 *
 * Source before target: when a write violates both, the refusal a caller sees
 * names the source axis, which is the refusal it sees today.
 */
export function edgeCardinalityAxisReferences(
  declarations: EdgeCardinalityDeclarations,
): readonly EdgeCardinalityAxisRef[] {
  const references: EdgeCardinalityAxisRef[] = [];
  const cardinality = declarations.cardinality ?? "many";
  if (cardinality !== "many") {
    references.push({ direction: "source", cardinality });
  }
  const targetCardinality = declarations.targetCardinality ?? "many";
  if (targetCardinality !== "many") {
    references.push({ direction: "target", cardinality: targetCardinality });
  }
  return references;
}

/**
 * THE axes, of {@link edgeCardinalityAxisReferences}, that count only the
 * ACTIVE population — an edge born already ended never joins one of these
 * (`claimsWhenBornEnded` is false), and a live row leaves one the moment it
 * stops being active (deleted, or its `validTo` set), with no delete
 * transition required.
 *
 * The one owner of "does this declaration carry an active-only axis?" for
 * every reader that gates a reentry decision on it: the update path's
 * resurrection/window-reopen probe and claim set, and the write-fence
 * eligibility gate that decides whether clearing `validTo` needs a per-graph
 * lock at all. A second inline spelling of this filter is exactly the drift
 * Contract Discipline's "one predicate, one owner" rule exists to prevent —
 * one copy narrowing the trigger or the other widening the fence would
 * silently split what must stay one decision.
 */
export function activeOnlyAxisReferences(
  declarations: EdgeCardinalityDeclarations,
): readonly EdgeCardinalityAxisRef[] {
  return edgeCardinalityAxisReferences(declarations).filter(
    (ref) => axisRowMembership(ref) === "openRows",
  );
}

/**
 * Claim targets in {@link compareClaimTargets} order — the canonical claim
 * order, and the reason claim order has one owner: claim order IS lock order,
 * so a caller that assembles its own claim set sorts it through this function
 * rather than re-spelling the map/sort/map fold inline.
 */
export function sortedByClaimTarget(
  claims: readonly ClaimEdgeCardinalityParams[],
): readonly ClaimEdgeCardinalityParams[] {
  return claims
    .map((claim) => ({ claim, target: edgeCardinalityClaimTarget(claim) }))
    .toSorted((left, right) => compareClaimTargets(left.target, right.target))
    .map((entry) => entry.claim);
}

/**
 * The membership rule of one cardinality axis, read off
 * {@link edgeCardinalitySpec}'s `holderLiveness`: an active-only axis
 * (`oneActive`) counts open rows, every other axis counts a row for its
 * whole life. The claim takeover SQL and the fence audit render the same
 * `holderLiveness` fact.
 */
export function axisRowMembership(ref: EdgeCardinalityAxisRef): RowMembership {
  return edgeCardinalitySpec(ref).holderLiveness === "liveAndActive" ?
      "openRows"
    : "allRows";
}

/**
 * THE membership predicate: whether a non-deleted row with this `validTo` is
 * a member of a population whose rule is `membership`.
 *
 * Every consumer that decides membership in JavaScript calls this with the
 * rule of the population it asks about: the claim set
 * ({@link axisCountsRow}), the composition cascade's closure
 * (`compositionEdgeCounts`), the acyclicity relations' proposed and retired
 * rows (`acyclicRelationCountsRow`, `src/store/acyclicity.ts`). It has two
 * SQL renderings: `compileEdgeMembershipFilters`
 * (`src/query/compiler/temporal.ts`), for a relation of several edge kinds
 * each under its own rule at a read coordinate — the acyclicity walk, the
 * composition closure and `parts()`/`wholes()` — and `holderLivenessTerm`
 * (`src/backend/drizzle/operations/edge-claims.ts`), for one cardinality
 * axis's holders in the claim and fence-audit statements.
 */
export function membershipCountsRow(
  membership: RowMembership,
  row: Readonly<{ validTo?: string | undefined }>,
): boolean {
  return membership === "allRows" || row.validTo === undefined;
}

/**
 * THE valid-time reading of {@link membershipCountsRow}: the half-open window
 * of `asOf` coordinates at which a non-deleted row with these bounds is a
 * member of a population whose rule is `membership`. An `"openRows"` row is a
 * member while its own window holds; an `"allRows"` row from its `validFrom`
 * on, ended or not.
 *
 * The JavaScript rendering of the `asOf` arm of `compileEdgeMembershipFilters`
 * (`src/query/compiler/temporal.ts`) — `valid_from <= t`, and for an
 * `"openRows"` kind `valid_to > t` — so a decision taken over these windows
 * names exactly the rows a valid-time composition read returns at `t`.
 */
export function membershipValidityWindow(
  membership: RowMembership,
  row: Readonly<{
    validFrom?: string | undefined;
    validTo?: string | undefined;
  }>,
): ValidityWindow {
  return membership === "openRows" ?
      { validFrom: row.validFrom, validTo: row.validTo }
    : { validFrom: row.validFrom };
}

/**
 * Whether moving a population from rule `prior` to rule `next` admits rows
 * the prior rule left out: ended rows that start counting when an
 * open-rows population becomes an all-rows one. A schema commit that widens
 * a population this way can turn rows that were legal under `prior` into a
 * violation, so it owes a data check over the population.
 */
export function rowMembershipWidens(
  prior: RowMembership,
  next: RowMembership,
): boolean {
  return prior === "openRows" && next === "allRows";
}

/**
 * Whether a row with this validity window joins the population `ref` counts.
 *
 * A row born already ended joins no ACTIVE population, so an active-only axis
 * (`oneActive`, `claimsWhenBornEnded: false`) neither probes nor claims it;
 * every other axis counts a row for its whole life. THE exemption every
 * claim-issuing path reads — ordinary axes, the composition axis, a create
 * and a re-entry alike — so "probed but unclaimed" (a silent hole) and
 * "claimed but unprobed" (a refusal with no matching state) cannot arise from
 * two paths spelling it differently. {@link membershipCountsRow} applied to
 * the axis's own rule.
 */
export function axisCountsRow(
  ref: EdgeCardinalityAxisRef,
  row: Readonly<{ validTo?: string | undefined }>,
): boolean {
  return membershipCountsRow(axisRowMembership(ref), row);
}

/**
 * THE claims an edge write owes, in CLAIM order.
 *
 * Takes the AXIS LIST rather than the raw {@link EdgeCardinalityDeclarations} — a caller
 * that re-admits a row to only PART of its declaration (a window reopen with
 * no delete transition re-admits just the active-only axes; see
 * {@link file://../operations/edge-operations.ts}'s reentry branch) claims
 * exactly what it probed, never a superset.
 *
 * Claim order is {@link compareClaimTargets}, not probe order: two writers
 * that take the same two axis rows must take them in the same order or they
 * deadlock against each other, and the source and target axes of one edge
 * kind are two rows in one relation. Probe order (source first) is a
 * diagnostic choice and lives in {@link edgeCardinalityAxisReferences}; lock order
 * is a correctness one and lives here. The two are deliberately different and
 * that difference is the reason both are named.
 *
 * `many` declares no constraint, and an `oneActive` edge born already ended
 * joins no active population — {@link axisCountsRow} owns that second
 * exemption, per AXIS.
 */
export function edgeCardinalityClaims(
  axisReferences: readonly EdgeCardinalityAxisRef[],
  subject: EdgeClaimSubject,
): readonly ClaimEdgeCardinalityParams[] {
  const claims = axisReferences
    .filter((ref) => axisCountsRow(ref, subject))
    .map((ref): ClaimEdgeCardinalityParams => ({
      ...ref,
      graphId: subject.graphId,
      edgeKind: subject.kind,
      edgeId: subject.id,
      fromKind: subject.fromKind,
      fromId: subject.fromId,
      toKind: subject.toKind,
      toId: subject.toId,
    }));
  return sortedByClaimTarget(claims);
}

/**
 * THE cardinality refusal. Every probe and every fence refusal is this
 * function, so the fence's error is `instanceof` the same class and carries
 * the same payload as the probe's for the same violation.
 *
 * `existingCount` is already the population the axis counts (the from-count,
 * the to-count, or the 0/1 pair-existence read) — every constrained
 * cardinality refuses on exactly "the population is non-empty", so one
 * comparison serves `one`, `oneActive` and `unique` alike; the difference
 * between them lives entirely in how the caller computed `existingCount`.
 */
export function edgeCardinalityViolation(
  ref: EdgeCardinalityAxisRef,
  subject: EdgeCardinalityViolationSubject,
  existingCount: number,
  incumbentEdgeId?: string,
): CardinalityError | undefined {
  if (existingCount <= 0) return undefined;
  return new CardinalityError({
    edgeKind: subject.edgeKind,
    direction: ref.direction,
    fromKind: subject.fromKind,
    fromId: subject.fromId,
    toKind: subject.toKind,
    toId: subject.toId,
    cardinality: ref.cardinality,
    existingCount,
    ...(incumbentEdgeId === undefined ? {} : { incumbentEdgeId }),
  });
}

/** The endpoint identity {@link edgeCardinalityViolation} names in its refusal. */
export type EdgeCardinalityViolationSubject = Readonly<{
  edgeKind: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
}>;

/**
 * Builds the public cardinality refusal for a lost claim.
 *
 * Both the ordinary claim path and the fused claim-plus-edge path call this
 * owner (through {@link claimRefusalFor}, the only caller). Keeping the
 * translation here prevents a backend result discriminator from growing a
 * second spelling of the same typed error.
 */
function edgeCardinalityClaimRefusal(
  params: ClaimEdgeCardinalityParams,
  incumbentEdgeId?: string,
): CardinalityError {
  return requireDefined(
    edgeCardinalityViolation(params, params, 1, incumbentEdgeId),
    "An incumbent count of one violates every constrained cardinality.",
  );
}

/**
 * Builds the public composition refusal for a lost composition claim.
 *
 * Physically beside {@link edgeCardinalityClaimRefusal} rather than in
 * `composition-claims.ts` (its documented home): both read the same
 * {@link edgeCardinalitySpec} table to name the PART side, and
 * `composition-claims.ts` already imports from this module — a back-import
 * here would be a value-level cycle, the exact shape `axis.ts`'s docblock
 * records avoiding for its own type-only back-edge onto this module. Not
 * exported: {@link claimRefusalFor}, in this same module, is the only
 * caller.
 *
 * `incumbentEdgeId` is the one fact a caller can actually have in hand: the
 * claim statement's own `holder_edge_id` (or, for an in-batch collision, the
 * earlier claim in the same batch). It is never the incumbent WHOLE's
 * identity — reading that would be a second query this refusal path does not
 * make — so `CompositionErrorDetails` names the edge, not the whole.
 */
function compositionClaimRefusal(
  params: ClaimEdgeCardinalityParams,
  incumbentEdgeId?: string,
): CompositionError {
  const { part, whole } = compositionClaimEndpoints(params);
  return new CompositionError({
    situation: "occupied",
    partKind: part.kind,
    partId: part.id,
    wholeKind: whole.kind,
    wholeId: whole.id,
    edgeKind: params.edgeKind,
    ...(incumbentEdgeId === undefined ? {} : { incumbentEdgeId }),
  });
}

/**
 * Which endpoint of a composition claim's edge is the part and which the
 * whole. A composition claim keys on its PART endpoint
 * ({@link edgeCardinalityClaimTarget}), so the claim's own `keyShape` is the
 * orientation: the refusal names both sides from it, and the portable probe
 * (`checkEdgeCardinalityConstraints`, `../constraints.ts`) counts the part's
 * attachments from it.
 */
export function compositionClaimEndpoints(
  params: ClaimEdgeCardinalityParams,
): Readonly<{
  part: Readonly<{ kind: string; id: string }>;
  whole: Readonly<{ kind: string; id: string }>;
}> {
  const from = { kind: params.fromKind, id: params.fromId };
  const to = { kind: params.toKind, id: params.toId };
  return edgeCardinalitySpec(params).keyShape === "from" ?
      { part: from, whole: to }
    : { part: to, whole: from };
}

/**
 * Claims in PROBE order: the composition claim first, then source before
 * target. The diagnostic counterpart of {@link sortedByClaimTarget}'s lock
 * order — when a write violates several axes, the refusal a caller sees names
 * the widest invariant first ("this part already has a whole") and then the
 * source axis, whichever backend path decided it.
 */
export function claimsInProbeOrder(
  claims: readonly ClaimEdgeCardinalityParams[],
): readonly ClaimEdgeCardinalityParams[] {
  const rank = (claim: ClaimEdgeCardinalityParams): number =>
    claim.scope === undefined ?
      claim.direction === "source" ?
        1
      : 2
    : 0;
  return claims.toSorted((left, right) => rank(left) - rank(right));
}

/**
 * THE claim refusal for a lost claim, of either shape. Every claim-issuing
 * call site raises through here rather than choosing between
 * {@link edgeCardinalityClaimRefusal} and {@link compositionClaimRefusal}
 * itself, so a caller cannot forget the composition arm the way a second
 * inline `claim.scope !== undefined` spelling could.
 *
 * `incumbentEdgeId` (when the caller has one — a claim statement's returned
 * holder, an in-batch collision's earlier claim, or the stored edge a probe
 * named after its count refused) is forwarded to both arms, so either
 * refusal names the edge a caller must resolve. A caller that has none
 * passes nothing rather than a placeholder.
 */
export function claimRefusalFor(
  params: ClaimEdgeCardinalityParams,
  incumbentEdgeId?: string,
): CardinalityError | CompositionError {
  return params.scope === undefined ?
      edgeCardinalityClaimRefusal(params, incumbentEdgeId)
    : compositionClaimRefusal(params, incumbentEdgeId);
}

/**
 * Whether `error` is a refusal {@link claimRefusalFor} builds — the answer a
 * lost claim or a refused cardinality probe gives, and nothing else. A
 * `CompositionError` counts only in its `occupied` situation, the one shape a
 * composition claim refuses with; its window and existence refusals are
 * other decisions.
 */
export function isClaimRefusal(
  error: unknown,
): error is CardinalityError | CompositionError {
  return (
    error instanceof CardinalityError ||
    (error instanceof CompositionError &&
      error.details.situation === "occupied")
  );
}

/**
 * Converts the engine's "relation does not exist" into a typed precondition
 * error naming the relation and the way to create it.
 *
 * Checked at FIRST USE rather than at store construction: a graph with no
 * constrained edge kind never issues a claim and must not pay a catalog read
 * for a relation it will never touch. A database bootstrapped before this
 * relation existed reaches it here, on the first constrained edge write, with
 * an error that says what to run instead of an opaque driver failure.
 */
export function edgeClaimRelationMissing(
  graphId: string,
  cause: unknown,
): ConfigurationError {
  return new ConfigurationError(
    "Enforcing a declared edge cardinality needs the edge claim relation " +
      "(typegraph_edge_claims), and this database does not have it. " +
      "Databases initialized before this relation existed were never sent " +
      "its CREATE TABLE, because the bootstrap DDL runs only on first boot. " +
      "A composition edge (`partOf`/`hasPart`) rides the same relation: a " +
      "deployment initialized before it existed must be migrated under " +
      "owner credentials before declaring `partOf`.",
    { code: "EDGE_CLAIM_RELATION_MISSING", graphId },
    {
      cause,
      suggestion:
        "Run the generated migration SQL (generatePostgresMigrationSQL / " +
        "generateSqliteMigrationSQL) against this database, or declare the " +
        'edge kind `cardinality: "many"` and enforce the limit in ' +
        "application code — or, for a composition edge kind, drop the " +
        "`partOf`/`hasPart` declaration it realizes, since a composition " +
        'edge cannot take the `cardinality: "many"` escape (it always ' +
        "declares a constrained whole-side cardinality).",
    },
  );
}

async function withEdgeClaimRelationPrecondition<T>(
  graphId: string,
  issue: () => Promise<T>,
): Promise<T> {
  try {
    return await issue();
  } catch (error) {
    if (!isMissingTableError(error)) throw error;
    throw edgeClaimRelationMissing(graphId, error);
  }
}

type ClaimModeTarget = KeyedSource<
  (typeof CLAIMS)["core"][number] | "claimEdgeCardinalityGuarded"
>;

/** The narrow backend facet an edge claim is written through. */
type ClaimTargetMembers = ClaimModeTarget;

/**
 * The one owner of whether a single write may replace its entity probe with a
 * guarded claim. Both claim-bundle support and the optional strong member are
 * required: the member is the backend's explicit opt-in contract, while the
 * bundle verdict proves the target can actually persist claims. Either absence
 * deliberately preserves the legacy probe-then-claim protocol.
 */
export type EdgeCardinalityClaimMode =
  | Readonly<{
      kind: "guarded";
      claim: (params: ClaimEdgeCardinalityParams) => Promise<EdgeClaimOutcome>;
    }>
  | Readonly<{
      kind: "probeThenClaim";
      support: ReturnType<typeof claimSupport>;
    }>;

export function edgeCardinalityClaimMode(
  support: ClaimSupport,
  guardedClaim: StatementCallable<"claimEdgeCardinalityGuarded"> | undefined,
): EdgeCardinalityClaimMode {
  return !support.supported || guardedClaim === undefined ?
      { kind: "probeThenClaim", support }
    : { kind: "guarded", claim: guardedClaim };
}

/** Resolve the guarded claim once for either claim write path. */
export function resolveEdgeCardinalityClaimMode(
  backend: ClaimModeTarget,
  verdict: BundleVerdictOf<typeof CLAIMS>,
): EdgeCardinalityClaimMode {
  return edgeCardinalityClaimMode(
    claimSupport(backend, verdict),
    statementMember(backend, "claimEdgeCardinalityGuarded"),
  );
}

/**
 * Issues ONE edge cardinality claim against the object the row write goes to,
 * refusing with the declared error when a live incumbent holds the axis.
 *
 * A backend that declares no claim support writes no claim and keeps exactly
 * the fence it has today (the per-graph write lock around the probe) — a
 * declared gap with a parity-matrix row, never a silent unfencing and never a
 * new refusal.
 */
async function claimEdgeCardinality(
  mode: EdgeCardinalityClaimMode,
  claim: ClaimEdgeCardinalityParams,
): Promise<void> {
  if (mode.kind === "guarded") {
    const outcome = await withEdgeClaimRelationPrecondition(claim.graphId, () =>
      mode.claim(claim),
    );
    if (outcome.status === "refused") {
      throw claimRefusalFor(claim, outcome.holderEdgeId);
    }
    return;
  }
  const support = mode.support;
  if (!support.supported) return;
  const outcome = await withEdgeClaimRelationPrecondition(claim.graphId, () =>
    support.claims.claimEdgeCardinality(claim),
  );
  if (outcome.status === "refused") {
    throw claimRefusalFor(claim, outcome.holderEdgeId);
  }
}

/**
 * Issues every claim ONE edge write owes, in the order {@link
 * edgeCardinalityClaims} already sorted them (claim order, not probe order).
 *
 * Every single-write call site issues its claim set through here rather than
 * calling {@link claimEdgeCardinality} directly — the fold is what makes a
 * two-axis declaration (source AND target) reserve both rows instead of
 * whichever one a call site happened to spell.
 */
export async function claimEdgeCardinalities(
  backend: ClaimTargetMembers,
  verdict: BundleVerdictOf<typeof CLAIMS>,
  claims: readonly ClaimEdgeCardinalityParams[],
  resolvedMode?: EdgeCardinalityClaimMode,
): Promise<void> {
  if (claims.length === 0) return;
  const mode =
    resolvedMode ?? resolveEdgeCardinalityClaimMode(backend, verdict);
  for (const claim of claims) {
    await claimEdgeCardinality(mode, claim);
  }
}

/**
 * Issues a batch's claims as ONE statement, entries sorted by
 * {@link compareClaimTargets}.
 *
 * One statement takes its row locks in a fixed order, so a batch cannot
 * deadlock against itself; sorting is what stops two writers of the same two
 * axes from taking them in opposite orders. In-batch duplicates are refused
 * before this by the batch validation wrapper's pending-cardinality state, so
 * the backend's duplicate-conflict-target guard stays a defensive invariant.
 */
export async function claimEdgeCardinalityBatch(
  backend: ClaimTargetMembers,
  verdict: BundleVerdictOf<typeof CLAIMS>,
  claims: readonly ClaimEdgeCardinalityParams[],
): Promise<void> {
  if (claims.length === 0) return;
  const support = claimSupport(backend, verdict);
  if (!support.supported) return;
  const ordered = sortedByClaimTarget(claims);
  const graphId = ordered[0]?.graphId ?? "";
  const outcomes = await withEdgeClaimRelationPrecondition(graphId, () =>
    support.claims.claimEdgeCardinalityBatch(ordered),
  );
  for (const [index, outcome] of outcomes.entries()) {
    const claim = ordered[index];
    if (claim !== undefined && outcome.status === "refused") {
      throw claimRefusalFor(claim, outcome.holderEdgeId);
    }
  }
}

/**
 * Housekeeping: drops the claim rows named edges held.
 *
 * Never a fence and never load-bearing — a claim whose holder is gone already
 * fails the takeover statement's liveness predicate, so the axis is reusable
 * whether or not this ran. It exists so a hard delete does not leave a row
 * behind forever. A backend without claim support has nothing to purge.
 */
export async function purgeEdgeClaims(
  backend: ClaimTargetMembers,
  verdict: BundleVerdictOf<typeof CLAIMS>,
  graphId: string,
  edgeIds: readonly string[],
): Promise<void> {
  if (edgeIds.length === 0) return;
  const support = claimSupport(backend, verdict);
  if (!support.supported) return;
  await withEdgeClaimRelationPrecondition(graphId, () =>
    support.claims.purgeEdgeClaims({ graphId, edgeIds }),
  );
}
