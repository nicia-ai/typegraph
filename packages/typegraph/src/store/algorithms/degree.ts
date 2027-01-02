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
import {
  assertSemanticOptionsSupported,
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
} from "./semantic";
import type {
  NodeIdentifier,
  SemanticAlgorithmOptions,
  TraversalDirection,
} from "./types";

type InternalDegreeOptions = InternalTemporalOptions &
  SemanticAlgorithmOptions &
  Readonly<{
    edges?: readonly string[];
    direction?: TraversalDirection;
  }>;

export async function executeDegree(
  ctx: AlgorithmContext,
  node: NodeIdentifier,
  options: InternalDegreeOptions = {},
): Promise<number> {
  assertSemanticOptionsSupported(ctx, options, "degree");
  const endpoint = resolveNodeEndpoint(ctx, node);
  const direction = options.direction ?? "both";
  assertRegisteredEdgeKinds(ctx.graph, options.edges ?? []);
  const requestedEdgeKinds = options.edges ?? Object.keys(ctx.graph.edges);
  // A graph that declares no edge kinds has no edges to count — provably zero
  // without a round trip.
  if (requestedEdgeKinds.length === 0) return 0;

  const expand = options.expand ?? "none";
  const resolveIdentity = options.resolveIdentity === true;
  const members = resolveSemanticEdgeMembers(
    ctx,
    requestedEdgeKinds,
    expand,
    "degree",
  );
  const oriented = resolveOrientedEdgeKinds(members, direction);
  if (oriented.allEdgeKinds.length === 0) return 0;

  if (resolveIdentity) {
    return executeResolvedIdentityDegree(
      ctx,
      endpoint,
      options,
      oriented.forwardEdgeKinds,
      oriented.reverseEdgeKinds,
    );
  }

  if (expand !== "none") {
    return executeExpandedOntologyDegree(
      ctx,
      endpoint,
      options,
      oriented.forwardEdgeKinds,
      oriented.reverseEdgeKinds,
    );
  }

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

async function executeExpandedOntologyDegree(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  options: InternalDegreeOptions,
  forwardEdgeKinds: readonly string[],
  reverseEdgeKinds: readonly string[],
): Promise<number> {
  const query = withPinnedReadInstant(() => {
    const schema = resolveReadSchema(ctx, options);
    const nodeTemporalFilter = resolveTemporalFilter(ctx, options, "n");
    const edgeFilter = resolveTemporalFilter(ctx, options, "e");
    const fromSide = compileCountedSide(
      ctx,
      endpoint,
      FROM_SIDE,
      schema.nodesTable,
      nodeTemporalFilter,
    );
    const toSide = compileCountedSide(
      ctx,
      endpoint,
      TO_SIDE,
      schema.nodesTable,
      nodeTemporalFilter,
    );
    const fromVisible = sql`EXISTS (SELECT 1 FROM ${schema.nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND n.kind = e.from_kind AND n.id = e.from_id AND ${nodeTemporalFilter})`;
    const toVisible = sql`EXISTS (SELECT 1 FROM ${schema.nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND n.kind = e.to_kind AND n.id = e.to_id AND ${nodeTemporalFilter})`;
    const branches: SqlFragment[] = [];
    if (forwardEdgeKinds.length > 0) {
      branches.push(
        sql`(${fromSide} AND ${toVisible} AND ${compileKindFilter(sql.raw("e.kind"), forwardEdgeKinds)})`,
      );
    }
    if (reverseEdgeKinds.length > 0) {
      branches.push(
        sql`(${toSide} AND ${fromVisible} AND ${compileKindFilter(sql.raw("e.kind"), reverseEdgeKinds)})`,
      );
    }
    const countExpr =
      branches.length > 1 ? sql`COUNT(DISTINCT e.id)` : sql`COUNT(*)`;
    return sql`
      SELECT ${countExpr} AS count
      FROM ${schema.edgesTable} e
      WHERE e.graph_id = ${ctx.graphId}
        AND ${edgeFilter}
        AND (${sql.join(branches, sql` OR `)})
    `;
  });
  const rows = await ctx.backend.execute<Readonly<{ count: number | string }>>(
    asCompiledReadRowsSql(query),
  );
  return Number(rows[0]?.count ?? 0);
}

async function executeResolvedIdentityDegree(
  ctx: AlgorithmContext,
  endpoint: ResolvedNodeEndpoint,
  options: InternalDegreeOptions,
  forwardEdgeKinds: readonly string[],
  reverseEdgeKinds: readonly string[],
): Promise<number> {
  const query = withPinnedReadInstant(() => {
    const schema = resolveReadSchema(ctx, options);
    const nodeFilter = resolveTemporalFilter(ctx, options, "n");
    const edgeFilter = resolveTemporalFilter(ctx, options, "e");
    const fromVisible = sql`EXISTS (SELECT 1 FROM ${schema.nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND n.kind = e.from_kind AND n.id = e.from_id AND ${nodeFilter})`;
    const toVisible = sql`EXISTS (SELECT 1 FROM ${schema.nodesTable} n WHERE n.graph_id = ${ctx.graphId} AND n.kind = e.to_kind AND n.id = e.to_id AND ${nodeFilter})`;
    const branches: SqlFragment[] = [];
    if (forwardEdgeKinds.length > 0) {
      branches.push(sql`
        SELECT e.id
        FROM target_members tm
        JOIN ${schema.edgesTable} e
          ON e.graph_id = ${ctx.graphId}
          AND e.from_kind = tm.member_kind
          AND e.from_id = tm.member_id
        WHERE ${edgeFilter}
          AND ${compileKindFilter(sql.raw("e.kind"), forwardEdgeKinds)}
          AND ${fromVisible}
          AND ${toVisible}
      `);
    }
    if (reverseEdgeKinds.length > 0) {
      branches.push(sql`
        SELECT e.id
        FROM target_members tm
        JOIN ${schema.edgesTable} e
          ON e.graph_id = ${ctx.graphId}
          AND e.to_kind = tm.member_kind
          AND e.to_id = tm.member_id
        WHERE ${edgeFilter}
          AND ${compileKindFilter(sql.raw("e.kind"), reverseEdgeKinds)}
          AND ${fromVisible}
          AND ${toVisible}
      `);
    }
    return sql`
      WITH target_class AS (
        SELECT DISTINCT
          COALESCE(c.class_kind, n.kind) AS class_kind,
          COALESCE(c.class_id, n.id) AS class_id
        FROM ${schema.nodesTable} n
        LEFT JOIN ${schema.identityClosureTable} c
          ON c.graph_id = ${ctx.graphId}
          AND c.member_kind = n.kind
          AND c.member_id = n.id
        WHERE n.graph_id = ${ctx.graphId}
          AND ${compileEndpointFilter(endpoint, sql`n.id`, sql`n.kind`)}
          AND ${nodeFilter}
      ),
      target_members AS (
        SELECT DISTINCT
          COALESCE(m.member_kind, tc.class_kind) AS member_kind,
          COALESCE(m.member_id, tc.class_id) AS member_id
        FROM target_class tc
        LEFT JOIN ${schema.identityClosureTable} m
          ON m.graph_id = ${ctx.graphId}
          AND m.class_kind = tc.class_kind
          AND m.class_id = tc.class_id
      )
      SELECT COUNT(DISTINCT id) AS count
      FROM (${sql.join(branches, sql` UNION ALL `)}) matched_edges
    `;
  });
  const rows = await ctx.backend.execute<Readonly<{ count: number | string }>>(
    asCompiledReadRowsSql(query),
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
