import { dispatch } from "../../backend/statements";
import { GraphAlgorithmWorkingSetLimitError } from "../../errors";
import { compileKindFilter } from "../../query/compiler/predicate-utils";
import { withPinnedReadInstant } from "../../query/compiler/temporal";
import type { DialectAdapter } from "../../query/dialect/types";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledSelectSql } from "../../query/sql-intent";
import { compareCodePoints } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
import { withBackendRead } from "../statements";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  assertNodeKindScope,
  assertPositiveSafeIntegerOption,
  type InternalTemporalOptions,
  resolveReadSchema,
  resolveTemporalFilter,
} from "./context";
import {
  type NodeIdentityKey,
  nodeIdentityKey,
} from "./iterative-graph-operation";
import { findStronglyConnectedComponents } from "./tarjan";
import type { PathEdge, PathNode } from "./types";

const DEFAULT_MAX_WORKING_SET_SIZE = 100_000;

type WorkingSetOptions = InternalTemporalOptions &
  Readonly<{
    edges: readonly string[];
    nodeKinds?: readonly string[];
    maxWorkingSetSize?: number;
  }>;

type WorkingRow = PathNode &
  (
    | Readonly<{ row_type: "node" }>
    | Readonly<{
        row_type: "edge";
        target_id: string;
        target_kind: string;
        edge_id: string;
        edge_kind: string;
      }>
  );

export type WorkingNode = Readonly<{
  identity: PathNode;
  outgoing: WorkingEdge[];
}>;

export type WorkingEdge = Readonly<{
  identity: PathEdge;
  target: WorkingNode;
}>;

/** Loads the visible induced graph in a single, bounded read. */
export async function loadDirectedWorkingGraph(
  ctx: AlgorithmContext,
  options: WorkingSetOptions,
  algorithm: string,
): Promise<Iterable<WorkingNode>> {
  assertEdgeKinds(ctx, options.edges);
  assertNodeKindScope(ctx, options.nodeKinds);
  assertPositiveSafeIntegerOption(
    options.maxWorkingSetSize,
    algorithm,
    "maxWorkingSetSize",
  );
  const maxWorkingSetSize =
    options.maxWorkingSetSize ?? DEFAULT_MAX_WORKING_SET_SIZE;

  const query = withPinnedReadInstant(() =>
    compileWorkingSet(ctx, options, maxWorkingSetSize + 1),
  );
  const rows = await withBackendRead(ctx.backend, (operation) =>
    dispatch<WorkingRow>(operation, "execute", asCompiledSelectSql(query)),
  );
  if (rows.length > maxWorkingSetSize) {
    throw new GraphAlgorithmWorkingSetLimitError(algorithm, maxWorkingSetSize);
  }
  return indexWorkingNodes(rows);
}

/** Tarjan partitions the loaded graph without another backend read. */
export function partitionDirectedWorkingGraph(
  nodes: Iterable<WorkingNode>,
): readonly (readonly WorkingNode[])[] {
  return findStronglyConnectedComponents(nodes, outgoingTargets);
}

function* outgoingTargets(node: WorkingNode): Iterable<WorkingNode> {
  for (const edge of node.outgoing) yield edge.target;
}

/** Exactly the SCCs whose nodes participate in directed cycles. */
export function isCyclicComponent(members: readonly WorkingNode[]): boolean {
  const first = requireDefined(members[0]);
  return (
    members.length > 1 || first.outgoing.some((edge) => edge.target === first)
  );
}

function compileWorkingSet(
  ctx: AlgorithmContext,
  options: WorkingSetOptions,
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
    SELECT 'node' AS row_type, id, kind, NULL AS target_id, NULL AS target_kind,
           NULL AS edge_id, NULL AS edge_kind
    FROM selected_nodes
    UNION ALL
    SELECT 'edge' AS row_type, e.from_id, e.from_kind, e.to_id, e.to_kind, e.id, e.kind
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
        identity: { id: row.id, kind: row.kind },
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
      source.outgoing.push({
        identity: { id: row.edge_id, kind: row.edge_kind },
        target,
      });
    }
  }
  return nodes.values();
}

/** Binary `(id, kind)` order: the component-representative rule shared with weakly connected components. */
export function compareIdThenKind(
  leftId: string,
  leftKind: string,
  rightId: string,
  rightKind: string,
): number {
  return (
    compareCodePoints(leftId, rightId) || compareCodePoints(leftKind, rightKind)
  );
}
