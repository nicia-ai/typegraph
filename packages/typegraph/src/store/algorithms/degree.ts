import { compileKindFilter } from "../../query/compiler/predicate-utils";
import { withPinnedReadInstant } from "../../query/compiler/temporal";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import { assertRegisteredEdgeKinds } from "../registered-kinds";
import {
  type AlgorithmContext,
  compileEndpointFilter,
  type InternalTemporalOptions,
  type ResolvedNodeEndpoint,
  resolveNodeEndpoint,
  resolveReadSchema,
  resolveTemporalFilter,
} from "./context";
import type { NodeIdentifier, TraversalDirection } from "./types";

type InternalDegreeOptions = InternalTemporalOptions &
  Readonly<{
    edges?: readonly string[];
    direction?: TraversalDirection;
  }>;

export async function executeDegree(
  ctx: AlgorithmContext,
  node: NodeIdentifier,
  options: InternalDegreeOptions = {},
): Promise<number> {
  const endpoint = resolveNodeEndpoint(ctx, node);
  const direction = options.direction ?? "both";
  assertRegisteredEdgeKinds(ctx.graph, options.edges ?? []);
  const edgeKinds = options.edges ?? Object.keys(ctx.graph.edges);
  // A graph that declares no edge kinds has no edges to count — provably zero
  // without a round trip.
  if (edgeKinds.length === 0) return 0;

  const rows = await ctx.backend.execute<Readonly<{ count: number | string }>>(
    asCompiledReadRowsSql(
      // One instant for the edge and both nodes of a "current" read.
      withPinnedReadInstant(() =>
        compileDegreeQuery(ctx, endpoint, direction, options),
      ),
    ),
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Counts each direction with its own index seek. Under `"both"` the incoming
 * count leaves out the edges the outgoing count already holds, so a self-loop
 * contributes once. Two seeks replace one `OR` over both sides because
 * PostgreSQL cannot seek an index on a kind subquery inside an `OR`.
 *
 * An edge counts only when it and both of its endpoint nodes are visible at
 * the read coordinate, the rule every traversal follows. Node visibility is
 * tested with `EXISTS` and `IN`, which keep one row per edge even where the
 * nodes relation holds several versions of a node (recorded-time mode).
 */
function compileDegreeQuery(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  direction: TraversalDirection,
  options: InternalDegreeOptions,
): SqlFragment {
  const schema = resolveReadSchema(ctx, options);
  const nodeTemporalFilter = resolveTemporalFilter(ctx, options, "n");
  const edgeFilters = [
    sql`e.graph_id = ${ctx.graphId}`,
    resolveTemporalFilter(ctx, options, "e"),
    ...(options.edges === undefined ?
      []
    : [compileKindFilter(sql.raw("e.kind"), options.edges)]),
  ];
  const compileSide = (side: EdgeSide): SqlFragment =>
    compileCountedSide(
      ctx,
      endpoint,
      side,
      schema.nodesTable,
      nodeTemporalFilter,
    );
  const countEdges = (
    oppositeSide: EdgeSide,
    ...sideFilters: readonly SqlFragment[]
  ): SqlFragment => {
    const oppositeVisible = sql`EXISTS (SELECT 1 FROM ${schema.nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND n.kind = ${oppositeSide.kindColumn} AND n.id = ${oppositeSide.idColumn} AND ${nodeTemporalFilter})`;
    return sql`SELECT COUNT(*) AS count FROM ${schema.edgesTable} e WHERE ${sql.join([...edgeFilters, ...sideFilters, oppositeVisible], sql` AND `)}`;
  };

  switch (direction) {
    case "out": {
      return countEdges(TO_SIDE, compileSide(FROM_SIDE));
    }
    case "in": {
      return countEdges(FROM_SIDE, compileSide(TO_SIDE));
    }
    case "both": {
      const outgoing = countEdges(TO_SIDE, compileSide(FROM_SIDE));
      const incoming = countEdges(
        FROM_SIDE,
        compileSide(TO_SIDE),
        sql`NOT (${compileEndpointFilter(endpoint, FROM_SIDE.idColumn, FROM_SIDE.kindColumn)})`,
      );
      return sql`SELECT (${outgoing}) + (${incoming}) AS count`;
    }
  }
}

type EdgeSide = Readonly<{ kindColumn: SqlFragment; idColumn: SqlFragment }>;

const FROM_SIDE: EdgeSide = {
  kindColumn: sql`e.from_kind`,
  idColumn: sql`e.from_id`,
};
const TO_SIDE: EdgeSide = {
  kindColumn: sql`e.to_kind`,
  idColumn: sql`e.to_id`,
};

/**
 * Restricts one side of the edge to the visible nodes the endpoint names. The
 * edge indexes `edges_from_idx (graph_id, from_kind, from_id, …)` and
 * `edges_to_idx (graph_id, to_kind, to_id, …)` lead with the kind, so a bare
 * `from_id = ?` scans the whole edge partition.
 *
 * An endpoint without a kind stands for every visible node holding the id.
 * Their kinds are read from the nodes relation rather than from the declared
 * edge endpoints: every edge row stores the actual kind of its endpoint node,
 * and narrowing an edge's `from: [Person]` to `from: [Employee]` must not drop
 * the `Person` edges already on disk. An endpoint with a kind keeps its
 * constant equality, and the node's visibility is one uncorrelated probe.
 */
function compileCountedSide(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  side: EdgeSide,
  nodesTable: SqlFragment,
  nodeTemporalFilter: SqlFragment,
): SqlFragment {
  const visibleNodes = sql`FROM ${nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND ${compileEndpointFilter(endpoint, sql`n.id`, sql`n.kind`)} AND ${nodeTemporalFilter}`;
  const idFilter = sql`${side.idColumn} = ${endpoint.id}`;
  return endpoint.kind === undefined ?
      sql`${side.kindColumn} IN (SELECT n.kind ${visibleNodes}) AND ${idFilter}`
    : sql`${side.kindColumn} = ${endpoint.kind} AND ${idFilter} AND EXISTS (SELECT 1 ${visibleNodes})`;
}
