/**
 * Plan-time structural conflicts: refusals a resolved merge plan is certain to
 * meet at apply, raised while the plan is built so `planMerge()` never returns
 * a plan that cannot be applied.
 *
 * A plan is fenced by the target's revision: apply refuses it as stale after
 * any intervening target write. A conflict that the plan's own writes produce
 * against the target's CURRENT rows is therefore not a race the apply might
 * win — the unchanged target refuses it, and the only target write that could
 * resolve it makes the plan stale. Each check here asks the store's own
 * decision about the post-plan state (the claim set an edge write takes, the
 * delete-behavior verdict a node delete reaches, the acyclicity probe) rather
 * than spelling a second copy of it, and turns the refusal that decision
 * would raise into a typed merge conflict.
 *
 * Every check is a {@link PlanStructuralCheck} over one shared
 * {@link PlanStructure}: adding a structural conflict kind is one more function
 * in the planner's check list. Apply still re-verifies every one of them
 * inside its own transaction; these are previews of certain refusals, never
 * the write gate.
 */
import { dispatch } from "../backend/statements";
import { RestrictedDeleteError } from "../errors";
import { withRootRead } from "../store/statements";
import { nowIso, validityWindowCovers } from "../utils/date";
import { hasOwnKey } from "../utils/object";
import { requireDefined } from "../utils/presence";
import {
  AcyclicityMergeConflictError,
  CardinalityMergeConflictError,
  CompositionWindowMergeConflictError,
  InvalidMergePlanError,
  type MergeConflictEdge,
  MergeError,
  RestrictedDeleteMergeConflictError,
} from "./errors";
import { type MergeKey, mergeKey } from "./node-key";
import type {
  MergePlanEdgeUpsert,
  MergePlanEntityRef,
  MergePlanWrites,
} from "./plan-schema";
import {
  acyclicEdgeRelations,
  assertNonEmptyId,
  batchPointReadVerdict,
  type ClaimEdgeCardinalityParams,
  claimRefusalFor,
  claimsInProbeOrder,
  compareCodePoints,
  compositionWindowOverlapError,
  type CompositionWindowTransition,
  type CompositionWindowWrites,
  createSqlSchema,
  edgeCardinalityClaimTarget,
  edgeInsertClaims,
  edgeKindCardinalityDeclarations,
  edgeKindIsInAcyclicRelation,
  edgeKindOwesAnyClaim,
  type EdgeRow,
  getDialect,
  getEdgeRowsByIds,
  type GraphBackend,
  type GraphDef,
  type InsertEdgeParams,
  isNonEmptyId,
  judgeNodeDeleteBehavior,
  type NodeDeletePolicy,
  type ProposedEdgeAcyclicityViolation,
  type ProposedRelationEdge,
  readCompositionWindowConflict,
  readProposedEdgeAcyclicityViolations,
  type Store,
  storeBackend,
  targetIdentity,
} from "./typegraph-internal";

/**
 * The delete policy every merge node delete runs under: delete behavior is
 * enforced, so a `restrict` edge still refuses, while composition parts are
 * left to the plan, which enumerates every one a composition delete would
 * cascade to. Shared by the apply's node deletes and the plan-time
 * {@link restrictedDeleteConflict}, so both reach one verdict.
 */
export const MERGE_NODE_DELETE_POLICY = {
  enforceDeleteBehavior: true,
  cascadeComposition: false,
} as const satisfies NodeDeletePolicy;

/**
 * The node deletes a merge apply runs, in its order: the plan's node
 * deletions, then the delete half of every recreation (an upsert that deletes
 * the live node before writing it again). Both run under
 * {@link MERGE_NODE_DELETE_POLICY}, so each can be refused by its node's
 * delete behavior. The apply's node phase and the plan-time
 * {@link restrictedDeleteConflict} both walk this one sequence.
 */
export function mergeNodeDeleteSequence<
  Ref extends Readonly<{ kind: string; id: string }>,
>(
  deletions: readonly Ref[],
  upserts: readonly (Ref & Readonly<{ recreate?: true | undefined }>)[],
): readonly Ref[] {
  return [
    ...deletions,
    ...upserts.filter((upsert) => upsert.recreate === true),
  ];
}

/** Whether a write states its own end of validity — an instant or an explicit reopening — rather than keeping the stored row's. */
export function statesValidityEnd(
  write: Readonly<{
    validTo?: string | undefined;
    clearValidTo?: boolean | undefined;
  }>,
): boolean {
  return write.validTo !== undefined || write.clearValidTo === true;
}

/**
 * One constrained edge upsert as the row it leaves: its final endpoints and
 * its window, beside the stored row it replaces.
 */
export type PlannedEdgeRow = ProposedRelationEdge &
  Readonly<{
    /**
     * The lower bound the row is left with. An in-place update never moves a
     * stored lower bound, so it keeps the stored row's; an insert or a
     * resurrection leaves the one it states — `null` an explicit unbounded
     * start, `undefined` the instant the write itself stamps — or, for a
     * resurrection that states none, the stored row's.
     */
    validFrom: string | null | undefined;
    /** The stored row this write replaces; absent when the plan inserts it. */
    stored: EdgeRow | undefined;
  }>;

/**
 * The plan's constrained edge writes beside the stored rows they replace or
 * delete — read once by the planner from the target, and again by the apply
 * inside its transaction ({@link readPlannedEdgeRows}).
 */
export type PlannedEdgeRows = Readonly<{
  /**
   * Every edge upsert of a kind some structural rule constrains (an acyclic
   * relation or a claim), at its FINAL endpoints and with the window it
   * leaves on its row: the end the write states, or the stored row's when it
   * states none (a row the target does not hold yet is born open), and the
   * lower bound {@link PlannedEdgeRow.validFrom} describes.
   */
  edgeRows: readonly PlannedEdgeRow[];
  /** The stored rows the plan's edge deletes remove, for a constrained kind. */
  deletedEdgeRows: readonly EdgeRow[];
}>;

/**
 * What every structural check reads: the plan's normalized write view, its
 * constrained edge writes as the rows they leave, and the target's current
 * rows through one cached reader.
 */
export type PlanStructure<G extends GraphDef> = PlannedEdgeRows &
  Readonly<{
    target: Store<G>;
    writes: MergePlanWrites;
    /** Edge ids whose stored state the plan removes or replaces. */
    supersededEdgeIds: ReadonlySet<string>;
    /**
     * Nodes the apply deletes — the plan's deletions and the delete half of its
     * recreations ({@link mergeNodeDeleteSequence}). A stored edge incident to
     * one leaves with it: its delete removes the edge, or refuses, which
     * {@link restrictedDeleteConflict} reports.
     */
    deletedNodes: ReadonlySet<MergeKey>;
    /** The target's live edges incident to one node, read once per node. */
    connectedEdges: (kind: string, id: string) => Promise<readonly EdgeRow[]>;
  }>;

/** One structural rule: the conflict the plan would meet at apply, if any. */
export type PlanStructuralCheck = <G extends GraphDef>(
  structure: PlanStructure<G>,
) => Promise<MergeError | undefined>;

/**
 * Runs `checks` in order over the plan's structure and throws the first
 * conflict any of them finds.
 */
export async function assertPlanStructurallySound<G extends GraphDef>(
  target: Store<G>,
  writes: MergePlanWrites,
  checks: readonly PlanStructuralCheck[],
): Promise<void> {
  const structure = await capturePlanStructure(target, writes);
  for (const check of checks) {
    const conflict = await check(structure);
    if (conflict !== undefined) throw conflict;
  }
}

async function capturePlanStructure<G extends GraphDef>(
  target: Store<G>,
  writes: MergePlanWrites,
): Promise<PlanStructure<G>> {
  const backend = storeBackend(target);
  const connected = new Map<MergeKey, readonly EdgeRow[]>();
  return {
    target,
    writes,
    ...(await readPlannedEdgeRows(target, backend, writes)),
    supersededEdgeIds: new Set([
      ...writes.edgeDeletes.map((deletion) => deletion.id),
      ...writes.edgeUpserts.map((upsert) => upsert.id),
    ]),
    deletedNodes: new Set(
      mergeNodeDeleteSequence(writes.nodeDeletes, writes.nodeUpserts).map(
        (deletion) => mergeKey(deletion.kind, deletion.id),
      ),
    ),
    connectedEdges: async (kind, id) => {
      const key = mergeKey(kind, id);
      const cached = connected.get(key);
      if (cached !== undefined) return cached;
      const rows = await withRootRead(target, (operation) =>
        dispatch(operation, "findEdgesConnectedTo", {
          graphId: target.graphId,
          nodeKind: kind,
          nodeId: id,
        }),
      );
      connected.set(key, rows);
      return rows;
    },
  };
}

/**
 * The plan's constrained edge writes as the rows they leave, beside the rows
 * `backend` stores for them now. THE one reader of that pairing: the planner
 * reads it from the target, and the apply re-reads it inside its transaction,
 * so both judge and order the same writes against the same kind of evidence.
 */
export async function readPlannedEdgeRows<G extends GraphDef>(
  target: Store<G>,
  reader: Readonly<Pick<GraphBackend, "getEdge" | "getEdges">>,
  writes: MergePlanWrites,
): Promise<PlannedEdgeRows> {
  const constrained = writes.edgeUpserts.filter((upsert) =>
    edgeKindIsStructurallyConstrained(target, upsert.kind),
  );
  const constrainedDeletes = writes.edgeDeletes.filter((deletion) =>
    edgeKindIsStructurallyConstrained(target, deletion.kind),
  );
  const storedRows = await getEdgeRowsByIds(
    reader,
    batchPointReadVerdict(storeBackend(target)),
    target.graphId,
    [
      ...constrained.map((upsert) => upsert.id),
      ...constrainedDeletes.map((deletion) => deletion.id),
    ],
  );
  return {
    edgeRows: constrained.map((upsert) =>
      plannedEdgeRow(upsert, storedRows.get(upsert.id)),
    ),
    deletedEdgeRows: constrainedDeletes.flatMap((deletion) => {
      const stored = storedRows.get(deletion.id);
      return stored === undefined ? [] : [stored];
    }),
  };
}

function edgeKindIsStructurallyConstrained<G extends GraphDef>(
  target: Store<G>,
  edgeKind: string,
): boolean {
  return (
    edgeKindIsInAcyclicRelation(target.graph, target.registry, edgeKind) ||
    edgeKindOwesAnyClaim(
      target.registry,
      edgeKindCardinalityDeclarations(target.graph, edgeKind),
      edgeKind,
    )
  );
}

function plannedEdgeRow(
  upsert: MergePlanEdgeUpsert,
  stored: EdgeRow | undefined,
): PlannedEdgeRow {
  const appliesStatedValidFrom =
    stored === undefined || stored.deleted_at !== undefined;
  return {
    edgeId: upsert.id,
    edgeKind: upsert.kind,
    fromKind: upsert.from.kind,
    fromId: upsert.from.id,
    toKind: upsert.to.kind,
    toId: upsert.to.id,
    validTo: statesValidityEnd(upsert) ? upsert.validTo : stored?.valid_to,
    validFrom:
      appliesStatedValidFrom && upsert.validFrom !== undefined ?
        upsert.validFrom
      : stored?.valid_from,
    stored,
  };
}

function storedEdgeRow(row: EdgeRow): ProposedRelationEdge {
  return {
    edgeId: row.id,
    edgeKind: row.kind,
    fromKind: row.from_kind,
    fromId: row.from_id,
    toKind: row.to_kind,
    toId: row.to_id,
    validTo: row.valid_to,
  };
}

function conflictEdge(row: ProposedRelationEdge): MergeConflictEdge {
  return {
    edgeId: row.edgeId,
    edgeKind: row.edgeKind,
    fromKind: row.fromKind,
    fromId: row.fromId,
    toKind: row.toKind,
    toId: row.toId,
  };
}

function emptyEntityIdCause(
  entityType: "node" | "edge" | undefined,
  kind?: string,
): unknown {
  try {
    assertNonEmptyId("", "id", {
      ...(entityType === undefined ? {} : { entityType }),
      ...(kind === undefined ? {} : { kind }),
    });
  } catch (error) {
    return error;
  }
  return undefined;
}

function emptyEdgeIdCause(edgeKind?: string): unknown {
  return emptyEntityIdCause("edge", edgeKind);
}

function emptyEdgeIdSuggestion(kind: string): string {
  return (
    `Re-key the legacy empty-ID "${kind}" edge on its source branch before merging: ` +
    `read it via edges.${kind}.find() (capturing endpoints, props, and validity bounds; pass validFrom: edge.meta.validFrom ?? null so an unbounded lower bound stays unbounded instead of stamping now, and carry validTo when set). ` +
    `For unconstrained edges, create the replacement with a non-empty ID via edges.${kind}.create() carrying validFrom: edge.meta.validFrom ?? null and validTo, ` +
    `then remove the legacy row via edges.${kind}.delete(edge.id) or hardDelete(edge.id). ` +
    `For constrained non-composition edges (such as oneActive/unique cardinality or matchIdentity, excluding required composition edges), run inside store.transaction(): ` +
    `remove the legacy row first (delete(edge.id) for oneActive, or hardDelete(edge.id) when unique/one/matchIdentity slots include soft-deleted rows) ` +
    `and then recreate it via edges.${kind}.create() with the captured props, validFrom: edge.meta.validFrom ?? null, and validTo. ` +
    `For required composition edges (where deleting the attachment directly throws CompositionExistenceError), either ` +
    `export the branch with exportGraph(branch.store, { includeTemporal: true }), replace the empty edge ID, import into a fresh store with importGraph(), and merge with the original branch base; ` +
    `or inside store.transaction() hardDelete the attached part node and recreate it via nodes.<Part>.create() with its original id, props, validity bounds, and partOf: { whole, via, props, validFrom: edge.meta.validFrom ?? null, validTo: edge.meta.validTo } (reattaching any other edges on that part). ` +
    `Then plan or run the merge again.`
  );
}

function edgeUpsertToConflictEdge(
  upsert: MergePlanEdgeUpsert,
): MergeConflictEdge {
  return {
    edgeId: upsert.id,
    edgeKind: upsert.kind,
    fromKind: upsert.from.kind,
    fromId: upsert.from.id,
    toKind: upsert.to.kind,
    toId: upsert.to.id,
  };
}

/**
 * Whether the plan would create a new edge with an empty ID (`""`) on a target
 * that does not already hold one. Legacy databases created before non-empty
 * edge IDs were enforced may carry a branch-only `""` edge; updating a
 * pre-existing target `""` edge in place stays allowed on direct merges,
 * whereas creating a new `""` edge on the target is refused by
 * {@link assertNonEmptyId} at apply time (and cannot be serialized into a wire
 * merge plan artifact).
 *
 * Surfacing the refusal during planning — before any write transaction opens
 * and before artifact serialization — gives callers a typed
 * {@link InvalidMergePlanError} naming the offending edge and the concrete
 * recovery steps on the source branch.
 */
export async function emptyEdgeIdConflict<G extends GraphDef>(
  structure: PlanStructure<G>,
): Promise<MergeError | undefined> {
  const emptyIdUpserts = structure.writes.edgeUpserts.filter(
    (upsert) => !isNonEmptyId(upsert.id),
  );
  if (emptyIdUpserts.length === 0) return undefined;

  const { target } = structure;
  const stored = await withRootRead(target, (operation) =>
    dispatch(operation, "getEdge", target.graphId, ""),
  );
  if (stored !== undefined) return undefined;

  const [first] = emptyIdUpserts;
  if (first === undefined) return undefined;
  const edges = emptyIdUpserts.map((upsert) =>
    edgeUpsertToConflictEdge(upsert),
  );
  return new InvalidMergePlanError(
    `The merge plan would create a new "${first.kind}" edge (${first.from.kind}:${first.from.id} -> ${first.to.kind}:${first.to.id}) with an empty ID (""), which the target store refuses.`,
    {
      cause: emptyEdgeIdCause(first.kind),
      details: {
        reason: "emptyEdgeId",
        edge: edges[0],
        edges,
      },
      suggestion: emptyEdgeIdSuggestion(first.kind),
    },
  );
}

type ArtifactReviewEmptyIdFields = Readonly<{
  dropped: readonly Readonly<{
    kind: "node" | "edge" | "identity";
    id: string;
    reason: string;
  }>[];
  validityEnds: readonly Readonly<{
    entity: "node" | "edge";
    kind: string;
    id: string;
  }>[];
  conflicts: readonly Readonly<{
    entityId: string;
    kind: string;
  }>[];
  deleteModifyConflicts: readonly Readonly<{
    entityId: string;
    kind: string;
  }>[];
  edgeKinds?: ReadonlySet<string>;
  nodeKinds?: ReadonlySet<string>;
}>;

function emptyReviewEntityConflictError(
  section: "review.conflicts" | "review.deleteModifyConflicts",
  label: "property conflict" | "delete/modify conflict",
  entry: Readonly<{ entityId: string; kind: string }>,
  review: ArtifactReviewEmptyIdFields,
): InvalidMergePlanError {
  const isKnownEdge =
    review.edgeKinds?.has(entry.kind) === true &&
    review.nodeKinds?.has(entry.kind) !== true;
  const isKnownNode =
    review.nodeKinds?.has(entry.kind) === true &&
    review.edgeKinds?.has(entry.kind) !== true;

  if (isKnownEdge) {
    return new InvalidMergePlanError(
      `The merge plan artifact cannot serialize a ${label} for legacy "${entry.kind}" edge with an empty ID ("") in ${section}.`,
      {
        cause: emptyEdgeIdCause(entry.kind),
        details: {
          reason: "emptyEdgeId",
          section,
          edge: { edgeId: entry.entityId, edgeKind: entry.kind },
        },
        suggestion:
          `${emptyEdgeIdSuggestion(entry.kind)} ` +
          "Or apply via direct merge() if the empty-ID edge already exists on the target.",
      },
    );
  }
  if (isKnownNode) {
    return new InvalidMergePlanError(
      `The merge plan artifact cannot serialize a ${label} for legacy "${entry.kind}" node with an empty ID ("") in ${section}.`,
      {
        cause: emptyEntityIdCause("node", entry.kind),
        details: {
          reason: "emptyNodeId",
          section,
          node: { nodeId: entry.entityId, nodeKind: entry.kind },
        },
        suggestion:
          `Remove or re-key the legacy empty-ID "${entry.kind}" node on its source branch via nodes.${entry.kind} before planning a serialized merge artifact, ` +
          "or apply via direct merge().",
      },
    );
  }
  return new InvalidMergePlanError(
    `The merge plan artifact cannot serialize a ${label} for legacy "${entry.kind}" record with an empty ID ("") in ${section}.`,
    {
      cause: emptyEntityIdCause(undefined, entry.kind),
      details: {
        reason: "emptyEntityId",
        section,
        entity: { id: entry.entityId, kind: entry.kind },
      },
      suggestion:
        `Remove or re-key the legacy empty-ID "${entry.kind}" record on its source branch before planning a serialized merge artifact, ` +
        "or apply via direct merge().",
    },
  );
}

/**
 * Checks whether a resolved write set or review section carries any legacy
 * empty-ID edge entry that cannot be serialized into the merge plan wire
 * format (`nonEmptyStringSchema`). Used at artifact construction time so even
 * an inherited or dropped legacy `""` edge surfaces a typed
 * {@link InvalidMergePlanError} with recovery guidance rather than a raw
 * schema-validation error wrapped in a generic {@link MergeError}.
 */
export function emptyEdgeIdArtifactConflict(
  writes: MergePlanWrites,
  review?: ArtifactReviewEmptyIdFields,
): InvalidMergePlanError | undefined {
  const emptyUpsert = writes.edgeUpserts.find(
    (upsert) => !isNonEmptyId(upsert.id),
  );
  if (emptyUpsert !== undefined) {
    const edges = writes.edgeUpserts
      .filter((upsert) => !isNonEmptyId(upsert.id))
      .map((upsert) => edgeUpsertToConflictEdge(upsert));
    return new InvalidMergePlanError(
      `The merge plan artifact cannot serialize legacy "${emptyUpsert.kind}" edge (${emptyUpsert.from.kind}:${emptyUpsert.from.id} -> ${emptyUpsert.to.kind}:${emptyUpsert.to.id}) with an empty ID ("").`,
      {
        cause: emptyEdgeIdCause(emptyUpsert.kind),
        details: {
          reason: "emptyEdgeId",
          edge: edges[0],
          edges,
        },
        suggestion:
          `${emptyEdgeIdSuggestion(emptyUpsert.kind)} ` +
          "If the empty-ID edge already exists on the target and must be updated in place without re-keying, apply via direct merge() instead of a serialized plan artifact.",
      },
    );
  }
  const emptyDelete: MergePlanEntityRef | undefined = writes.edgeDeletes.find(
    (deletion) => !isNonEmptyId(deletion.id),
  );
  if (emptyDelete !== undefined) {
    return new InvalidMergePlanError(
      `The merge plan artifact cannot serialize deletion of legacy "${emptyDelete.kind}" edge with an empty ID ("").`,
      {
        cause: emptyEdgeIdCause(emptyDelete.kind),
        details: {
          reason: "emptyEdgeId",
          edge: { edgeId: emptyDelete.id, edgeKind: emptyDelete.kind },
        },
        suggestion: `Remove the legacy empty-ID "${emptyDelete.kind}" edge directly on the target (or apply via direct merge()) before planning a serialized merge artifact.`,
      },
    );
  }
  if (review !== undefined) {
    const emptyDropped = review.dropped.find(
      (entry) => entry.kind === "edge" && !isNonEmptyId(entry.id),
    );
    if (emptyDropped !== undefined) {
      return new InvalidMergePlanError(
        `The merge plan artifact cannot serialize a dropped legacy edge with an empty ID ("") in review.dropped (${emptyDropped.reason}).`,
        {
          cause: emptyEdgeIdCause(),
          details: {
            reason: "emptyEdgeId",
            section: "review.dropped",
            edge: { edgeId: emptyDropped.id },
            dropReason: emptyDropped.reason,
          },
          suggestion:
            "Remove or re-key the legacy empty-ID edge on its source branch before planning a serialized merge artifact, or apply via direct merge().",
        },
      );
    }
    const emptyValidityEnd = review.validityEnds.find(
      (entry) => entry.entity === "edge" && !isNonEmptyId(entry.id),
    );
    if (emptyValidityEnd !== undefined) {
      return new InvalidMergePlanError(
        `The merge plan artifact cannot serialize a validity-end entry for legacy "${emptyValidityEnd.kind}" edge with an empty ID ("") in review.validityEnds.`,
        {
          cause: emptyEdgeIdCause(emptyValidityEnd.kind),
          details: {
            reason: "emptyEdgeId",
            section: "review.validityEnds",
            edge: {
              edgeId: emptyValidityEnd.id,
              edgeKind: emptyValidityEnd.kind,
            },
          },
          suggestion:
            `${emptyEdgeIdSuggestion(emptyValidityEnd.kind)} ` +
            "Or apply via direct merge() if the empty-ID edge already exists on the target.",
        },
      );
    }
    const emptyConflict = review.conflicts.find(
      (entry) => !isNonEmptyId(entry.entityId),
    );
    if (emptyConflict !== undefined) {
      return emptyReviewEntityConflictError(
        "review.conflicts",
        "property conflict",
        emptyConflict,
        review,
      );
    }
    const emptyDeleteModify = review.deleteModifyConflicts.find(
      (entry) => !isNonEmptyId(entry.entityId),
    );
    if (emptyDeleteModify !== undefined) {
      return emptyReviewEntityConflictError(
        "review.deleteModifyConflicts",
        "delete/modify conflict",
        emptyDeleteModify,
        review,
      );
    }
  }
  return undefined;
}

/**
 * Does the plan's edge writes — layered onto the target's current live edges,
 * less the edges the same plan deletes or rewrites — close a cycle in a
 * declared-acyclic relation. Apply removes those edges before it writes, so a
 * reversal or re-rooting inside the relation is judged by the DAG it
 * produces, not by rows that will be gone.
 *
 * Lock-free (`readProposedEdgeAcyclicityViolations`): the commit re-verifies
 * under the per-graph write lock and stays the sole authority.
 */
export async function acyclicityConflict<G extends GraphDef>(
  structure: PlanStructure<G>,
): Promise<MergeError | undefined> {
  const { target } = structure;
  if (acyclicEdgeRelations(target.graph, target.registry).length === 0) {
    return undefined;
  }
  const proposed = structure.edgeRows.filter((row) =>
    edgeKindIsInAcyclicRelation(target.graph, target.registry, row.edgeKind),
  );
  if (proposed.length === 0) return undefined;

  const backend = storeBackend(target);
  const violations = await readProposedEdgeAcyclicityViolations(
    {
      graphId: target.graphId,
      registry: target.registry,
      schema: createSqlSchema(backend.tableNames),
      dialect: getDialect(backend.dialect),
      target: backend,
      operation: "mergePlanAcyclicity",
    },
    target.graph,
    proposed,
    // Every stored row the plan rewrites is replaced by its proposed state
    // (or dropped, when that state is no member), and every row it deletes is
    // gone: the walk judges the relation the plan produces.
    [
      ...structure.writes.edgeDeletes.map((deletion) => deletion.id),
      ...proposed.map((edge) => edge.edgeId),
    ],
  );
  if (violations.length === 0) return undefined;
  return acyclicityMergeConflict(
    violations,
    new Map(proposed.map((edge) => [edge.edgeId, edge] as const)),
  );
}

/**
 * Builds the typed conflict from the first violated relation. A plan can
 * violate several relations at once (for example when composition relations
 * overlap), so every other violated relation is named in
 * `details.additionalRelations` without complicating the primary message.
 */
function acyclicityMergeConflict(
  violations: readonly ProposedEdgeAcyclicityViolation[],
  proposedById: ReadonlyMap<string, ProposedRelationEdge>,
): AcyclicityMergeConflictError {
  const [firstViolation, ...remaining] = violations;
  if (firstViolation === undefined) {
    throw new MergeError(
      "acyclicityMergeConflict called with no violations — this is a defect in the caller, not a real conflict.",
    );
  }
  const edges = firstViolation.edgeIds.map((edgeId) =>
    conflictEdge(requireDefined(proposedById.get(edgeId))),
  );
  const describedEdges = edges
    .map(
      (edge) =>
        `${edge.edgeKind} ${edge.fromKind}:${edge.fromId} -> ${edge.toKind}:${edge.toId}`,
    )
    .join(", ");
  return new AcyclicityMergeConflictError(
    `The merge plan would close a cycle in acyclic relation "${firstViolation.relation}": ${describedEdges}.`,
    {
      cause: firstViolation.witnessFailure,
      details: {
        relation: firstViolation.relation,
        edges,
        ...(firstViolation.witness === undefined ?
          {}
        : { witness: firstViolation.witness }),
        ...(remaining.length === 0 ?
          {}
        : {
            additionalRelations: remaining.map((violation) => ({
              relation: violation.relation,
              edgeIds: violation.edgeIds,
            })),
          }),
      },
    },
  );
}

/**
 * Whether the plan leaves two live edges holding one claim: a part's one
 * whole across every composition edge kind, or one declared `cardinality` /
 * `targetCardinality` slot. The claims are the ones each edge row takes in
 * the state the plan leaves it in ({@link edgeInsertClaims} — the claim set
 * every store edge write takes, with its born-ended and active-only
 * exemptions), compared by the claim row they reserve
 * ({@link edgeCardinalityClaimTarget}), which is the store's own fence: two
 * holders of one claim row is what the store refuses.
 *
 * The incumbent is the target row the plan leaves in place, or else the
 * plan's earlier row in edge-id order. A target row the plan deletes or
 * rewrites is judged in its planned state, and one incident to a node the
 * plan deletes leaves with that node (or the delete refuses, which
 * {@link restrictedDeleteConflict} reports). Rows are visited in edge-id
 * order and each row's claims in the store's probe order (composition first),
 * so the conflict named does not depend on branch order.
 */
export async function edgeClaimConflict<G extends GraphDef>(
  structure: PlanStructure<G>,
): Promise<MergeError | undefined> {
  const plannedHolders = new Map<string, ProposedRelationEdge>();
  const rows = structure.edgeRows.toSorted((left, right) =>
    compareCodePoints(left.edgeId, right.edgeId),
  );
  for (const row of rows) {
    for (const claim of claimsInProbeOrder(rowClaims(structure, row))) {
      const claimKey = claimIdentity(claim);
      const incumbent =
        (await storedClaimHolder(structure, claim, claimKey)) ??
        plannedHolders.get(claimKey);
      if (incumbent !== undefined) {
        return new CardinalityMergeConflictError(
          claimRefusalFor(claim, incumbent.edgeId),
          [conflictEdge(incumbent), conflictEdge(row)],
        );
      }
      plannedHolders.set(claimKey, row);
    }
  }
  return undefined;
}

function rowClaims<G extends GraphDef>(
  structure: PlanStructure<G>,
  row: ProposedRelationEdge,
): readonly ClaimEdgeCardinalityParams[] {
  const { target } = structure;
  return edgeInsertClaims(
    target.registry,
    edgeKindCardinalityDeclarations(target.graph, row.edgeKind),
    {
      graphId: target.graphId,
      id: row.edgeId,
      kind: row.edgeKind,
      fromKind: row.fromKind,
      fromId: row.fromId,
      toKind: row.toKind,
      toId: row.toId,
      ...(row.validTo === undefined ? {} : { validTo: row.validTo }),
    },
  );
}

function claimIdentity(claim: ClaimEdgeCardinalityParams): string {
  return targetIdentity(edgeCardinalityClaimTarget(claim));
}

/**
 * The target row the plan leaves in place that holds the same claim row as
 * `claim`, lowest edge id first. A claim's key always includes the endpoint
 * on its `direction` side — the source for a source axis (and the pair a
 * `unique` axis keys on), the target for a target axis, the part for a
 * composition claim — so that endpoint's incident edges are every candidate.
 */
async function storedClaimHolder<G extends GraphDef>(
  structure: PlanStructure<G>,
  claim: ClaimEdgeCardinalityParams,
  claimKey: string,
): Promise<ProposedRelationEdge | undefined> {
  const [kind, id] =
    claim.direction === "source" ?
      [claim.fromKind, claim.fromId]
    : [claim.toKind, claim.toId];
  const holders = (await structure.connectedEdges(kind, id))
    .filter(
      (row) =>
        !structure.supersededEdgeIds.has(row.id) &&
        !structure.deletedNodes.has(mergeKey(row.from_kind, row.from_id)) &&
        !structure.deletedNodes.has(mergeKey(row.to_kind, row.to_id)),
    )
    .map((row) => storedEdgeRow(row))
    .filter((row) =>
      rowClaims(structure, row).some(
        (held) => claimIdentity(held) === claimKey,
      ),
    )
    .toSorted((left, right) => compareCodePoints(left.edgeId, right.edgeId));
  return holders[0];
}

/**
 * Whether a node the apply deletes would be refused by its own delete
 * behavior: an `onDelete: "restrict"` node (the default) that keeps a
 * non-composition edge the plan does not delete. Every node delete counts —
 * a plan deletion and the delete half of a recreation alike
 * ({@link mergeNodeDeleteSequence}). The verdict is the store's
 * ({@link judgeNodeDeleteBehavior}), reached in the apply's order — the plan's
 * edge deletes land first, and every earlier node delete's `cascade` /
 * `disconnect` removals are consumed before the next node is judged — under
 * the apply's own {@link MERGE_NODE_DELETE_POLICY}.
 */
export async function restrictedDeleteConflict<G extends GraphDef>(
  structure: PlanStructure<G>,
): Promise<MergeError | undefined> {
  const { target } = structure;
  const consumedEdgeIds = new Set(
    structure.writes.edgeDeletes.map((deletion) => deletion.id),
  );
  const connectedEdgesReader = {
    findEdgesConnectedTo: (
      params: Readonly<{ nodeKind: string; nodeId: string }>,
    ) => structure.connectedEdges(params.nodeKind, params.nodeId),
  };
  for (const deletion of mergeNodeDeleteSequence(
    structure.writes.nodeDeletes,
    structure.writes.nodeUpserts,
  )) {
    try {
      const verdict = await judgeNodeDeleteBehavior(
        { graphId: target.graphId, registry: target.registry },
        {
          kind: deletion.kind,
          id: deletion.id,
          onDelete:
            hasOwnKey(target.graph.nodes, deletion.kind) ?
              target.graph.nodes[deletion.kind]?.onDelete
            : undefined,
        },
        connectedEdgesReader,
        { ...MERGE_NODE_DELETE_POLICY, consumedEdgeIds },
      );
      for (const edgeId of verdict.removedEdgeIds) consumedEdgeIds.add(edgeId);
    } catch (error) {
      if (error instanceof RestrictedDeleteError) {
        return new RestrictedDeleteMergeConflictError(error);
      }
      throw error;
    }
  }
  return undefined;
}

/**
 * Whether the write leaves its row holding no instant the stored row did not
 * already hold: an end or a shortening of a live row's window, or a write
 * that leaves the window as it is. Such a write only RELEASES what the row
 * held — a claim, a slot, a membership window — so the apply lands it before
 * every write that may take what it releases. An insert, a resurrection, a
 * reopening or a widening brings the row instants it did not hold, and so is
 * a claim, whether or not it states an end: a row inserted already ended
 * still claims its window.
 */
export function plannedEdgeWriteOnlyReleases(row: PlannedEdgeRow): boolean {
  const { stored } = row;
  if (stored === undefined || stored.deleted_at !== undefined) return false;
  return validityWindowCovers(
    { validFrom: stored.valid_from, validTo: stored.valid_to },
    { validFrom: row.validFrom ?? undefined, validTo: row.validTo },
  );
}

/**
 * Every composition-row write of the plan, as the composition window decision
 * reads one frame's writes: each upsert as an insert or a revision of its
 * stored row, each edge delete as a revision whose row is deleted (at
 * `operationInstant`). THE one builder of the plan's composition write set:
 * the planner judges it ({@link compositionWindowConflict}) and the apply
 * decides it again, fenced, inside its transaction, so the two hand the
 * decision the same writes.
 */
export function compositionWindowWriteSet<G extends GraphDef>(
  target: Store<G>,
  rows: PlannedEdgeRows,
  operationInstant: string,
): Required<CompositionWindowWrites> {
  const { registry } = target;
  const inserts: InsertEdgeParams[] = [];
  const revisions: CompositionWindowTransition[] = [];
  for (const row of rows.edgeRows) {
    if (!registry.isCompositionEdge(row.edgeKind)) continue;
    if (row.stored === undefined) {
      inserts.push({
        graphId: target.graphId,
        id: row.edgeId,
        kind: row.edgeKind,
        fromKind: row.fromKind,
        fromId: row.fromId,
        toKind: row.toKind,
        toId: row.toId,
        props: {},
        ...(row.validFrom === undefined ? {} : { validFrom: row.validFrom }),
        ...(row.validTo === undefined ? {} : { validTo: row.validTo }),
      });
      continue;
    }
    revisions.push({
      before: row.stored,
      after: {
        id: row.edgeId,
        kind: row.edgeKind,
        from_kind: row.fromKind,
        from_id: row.fromId,
        to_kind: row.toKind,
        to_id: row.toId,
        valid_from: row.validFrom ?? undefined,
        valid_to: row.validTo,
        deleted_at: undefined,
      },
    });
  }
  for (const stored of rows.deletedEdgeRows) {
    if (!registry.isCompositionEdge(stored.kind)) continue;
    revisions.push({
      before: stored,
      after: { ...stored, deleted_at: stored.deleted_at ?? operationInstant },
    });
  }
  return { inserts, revisions };
}

/**
 * Whether the plan leaves one part of a `population: "oneActive"` pair with
 * two composition windows that share an instant — history two sides
 * contributed, or a side's history overlapping the target's. The verdict is
 * the composition lane's own ({@link readCompositionWindowConflict}), given
 * the plan's whole composition write set ({@link compositionWindowWriteSet})
 * in ONE call so it judges the state the plan leaves. The refusal carries
 * the store's own `CompositionError` (`"windowOverlap"`) as its `cause`.
 */
export async function compositionWindowConflict<G extends GraphDef>(
  structure: PlanStructure<G>,
): Promise<MergeError | undefined> {
  const { target } = structure;
  const { registry } = target;
  const operationInstant = nowIso();
  const writes = compositionWindowWriteSet(target, structure, operationInstant);
  if (writes.inserts.length === 0 && writes.revisions.length === 0) {
    return undefined;
  }
  const conflict = await readCompositionWindowConflict(
    registry,
    storeBackend(target),
    target.graphId,
    writes,
    { operationInstant },
  );
  if (conflict === undefined) return undefined;
  return new CompositionWindowMergeConflictError(
    compositionWindowOverlapError(registry, conflict),
    [conflict.incumbent, conflict.proposed].map((edge) => ({
      edgeId: edge.id,
      edgeKind: edge.kind,
      fromKind: edge.from_kind,
      fromId: edge.from_id,
      toKind: edge.to_kind,
      toId: edge.to_id,
    })),
  );
}
