import { compileKindFilter } from "../../query/compiler/predicate-utils";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
import { assertRegisteredEdgeKinds } from "../registered-kinds";
import {
  type AlgorithmContext,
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
      compileDegreeQuery(ctx, endpoint, direction, options),
    ),
  );
  return Number(rows[0]?.count ?? 0);
}

/**
 * Counts each direction with its own index seek. Under `"both"` the incoming
 * count leaves out the edges the outgoing count already holds, so a self-loop
 * contributes once. Two seeks replace one `OR` over both sides because
 * PostgreSQL cannot seek an index on a kind subquery inside an `OR`.
 */
function compileDegreeQuery(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  direction: TraversalDirection,
  options: InternalDegreeOptions,
): SqlFragment {
  const schema = resolveReadSchema(ctx, options);
  const sharedFilters = [
    sql`graph_id = ${ctx.graphId}`,
    resolveTemporalFilter(ctx, options),
    ...(options.edges === undefined ?
      []
    : [compileKindFilter(sql.raw("kind"), options.edges)]),
  ];
  const countEdges = (...sideFilters: readonly SqlFragment[]): SqlFragment =>
    sql`SELECT COUNT(*) AS count FROM ${schema.edgesTable} WHERE ${sql.join([...sharedFilters, ...sideFilters], sql` AND `)}`;

  const kindFilter = compileEndpointKindFilter(
    ctx,
    endpoint,
    schema.nodesTable,
  );
  const fromSide = sql`from_kind ${kindFilter} AND from_id = ${endpoint.id}`;
  const toSide = sql`to_kind ${kindFilter} AND to_id = ${endpoint.id}`;

  switch (direction) {
    case "out": {
      return countEdges(fromSide);
    }
    case "in": {
      return countEdges(toSide);
    }
    case "both": {
      return sql`SELECT (${countEdges(fromSide)}) + (${countEdges(toSide, sql`NOT (${fromSide})`)}) AS count`;
    }
  }
}

/**
 * The kinds the endpoint stands for, as the right-hand side of a comparison
 * with `from_kind` / `to_kind`. The edge indexes `edges_from_idx (graph_id,
 * from_kind, from_id, …)` and `edges_to_idx (graph_id, to_kind, to_id, …)`
 * lead with the kind, so a bare `from_id = ?` scans the whole edge partition.
 *
 * An endpoint without a kind stands for every node holding the id. Their kinds
 * are read from the nodes relation rather than from the declared edge
 * endpoints: every edge row stores the actual kind of its endpoint node, and
 * narrowing an edge's `from: [Person]` to `from: [Employee]` must not drop the
 * `Person` edges already on disk. `IN` also ignores duplicates, which
 * recorded-time mode produces with one row per recorded version of the node.
 */
function compileEndpointKindFilter(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  nodesTable: SqlFragment,
): SqlFragment {
  return endpoint.kind === undefined ?
      sql`IN (SELECT kind FROM ${nodesTable} WHERE graph_id = ${ctx.graphId} AND id = ${endpoint.id})`
    : sql`= ${endpoint.kind}`;
}
