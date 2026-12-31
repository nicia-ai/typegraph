import type { GraphDef } from "../../core/define-graph";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledControlRowsSql,
  asCompiledReadRowsSql,
} from "../../query/sql-intent";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  assertGraphAnalyticsSupported,
  assertNodeKindScope,
  assertPositiveSafeIntegerOption,
  type InternalTraversalOptions,
  pickTemporalOptions,
  resolveMaxIterations,
} from "./context";
import {
  compileWorkingTableEdgeExpansion,
  countWorkingTableRows,
  frontierIndexIdentifier,
  type IterativeGraphRunContext,
  type OrientedEdgeChunk,
  orientedEdgeChunksFor,
  runIterativeGraphOperation,
  seedWorkingTableFromNodes,
} from "./iterative-graph-operation";
import {
  assertSemanticOptionsSupported,
  pickSemanticOptions,
} from "./semantic";
import type {
  InternalWeaklyConnectedComponentsOptions,
  WeaklyConnectedComponentMembership,
} from "./types";

type IterationState = Readonly<{
  changedCount: number;
  workingTableSize: number;
}>;
type ChangedRow = Readonly<{ node_id: string }>;
type MembershipRow = Readonly<{
  node_id: string;
  node_kind: string;
  component_id: string;
  component_kind: string;
  component_size: number | string;
}>;

const DEFAULT_WCC_MAX_ITERATIONS = 1000;

/** Runs exact label-min weakly connected components in the shared SQL loop. */
export async function executeWeaklyConnectedComponents<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalWeaklyConnectedComponentsOptions<G>,
): Promise<readonly WeaklyConnectedComponentMembership[]> {
  assertSemanticOptionsSupported(ctx, options, "weaklyConnectedComponents");
  assertEdgeKinds(ctx, options.edges);
  assertNodeKindScope(ctx, options.nodeKinds);
  assertGraphAnalyticsSupported(ctx, "weaklyConnectedComponents", {
    requiresWindowFunctions: true,
  });
  const maxIterations = resolveMaxIterations(
    options.maxIterations,
    DEFAULT_WCC_MAX_ITERATIONS,
    "weaklyConnectedComponents",
  );
  assertPositiveSafeIntegerOption(
    options.minComponentSize,
    "weaklyConnectedComponents",
    "minComponentSize",
  );
  const traversalOptions: InternalTraversalOptions = {
    edges: options.edges,
    direction: "both",
    ...pickTemporalOptions(options),
    ...pickSemanticOptions(options),
    ...(options.workingMemory === undefined ?
      {}
    : { workingMemory: options.workingMemory }),
  };

  return runIterativeGraphOperation(ctx, traversalOptions, {
    algorithm: "weaklyConnectedComponents",
    maxIterations,
    createWorkingTable,
    initialize: (context) => initializeWorkingTable(context, options.nodeKinds),
    runRound: runLabelPropagationRound,
    hasConverged(state) {
      return state.changedCount === 0;
    },
    extractResult: (context) =>
      extractMemberships(context, options.minComponentSize),
  });
}

function createWorkingTable(context: IterativeGraphRunContext): SqlFragment {
  return sql`
    CREATE TEMP TABLE ${context.workingTable} (
      graph_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_kind TEXT NOT NULL,
      label_id TEXT NOT NULL,
      label_kind TEXT NOT NULL,
      next_label_id TEXT NOT NULL,
      next_label_kind TEXT NOT NULL,
      improved_round INTEGER NOT NULL,
      PRIMARY KEY (graph_id, run_id, node_kind, node_id)
    )
  `;
}

async function initializeWorkingTable(
  context: IterativeGraphRunContext,
  nodeKinds: readonly string[] | undefined,
): Promise<IterationState> {
  await seedWorkingTableFromNodes(context, nodeKinds, [
    { name: "label_id", value: sql.raw("n.id") },
    { name: "label_kind", value: sql.raw("n.kind") },
    { name: "next_label_id", value: sql.raw("n.id") },
    { name: "next_label_kind", value: sql.raw("n.kind") },
    { name: "improved_round", value: sql.raw("0") },
  ]);
  await context.executeTemporary(sql`
    CREATE INDEX ${frontierIndexIdentifier(context)}
    ON ${context.workingTable} (graph_id, run_id, improved_round)
  `);

  const workingTableSize = await countWorkingTableRows(context);
  return { changedCount: workingTableSize, workingTableSize };
}

async function runLabelPropagationRound(
  context: IterativeGraphRunContext,
  state: IterationState,
  iteration: number,
): Promise<IterationState> {
  for (const edgeChunk of orientedEdgeChunksFor(context.operation, "both")) {
    await propagateChunkLabels(context, edgeChunk, iteration);
  }
  const changedRows = await applyNextLabels(context, iteration);
  return {
    changedCount: changedRows.length,
    workingTableSize: state.workingTableSize,
  };
}

/**
 * Propagates the minimum neighbor label along one edge-kind chunk. The
 * expansion deliberately skips the target-node visibility join. The working
 * table was seeded through the same graph/kind/temporal filters inside the
 * same snapshot, WCC never inserts rows after seeding, source labels are
 * projected from the frontier, and each target is joined against the working
 * table below. Membership is therefore the visibility-and-scope proof, so a
 * per-edge `typegraph_nodes` lookup would only re-check what the frontier and
 * `scoped_target` already guarantee.
 */
async function propagateChunkLabels(
  context: IterativeGraphRunContext,
  edgeChunk: OrientedEdgeChunk,
  iteration: number,
): Promise<void> {
  const { operation, workingTable, graphId, runId } = context;
  const expansion = compileWorkingTableEdgeExpansion(
    operation,
    workingTable,
    sql`
      w.graph_id = ${graphId}
      AND w.run_id = ${runId}
      AND w.improved_round = ${iteration - 1}
    `,
    "both",
    edgeChunk,
    sql`w.label_id AS source_label_id, w.label_kind AS source_label_kind`,
  );
  const candidateId = operation.ctx.dialect.binaryText(sql`ranked.label_id`);
  const candidateKind = operation.ctx.dialect.binaryText(
    sql`ranked.label_kind`,
  );
  const currentId = operation.ctx.dialect.binaryText(sql`target.next_label_id`);
  const currentKind = operation.ctx.dialect.binaryText(
    sql`target.next_label_kind`,
  );
  const sourceId = operation.ctx.dialect.binaryText(sql`source.label_id`);
  const sourceKind = operation.ctx.dialect.binaryText(sql`source.label_kind`);
  const targetId = operation.ctx.dialect.binaryText(sql`source.target_id`);
  const targetKind = operation.ctx.dialect.binaryText(sql`source.target_kind`);

  await context.executeTemporary(sql`
    WITH candidates AS (
      SELECT
        expanded.target_id,
        expanded.target_kind,
        expanded.source_label_id AS label_id,
        expanded.source_label_kind AS label_kind
      FROM (${expansion}) expanded
      JOIN ${workingTable} scoped_target
        ON scoped_target.graph_id = ${graphId}
        AND scoped_target.run_id = ${runId}
        AND scoped_target.node_id = expanded.target_id
        AND scoped_target.node_kind = expanded.target_kind
    ), ranked AS (
      SELECT
        target_id,
        target_kind,
        label_id,
        label_kind,
        ROW_NUMBER() OVER (
          PARTITION BY ${targetKind}, ${targetId}
          ORDER BY ${sourceId}, ${sourceKind}
        ) AS candidate_rank
      FROM candidates source
    )
    UPDATE ${workingTable} AS target
    SET next_label_id = ranked.label_id,
        next_label_kind = ranked.label_kind
    FROM ranked
    WHERE target.graph_id = ${graphId}
      AND target.run_id = ${runId}
      AND target.node_id = ranked.target_id
      AND target.node_kind = ranked.target_kind
      AND ranked.candidate_rank = 1
      AND (
        ${candidateId} < ${currentId}
        OR (
          ${candidateId} = ${currentId}
          AND ${candidateKind} < ${currentKind}
        )
      )
  `);
}

function applyNextLabels(
  context: IterativeGraphRunContext,
  iteration: number,
): Promise<readonly ChangedRow[]> {
  return context.backend.execute<ChangedRow>(
    asCompiledControlRowsSql(sql`
      UPDATE ${context.workingTable}
      SET label_id = next_label_id,
          label_kind = next_label_kind,
          improved_round = ${iteration}
      WHERE graph_id = ${context.graphId}
        AND run_id = ${context.runId}
        AND (
          label_id <> next_label_id OR label_kind <> next_label_kind
        )
      RETURNING node_id
    `),
  );
}

async function extractMemberships(
  context: IterativeGraphRunContext,
  minComponentSize: number | undefined,
): Promise<readonly WeaklyConnectedComponentMembership[]> {
  const { operation } = context;
  const labelId = operation.ctx.dialect.binaryText(sql`label_id`);
  const labelKind = operation.ctx.dialect.binaryText(sql`label_kind`);
  const componentId = operation.ctx.dialect.binaryText(sql`component_id`);
  const componentKind = operation.ctx.dialect.binaryText(sql`component_kind`);
  const nodeId = operation.ctx.dialect.binaryText(sql`node_id`);
  const nodeKind = operation.ctx.dialect.binaryText(sql`node_kind`);
  const componentSizeFilter =
    minComponentSize === undefined ?
      sql.empty()
    : sql`WHERE component_size >= ${minComponentSize}`;
  const rows = await context.backend.execute<MembershipRow>(
    asCompiledReadRowsSql(sql`
      WITH memberships AS (
        SELECT
          node_id,
          node_kind,
          label_id AS component_id,
          label_kind AS component_kind,
          COUNT(*) OVER (
            PARTITION BY ${labelKind}, ${labelId}
          ) AS component_size
        FROM ${context.workingTable}
        WHERE graph_id = ${context.graphId} AND run_id = ${context.runId}
      )
      SELECT node_id, node_kind, component_id, component_kind, component_size
      FROM memberships
      ${componentSizeFilter}
      ORDER BY ${componentId}, ${componentKind}, ${nodeId}, ${nodeKind}
    `),
  );

  return rows.map((row) => ({
    id: row.node_id,
    kind: row.node_kind,
    componentId: row.component_id,
    componentKind: row.component_kind,
    size: Number(row.component_size),
  }));
}
