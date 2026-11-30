/**
 * The read-only fence diagnostic: which claim axes are ALREADY contended.
 *
 * A claim relation refuses a second claimant from the first post-upgrade write
 * onward, but it repairs nothing that is already there. A database that carried
 * two live siblings sharing a scoped key, or two live `cardinality: "one"` edges
 * from one source, keeps carrying them — the next write that touches such an
 * axis is refused with the ordinary typed error naming the incumbent, and until
 * then nothing says so out loud. This module is what says so.
 *
 * It reports; it never repairs. Choosing which of two live claimants keeps the
 * axis is a data-loss decision that belongs to the operator, not to a
 * diagnostic.
 *
 * Every axis and key it names is built by the SAME function the fence writes
 * with — {@link uniquenessClaimTarget}, {@link disjointnessClaimAxis},
 * {@link edgeCardinalityClaimTarget} — so a report row names the row a writer
 * would actually contend for. A second spelling here would produce a report
 * about axes the fence does not use.
 *
 * `auditClaimRelations` is the reader: declarations in, violations out. It
 * is the ONE implementation of every violation predicate, shared by
 * `verifyConstraintFences` (the graph-wide audit below) and by the
 * schema-tightening commit preflight (`src/schema/tightening-preflight.ts`),
 * so a live-graph audit and a proposed-schema probe can never disagree about
 * what counts as a violation.
 */
import type { BATCH_POINT_READ } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import type {
  ClaimEdgeCardinalityParams,
  ConstraintFenceViolationRows,
  ContendedEdgeRow,
  ContendedUniqueRow,
  DisjointOverlapRow,
  EdgeCardinalityDeclaration,
  EdgeEndpointAllowance,
  GraphBackend,
  GraphReadBackend,
  MisassignedEdgeEndpointRow,
  ReadConstraintFenceViolationsParams,
} from "../../backend/types";
import { subClassComponent } from "../../constraints";
import { type GraphDef } from "../../core/define-graph";
import { uniquenessScopeSpansSubclasses } from "../../core/unique-constraint-options";
import { ConfigurationError } from "../../errors";
import {
  createSqlSchema,
  type SqlTableNames,
} from "../../query/compiler/schema";
import { getDialect } from "../../query/dialect";
import { buildGraphEdgeKindFacts } from "../../registry/builders";
import { expandEdgeEndpointAllowance } from "../../registry/edge-endpoint-allowance";
import { type KindRegistry } from "../../registry/kind-registry";
import { groupBy } from "../../utils/array";
import { compareStrings } from "../../utils/compare";
import { nowIso } from "../../utils/date";
import { nodeRefKey } from "../../utils/tuple-key";
import {
  acyclicEdgeRelations,
  type EdgeAcyclicityViolation,
  readEdgeAcyclicityViolations,
} from "../acyclicity";
import {
  readCompositionFutureWindowEdges,
  readCompositionUnattachedParts,
  requiredCompositionPartKinds,
} from "../operations/composition-create";
import {
  type ClaimOwner,
  claimOwnerKey,
  type ClaimTarget,
  compareClaimTargets,
  DISJOINT_CONSTRAINT_NAME,
  disjointnessClaimAxis,
  isSameClaimOwner,
  targetIdentity,
  uniquenessAxisOfKinds,
  uniquenessClaimTarget,
} from "./axis";
import { compositionEdgeCardinalityDeclarations } from "./composition-claims";
import { readCompositionWindowOverlaps } from "./composition-windows";
import {
  compositionClaimEndpoints,
  edgeCardinalityAxisReferences,
  edgeCardinalityClaimTarget,
  type EdgeCardinalityDirection,
  edgeCardinalitySpec,
} from "./edge-claims";
import {
  planUniquenessClaimRepair,
  type UnauditedUniqueConstraint,
  type UniquenessClaimDeclaration,
  type UniquenessClaimFinding,
  type UniquenessClaimPlan,
  type UniquenessClaimWriterEvidence,
} from "./uniqueness-claim-audit";

/**
 * What the fence audit found, and what it judged: `violations` is every
 * violation it found, `declaration` whether the declarations it judged the
 * uniqueness claim families by are the persisted active schema's (on
 * `mismatch` those families are not judged at all), and `unaudited` every
 * unique constraint whose claim keys it did not judge. A clean `violations`
 * list means a clean graph only for what was judged.
 */
export type ConstraintFenceReport = Readonly<{
  violations: readonly ConstraintFenceViolation[];
  declaration: UniquenessClaimDeclaration;
  unaudited: readonly UnauditedUniqueConstraint[];
}>;

/**
 * One claim axis more than one live claimant holds, OR one edge kind whose
 * live edges sit outside every declared endpoint pair.
 *
 * Discriminated on the family because the claim relations record their
 * holders differently: a `uniques` axis is held by an OWNER PAIR (ids are
 * unique only per kind), an edge-claim axis by an edge id, and endpoint
 * assignability by nothing claim-shaped at all — there is no claim row for
 * "this edge's endpoints are still admitted", so this member carries no
 * `target`. `target` on the other members is the claim row itself, so a
 * reader can go straight to the row a writer contends for rather than
 * reconstructing it from the family's own vocabulary.
 */
export type ConstraintFenceViolation =
  | Readonly<{
      family: "nodeUniqueness" | "nodeDisjointness";
      target: ClaimTarget;
      owners: readonly ClaimOwner[];
    }>
  | Readonly<{
      family: "edgeCardinality";
      /**
       * The claim row's address, for a reader who wants to go straight to the
       * row a writer contends for. `axis` and `key` are storage encodings
       * (delimiter-joined axis, JSON-encoded key): read the plain fields
       * below for the edge kind, the direction and the node(s) instead.
       */
      target: ClaimTarget;
      edgeKind: string;
      /** Which endpoint's population overran its declared cardinality. */
      direction: EdgeCardinalityDirection;
      /** The declared cardinality the population overran. */
      cardinality: string;
      /**
       * The node(s) the overrun population is keyed on: `from` for a
       * source-side axis, `to` for a target-side axis, both for `unique`.
       */
      keyedOn: Readonly<{
        from?: Readonly<{ kind: string; id: string }>;
        to?: Readonly<{ kind: string; id: string }>;
      }>;
      edgeIds: readonly string[];
    }>
  | Readonly<{
      /**
       * Two or more live edges — of any realizing kind, in either
       * orientation — hold the SAME part's reserved composition axis. Its
       * own family rather than folding into `edgeCardinality`, even though
       * the row shape is identical, because the axis it names is the
       * relation-wide one, not a per-edge-kind one, and a caller branching on
       * `family` should not have to inspect `target.axis` to tell them apart.
       */
      family: "composition";
      target: ClaimTarget;
      /** The part holding more than one whole. */
      part: Readonly<{ kind: string; id: string }>;
      edgeIds: readonly string[];
    }>
  | Readonly<{
      /**
       * One or more LIVE nodes of a required-existence composition part kind
       * currently have no live whole. Its own family — the same reason
       * `composition` splits off `edgeCardinality`: a caller
       * branching on `family` should not have to inspect the target to tell
       * "two wholes" (`composition`) from "no whole" (this). There is no
       * `ClaimTarget` and no `edgeIds`: the violation is the ABSENCE of an
       * edge row, not a contended one.
       */
      family: "compositionExistence";
      partKind: string;
      parts: readonly Readonly<{ kind: string; id: string }>[];
    }>
  | Readonly<{
      /**
       * Non-deleted rows of a composition realizing edge kind whose window
       * starts or ends later than the audit's clock — a window no write may
       * state (`COMPOSITION_VALIDITY_FUTURE_START` / `_END`). Composition
       * membership is decided from the row alone on the premise that no such
       * window exists, so each of these rows would join or leave a part's
       * whole at an instant no claim, cascade or audit observes. Untargeted
       * like `compositionExistence`: no claim row names the window.
       */
      family: "compositionFutureWindow";
      edgeKind: string;
      edgeIds: readonly string[];
    }>
  | Readonly<{
      /**
       * One part holding two or more non-deleted composition edges of a
       * `population: "oneActive"` pair whose valid-time windows share an
       * instant, so `store.asOf(t)` shows the part with two wholes — a state
       * no write may leave (`COMPOSITION_WINDOW_OVERLAP`). `edgeIds` names
       * every edge of the part that overlaps another. Untargeted like
       * `compositionExistence`: no claim row records a window.
       */
      family: "compositionWindowOverlap";
      partKind: string;
      partId: string;
      edgeIds: readonly string[];
    }>
  | Readonly<{
      family: "edgeEndpointAssignability";
      edgeKind: string;
      /** The concrete endpoint pairs the declaration still admits. */
      allowedPairs: readonly (readonly [string, string])[];
      /** Live edges sitting outside all of them. */
      edges: readonly MisassignedEdgeEndpointRow[];
    }>
  | UniquenessClaimFinding
  | EdgeAcyclicityViolation;

/** What the audit needs to know: the graph, its registry, and where to read. */
export type VerifyConstraintFencesContext = Readonly<{
  graph: GraphDef;
  registry: KindRegistry;
  graphId: string;
  backend: GraphBackend;
  /**
   * The store's own `batchPointRead` verdict, minted once at construction and
   * threaded here rather than re-resolved: the `compositionExistence` family
   * reads each page's whole rows through it. It is BOUND against the backend
   * this audit actually reads from (`bindExtraIfReachable`, inside
   * `readLiveCompositionWholes`), so a target that implements less than the
   * object the verdict was resolved against falls back to the per-id read the
   * bundle declares instead of reaching a member it lacks.
   */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  /**
   * The physical table names the backend declares, which the uniqueness claim
   * audit reads the claim relation by (see {@link planUniquenessClaimRepair}).
   */
  tableNames: SqlTableNames | undefined;
  /**
   * Whether `graph` is the declaration that governs the database. The
   * uniqueness claim audit judges nothing on `mismatch`.
   */
  declaration: UniquenessClaimDeclaration;
  /**
   * The constraints the caller states this Store's declaration wrote. The
   * audit reports findings whatever it says; only a repair's outcomes read it.
   */
  writerEvidence: UniquenessClaimWriterEvidence;
}>;

/**
 * One `(constraint name, axis)` a declared uniqueness constraint claims at, and
 * the kinds whose claim rows fold onto it.
 *
 * The covered set is what maps a row written at a LEGACY axis — its own
 * concrete kind, which is where every pre-upgrade row sits — onto the axis this
 * version writes at. Without it the report would group a pre-upgrade duplicate
 * into two groups of one and find nothing.
 */
export type UniquenessAxisGroup = Readonly<{
  constraintName: string;
  axis: string;
  coveredKinds: readonly string[];
}>;

/**
 * THE fold from "a constraint name plus the kinds its scope covers" onto a
 * claim axis. The graph-side {@link uniquenessAxisGroups} and the
 * serialized-schema-side ontology-tightening probe both build a
 * `UniquenessAxisGroup` through this one constructor, so they cannot disagree
 * about which axis a covered set folds onto.
 */
export function uniquenessAxisGroupFor(
  constraintName: string,
  coveredKinds: readonly string[],
): UniquenessAxisGroup {
  return {
    constraintName,
    axis: uniquenessAxisOfKinds(coveredKinds) ?? constraintName,
    coveredKinds,
  };
}

/** The uniqueness axes the graph's own declarations produce. */
function uniquenessAxisGroups(
  graph: GraphDef,
  registry: KindRegistry,
): readonly UniquenessAxisGroup[] {
  const coveredByIdentity = new Map<
    string,
    Readonly<{ constraintName: string; coveredKinds: Set<string> }>
  >();
  for (const [kind, registration] of Object.entries(graph.nodes)) {
    for (const constraint of registration.unique ?? []) {
      const target = uniquenessClaimTarget(kind, constraint.scope, registry);
      const coveredKinds =
        uniquenessScopeSpansSubclasses(constraint.scope) ?
          subClassComponent(kind, registry)
        : [kind];
      const identity = `${constraint.name}\u0000${target.axis}`;
      const existing =
        coveredByIdentity.get(identity)?.coveredKinds ?? new Set<string>();
      for (const coveredKind of coveredKinds) existing.add(coveredKind);
      coveredByIdentity.set(identity, {
        constraintName: constraint.name,
        coveredKinds: existing,
      });
    }
  }
  return [...coveredByIdentity.values()].map((entry) =>
    uniquenessAxisGroupFor(
      entry.constraintName,
      [...entry.coveredKinds].toSorted((left, right) =>
        compareStrings(left, right),
      ),
    ),
  );
}

/**
 * WHICH axis a live `uniques` row is read at.
 *
 * Decided by the row's OWNER (`concrete_kind`), not by where the row sits
 * (`node_kind`): the constraint a claim answers to is the one its owner's
 * kind is covered by today. The two agree for every row written under the
 * hierarchy the groups describe — a claim sits at its component's axis or,
 * from before the axis moved, at its owner's own kind, and both are members
 * of that component. They part ways exactly when a schema change re-pairs
 * kinds: a claim written at `min({A, P})` belongs to no group once `A`'s
 * component is `{A, B}` and `P` is outside it, while its owner still does.
 * Reading the row at its stored axis would leave two contending owners in
 * two groups of one. A row whose owner no group covers falls back to the
 * stored axis, and one neither covers is left at its own `node_kind`: the
 * relation's primary key already makes it the only row there, so it can
 * contend with nothing and is reported by no group.
 *
 * A row covered by more than one group — possible only when one constraint name
 * is declared at two different scopes over one hierarchy — folds onto the
 * WIDEST of them, then onto the lowest axis. Widest, because that is where the
 * strictest fence sits: merging is what can reveal a contention, so the tie is
 * broken toward reporting rather than toward silence.
 */
function uniquenessAxisFor(
  row: ContendedUniqueRow,
  groups: readonly UniquenessAxisGroup[],
): string {
  const named = groups.filter(
    (group) => group.constraintName === row.constraintName,
  );
  const coveringKind = (kind: string): readonly UniquenessAxisGroup[] =>
    named.filter((group) => group.coveredKinds.includes(kind));
  const byOwner = coveringKind(row.concreteKind);
  const covering = (
    byOwner.length > 0 ?
      byOwner
    : coveringKind(row.nodeKind)).toSorted(
    (left, right) =>
      right.coveredKinds.length - left.coveredKinds.length ||
      compareStrings(left.axis, right.axis),
  );
  return covering[0]?.axis ?? row.nodeKind;
}

/** Owners in one deterministic order, so two runs report one shape. */
function sortedOwners(owners: readonly ClaimOwner[]): readonly ClaimOwner[] {
  return owners.toSorted(
    (left, right) =>
      compareStrings(left.concreteKind, right.concreteKind) ||
      compareStrings(left.nodeId, right.nodeId),
  );
}

/**
 * Live `uniques` rows folded onto their axes, reported where an axis carries
 * more than one DISTINCT owner.
 *
 * Distinctness is {@link isSameClaimOwner}, not id equality and not row count:
 * one node legitimately holds rows at two axes at once (a claim written before
 * the axis moved plus the one written after), and counting rows would report
 * that as a violation of a constraint it does not violate.
 */
function uniquenessViolations(
  rows: readonly ContendedUniqueRow[],
  groups: readonly UniquenessAxisGroup[],
  graphId: string,
): readonly ConstraintFenceViolation[] {
  const byAxis = new Map<
    string,
    Readonly<{ target: ClaimTarget; owners: ClaimOwner[] }>
  >();
  for (const row of rows) {
    const target: ClaimTarget = {
      relation: "uniques",
      graphId,
      axis: uniquenessAxisFor(row, groups),
      constraintName: row.constraintName,
      key: row.key,
    };
    const identity = targetIdentity(target);
    const entry = byAxis.get(identity) ?? { target, owners: [] };
    const owner: ClaimOwner = {
      concreteKind: row.concreteKind,
      nodeId: row.nodeId,
    };
    if (!entry.owners.some((held) => isSameClaimOwner(held, owner)))
      entry.owners.push(owner);
    byAxis.set(identity, entry);
  }
  return [...byAxis.values()]
    .filter((entry) => entry.owners.length > 1)
    .map((entry) => ({
      family: "nodeUniqueness" as const,
      target: entry.target,
      owners: sortedOwners(entry.owners),
    }));
}

/**
 * Each id live under both kinds of a declared disjoint pair, at the pair axis
 * the claim uses and keyed — as the claim is — on the id itself.
 */
function disjointnessViolations(
  overlaps: readonly DisjointOverlapRow[],
  registry: KindRegistry,
  graphId: string,
): readonly ConstraintFenceViolation[] {
  return overlaps.map((overlap) => ({
    family: "nodeDisjointness" as const,
    target: {
      relation: "uniques" as const,
      graphId,
      axis: disjointnessClaimAxis(overlap.kinds[0], overlap.kinds[1], registry),
      constraintName: DISJOINT_CONSTRAINT_NAME,
      key: overlap.nodeId,
    },
    owners: sortedOwners([
      { concreteKind: overlap.kinds[0], nodeId: overlap.nodeId },
      { concreteKind: overlap.kinds[1], nodeId: overlap.nodeId },
    ]),
  }));
}

type EdgeContentionViolation = Extract<
  ConstraintFenceViolation,
  { family: "edgeCardinality" | "composition" }
>;

/** A contended-edge violation before its holder ids are attached. */
type ContentionWithoutEdges =
  EdgeContentionViolation extends infer Member ?
    Member extends EdgeContentionViolation ?
      Omit<Member, "edgeIds">
    : never
  : never;

/**
 * The plain-valued part of one contended edge axis: the family, the claim
 * row's address, and the edge kind, direction and node(s) it is keyed on as
 * kind names and ids. The row already knows which query found it (`scope` is
 * set only by the composition query), so this never re-derives the family.
 */
function plainContention(
  claim: ClaimEdgeCardinalityParams,
  target: ClaimTarget,
): ContentionWithoutEdges {
  if (claim.scope !== undefined) {
    return {
      family: "composition",
      target,
      part: compositionClaimEndpoints(claim).part,
    };
  }
  const { keyShape } = edgeCardinalitySpec(claim);
  const from = { kind: claim.fromKind, id: claim.fromId };
  const to = { kind: claim.toKind, id: claim.toId };
  return {
    family: "edgeCardinality",
    target,
    edgeKind: claim.edgeKind,
    direction: claim.direction,
    cardinality: claim.cardinality,
    keyedOn:
      keyShape === "from" ? { from }
      : keyShape === "to" ? { to }
      : { from, to },
  };
}

/**
 * Live edges folded onto the cardinality axis each one would claim, reported
 * where an axis carries more than one holder.
 *
 * A row's `scope` — set by the backend loop that queried it, against either
 * the ordinary per-edge-kind axis or the reserved, relation-wide composition
 * axis — is what decides the family and the target, never a re-derivation
 * from the row's own endpoints. Re-deriving it here (via `compositionClaim`)
 * used to fold EVERY row of a composition-realizing edge kind onto the
 * composition axis regardless of which query produced it — collapsing that
 * kind's ordinary-axis violations into the composition group — and to throw
 * on dirty data whose part-side endpoint kind was not a declared part kind.
 * The row already knows which query found it; asking the registry again is a
 * second, disagreeing spelling of the same decision.
 */
function edgeCardinalityViolations(
  rows: readonly ContendedEdgeRow[],
  graphId: string,
): readonly ConstraintFenceViolation[] {
  const byAxis = new Map<
    string,
    Readonly<{
      target: ClaimTarget;
      violation: ContentionWithoutEdges;
      edgeIds: Set<string>;
    }>
  >();
  for (const row of rows) {
    // `scope` is split out and re-added only when defined: `row.scope` is a
    // required-but-nullable field, so a bare `...row` would spell
    // `scope: undefined` explicitly into the object literal below, which
    // `exactOptionalPropertyTypes` refuses for `ClaimEdgeCardinalityParams`'
    // OPTIONAL `scope`.
    const { scope, ...rest } = row;
    const claim = {
      ...rest,
      graphId,
      ...(scope === undefined ? {} : { scope }),
    };
    const target = edgeCardinalityClaimTarget(claim);
    const identity = targetIdentity(target);
    const entry = byAxis.get(identity) ?? {
      target,
      violation: plainContention(claim, target),
      edgeIds: new Set<string>(),
    };
    entry.edgeIds.add(row.edgeId);
    byAxis.set(identity, entry);
  }
  return [...byAxis.values()]
    .filter((entry) => entry.edgeIds.size > 1)
    .map((entry) => ({
      ...entry.violation,
      edgeIds: [...entry.edgeIds].toSorted((left, right) =>
        compareStrings(left, right),
      ),
    }));
}

/** Live edges grouped per edge kind, reported where the kind carries any. */
function edgeEndpointViolations(
  rows: readonly MisassignedEdgeEndpointRow[],
  allowances: readonly EdgeEndpointAllowance[],
): readonly ConstraintFenceViolation[] {
  const allowedPairsByKind = new Map(
    allowances.map((allowance) => [allowance.edgeKind, allowance.allowedPairs]),
  );
  const rowsByKind = groupBy(rows, (row) => row.edgeKind);
  return [...rowsByKind.entries()]
    .toSorted(([left], [right]) => compareStrings(left, right))
    .map(([edgeKind, edgeRows]) => ({
      family: "edgeEndpointAssignability" as const,
      edgeKind,
      allowedPairs: allowedPairsByKind.get(edgeKind) ?? [],
      edges: edgeRows.toSorted((left, right) =>
        compareStrings(left.edgeId, right.edgeId),
      ),
    }));
}

/**
 * The family order for the members with no `target`: after every
 * claim-backed family, in this fixed order between themselves.
 */
const UNTARGETED_FAMILY_ORDER = [
  "edgeEndpointAssignability",
  "edgeAcyclicity",
  "compositionExistence",
  "compositionFutureWindow",
  "compositionWindowOverlap",
] as const;

type ClaimTargetedViolation = Extract<
  ConstraintFenceViolation,
  { target: ClaimTarget }
>;

/**
 * The order claim-backed violations naming ONE target are reported in: the
 * contention first, then the claim findings about that row. Two violations of
 * different families can share a target only through the uniqueness claim
 * audit, whose missing claim and value duplicate name the same owed row.
 */
const CLAIM_FAMILY_ORDER: readonly ClaimTargetedViolation["family"][] = [
  "nodeUniqueness",
  "nodeDisjointness",
  "edgeCardinality",
  "composition",
  "nodeUniquenessClaimStale",
  "nodeUniquenessClaimMissing",
];

/** The owner a claim finding names, so two findings on one row sort stably. */
function claimViolationOwnerKey(violation: ClaimTargetedViolation): string {
  return "owner" in violation ? claimOwnerKey(violation.owner) : "";
}

type UntargetedViolation = Exclude<
  ConstraintFenceViolation,
  ClaimTargetedViolation
>;

/** Narrows to the two claim-backed families, both of which carry `target`. */
function hasClaimTarget(
  violation: ConstraintFenceViolation,
): violation is ClaimTargetedViolation {
  return "target" in violation;
}

/** The key an untargeted violation is ordered by within its own family. */
function untargetedOrderKey(violation: UntargetedViolation): string {
  switch (violation.family) {
    case "edgeEndpointAssignability":
    case "compositionFutureWindow": {
      return violation.edgeKind;
    }
    case "compositionExistence": {
      return violation.partKind;
    }
    case "compositionWindowOverlap": {
      return nodeRefKey({ kind: violation.partKind, id: violation.partId });
    }
    case "edgeAcyclicity": {
      return violation.relation;
    }
  }
}

/**
 * THE canonical order violations are reported in: claim families first
 * (their existing {@link compareClaimTargets} order), then the untargeted
 * families in {@link UNTARGETED_FAMILY_ORDER}, each ordered by its own key
 * (`edgeEndpointAssignability` and `compositionFutureWindow` by edge kind,
 * `compositionExistence` by part kind, `compositionWindowOverlap` by part,
 * `edgeAcyclicity` by relation).
 */
export function compareConstraintFenceViolations(
  left: ConstraintFenceViolation,
  right: ConstraintFenceViolation,
): number {
  if (hasClaimTarget(left)) {
    return hasClaimTarget(right) ?
        compareClaimTargets(left.target, right.target) ||
          CLAIM_FAMILY_ORDER.indexOf(left.family) -
            CLAIM_FAMILY_ORDER.indexOf(right.family) ||
          compareStrings(
            claimViolationOwnerKey(left),
            claimViolationOwnerKey(right),
          )
      : -1;
  }
  if (hasClaimTarget(right)) return 1;

  const leftUntargetedRank = UNTARGETED_FAMILY_ORDER.indexOf(left.family);
  const rightUntargetedRank = UNTARGETED_FAMILY_ORDER.indexOf(right.family);
  if (leftUntargetedRank !== rightUntargetedRank) {
    return leftUntargetedRank - rightUntargetedRank;
  }
  return compareStrings(untargetedOrderKey(left), untargetedOrderKey(right));
}

/** The declarations the audit reads, one list per family. */
function fenceDeclarations(
  graph: GraphDef,
  registry: KindRegistry,
  graphId: string,
): ReadConstraintFenceViolationsParams {
  const uniqueConstraintNames = new Set(
    Object.values(graph.nodes).flatMap((registration) =>
      (registration.unique ?? []).map((constraint) => constraint.name),
    ),
  );
  const edgeCardinalities: readonly EdgeCardinalityDeclaration[] = [
    ...Object.entries(graph.edges).flatMap(
      ([edgeKind, registration]): readonly EdgeCardinalityDeclaration[] =>
        edgeCardinalityAxisReferences(registration).map((ref) => ({
          ...ref,
          edgeKind,
        })),
    ),
    ...compositionEdgeCardinalityDeclarations(registry),
  ];
  const edgeEndpointKinds = buildGraphEdgeKindFacts(graph.edges);
  const edgeEndpointAllowances = [...edgeEndpointKinds.entries()]
    .map(([edgeKind, endpoints]) =>
      expandEdgeEndpointAllowance(edgeKind, endpoints, registry),
    )
    .toSorted((left, right) => compareStrings(left.edgeKind, right.edgeKind));
  return {
    graphId,
    uniqueConstraintNames: [...uniqueConstraintNames],
    disjointKindPairs: registry.disjointKindPairs(),
    edgeCardinalities,
    edgeEndpointAllowances,
  };
}

/**
 * What the audit reads and how it folds the rows.
 *
 * No top-level `graphId`: `declarations.graphId` is the only spelling of
 * which graph this plan reads, so a caller cannot author two graph ids that
 * silently drift out of agreement — the failure mode a second `graphId`
 * field invites the moment a caller sets one and not the other.
 */
export type ConstraintFenceAuditPlan = Readonly<{
  declarations: ReadConstraintFenceViolationsParams;
  uniquenessGroups: readonly UniquenessAxisGroup[];
  /** The registry the verdict is computed against — the PROPOSED one for a probe. */
  registry: KindRegistry;
}>;

/** The narrow backend surface `auditClaimRelations` needs. */
export type ConstraintFenceAuditBackend = Readonly<{
  readConstraintFenceViolations?: GraphBackend["readConstraintFenceViolations"];
}>;

/**
 * THE claim-relation reader. Declarations in, violations out: what the
 * backend's `readConstraintFenceViolations` port reads from the claim
 * relations (contended uniqueness, disjointness and edge-cardinality claims)
 * and from edge endpoint rows. One implementation of each of those violation
 * predicates, shared by `verifyConstraintFences` and by the
 * ontology-tightening commit preflight. It is narrower than
 * `verifyConstraintFences` (the whole audit `store.auditConstraintFences()`
 * runs): it does not re-derive a holder's uniqueness key from its stored row
 * ({@link planUniquenessClaimRepair}), nor read acyclicity or composition.
 *
 * @throws ConfigurationError (`CONSTRAINT_FENCE_AUDIT_UNSUPPORTED`) when the
 *   backend cannot run the audit at all, and
 *   (`CONSTRAINT_FENCE_AUDIT_FAMILY_UNSUPPORTED`) when it ran the audit but
 *   the family was asked for and it answered nothing — an empty report there
 *   would be indistinguishable from a clean database, which is the one
 *   answer a diagnostic must never fabricate.
 */
export async function auditClaimRelations(
  backend: ConstraintFenceAuditBackend,
  plan: ConstraintFenceAuditPlan,
): Promise<readonly ConstraintFenceViolation[]> {
  const audit = backend.readConstraintFenceViolations;
  if (audit === undefined) {
    throw new ConfigurationError(
      "This backend cannot audit constraint fences: it does not implement " +
        "`readConstraintFenceViolations`.",
      { code: "CONSTRAINT_FENCE_AUDIT_UNSUPPORTED" },
      {
        suggestion:
          "Run the audit through a backend built by `createSqliteBackend` or " +
          "`createPostgresBackend`, or implement the member.",
      },
    );
  }
  const rows: ConstraintFenceViolationRows = await audit(plan.declarations);

  if (
    (plan.declarations.edgeEndpointAllowances ?? []).length > 0 &&
    rows.misassignedEdgeEndpointRows === undefined
  ) {
    throw new ConfigurationError(
      "This backend's constraint-fence audit does not answer the edge " +
        "endpoint assignability family.",
      {
        code: "CONSTRAINT_FENCE_AUDIT_FAMILY_UNSUPPORTED",
        family: "edgeEndpointAssignability",
      },
      {
        suggestion:
          "Implement `misassignedEdgeEndpointRows` in `readConstraintFenceViolations`, " +
          "or drop the edgeEndpointAllowances declaration if the family is not needed.",
      },
    );
  }

  return [
    ...uniquenessViolations(
      rows.contendedUniqueRows,
      plan.uniquenessGroups,
      plan.declarations.graphId,
    ),
    ...disjointnessViolations(
      rows.disjointOverlaps,
      plan.registry,
      plan.declarations.graphId,
    ),
    ...edgeCardinalityViolations(
      rows.contendedEdgeRows,
      plan.declarations.graphId,
    ),
    ...edgeEndpointViolations(
      rows.misassignedEdgeEndpointRows ?? [],
      plan.declarations.edgeEndpointAllowances ?? [],
    ),
  ].toSorted(compareConstraintFenceViolations);
}

/**
 * THE fence audit. Reads only; reports every claim axis whose population
 * already carries more than one live claimant, every edge kind whose live
 * rows sit outside every declared endpoint pair, every acyclic relation
 * already carrying a cycle, every live required part with no live whole,
 * every composition row whose window starts or ends later than now, every
 * part whose composition edges' valid-time windows overlap, and every
 * uniqueness claim that no longer fences its holder's value
 * ({@link planUniquenessClaimRepair}, whose value duplicates join the
 * `nodeUniqueness` family).
 *
 * The `edgeAcyclicity` family does NOT go through
 * `readConstraintFenceViolations` (the backend port every other family
 * reads through): that port is a row-shape port for non-recursive families
 * — "one statement with a correlated EXISTS" per family — and putting the
 * recursive predicate behind it would create a second implementation of "is
 * there a cycle", the write path's and the backend's. It instead runs
 * `readEdgeAcyclicityViolations` directly through `context.backend.execute`,
 * which every `GraphBackend` has.
 */
export async function verifyConstraintFences(
  context: VerifyConstraintFencesContext,
): Promise<ConstraintFenceReport> {
  const audited = await auditClaimRelations(context.backend, {
    declarations: fenceDeclarations(
      context.graph,
      context.registry,
      context.graphId,
    ),
    uniquenessGroups: uniquenessAxisGroups(context.graph, context.registry),
    registry: context.registry,
  });
  const uniquenessPlan = await planUniquenessClaimRepair(context);
  const claimBacked = withUniquenessClaimAudit(audited, uniquenessPlan);

  const acyclicRelations = acyclicEdgeRelations(
    context.graph,
    context.registry,
  );
  const acyclicity =
    acyclicRelations.length === 0 ?
      []
    : await readEdgeAcyclicityViolations(
        {
          graphId: context.graphId,
          registry: context.registry,
          schema: createSqlSchema(context.backend.tableNames),
          dialect: getDialect(context.backend.dialect),
          target: context.backend,
          operation: "verifyConstraintFences",
        },
        acyclicRelations,
      );

  // Required-existence parts, graph-wide (not delta-scoped: this is a
  // live-graph audit, not a commit preflight).
  const compositionExistence = await compositionExistenceViolations(
    context.registry,
    context.backend,
    context.graphId,
    requiredCompositionPartKinds(context.registry),
    context.batchPointRead,
  );

  // Graph-wide over every realizing edge kind, for the same reason.
  const compositionFutureWindow = await compositionFutureWindowViolations(
    context.backend,
    context.graphId,
    context.registry.compositionEdgeKinds(),
  );

  const compositionWindowOverlap = await compositionWindowOverlapViolations(
    context.registry,
    context.backend,
    context.graphId,
    context.registry.compositionEdgeKinds(),
  );

  return {
    violations: [
      ...claimBacked,
      ...acyclicity,
      ...compositionExistence,
      ...compositionFutureWindow,
      ...compositionWindowOverlap,
    ].toSorted(compareConstraintFenceViolations),
    declaration: context.declaration,
    unaudited: uniquenessPlan.unaudited,
  };
}

/**
 * Folds the uniqueness claim audit into the claim-relation audit's report:
 * each value two live holders store becomes a `nodeUniqueness` violation (or
 * joins the one the claim relation already shows for that row, owners
 * merged), and every stale and missing claim is reported as its own finding.
 */
function withUniquenessClaimAudit(
  audited: readonly ConstraintFenceViolation[],
  plan: UniquenessClaimPlan,
): readonly ConstraintFenceViolation[] {
  const duplicateByTarget = new Map(
    plan.duplicates.map((duplicate) => [
      targetIdentity(duplicate.target),
      duplicate,
    ]),
  );
  const merged = audited.map((violation) => {
    if (violation.family !== "nodeUniqueness") return violation;
    const identity = targetIdentity(violation.target);
    const duplicate = duplicateByTarget.get(identity);
    if (duplicate === undefined) return violation;
    duplicateByTarget.delete(identity);
    const owners = [...violation.owners];
    for (const owner of duplicate.owners) {
      if (!owners.some((held) => isSameClaimOwner(held, owner)))
        owners.push(owner);
    }
    return { ...violation, owners: sortedOwners(owners) };
  });
  return [
    ...merged,
    ...[...duplicateByTarget.values()].map(
      (duplicate): ConstraintFenceViolation => ({
        family: "nodeUniqueness",
        target: duplicate.target,
        owners: duplicate.owners,
      }),
    ),
    ...plan.findings.map((entry) => entry.finding),
    ...plan.unowned,
  ];
}

/**
 * The `compositionWindowOverlap` family: one violation per part whose
 * composition edges' valid-time windows overlap, where one of the overlapping
 * rows is of `edgeKinds` ({@link readCompositionWindowOverlaps} — the same
 * window and the same holder scope the write path judges). Shared by this
 * audit (every realizing edge kind) and the schema-commit preflight (the edge
 * kinds of the pairs a commit adds), against the registry each one reads.
 */
export async function compositionWindowOverlapViolations(
  registry: KindRegistry,
  backend: GraphReadBackend,
  graphId: string,
  edgeKinds: readonly string[],
): Promise<readonly ConstraintFenceViolation[]> {
  if (edgeKinds.length === 0) return [];
  const overlaps = await readCompositionWindowOverlaps(
    registry,
    backend,
    graphId,
    edgeKinds,
  );
  return overlaps.map((overlap) => ({
    family: "compositionWindowOverlap" as const,
    partKind: overlap.part.kind,
    partId: overlap.part.id,
    edgeIds: overlap.edgeIds,
  }));
}

/**
 * The `compositionFutureWindow` family over these realizing edge kinds: one
 * violation per edge kind holding a row whose window starts or ends later
 * than now. "Now" is one read of the clock every composition edge write
 * judges its own window against (`nowIso`), so a row the write path would
 * have admitted at its write is never reported later. Shared by this audit
 * and the schema-commit preflight (`src/schema/tightening-preflight.ts`).
 */
export async function compositionFutureWindowViolations(
  backend: GraphReadBackend,
  graphId: string,
  edgeKinds: readonly string[],
): Promise<readonly ConstraintFenceViolation[]> {
  if (edgeKinds.length === 0) return [];
  const scheduled = await readCompositionFutureWindowEdges(
    backend,
    graphId,
    edgeKinds,
    nowIso(),
  );
  const byEdgeKind = groupBy(scheduled, (edge) => edge.kind);
  return [...byEdgeKind.entries()]
    .map(([edgeKind, edges]) => ({
      family: "compositionFutureWindow" as const,
      edgeKind,
      edgeIds: edges
        .map((edge) => edge.id)
        .toSorted((left, right) => compareStrings(left, right)),
    }))
    .toSorted((left, right) => compareStrings(left.edgeKind, right.edgeKind));
}

/**
 * Groups {@link readCompositionUnattachedParts}' flat result into one
 * `compositionExistence` violation per part kind — mirroring
 * `disjointnessViolations`'/`edgeCardinalityViolations`' own per-axis
 * grouping below, so this family folds through the same shape.
 */
async function compositionExistenceViolations(
  registry: KindRegistry,
  backend: GraphReadBackend,
  graphId: string,
  partKinds: readonly string[],
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>,
): Promise<readonly ConstraintFenceViolation[]> {
  if (partKinds.length === 0) return [];
  const unattached = await readCompositionUnattachedParts(
    registry,
    backend,
    graphId,
    partKinds,
    batchPointRead,
  );
  const byPartKind = groupBy(unattached, (part) => part.kind);
  return [...byPartKind.entries()]
    .map(([partKind, parts]) => ({
      family: "compositionExistence" as const,
      partKind,
      parts,
    }))
    .toSorted((left, right) => compareStrings(left.partKind, right.partKind));
}
