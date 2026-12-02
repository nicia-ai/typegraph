import type { GraphDef } from "../../core/define-graph";
import { GraphAlgorithmWorkingSetLimitError } from "../../errors";
import { compileKindFilter } from "../../query/compiler/predicate-utils";
import { withPinnedReadInstant } from "../../query/compiler/temporal";
import type { DialectAdapter } from "../../query/dialect/types";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledRowsSql } from "../../query/sql-intent";
import { compareCodePoints } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  assertNodeKindScope,
  assertPositiveSafeIntegerOption,
  resolveReadSchema,
  resolveTemporalFilter,
} from "./context";
import {
  type NodeIdentityKey,
  nodeIdentityKey,
} from "./iterative-graph-operation";
import { findStronglyConnectedComponents } from "./tarjan";
import type {
  InternalStronglyConnectedComponentsOptions,
  PathNode,
  StronglyConnectedComponentMembership,
} from "./types";

const ALGORITHM = "stronglyConnectedComponents";
const DEFAULT_MAX_WORKING_SET_SIZE = 100_000;

type WorkingRow = PathNode &
  (
    | Readonly<{ row_type: "node" }>
    | Readonly<{ row_type: "edge"; target_id: string; target_kind: string }>
  );
type WorkingNode = PathNode & Readonly<{ outgoing: WorkingNode[] }>;

export async function executeStronglyConnectedComponents<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalStronglyConnectedComponentsOptions<G>,
): Promise<readonly StronglyConnectedComponentMembership[]> {
  assertEdgeKinds(ctx, options.edges);
  assertNodeKindScope(ctx, options.nodeKinds);
  const maxWorkingSetSize =
    options.maxWorkingSetSize ?? DEFAULT_MAX_WORKING_SET_SIZE;
  assertPositiveSafeIntegerOption(
    maxWorkingSetSize,
    ALGORITHM,
    "maxWorkingSetSize",
  );

  const query = withPinnedReadInstant(() =>
    compileWorkingSet(ctx, options, maxWorkingSetSize + 1),
  );
  const rows = await ctx.backend.execute<WorkingRow>(asCompiledRowsSql(query));
  if (rows.length > maxWorkingSetSize) {
    throw new GraphAlgorithmWorkingSetLimitError(ALGORITHM, maxWorkingSetSize);
  }

  const nodes = indexWorkingNodes(rows);
  const memberships = findStronglyConnectedComponents(
    nodes,
    (node) => node.outgoing,
  ).flatMap((members) =>
    describeMemberships(members, options.cyclesOnly === true),
  );
  return memberships.toSorted(
    (left, right) =>
      compareIdentity(
        left.componentKind,
        left.componentId,
        right.componentKind,
        right.componentId,
      ) || compareIdentity(left.kind, left.id, right.kind, right.id),
  );
}

function compileWorkingSet<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalStronglyConnectedComponentsOptions<G>,
  rowLimit: number,
): SqlFragment {
  const { nodesTable, edgesTable } = resolveReadSchema(ctx, options);
  const nodeKindFilter =
    options.nodeKinds === undefined ?
      sql.empty()
    : sql`AND ${compileSelectedKinds(ctx.dialect, sql`n.kind`, options.nodeKinds)}`;
  const edgeKindFilter = compileSelectedKinds(
    ctx.dialect,
    sql`e.kind`,
    options.edges,
  );

  // The node CTE never materializes more than the overflow threshold. If it
  // reaches the threshold, its own rows already prove that the result cannot
  // fit. Otherwise it contains every selected node, so joining it at both
  // endpoints gives exactly the induced edges. The outer limit bounds the
  // combined rows handed to the driver, with one extra row to prove overflow.
  return sql`
    WITH selected_nodes AS (
      SELECT n.id, n.kind
      FROM ${nodesTable} n
      WHERE n.graph_id = ${ctx.graphId}
        AND ${resolveTemporalFilter(ctx, options, "n")}
        ${nodeKindFilter}
      LIMIT ${rowLimit}
    )
    SELECT 'node' AS row_type, id, kind, NULL AS target_id, NULL AS target_kind
    FROM selected_nodes
    UNION ALL
    SELECT 'edge' AS row_type, e.from_id, e.from_kind, e.to_id, e.to_kind
    FROM ${edgesTable} e
    JOIN selected_nodes source ON source.kind = e.from_kind AND source.id = e.from_id
    JOIN selected_nodes target ON target.kind = e.to_kind AND target.id = e.to_id
    WHERE e.graph_id = ${ctx.graphId}
      AND ${resolveTemporalFilter(ctx, options, "e")}
      AND ${edgeKindFilter}
    LIMIT ${rowLimit}
  `;
}

function compileSelectedKinds(
  dialect: DialectAdapter,
  column: SqlFragment,
  kinds: readonly string[],
): SqlFragment {
  if (kinds.length <= 1) return compileKindFilter(column, kinds);
  // Pack multi-kind selections so both filters fit in the same statement
  // even on adapters with a small bind-parameter budget.
  return dialect.inListParameter(
    column,
    sql`${dialect.packListValue([...new Set(kinds)])}`,
    { negated: false, elementType: undefined },
  );
}

function indexWorkingNodes(rows: readonly WorkingRow[]): Iterable<WorkingNode> {
  const nodes = new Map<NodeIdentityKey, WorkingNode>();
  for (const row of rows) {
    if (row.row_type === "node") {
      nodes.set(nodeIdentityKey(row), {
        id: row.id,
        kind: row.kind,
        outgoing: [],
      });
    }
  }
  for (const row of rows) {
    if (row.row_type === "edge") {
      const source = requireDefined(nodes.get(nodeIdentityKey(row)));
      const target = requireDefined(
        nodes.get(
          nodeIdentityKey({ id: row.target_id, kind: row.target_kind }),
        ),
      );
      source.outgoing.push(target);
    }
  }
  return nodes.values();
}

function describeMemberships(
  members: readonly WorkingNode[],
  cyclesOnly: boolean,
): readonly StronglyConnectedComponentMembership[] {
  const first = requireDefined(members[0]);
  const hasCycle = members.length > 1 || first.outgoing.includes(first);
  if (cyclesOnly && !hasCycle) return [];

  let representative = first;
  for (const member of members) {
    if (
      compareIdentity(
        member.kind,
        member.id,
        representative.kind,
        representative.id,
      ) < 0
    ) {
      representative = member;
    }
  }
  return members.map(({ id, kind }) => ({
    id,
    kind,
    componentId: representative.id,
    componentKind: representative.kind,
    componentSize: members.length,
    hasCycle,
  }));
}

function compareIdentity(
  leftKind: string,
  leftId: string,
  rightKind: string,
  rightId: string,
): number {
  return (
    compareCodePoints(leftKind, rightKind) || compareCodePoints(leftId, rightId)
  );
}
