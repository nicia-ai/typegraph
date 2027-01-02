import type { GraphDef } from "../../core/define-graph";
import {
  CompilerInvariantError,
  ConfigurationError,
  GraphAlgorithmConvergenceError,
  UnsupportedBackendCapabilityError,
} from "../../errors";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledControlRowsSql,
  asCompiledReadRowsSql,
} from "../../query/sql-intent";
import { assertSnapshotIsolation } from "../snapshot-isolation";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  resolveMaxIterations,
} from "./context";
import { compareIdThenKind } from "./directed-working-graph";
import {
  assertValidEdgeWeights,
  assertWeightOptions,
} from "./edge-weight-audit";
import {
  compileWorkingTableEdgeExpansion,
  frontierIndexIdentifier,
  type IterativeGraphOperation,
  type IterativeGraphRunContext,
  type NodeIdentityKey,
  nodeIdentityKey,
  type OrientedEdgeChunk,
  orientedEdgeChunksFor,
  reduceExpandedWorkingSet,
  runIterativeGraphOperation,
  supportsTemporaryIteration,
  withInlineIterativeGraphOperation,
} from "./iterative-graph-operation";
import { assertSemanticOptionsSupported } from "./semantic";
import type {
  InternalWidestPathScoresOptions,
  PathNode,
  WidestPathScore,
} from "./types";

const ALGORITHM = "widestPathScores";
const DEFAULT_MAX_ITERATIONS = 1000;

type ScoringOptions = InternalWidestPathScoresOptions<GraphDef>;

type FrontierState = Readonly<{
  frontierCount: number;
  workingTableSize: number;
}>;

type ScoreRow = Readonly<{
  node_id: string;
  node_kind: string;
  score: number | string;
}>;

export async function executeWidestPathScores<G extends GraphDef>(
  ctx: AlgorithmContext,
  source: PathNode,
  options: InternalWidestPathScoresOptions<G>,
): Promise<readonly WidestPathScore[]> {
  assertSemanticOptionsSupported(ctx, options, ALGORITHM);
  assertEdgeKinds(ctx, options.edges);
  assertWeightOptions(
    ALGORITHM,
    options.weightProperty,
    options.defaultWeight,
    "signed",
  );
  const maxIterations = resolveMaxIterations(
    options.maxIterations,
    DEFAULT_MAX_ITERATIONS,
    ALGORITHM,
  );
  const { direction } = options;
  if (direction !== undefined && !["out", "in", "both"].includes(direction)) {
    throw new ConfigurationError(
      `${ALGORITHM} direction must be "out", "in", or "both".`,
      { direction },
    );
  }
  if (!ctx.backend.capabilities.execution.interactiveTransactions) {
    throw new UnsupportedBackendCapabilityError(
      ALGORITHM,
      "interactiveTransactions",
      { dialect: ctx.backend.dialect, supported: false },
      "Use a backend that can pin a read transaction for all graph relaxation rounds.",
    );
  }

  const scores = await (supportsTemporaryIteration(ctx) ?
    scoreWithWorkingTable(ctx, source, options, maxIterations)
  : scoreInline(ctx, source, options, maxIterations));
  return scores.toSorted((left, right) =>
    compareIdThenKind(left.id, left.kind, right.id, right.kind),
  );
}

async function auditWeightsInSnapshot(
  operation: IterativeGraphOperation,
  options: ScoringOptions,
): Promise<void> {
  await assertSnapshotIsolation(
    operation.backend,
    operation.ctx.graphId,
    ALGORITHM,
  );
  await assertValidEdgeWeights(
    operation,
    options.weightProperty,
    options.defaultWeight,
    "signed",
  );
}

/** Exact identity and visibility for both the SQL and inline seeds. */
function selectVisibleSource(
  operation: IterativeGraphOperation,
  source: PathNode,
): SqlFragment {
  if (operation.resolveIdentity) {
    return sql`
      SELECT DISTINCT
        COALESCE(c.class_id, n.id) AS id,
        COALESCE(c.class_kind, n.kind) AS kind
      FROM ${operation.schema.nodesTable} n
      LEFT JOIN ${operation.schema.identityClosureTable} c
        ON c.graph_id = ${operation.ctx.graphId}
        AND c.member_kind = n.kind
        AND c.member_id = n.id
      WHERE n.graph_id = ${operation.ctx.graphId}
        AND n.id = ${source.id}
        AND n.kind = ${source.kind}
        AND ${operation.nodeTemporalFilter}
    `;
  }
  return sql`
    SELECT n.id, n.kind
    FROM ${operation.schema.nodesTable} n
    WHERE n.graph_id = ${operation.ctx.graphId}
      AND n.id = ${source.id}
      AND n.kind = ${source.kind}
      AND ${operation.nodeTemporalFilter}
  `;
}

function scoreWithWorkingTable(
  ctx: AlgorithmContext,
  source: PathNode,
  options: ScoringOptions,
  maxIterations: number,
): Promise<readonly WidestPathScore[]> {
  return runIterativeGraphOperation<FrontierState, readonly WidestPathScore[]>(
    ctx,
    options,
    {
      algorithm: ALGORITHM,
      maxIterations,
      createWorkingTable: ({ workingTable }) => sql`
        CREATE TEMP TABLE ${workingTable} (
          graph_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          node_kind TEXT NOT NULL,
          score DOUBLE PRECISION,
          pending_score DOUBLE PRECISION,
          improved_round BIGINT NOT NULL,
          PRIMARY KEY (graph_id, run_id, node_kind, node_id)
        )
      `,
      async initialize(context) {
        await auditWeightsInSnapshot(context.operation, options);
        const frontierCount = await seedWorkingTable(context, source);
        if (frontierCount > 0) {
          await context.executeTemporary(sql`
            CREATE INDEX ${frontierIndexIdentifier(context)}
            ON ${context.workingTable} (graph_id, run_id, improved_round)
          `);
          const pendingIndex = sql.identifier(
            `typegraph_widest_pending_${context.runId.replaceAll("-", "_")}`,
          );
          await context.executeTemporary(sql`
            CREATE INDEX ${pendingIndex}
            ON ${context.workingTable} (graph_id, run_id)
            WHERE pending_score IS NOT NULL
          `);
        }
        return { frontierCount, workingTableSize: frontierCount };
      },
      runRound: relaxWorkingTableRound,
      hasConverged: (state) => state.frontierCount === 0,
      extractResult: readWorkingTableScores,
    },
  );
}

async function seedWorkingTable(
  context: IterativeGraphRunContext,
  source: PathNode,
): Promise<number> {
  const { operation, workingTable, graphId, runId } = context;
  const seeded = await context.backend.execute<Readonly<{ node_id: string }>>(
    asCompiledControlRowsSql(sql`
      INSERT INTO ${workingTable}
        (graph_id, run_id, node_id, node_kind, improved_round)
      SELECT ${graphId}, ${runId}, visible.id, visible.kind, 0
      FROM (${selectVisibleSource(operation, source)}) visible
      WHERE TRUE
      ON CONFLICT (graph_id, run_id, node_kind, node_id) DO NOTHING
      RETURNING node_id
    `),
  );
  // The seed has no bottleneck score. Its first edge supplies the score.
  return seeded.length;
}

/**
 * Freeze the frontier for the entire round. Every edge-kind chunk reads the
 * last committed score and writes only pending improvements. Applying the
 * pending values together keeps convergence independent of the bind limit.
 */
async function relaxWorkingTableRound(
  context: IterativeGraphRunContext,
  state: FrontierState,
  iteration: number,
): Promise<FrontierState> {
  const { operation, workingTable, graphId, runId } = context;
  for (const edgeChunk of orientedEdgeChunksFor(
    operation,
    operation.direction,
  )) {
    await stageWorkingTableCandidates(context, iteration - 1, edgeChunk);
  }

  const improved = await context.backend.execute<Readonly<{ node_id: string }>>(
    asCompiledControlRowsSql(sql`
      UPDATE ${workingTable}
      SET score = pending_score, pending_score = NULL, improved_round = ${iteration}
      WHERE graph_id = ${graphId}
        AND run_id = ${runId}
        AND pending_score IS NOT NULL
      RETURNING node_id
    `),
  );
  return {
    frontierCount: improved.length,
    // Re-improvements also count here, which can only refresh statistics sooner.
    workingTableSize: state.workingTableSize + improved.length,
  };
}

/** Reduce parallel edges and competing paths to one bottleneck per target. */
async function stageWorkingTableCandidates(
  context: IterativeGraphRunContext,
  frontierRound: number,
  edgeChunk: OrientedEdgeChunk,
): Promise<void> {
  const { operation, workingTable, graphId, runId } = context;
  const expansion = compileWorkingTableEdgeExpansion(
    operation,
    workingTable,
    sql`w.graph_id = ${graphId} AND w.run_id = ${runId} AND w.improved_round = ${frontierRound}`,
    operation.direction,
    edgeChunk,
    sql`w.score AS source_score`,
  );
  const { dialect } = operation.ctx;
  // The weight audit and these rounds share one snapshot. Each expanded
  // weight is present; a NULL source score identifies the seed.
  const query =
    operation.resolveIdentity ?
      sql`
        INSERT INTO ${workingTable}
          (graph_id, run_id, node_id, node_kind, pending_score, improved_round)
        SELECT ${graphId}, ${runId}, candidates.target_id, candidates.target_kind,
          candidates.score, -1
        FROM (
          SELECT ${dialect.binaryText(sql`expanded.target_id`)} AS target_id,
            ${dialect.binaryText(sql`expanded.target_kind`)} AS target_kind,
            MAX(CASE WHEN expanded.source_score < expanded.weight
              THEN expanded.source_score ELSE expanded.weight END) AS score
          FROM (${expansion}) expanded
          GROUP BY 1, 2
        ) candidates
        WHERE TRUE
        ON CONFLICT (graph_id, run_id, node_kind, node_id) DO UPDATE
        SET pending_score = excluded.pending_score
        WHERE ${workingTable}.improved_round <> 0
          AND excluded.pending_score > COALESCE(${workingTable}.pending_score, ${workingTable}.score)
      `
    : sql`
      INSERT INTO ${workingTable}
        (graph_id, run_id, node_id, node_kind, pending_score, improved_round)
      SELECT ${graphId}, ${runId}, candidates.target_id, candidates.target_kind,
        candidates.score, -1
      FROM (
        SELECT ${dialect.binaryText(sql`expanded.target_id`)} AS target_id,
          ${dialect.binaryText(sql`expanded.target_kind`)} AS target_kind,
          MAX(CASE WHEN expanded.source_score < expanded.weight
            THEN expanded.source_score ELSE expanded.weight END) AS score
        FROM (${expansion}) expanded
        GROUP BY 1, 2
      ) candidates
      JOIN ${operation.schema.nodesTable} n
        ON n.graph_id = ${graphId}
        AND n.id = candidates.target_id
        AND n.kind = candidates.target_kind
      WHERE ${operation.nodeTemporalFilter}
      ON CONFLICT (graph_id, run_id, node_kind, node_id) DO UPDATE
      SET pending_score = excluded.pending_score
      WHERE ${workingTable}.improved_round <> 0
        AND excluded.pending_score > COALESCE(${workingTable}.pending_score, ${workingTable}.score)
    `;
  await context.executeTemporary(query);
}

async function readWorkingTableScores({
  backend,
  workingTable,
  graphId,
  runId,
}: IterativeGraphRunContext): Promise<readonly WidestPathScore[]> {
  const rows = await backend.execute<ScoreRow>(
    asCompiledReadRowsSql(sql`
      SELECT node_id, node_kind, score
      FROM ${workingTable}
      WHERE graph_id = ${graphId} AND run_id = ${runId} AND score IS NOT NULL
    `),
  );
  return rows.map((row) => ({
    id: row.node_id,
    kind: row.node_kind,
    score: Number(row.score) + 0,
  }));
}

function scoreInline(
  ctx: AlgorithmContext,
  source: PathNode,
  options: ScoringOptions,
  maxIterations: number,
): Promise<readonly WidestPathScore[]> {
  return withInlineIterativeGraphOperation(ctx, options, async (operation) => {
    await auditWeightsInSnapshot(operation, options);
    const sourceRows = await operation.backend.execute<PathNode>(
      asCompiledReadRowsSql(selectVisibleSource(operation, source)),
    );
    const resolvedSource = sourceRows[0];
    if (resolvedSource === undefined) return [];

    const sourceKey = nodeIdentityKey(resolvedSource);
    const scores = new Map<NodeIdentityKey, WidestPathScore>();
    let frontier: readonly PathNode[] = [resolvedSource];
    for (let iteration = 1; frontier.length > 0; iteration++) {
      if (iteration > maxIterations) {
        throw new GraphAlgorithmConvergenceError(ALGORITHM, maxIterations);
      }
      const candidates = await reduceExpandedWorkingSet<WidestPathScore>(
        operation,
        frontier,
        operation.direction,
        (pending, { source: predecessor, target, weight }) => {
          if (weight === undefined) {
            throw new CompilerInvariantError(
              "Widest-path expansion did not carry the audited edge weight.",
              { source: predecessor, target },
            );
          }
          const prefixScore = scores.get(nodeIdentityKey(predecessor))?.score;
          const score = Math.min(prefixScore ?? weight, weight);
          return pending === undefined || score > pending.score ?
              { id: target.id, kind: target.kind, score: score + 0 }
            : pending;
        },
      );
      const improved: PathNode[] = [];
      for (const [key, candidate] of candidates) {
        if (key === sourceKey) continue;
        const previous = scores.get(key);
        if (previous === undefined || candidate.score > previous.score) {
          scores.set(key, candidate);
          improved.push(candidate);
        }
      }
      frontier = improved;
    }
    return [...scores.values()];
  });
}
