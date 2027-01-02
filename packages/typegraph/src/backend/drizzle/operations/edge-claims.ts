import { getTableName, type SQL, sql } from "drizzle-orm";

import { sql as fragmentSql } from "../../../query/sql-fragment";
import { type RowMembership } from "../../../registry/row-membership";
import {
  axisRowMembership,
  edgeCardinalityAxisName,
  type EdgeCardinalityAxisRef,
  edgeCardinalityClaimTarget,
  type EdgeCardinalitySpec,
  edgeCardinalitySpec,
} from "../../../store/claims/edge-claims";
import { resolveStampedValidityLowerBound } from "../../../utils/date";
import type {
  ClaimEdgeCardinalityParams,
  CompositionClaimScope,
  InsertEdgeParams,
  PurgeEdgeClaimsParams,
  SchemaWriteFenceParams,
  SqlDialect,
} from "../../types";
import { buildLiveEndpointPredicate, liveEndpointLockOrder } from "./edges";
import {
  castBoundValueForColumn,
  codePointOrderKey,
  edgeColumnList,
  qualifiedColumn,
  quotedColumn,
  quotedTableName,
  type RowLockClause,
  sqlNull,
  type Tables,
} from "./shared";
import { type Bindable } from "./statement-templates";

/**
 * WHERE a claim statement reads the per-edge values its predicates compare
 * against.
 *
 * A single-row statement binds them as parameters; a batch statement reads
 * them as columns of the `proposed` relation it drives from. Every claim
 * predicate below is rendered from this record and nothing else, so the two
 * families cannot decide an axis differently — the batch path is a change of
 * where the values come from, never of what they mean.
 */
type ClaimValueSource = Readonly<{
  graphId: SQL;
  edgeId: SQL;
  edgeKind: SQL;
  fromKind: SQL;
  fromId: SQL;
  toKind: SQL;
  toId: SQL;
}>;

/** The values a claim on one edge's axis binds. */
export type EdgeClaimValues = Pick<
  ClaimEdgeCardinalityParams,
  "graphId" | "edgeId" | "edgeKind" | "fromKind" | "fromId" | "toKind" | "toId"
> &
  Readonly<{ axis: string; key: string; timestamp: string }>;

export function edgeClaimValues(
  params: ClaimEdgeCardinalityParams,
  timestamp: string,
): EdgeClaimValues {
  const { axis, key } = edgeCardinalityClaimTarget(params);
  return {
    graphId: params.graphId,
    axis,
    key,
    edgeId: params.edgeId,
    edgeKind: params.edgeKind,
    fromKind: params.fromKind,
    fromId: params.fromId,
    toKind: params.toKind,
    toId: params.toId,
    timestamp,
  };
}

function boundClaimValues(
  params: Bindable<Omit<EdgeClaimValues, "axis" | "key" | "timestamp">>,
): ClaimValueSource {
  return {
    graphId: sql`${params.graphId}`,
    edgeId: sql`${params.edgeId}`,
    edgeKind: sql`${params.edgeKind}`,
    fromKind: sql`${params.fromKind}`,
    fromId: sql`${params.fromId}`,
    toKind: sql`${params.toKind}`,
    toId: sql`${params.toId}`,
  };
}

/**
 * The relation a batch claim statement drives from: one row per proposed edge,
 * carrying its axis, its key, and every value the predicates compare against.
 *
 * This is the whole point of the batch shape. Spelling one predicate arm per
 * proposed row instead produces a statement whose executor state — two
 * `EXISTS` and one `NOT EXISTS` subplan per arm — grows with the chunk, so a
 * chunk the bind budget permits takes minutes and gigabytes and runs long
 * stretches without reaching a cancellation check. Driving from a relation
 * gives the planner ONE plan whose per-row work is an index probe.
 */
const PROPOSED_RELATION = "proposed";

const PROPOSED_COLUMNS = {
  graphId: "graph_id",
  axis: "axis",
  key: "key",
  edgeId: "edge_id",
  edgeKind: "edge_kind",
  fromKind: "from_kind",
  fromId: "from_id",
  toKind: "to_kind",
  toId: "to_id",
} as const;

type ProposedColumn = keyof typeof PROPOSED_COLUMNS;

const PROPOSED_RELATION_REF: SQL = sql.raw(`"${PROPOSED_RELATION}"`);

const PROPOSED_COLUMN_ORDER = [
  "graphId",
  "axis",
  "key",
  "edgeId",
  "edgeKind",
  "fromKind",
  "fromId",
  "toKind",
  "toId",
] as const satisfies readonly ProposedColumn[];

/**
 * How many bind parameters one proposed row costs. Read by the caller that
 * chunks a claim batch against the backend's bind budget; asserted against the
 * rendered statements by `tests/atomic-edge-claim-relation.test.ts` so the two
 * cannot drift.
 */
export const ATOMIC_EDGE_CLAIM_PROPOSED_COLUMN_COUNT =
  PROPOSED_COLUMN_ORDER.length;

function proposedValue(column: ProposedColumn): SQL {
  return qualifiedColumn(PROPOSED_RELATION, { name: PROPOSED_COLUMNS[column] });
}

const PROPOSED_CLAIM_VALUES: ClaimValueSource = {
  graphId: proposedValue("graphId"),
  edgeId: proposedValue("edgeId"),
  edgeKind: proposedValue("edgeKind"),
  fromKind: proposedValue("fromKind"),
  fromId: proposedValue("fromId"),
  toKind: proposedValue("toKind"),
  toId: proposedValue("toId"),
};

/**
 * The column each proposed value is CAST to. PostgreSQL resolves a `VALUES`
 * relation's column types from its literals, and a bound parameter carries
 * none, so an uncast relation would compare `unknown` against a stored column
 * and lose every index probe this shape exists to gain.
 */
function proposedColumnTypeSources(
  tables: Tables,
): Readonly<Record<ProposedColumn, Readonly<{ getSQLType: () => string }>>> {
  const { edgeClaims, edges } = tables;
  return {
    graphId: edgeClaims.graphId,
    axis: edgeClaims.axis,
    key: edgeClaims.key,
    edgeId: edgeClaims.edgeId,
    edgeKind: edges.kind,
    fromKind: edges.fromKind,
    fromId: edges.fromId,
    toKind: edges.toKind,
    toId: edges.toId,
  };
}

function proposedRelationCte(
  tables: Tables,
  entries: readonly ClaimEdgeCardinalityParams[],
): SQL {
  const columnTypes = proposedColumnTypeSources(tables);
  const header = sql.raw(
    PROPOSED_COLUMN_ORDER.map((column) => `"${PROPOSED_COLUMNS[column]}"`).join(
      ", ",
    ),
  );
  const rows = entries.map((entry) => {
    const target = edgeCardinalityClaimTarget(entry);
    const values: Readonly<Record<ProposedColumn, string>> = {
      graphId: entry.graphId,
      axis: target.axis,
      key: target.key,
      edgeId: entry.edgeId,
      edgeKind: entry.edgeKind,
      fromKind: entry.fromKind,
      fromId: entry.fromId,
      toKind: entry.toKind,
      toId: entry.toId,
    };
    return sql`(${sql.join(
      PROPOSED_COLUMN_ORDER.map((column) =>
        castBoundValueForColumn(columnTypes[column], values[column]),
      ),
      sql`, `,
    )})`;
  });
  return sql`
    ${PROPOSED_RELATION_REF} (${header}) AS (
      VALUES ${sql.join(rows, sql`, `)}
    )
  `;
}

/**
 * The axis a claim statement's holder predicate is rendered from: the declared
 * population, plus the composition scope when the axis is the reserved
 * relation-wide one. Predicate SHAPE — never a per-row value — which is why it
 * is a group key below rather than a column of the `proposed` relation.
 */
type ClaimHolderAxis = EdgeCardinalityAxisRef &
  Readonly<{ scope?: CompositionClaimScope }>;

/**
 * What distinguishes two claims whose predicates cannot share one statement.
 *
 * The claim predicates are shaped by {@link EdgeCardinalitySpec} — which
 * endpoints the axis key covers, and what a holder must still be, both read
 * off the axis NAME, so a source axis and a target axis of the same
 * cardinality are different shapes — and, for a composition claim, by the
 * oriented holder kinds its scope names. None of that is a value, so it
 * cannot ride in the `proposed` relation without becoming an OR-guarded term
 * the planner can no longer seek on, which is the cost the relation shape
 * exists to remove.
 *
 * The scope's holders enter the key IN ORDER, because that is the order
 * {@link claimHolderTerms} renders its arms in: two entries share a statement
 * only when that statement's text is the one both of them need.
 */
export function claimPredicateShapeKey(entry: ClaimHolderAxis): string {
  return JSON.stringify([
    edgeCardinalityAxisName(entry),
    entry.scope?.kind,
    entry.scope?.holders.map((holder) => [holder.partSide, holder.edgeKind]),
  ]);
}

/**
 * Splits a chunk into the groups that can share one statement.
 *
 * One statement per distinct predicate shape keeps every term index-seekable;
 * a chunk of one edge kind, the ordinary case, still renders exactly one.
 *
 * First-appearance order, so a rendered program is deterministic.
 */
function groupEntriesByPredicateShape(
  entries: readonly ClaimEdgeCardinalityParams[],
): readonly (readonly ClaimEdgeCardinalityParams[])[] {
  const groups = new Map<string, ClaimEdgeCardinalityParams[]>();
  for (const entry of entries) {
    const shapeKey = claimPredicateShapeKey(entry);
    const group = groups.get(shapeKey);
    if (group === undefined) groups.set(shapeKey, [entry]);
    else group.push(entry);
  }
  return [...groups.values()];
}

/**
 * The group's shape witness: the entry whose axis ref and composition scope
 * every other entry in the group shares by construction
 * ({@link claimPredicateShapeKey}).
 *
 * The axis itself rather than a spec derived from it, because the holder
 * predicate reads both halves of the shape — the spec's `keyShape` and
 * `holderLiveness`, and the scope's oriented holder kinds — and
 * {@link claimHolderTerms} is the one function allowed to fold them.
 */
function axisOf(
  entries: readonly ClaimEdgeCardinalityParams[],
): ClaimHolderAxis {
  const [first] = entries;
  if (first === undefined) {
    throw new TypeError("A claim group is never empty.");
  }
  return first;
}

/**
 * The endpoint columns an endpoint term compares against: a write's bound
 * literals, a batch statement's `proposed` columns, or — for the read-only
 * audit — the outer row's own qualified columns. Narrower than
 * {@link ClaimValueSource} so the compiler, not a comment, is what proves this
 * fold reads no other field.
 */
type EndpointValueSource = Pick<
  ClaimValueSource,
  "fromKind" | "fromId" | "toKind" | "toId"
>;

/**
 * The endpoint terms {@link EdgeCardinalitySpec.keyShape} says a predicate
 * must read: from-terms for `"from"`, to-terms for `"to"`, both for
 * `"fromAndTo"`. The one renderer of that fold, so a source-axis predicate, a
 * target-axis predicate and the read-only audit's correlated peer test cannot
 * spell two different subsets of these columns.
 */
export function endpointTerms(
  edgesName: string,
  edges: Tables["edges"],
  keyShape: EdgeCardinalitySpec["keyShape"],
  values: EndpointValueSource,
): SQL {
  const fromTerms =
    keyShape === "from" || keyShape === "fromAndTo" ?
      sql` AND ${qualifiedColumn(edgesName, edges.fromKind)} = ${values.fromKind} AND ${qualifiedColumn(edgesName, edges.fromId)} = ${values.fromId}`
    : sql``;
  const toTerms =
    keyShape === "to" || keyShape === "fromAndTo" ?
      sql` AND ${qualifiedColumn(edgesName, edges.toKind)} = ${values.toKind} AND ${qualifiedColumn(edgesName, edges.toId)} = ${values.toId}`
    : sql``;
  return sql`${fromTerms}${toTerms}`;
}

/**
 * Where a composition arm reads the PART's identity, for the one caller that
 * cannot supply a {@link ClaimValueSource}: the read-only audit
 * ({@link file://./constraint-fence-audit.ts
 * buildContendedCompositionEdgeRowAudit}) correlates its peer test to the
 * OUTER row's own qualified part columns rather than to a write's bound
 * literal. Distinct from `ClaimValueSource` so the compiler, not a comment, is
 * what proves that branch reads no other field — the audit has no `edgeKind`,
 * no endpoint tuple and no edge id to offer.
 */
type ClaimPartIdentity = Readonly<{ part: Readonly<{ kind: SQL; id: SQL }> }>;

/**
 * THE rows that can hold this claim: which edge kinds, and — for a
 * composition claim — on which endpoint. The one owner of that decision, so
 * {@link competingLiveEdgePredicate}, {@link recordedClaimHolderIsLivePredicate}
 * and the read-only audit's correlated peer test
 * ({@link file://./constraint-fence-audit.ts
 * buildContendedCompositionEdgeRowAudit}) cannot render two different
 * answers to "does this row hold the axis this claim contends for".
 *
 * The values come from {@link ClaimValueSource}, so the single-row statements
 * (which bind them) and the batch statements (which read them off the
 * `proposed` relation) get the same predicate from the same renderer.
 *
 * `scope === undefined` (the ordinary case): `kind = values.edgeKind`, plus
 * the endpoint terms {@link endpointTerms} renders off `keyShape`.
 *
 * `scope !== undefined` (a composition claim): the claim's key is the PART's
 * identity regardless of which orientation wrote it, so a holder is any row
 * of ANY holder edge kind whose PART-side endpoint matches that identity — an
 * OR over the two oriented arms `scope.holders` carries:
 * `kind IN (fromSideKinds) AND from_kind/from_id = the part` for a
 * `partSide: "from"` holder, `kind IN (toSideKinds) AND to_kind/to_id = the
 * part` for a `partSide: "to"` one. This is what lets `chapterOf`
 * (`Chapter -> Book`, part `from`) and `includedIn` (`Anthology -> Chapter`,
 * part `to`) contend for the SAME Chapter's one whole even though they are
 * different edge kinds in different orientations.
 *
 * A {@link ClaimPartIdentity} in place of the value source overrides where the
 * part's own kind and id come from: every write-path caller passes values, and
 * the part is then the `fromKind`/`fromId` or `toKind`/`toId` the axis keys on;
 * the correlated audit instead passes the OUTER row's own qualified columns, so
 * the peer test reads "matches the part THIS row names" rather than a literal
 * captured ahead of time. The two overloads are what let that caller pass a
 * scope-only axis with no values at all, rather than fabricating placeholders
 * for fields the branch never reads.
 *
 * Because the holder kinds and the key shape are predicate SHAPE rather than
 * values, a batch statement renders this fragment ONCE for its whole group —
 * see {@link claimPredicateShapeKey}.
 */
export function claimHolderTerms(
  edgesName: string,
  edges: Tables["edges"],
  axis: ClaimHolderAxis,
  values: ClaimValueSource,
): SQL;
export function claimHolderTerms(
  edgesName: string,
  edges: Tables["edges"],
  axis: EdgeCardinalityAxisRef & Readonly<{ scope: CompositionClaimScope }>,
  values: ClaimPartIdentity,
): SQL;
export function claimHolderTerms(
  edgesName: string,
  edges: Tables["edges"],
  axis: ClaimHolderAxis,
  values: ClaimValueSource | ClaimPartIdentity,
): SQL {
  const spec = edgeCardinalitySpec(axis);
  if (axis.scope === undefined) {
    // The first overload guarantees a full value source whenever `scope` is
    // absent — the ordinary claim shape, whose predicate reads the edge kind
    // and the endpoints its key covers.
    const bound = values as ClaimValueSource;
    return sql`${qualifiedColumn(edgesName, edges.kind)} = ${bound.edgeKind}${endpointTerms(edgesName, edges, spec.keyShape, bound)}`;
  }
  const part =
    "part" in values ?
      values.part
    : {
        kind: partEndpoint(spec.keyShape, values.fromKind, values.toKind),
        id: partEndpoint(spec.keyShape, values.fromId, values.toId),
      };
  // One arm per ORIENTED side, always `from` before `to`, so two axes whose
  // holders agree render the identical statement text regardless of the order
  // `scope.holders` lists them in.
  const sides = [
    { partSide: "from", kindColumn: edges.fromKind, idColumn: edges.fromId },
    { partSide: "to", kindColumn: edges.toKind, idColumn: edges.toId },
  ] as const;
  const arms: SQL[] = [];
  for (const side of sides) {
    const sideKinds = axis.scope.holders
      .filter((holder) => holder.partSide === side.partSide)
      .map((holder) => holder.edgeKind);
    if (sideKinds.length === 0) continue;
    arms.push(sql`
      (
            ${qualifiedColumn(edgesName, edges.kind)} IN (${sql.join(
              sideKinds.map((kind) => sql`${kind}`),
              sql`, `,
            )})
            AND ${qualifiedColumn(edgesName, side.kindColumn)} = ${part.kind}
            AND ${qualifiedColumn(edgesName, side.idColumn)} = ${part.id}
          )
    `);
  }
  // A composition claim always names its own edge kind on the matching side
  // (`compositionClaim`, `src/store/claims/composition-claims.ts`), so
  // `arms` is never empty in practice; the fallback keeps this total rather
  // than emitting invalid SQL for a hand-built axis with no holders.
  return arms.length === 0 ? sql`FALSE` : sql`(${sql.join(arms, sql` OR `)})`;
}

/**
 * Which of an axis's two endpoint values is the PART its key covers: `from`
 * for a `"from"`-keyed axis, `to` otherwise. The one decision the write-path
 * fence and the correlated audit both read, so they cannot pick opposite
 * sides.
 */
export function partEndpoint<From, To>(
  keyShape: EdgeCardinalitySpec["keyShape"],
  from: From,
  to: To,
): From | To {
  return keyShape === "from" ? from : to;
}

/**
 * What a member of a cardinality population must still BE: the SQL rendering
 * of `membershipCountsRow` under the axis's {@link axisRowMembership}
 * rule — an `"openRows"` population additionally requires an open validity
 * window. Rendered for the outer row and for the correlated peer from the
 * same ternary, so the two sides of one statement cannot disagree.
 *
 * The second of the rule's two SQL renderings, beside
 * `compileEdgeMembershipFilters` (`src/query/compiler/temporal.ts`), and
 * deliberately not routed through it: that one renders a relation of several
 * edge kinds — a per-kind guard on each `"openRows"` kind, its own
 * `deleted_at` term, a read coordinate's instant and recorded narrowing — as
 * TypeGraph SQL fragments, while this one renders one axis's population, whose
 * statement already pins the edge kind and the `deleted_at` term, as a Drizzle
 * fragment over the backend's own table objects on the claim hot path. Both
 * read the same {@link RowMembership} value, so neither can choose its own
 * rule.
 */
export function holderLivenessTerm(
  membership: RowMembership,
  relation: string,
  edges: Tables["edges"],
): SQL {
  return membership === "openRows" ?
      sql` AND ${qualifiedColumn(relation, edges.validTo)} IS NULL`
    : sql.empty();
}

/**
 * The live entity predicate a claim guards, excluding the proposed holder.
 * Both the guarded lock and guarded takeover use this exact fragment so the
 * fast path cannot disagree about what constitutes a claimless incumbent.
 */
function competingLiveEdgePredicate(
  tables: Tables,
  values: ClaimValueSource,
  axis: ClaimHolderAxis,
): SQL {
  const { edges } = tables;
  const edgesName = getTableName(edges);
  const activeTerm = holderLivenessTerm(
    axisRowMembership(axis),
    edgesName,
    edges,
  );

  return sql`
    ${qualifiedColumn(edgesName, edges.graphId)} = ${values.graphId}
      AND ${qualifiedColumn(edgesName, edges.id)} <> ${values.edgeId}
      AND ${qualifiedColumn(edgesName, edges.deletedAt)} IS NULL
      AND ${claimHolderTerms(edgesName, edges, axis, values)}${activeTerm}
  `;
}

function proposedEndpointsLivePredicate(
  tables: Tables,
  values: ClaimValueSource,
): SQL {
  const { nodes } = tables;
  return sql`
    EXISTS (
      SELECT 1 FROM ${nodes} AS "from_node"
      WHERE ${qualifiedColumn("from_node", nodes.graphId)} = ${values.graphId}
        AND ${qualifiedColumn("from_node", nodes.kind)} = ${values.fromKind}
        AND ${qualifiedColumn("from_node", nodes.id)} = ${values.fromId}
        AND ${qualifiedColumn("from_node", nodes.deletedAt)} IS NULL
    )
    AND EXISTS (
      SELECT 1 FROM ${nodes} AS "to_node"
      WHERE ${qualifiedColumn("to_node", nodes.graphId)} = ${values.graphId}
        AND ${qualifiedColumn("to_node", nodes.kind)} = ${values.toKind}
        AND ${qualifiedColumn("to_node", nodes.id)} = ${values.toId}
        AND ${qualifiedColumn("to_node", nodes.deletedAt)} IS NULL
    )
  `;
}

function schemaFenceCte(
  tables: Tables,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): SQL {
  const { schemaVersions } = tables;
  return sql`
    "schema_fence" AS (
      SELECT ${schemaVersions.version}
      FROM ${schemaVersions}
      WHERE ${schemaVersions.graphId} = ${schemaFence.graphId}
        AND ${schemaVersions.version} = ${schemaFence.expectedVersion}
        AND ${schemaVersions.isActive} = TRUE
      ${schemaLockClause}
    )
  `;
}

/**
 * Whether the edge a claim row NAMES is still an edge that claim describes.
 *
 * Correlated to the claim relation, not to a bound id: a claim is stale
 * exactly when its recorded holder no longer satisfies this, which is what
 * makes an abandoned claim self-healing without any release path having run.
 */
function recordedClaimHolderIsLivePredicate(
  tables: Tables,
  values: ClaimValueSource,
  axis: ClaimHolderAxis,
): SQL {
  const { edgeClaims, edges } = tables;
  const claimsName = getTableName(edgeClaims);
  const edgesName = getTableName(edges);
  const activeTerm = holderLivenessTerm(
    axisRowMembership(axis),
    edgesName,
    edges,
  );
  return sql`
    ${qualifiedColumn(edgesName, edges.graphId)} = ${qualifiedColumn(claimsName, edgeClaims.graphId)}
      AND ${qualifiedColumn(edgesName, edges.id)} = ${qualifiedColumn(claimsName, edgeClaims.edgeId)}
      AND ${qualifiedColumn(edgesName, edges.deletedAt)} IS NULL
      AND ${claimHolderTerms(edgesName, edges, axis, values)}${activeTerm}
  `;
}

/**
 * Removes stale foreign holders before the guarded edge rows are inserted.
 * The schema and endpoint gates ensure a stale fence remains a side-effect-free
 * no-op; a later edge refusal rolls this mutation back with the whole program.
 *
 * One statement per predicate-shape group; see
 * {@link groupEntriesByPredicateShape}.
 *
 * The `stale` CTE names its projection distinctly (`stale_graph_id`, …): the
 * row-value comparison the DELETE ends with is against the target relation's
 * OWN columns, whatever a custom table calls them, and must not resolve to the
 * CTE's.
 */
export function buildDeleteStaleAtomicEdgeClaims(
  tables: Tables,
  entries: readonly ClaimEdgeCardinalityParams[],
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): readonly SQL[] {
  const { edgeClaims, edges } = tables;
  const claimsName = getTableName(edgeClaims);
  const values = PROPOSED_CLAIM_VALUES;
  return groupEntriesByPredicateShape(entries).map((group) => {
    const axis = axisOf(group);
    return sql`
      WITH ${schemaFenceCte(tables, schemaFence, schemaLockClause)},
      ${proposedRelationCte(tables, group)},
      "stale" AS (
        SELECT
          ${qualifiedColumn(claimsName, edgeClaims.graphId)} AS "stale_graph_id",
          ${qualifiedColumn(claimsName, edgeClaims.axis)} AS "stale_axis",
          ${qualifiedColumn(claimsName, edgeClaims.key)} AS "stale_key"
        FROM ${edgeClaims}
        JOIN ${PROPOSED_RELATION_REF}
          ON ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${values.graphId}
          AND ${qualifiedColumn(claimsName, edgeClaims.axis)} = ${proposedValue("axis")}
          AND ${qualifiedColumn(claimsName, edgeClaims.key)} = ${proposedValue("key")}
        WHERE ${qualifiedColumn(claimsName, edgeClaims.edgeId)} <> ${values.edgeId}
          AND EXISTS (SELECT 1 FROM "schema_fence")
          AND ${proposedEndpointsLivePredicate(tables, values)}
          AND NOT EXISTS (
            SELECT 1 FROM ${edges}
            WHERE ${recordedClaimHolderIsLivePredicate(tables, values, axis)}
          )
      )
      DELETE FROM ${edgeClaims}
      WHERE (
        ${quotedColumn(edgeClaims.graphId)},
        ${quotedColumn(edgeClaims.axis)},
        ${quotedColumn(edgeClaims.key)}
      ) IN (SELECT "stale_graph_id", "stale_axis", "stale_key" FROM "stale")
    `;
  });
}

/**
 * Acquires every still-unowned axis before inserting the guarded edge rows.
 *
 * One statement per predicate-shape group; see
 * {@link groupEntriesByPredicateShape}.
 */
export function buildAcquireAtomicEdgeClaims(
  tables: Tables,
  entries: readonly ClaimEdgeCardinalityParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): readonly SQL[] {
  const { edgeClaims, edges } = tables;
  const columns = sql.raw(
    `"${edgeClaims.graphId.name}", "${edgeClaims.axis.name}", "${edgeClaims.key.name}", "${edgeClaims.edgeId.name}", "${edgeClaims.updatedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${edgeClaims.graphId.name}", "${edgeClaims.axis.name}", "${edgeClaims.key.name}"`,
  );
  const values = PROPOSED_CLAIM_VALUES;
  return groupEntriesByPredicateShape(entries).map((group) => {
    const axis = axisOf(group);
    return sql`
      WITH ${schemaFenceCte(tables, schemaFence, schemaLockClause)},
      ${proposedRelationCte(tables, group)}
      INSERT INTO ${edgeClaims} (${columns})
      SELECT
        ${values.graphId},
        ${proposedValue("axis")},
        ${proposedValue("key")},
        ${values.edgeId},
        ${castBoundValueForColumn(edgeClaims.updatedAt, timestamp)}
      FROM "schema_fence" CROSS JOIN ${PROPOSED_RELATION_REF}
      WHERE ${proposedEndpointsLivePredicate(tables, values)}
        AND NOT EXISTS (
          SELECT 1 FROM ${edges}
          WHERE ${competingLiveEdgePredicate(tables, values, axis)}
        )
      ON CONFLICT (${conflictColumns}) DO NOTHING
    `;
  });
}

/**
 * Aborts the atomic transport when any proposed edge does not own its declared
 * axis. The NULL axis is an internal sentinel classified at the backend seam;
 * the surrounding native transaction rolls the earlier claim mutations back.
 *
 * The projection aliases name the target columns. INSERT maps positionally and
 * ignores them, but they are what makes this statement identifiable as the
 * refusal leg in a rendered program — the backend tests discriminate the three
 * claim phases by them.
 *
 * One statement per predicate-shape group; see
 * {@link groupEntriesByPredicateShape}.
 */
export function buildAssertAtomicEdgeClaimsOwned(
  tables: Tables,
  entries: readonly ClaimEdgeCardinalityParams[],
  timestamp: string,
  schemaFence: SchemaWriteFenceParams,
  schemaLockClause: SQL,
): readonly SQL[] {
  const { edgeClaims } = tables;
  const claimsName = getTableName(edgeClaims);
  const columns = sql.raw(
    `"${edgeClaims.graphId.name}", "${edgeClaims.axis.name}", "${edgeClaims.key.name}", "${edgeClaims.edgeId.name}", "${edgeClaims.updatedAt.name}"`,
  );
  const values = PROPOSED_CLAIM_VALUES;
  return groupEntriesByPredicateShape(entries).map(
    (group) => sql`
      WITH ${schemaFenceCte(tables, schemaFence, schemaLockClause)},
      ${proposedRelationCte(tables, group)}
      INSERT INTO ${edgeClaims} (${columns})
      SELECT
        ${values.graphId} AS graph_id,
        ${castBoundValueForColumn(edgeClaims.axis, sql.raw("NULL"))} AS axis,
        ${proposedValue("key")} AS key,
        ${values.edgeId} AS edge_id,
        ${castBoundValueForColumn(edgeClaims.updatedAt, timestamp)} AS updated_at
      FROM "schema_fence" CROSS JOIN ${PROPOSED_RELATION_REF}
      WHERE ${proposedEndpointsLivePredicate(tables, values)}
        AND NOT EXISTS (
          SELECT 1 FROM ${edgeClaims}
          WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${values.graphId}
            AND ${qualifiedColumn(claimsName, edgeClaims.axis)} = ${proposedValue("axis")}
            AND ${qualifiedColumn(claimsName, edgeClaims.key)} = ${proposedValue("key")}
            AND ${qualifiedColumn(claimsName, edgeClaims.edgeId)} = ${values.edgeId}
        )
      LIMIT 1
    `,
  );
}

/**
 * Statement 1 — create-or-lock, decision-free.
 *
 * Its only job is to make the row exist, take its row lock, and report the
 * COMMITTED holder. The `DO UPDATE SET updated_at = <existing>.updated_at` is a
 * deliberate no-op write: it is what makes a conflicting row lock and report
 * itself through RETURNING, which a bare `DO NOTHING` would not. This is the
 * same statement shape `insertUnique` already uses, through the same
 * existing-row qualification, so it introduces no new dialect surface.
 *
 * A returned holder equal to the proposed edge means this writer owns the axis
 * and is done. Any other holder is decided by {@link buildTakeOverEdgeClaim},
 * against a FRESH snapshot — deciding inside this statement would read the
 * pre-lock snapshot of the edges relation and accept two concurrent writers.
 */
export function buildLockEdgeClaims(
  tables: Tables,
  entries: readonly ClaimEdgeCardinalityParams[],
  timestamp: string,
): SQL {
  const { edgeClaims } = tables;
  const claimsName = getTableName(edgeClaims);

  const columns = sql.raw(
    `"${edgeClaims.graphId.name}", "${edgeClaims.axis.name}", "${edgeClaims.key.name}", "${edgeClaims.edgeId.name}", "${edgeClaims.updatedAt.name}"`,
  );
  const conflictColumns = sql.raw(
    `"${edgeClaims.graphId.name}", "${edgeClaims.axis.name}", "${edgeClaims.key.name}"`,
  );
  const valueRows = sql.join(
    entries.map((entry) => {
      const target = edgeCardinalityClaimTarget(entry);
      return sql`(${entry.graphId}, ${target.axis}, ${target.key}, ${entry.edgeId}, ${timestamp})`;
    }),
    sql`, `,
  );

  return sql`
    INSERT INTO ${edgeClaims} (${columns})
    VALUES ${valueRows}
    ON CONFLICT (${conflictColumns})
    DO UPDATE SET ${quotedColumn(edgeClaims.updatedAt)} = ${qualifiedColumn(claimsName, edgeClaims.updatedAt)}
    RETURNING
      ${quotedColumn(edgeClaims.axis)} as axis,
      ${quotedColumn(edgeClaims.key)} as key,
      ${quotedColumn(edgeClaims.edgeId)} as holder_edge_id
  `;
}

/** Incumbent order shared by both incumbent readers: code point, on every engine. */
function incumbentOrder(tables: Tables, dialect: SqlDialect): SQL {
  const { edges } = tables;
  const relation = getTableName(edges).replaceAll('"', '""');
  const column = edges.id.name.replaceAll('"', '""');
  return codePointOrderKey(
    fragmentSql.raw(`"${relation}"."${column}"`),
    dialect,
  );
}

/**
 * The batch counterpart of {@link buildLockEdgeClaimGuarded}'s
 * `incumbent_edge_id`:
 * every proposed claim whose axis a live edge OTHER than the proposed one
 * already occupies, with that incumbent's id.
 *
 * {@link buildLockEdgeClaims} reports only the claim relation's holder, so a
 * live edge that never wrote a claim row — one that predates the declaration
 * fencing its axis — is invisible to it. Rendered from
 * {@link competingLiveEdgePredicate}, the fragment the single-row guard reads,
 * so the two paths cannot disagree about what an incumbent is. Issued after
 * the lock, it reads a snapshot that includes every claimant the lock waited
 * on.
 *
 * Ordered by incumbent id in code-point order on both engines, so a caller keeping the first row per axis reports
 * a deterministic one. One statement per predicate-shape group; see
 * {@link groupEntriesByPredicateShape}.
 */
export function buildReadEdgeClaimIncumbents(
  tables: Tables,
  dialect: SqlDialect,
  entries: readonly ClaimEdgeCardinalityParams[],
): readonly SQL[] {
  const { edges } = tables;
  const edgesName = getTableName(edges);
  const values = PROPOSED_CLAIM_VALUES;
  return groupEntriesByPredicateShape(entries).map((group) => {
    const axis = axisOf(group);
    return sql`
      WITH ${proposedRelationCte(tables, group)}
      SELECT
        ${proposedValue("axis")} AS axis,
        ${proposedValue("key")} AS key,
        ${qualifiedColumn(edgesName, edges.id)} AS incumbent_edge_id
      FROM ${PROPOSED_RELATION_REF}
      JOIN ${edges} ON ${competingLiveEdgePredicate(tables, values, axis)}
      ORDER BY ${incumbentOrder(tables, dialect)}
    `;
  });
}

/**
 * Single-row create-or-lock with an entity-relation guard in its RETURNING
 * projection. The upsert first establishes the cardinality-axis row lock; its
 * returned holder resolves concurrent claimants, while `incumbent_edge_id`
 * names the live edge already occupying the axis — including one imported or
 * written before the claim relation existed — ordered by id exactly as
 * {@link buildReadEdgeClaimIncumbents} reports it.
 *
 * A matching row with the proposed id is excluded. That is the legitimate
 * resurrection/reopen case: the same edge is reclaiming the same axis.
 * PostgreSQL's READ COMMITTED snapshot does not refresh this subquery after an
 * `ON CONFLICT` wait. Managed constrained writes consume the probe-folding
 * contract only while holding TypeGraph's graph advisory lock, so committed
 * preexisting rows are visible and peers cannot publish a claimless row during
 * this statement. Claim-aware writers outside that lock still serialize on the
 * returned claim holder. A direct writer that bypasses both TypeGraph's lock
 * and its claim relation is outside the enforceable cardinality contract.
 */
export function buildLockEdgeClaimGuarded(
  tables: Tables,
  axis: ClaimHolderAxis,
  values: Bindable<EdgeClaimValues>,
): SQL {
  const { edgeClaims, edges } = tables;
  const claimsName = getTableName(edgeClaims);

  return sql`
    INSERT INTO ${edgeClaims} (
      ${sql.identifier(edgeClaims.graphId.name)},
      ${sql.identifier(edgeClaims.axis.name)},
      ${sql.identifier(edgeClaims.key.name)},
      ${sql.identifier(edgeClaims.edgeId.name)},
      ${sql.identifier(edgeClaims.updatedAt.name)}
    )
    SELECT
      ${values.graphId}, ${values.axis}, ${values.key}, ${values.edgeId}, ${values.timestamp}
    WHERE NOT EXISTS (
      SELECT 1 FROM ${edges}
      WHERE ${competingLiveEdgePredicate(tables, boundClaimValues(values), axis)}
    )
    ON CONFLICT (
      ${sql.identifier(edgeClaims.graphId.name)},
      ${sql.identifier(edgeClaims.axis.name)},
      ${sql.identifier(edgeClaims.key.name)}
    ) DO UPDATE SET
      ${quotedColumn(edgeClaims.updatedAt)} = ${qualifiedColumn(claimsName, edgeClaims.updatedAt)}
    RETURNING
      ${quotedColumn(edgeClaims.edgeId)} AS holder_edge_id
  `;
}

/**
 * Endpoint-dependent constrained edge write.
 *
 * The endpoint CTE is deliberately the dependency of the claim INSERT. An
 * unavailable endpoint therefore produces no claim row and no claim refresh.
 * A foreign claim is reported, not taken over: PostgreSQL data-modifying CTEs
 * share one snapshot, so stale-holder takeover remains a separate fresh
 * statement in the caller.
 */
export function buildInsertEdgeIfEndpointsLiveWithCardinalityClaim(
  tables: Tables,
  params: InsertEdgeParams,
  claim: ClaimEdgeCardinalityParams,
  timestamp: string,
  endpointLock: RowLockClause,
): SQL {
  const { edgeClaims, edges, nodes } = tables;
  const claimsName = getTableName(edgeClaims);
  const nodeTable = quotedTableName(getTableName(nodes));
  const propsJson = JSON.stringify(params.props);
  const columns = edgeColumnList(edges);
  const target = edgeCardinalityClaimTarget(claim);

  return sql`
    WITH live_endpoints AS MATERIALIZED (
      SELECT 1 AS present
      FROM ${nodeTable} AS "from_node"
      CROSS JOIN ${nodeTable} AS "to_node"
      WHERE ${buildLiveEndpointPredicate(nodes, params)}
      ${endpointLock(liveEndpointLockOrder(params))}
    ),
    claimable_axis AS MATERIALIZED (
      SELECT present
      FROM live_endpoints
      WHERE NOT EXISTS (
        SELECT 1 FROM ${edges}
        WHERE ${competingLiveEdgePredicate(tables, boundClaimValues(claim), claim)}
      )
    ),
    claim AS (
      INSERT INTO ${edgeClaims} (
        ${sql.identifier(edgeClaims.graphId.name)},
        ${sql.identifier(edgeClaims.axis.name)},
        ${sql.identifier(edgeClaims.key.name)},
        ${sql.identifier(edgeClaims.edgeId.name)},
        ${sql.identifier(edgeClaims.updatedAt.name)}
      )
      SELECT
        ${claim.graphId}, ${target.axis}, ${target.key},
        ${claim.edgeId}, ${timestamp}
      FROM claimable_axis
      ON CONFLICT (
        ${sql.identifier(edgeClaims.graphId.name)},
        ${sql.identifier(edgeClaims.axis.name)},
        ${sql.identifier(edgeClaims.key.name)}
      ) DO UPDATE SET
        ${quotedColumn(edgeClaims.updatedAt)} = ${qualifiedColumn(claimsName, edgeClaims.updatedAt)}
      RETURNING
        ${quotedColumn(edgeClaims.edgeId)} AS holder_edge_id
    ),
    inserted AS (
      INSERT INTO ${edges} (${columns})
      SELECT
        ${params.graphId}, ${params.id}, ${params.kind},
        ${params.fromKind}, ${params.fromId}, ${params.toKind}, ${params.toId},
        ${propsJson},
        ${sqlNull(params.matchIdentity?.name)},
        ${sqlNull(params.matchIdentity?.key)},
        ${sqlNull(resolveStampedValidityLowerBound(params.validFrom, params.validTo, timestamp))},
        ${sqlNull(params.validTo)}, ${timestamp}, ${timestamp}
      FROM live_endpoints
      CROSS JOIN claim
      WHERE claim.holder_edge_id = ${claim.edgeId}
      RETURNING *
    )
    SELECT * FROM inserted
  `;
}

/**
 * Statement 2 — conditional takeover, on a fresh snapshot.
 *
 * Issued only when statement 1 reported a different holder. It succeeds exactly
 * when that holder is no longer an edge this axis and key describe, which is
 * what makes an abandoned claim self-healing: no release path has to have run
 * for a dead holder's axis to be reusable.
 *
 * **The holder is identified by more than its id.** Edge ids are
 * caller-suppliable and graph-unique, so a hard-deleted id can be reused by a
 * DIFFERENT edge; a claim naming that id would otherwise read as a live holder
 * and block its axis forever. The extra terms are exactly the components the
 * axis and key were built from — and exactly the columns `countEdgesAtEndpoint` /
 * `edgeExistsBetween` filter on — so the fence's liveness predicate and the
 * probe's read the same shape.
 *
 * The `valid_to IS NULL` term and the endpoint terms are not spelled here:
 * `holderLiveness` and `keyShape` are read from {@link edgeCardinalitySpec},
 * the same table the TypeScript probe reads, and {@link claimHolderTerms}
 * renders the holder predicate itself — the one seam a new `keyShape` or a
 * new claim scope has to extend, since it owns both the ordinary endpoint
 * terms ({@link endpointTerms}) and the composition scope's oriented arms.
 */
export function buildTakeOverEdgeClaim(
  tables: Tables,
  params: ClaimEdgeCardinalityParams,
  timestamp: string,
): SQL {
  const { edgeClaims, edges } = tables;
  const claimsName = getTableName(edgeClaims);
  const target = edgeCardinalityClaimTarget(params);

  return sql`
    UPDATE ${edgeClaims}
    SET ${quotedColumn(edgeClaims.edgeId)} = ${params.edgeId},
        ${quotedColumn(edgeClaims.updatedAt)} = ${timestamp}
    WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${params.graphId}
      AND ${qualifiedColumn(claimsName, edgeClaims.axis)} = ${target.axis}
      AND ${qualifiedColumn(claimsName, edgeClaims.key)} = ${target.key}
      AND ${qualifiedColumn(claimsName, edgeClaims.edgeId)} <> ${params.edgeId}
      AND NOT EXISTS (
        SELECT 1 FROM ${edges}
        WHERE ${recordedClaimHolderIsLivePredicate(tables, boundClaimValues(params), params)}
      )
    RETURNING ${quotedColumn(edgeClaims.edgeId)} as holder_edge_id
  `;
}

/**
 * Guarded takeover: a stale claim can move only when the whole declared axis,
 * not merely the recorded holder id, contains no competing live edge. This is
 * what makes takeover safe for legacy/imported rows that have no sidecar.
 */
export function buildTakeOverEdgeClaimGuarded(
  tables: Tables,
  params: ClaimEdgeCardinalityParams,
  timestamp: string,
): SQL {
  const { edgeClaims, edges } = tables;
  const claimsName = getTableName(edgeClaims);
  const target = edgeCardinalityClaimTarget(params);

  return sql`
    UPDATE ${edgeClaims}
    SET ${quotedColumn(edgeClaims.edgeId)} = ${params.edgeId},
        ${quotedColumn(edgeClaims.updatedAt)} = ${timestamp}
    WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${params.graphId}
      AND ${qualifiedColumn(claimsName, edgeClaims.axis)} = ${target.axis}
      AND ${qualifiedColumn(claimsName, edgeClaims.key)} = ${target.key}
      AND ${qualifiedColumn(claimsName, edgeClaims.edgeId)} <> ${params.edgeId}
      AND NOT EXISTS (
        SELECT 1 FROM ${edges}
        WHERE ${competingLiveEdgePredicate(tables, boundClaimValues(params), params)}
      )
    RETURNING ${quotedColumn(edgeClaims.edgeId)} as holder_edge_id
  `;
}

/**
 * Housekeeping: drops the claims named edges hold.
 *
 * A hard delete or a `clearGraph` removes the edges a claim's liveness
 * predicate reads, so the claim would already be takeable; this only stops the
 * relation from growing without bound.
 *
 * The rows are locked in claim-target order (code point on axis, then key —
 * the order `compareClaimTargets` gives every claim write) before they are
 * deleted, by `rowLockClause` on the ordered sub-select. A plain
 * `DELETE ... WHERE edge_id IN (...)` locks rows in whatever order it scans
 * them, so against an edge create that holds one of the same claim rows and
 * waits for another it could take the second first: each session then waits
 * for the other and PostgreSQL aborts one with `40P01`. A row a concurrent
 * writer took over while this statement waited no longer names a listed edge
 * when it is re-checked, so it is skipped rather than purged. SQLite admits one
 * writer at a time and passes an empty clause.
 *
 * The order holds within this statement. A purge whose edge ids span several
 * statements locks its rows first, across all of them, with
 * {@link buildLockEdgeClaimTargets}.
 *
 * Without row locks the DELETE has to name the edges itself. Read through a
 * subquery they would be decided once, before the DELETE waits for a writer
 * that is taking a claim over, and the new owner's claim would go with the old
 * edge; PostgreSQL checks the DELETE's own predicate again on the row it gets.
 */
export function buildPurgeEdgeClaims(
  tables: Tables,
  dialect: SqlDialect,
  params: PurgeEdgeClaimsParams,
  rowLock?: RowLockClause,
): SQL {
  const { edgeClaims } = tables;
  const claimsName = getTableName(edgeClaims);
  const edgeIds = sql.join(
    params.edgeIds.map((edgeId) => sql`${edgeId}`),
    sql`, `,
  );
  if (rowLock === undefined) {
    return sql`
      DELETE FROM ${edgeClaims}
      WHERE ${quotedColumn(edgeClaims.graphId)} = ${params.graphId}
        AND ${quotedColumn(edgeClaims.edgeId)} IN (${edgeIds})
    `;
  }
  return sql`
    DELETE FROM ${edgeClaims}
    WHERE (
      ${quotedColumn(edgeClaims.graphId)},
      ${quotedColumn(edgeClaims.axis)},
      ${quotedColumn(edgeClaims.key)}
    ) IN (
      SELECT
        ${qualifiedColumn(claimsName, edgeClaims.graphId)},
        ${qualifiedColumn(claimsName, edgeClaims.axis)},
        ${qualifiedColumn(claimsName, edgeClaims.key)}
      FROM ${edgeClaims}
      WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${params.graphId}
        AND ${qualifiedColumn(claimsName, edgeClaims.edgeId)} IN (${edgeIds})
      ORDER BY ${claimTargetOrder(tables, dialect)}
      ${rowLock()}
    )
  `;
}

/**
 * The claim targets (axis, key) the named edges hold, unlocked: the first
 * half of a purge that spans several statements, which has to lock every row
 * it will delete in one global claim-target order before deleting any (see
 * {@link buildLockEdgeClaimTargets}).
 */
export function buildReadEdgeClaimTargets(
  tables: Tables,
  params: PurgeEdgeClaimsParams,
): SQL {
  const { edgeClaims } = tables;
  const claimsName = getTableName(edgeClaims);
  return sql`
    SELECT
      ${qualifiedColumn(claimsName, edgeClaims.axis)} AS axis,
      ${qualifiedColumn(claimsName, edgeClaims.key)} AS key
    FROM ${edgeClaims}
    WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${params.graphId}
      AND ${qualifiedColumn(claimsName, edgeClaims.edgeId)} IN (${sql.join(
        params.edgeIds.map((edgeId) => sql`${edgeId}`),
        sql`, `,
      )})
  `;
}

/**
 * Locks one run of claim rows, named by target, in claim-target order. A purge
 * whose edge ids span several statements calls it for consecutive runs of the
 * globally sorted targets {@link buildReadEdgeClaimTargets} returned, so every
 * row it will delete is locked in one order across statements, not only
 * within each; the deletes that follow find the rows already held.
 */
export function buildLockEdgeClaimTargets(
  tables: Tables,
  dialect: SqlDialect,
  graphId: string,
  targets: readonly Readonly<{ axis: string; key: string }>[],
  rowLock: RowLockClause,
): SQL {
  const { edgeClaims } = tables;
  const claimsName = getTableName(edgeClaims);
  return sql`
    SELECT 1
    FROM ${edgeClaims}
    WHERE ${qualifiedColumn(claimsName, edgeClaims.graphId)} = ${graphId}
      AND (
        ${qualifiedColumn(claimsName, edgeClaims.axis)},
        ${qualifiedColumn(claimsName, edgeClaims.key)}
      ) IN (${sql.join(
        targets.map((target) => sql`(${target.axis}, ${target.key})`),
        sql`, `,
      )})
    ORDER BY ${claimTargetOrder(tables, dialect)}
    ${rowLock()}
  `;
}

/** Claim-target order over the claim relation: code point on axis, then key. */
function claimTargetOrder(tables: Tables, dialect: SqlDialect): SQL {
  const relation = getTableName(tables.edgeClaims).replaceAll('"', '""');
  const orderKey = (column: string): SQL =>
    codePointOrderKey(
      fragmentSql.raw(`"${relation}"."${column.replaceAll('"', '""')}"`),
      dialect,
    );
  return sql`${orderKey(tables.edgeClaims.axis.name)}, ${orderKey(tables.edgeClaims.key.name)}`;
}

// Re-exported from their new owner. Resolved only by
// `tests/claim-owner-sql-golden.test.ts` — that import is what keeps knip
// from reporting these two re-exports as unused.
export {
  buildHardDeleteEdgeClaimsByEdgeKind,
  buildHardDeleteEdgeClaimsByNodeKind,
} from "../../../store/claims/removal-sql";
