import { GraphAlgorithmWorkingSetLimitError } from "../../errors";
import type { DefaultAliasExpansionAxis } from "../../query/builder/alias-expansion";
import { compileKindFilter } from "../../query/compiler/predicate-utils";
import { withPinnedReadInstant } from "../../query/compiler/temporal";
import type { DialectAdapter } from "../../query/dialect/types";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import { compareCodePoints } from "../../utils/compare";
import { requireDefined } from "../../utils/presence";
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
import {
  assertSemanticOptionsSupported,
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
  resolveSemanticNodeKinds,
} from "./semantic";
import { findStronglyConnectedComponents } from "./tarjan";
import type { PathEdge, PathNode, SemanticAlgorithmOptions } from "./types";

const DEFAULT_MAX_WORKING_SET_SIZE = 100_000;

type WorkingSetOptions = InternalTemporalOptions &
  SemanticAlgorithmOptions &
  Readonly<{
    edges: readonly string[];
    nodeKinds?: readonly string[];
    expansion?: DefaultAliasExpansionAxis | undefined;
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
  assertSemanticOptionsSupported(ctx, options, algorithm);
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
    compileWorkingSet(ctx, options, maxWorkingSetSize + 1, algorithm),
  );
  const rows = await ctx.backend.execute<WorkingRow>(
    asCompiledReadRowsSql(query),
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
  algorithm: string,
): SqlFragment {
  const { nodesTable, edgesTable, identityClosureTable } = resolveReadSchema(
    ctx,
    options,
  );
  const resolveIdentity = options.resolveIdentity === true;
  const resolvedNodeKinds = resolveSemanticNodeKinds(
    ctx,
    options.nodeKinds,
    options.expansion,
    algorithm,
  );
  const members = resolveSemanticEdgeMembers(
    ctx,
    options.edges,
    options.expand,
    algorithm,
  );
  const oriented = resolveOrientedEdgeKinds(members, "out");

  const nodeKindFilter =
    resolvedNodeKinds === undefined ?
      sql.empty()
    : sql`AND ${compileSelectedKinds(ctx.dialect, sql`n.kind`, resolvedNodeKinds)}`;

  const selectedNodesCte =
    resolveIdentity ?
      sql`
        SELECT DISTINCT
          COALESCE(c.class_id, n.id) AS id,
          COALESCE(c.class_kind, n.kind) AS kind
        FROM ${nodesTable} n
        LEFT JOIN ${identityClosureTable} c
          ON c.graph_id = ${ctx.graphId}
          AND c.member_kind = n.kind
          AND c.member_id = n.id
        WHERE n.graph_id = ${ctx.graphId}
          AND ${resolveTemporalFilter(ctx, options, "n")}
          ${nodeKindFilter}
        LIMIT ${rowLimit}
      `
    : sql`
      SELECT n.id, n.kind
      FROM ${nodesTable} n
      WHERE n.graph_id = ${ctx.graphId}
        AND ${resolveTemporalFilter(ctx, options, "n")}
        ${nodeKindFilter}
      LIMIT ${rowLimit}
    `;

  const compileEdgeBranch = (
    edgeKinds: readonly string[],
    reversed: boolean,
  ): SqlFragment => {
    const edgeKindFilter = compileSelectedKinds(
      ctx.dialect,
      sql`e.kind`,
      edgeKinds,
    );
    const sourceId = reversed ? sql.raw("e.to_id") : sql.raw("e.from_id");
    const sourceKind = reversed ? sql.raw("e.to_kind") : sql.raw("e.from_kind");
    const targetId = reversed ? sql.raw("e.from_id") : sql.raw("e.to_id");
    const targetKind = reversed ? sql.raw("e.from_kind") : sql.raw("e.to_kind");

    if (resolveIdentity) {
      return sql`
        SELECT
          'edge' AS row_type,
          source.id,
          source.kind,
          target.id AS target_id,
          target.kind AS target_kind,
          e.id AS edge_id,
          e.kind AS edge_kind
        FROM ${edgesTable} e
        JOIN ${nodesTable} n_src
          ON n_src.graph_id = ${ctx.graphId}
          AND n_src.kind = ${sourceKind}
          AND n_src.id = ${sourceId}
        JOIN ${nodesTable} n_tgt
          ON n_tgt.graph_id = ${ctx.graphId}
          AND n_tgt.kind = ${targetKind}
          AND n_tgt.id = ${targetId}
        LEFT JOIN ${identityClosureTable} c_src
          ON c_src.graph_id = ${ctx.graphId}
          AND c_src.member_kind = ${sourceKind}
          AND c_src.member_id = ${sourceId}
        LEFT JOIN ${identityClosureTable} c_tgt
          ON c_tgt.graph_id = ${ctx.graphId}
          AND c_tgt.member_kind = ${targetKind}
          AND c_tgt.member_id = ${targetId}
        JOIN selected_nodes source
          ON source.kind = COALESCE(c_src.class_kind, ${sourceKind})
          AND source.id = COALESCE(c_src.class_id, ${sourceId})
        JOIN selected_nodes target
          ON target.kind = COALESCE(c_tgt.class_kind, ${targetKind})
          AND target.id = COALESCE(c_tgt.class_id, ${targetId})
        WHERE e.graph_id = ${ctx.graphId}
          AND ${resolveTemporalFilter(ctx, options, "e")}
          AND ${resolveTemporalFilter(ctx, options, "n_src")}
          AND ${resolveTemporalFilter(ctx, options, "n_tgt")}
          AND ${edgeKindFilter}
      `;
    }

    return sql`
      SELECT
        'edge' AS row_type,
        ${sourceId} AS id,
        ${sourceKind} AS kind,
        ${targetId} AS target_id,
        ${targetKind} AS target_kind,
        e.id AS edge_id,
        e.kind AS edge_kind
      FROM ${edgesTable} e
      JOIN selected_nodes source
        ON source.kind = ${sourceKind} AND source.id = ${sourceId}
      JOIN selected_nodes target
        ON target.kind = ${targetKind} AND target.id = ${targetId}
      WHERE e.graph_id = ${ctx.graphId}
        AND ${resolveTemporalFilter(ctx, options, "e")}
        AND ${edgeKindFilter}
    `;
  };

  const branches: SqlFragment[] = [
    sql`
      SELECT 'node' AS row_type, id, kind, NULL AS target_id, NULL AS target_kind,
             NULL AS edge_id, NULL AS edge_kind
      FROM selected_nodes
    `,
  ];
  if (oriented.forwardEdgeKinds.length > 0) {
    branches.push(compileEdgeBranch(oriented.forwardEdgeKinds, false));
  }
  if (oriented.reverseEdgeKinds.length > 0) {
    branches.push(compileEdgeBranch(oriented.reverseEdgeKinds, true));
  }

  return sql`
    WITH selected_nodes AS (
      ${selectedNodesCte}
    )
    ${sql.join(branches, sql` UNION ALL `)}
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
