import type { GraphDef } from "../../core/define-graph";
import { ConfigurationError } from "../../errors";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import { asCompiledReadRowsSql } from "../../query/sql-intent";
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
  assertValidEdgeWeights,
  assertWeightOptions,
} from "./edge-weight-audit";
import {
  compareNodeIdentity,
  compileWorkingTableEdgeExpansion,
  countWorkingTableRows,
  DEFAULT_MAX_BIND_PARAMETERS,
  type IterativeGraphOperation,
  type IterativeGraphRunContext,
  type NodeIdentityKey,
  nodeIdentityKey,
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
  InternalPageRankOptions,
  InternalPersonalizedPageRankOptions,
  PageRankScore,
  PersonalizedPageRankSeed,
} from "./types";

type IterationState = Readonly<{
  activeScoreColumn: ScoreColumn;
  maximumChange: number;
  workingTableSize: number;
}>;

type ScoreColumn = "next_score" | "score";

type ResolvedPageRankOptions = Readonly<{
  dampingFactor: number;
  tolerance: number;
  maxIterations: number;
  nodeKinds: readonly string[] | undefined;
  topK: number | undefined;
  edgeWeights: EdgeWeightSource | undefined;
}>;

/** The caller's edge-weight source; absent for an unweighted run. */
type EdgeWeightSource = Readonly<{
  weightProperty: string;
  defaultWeight: number | undefined;
}>;

type PageRankAlgorithm = "pageRank" | "personalizedPageRank";

type NormalizedSeed = Readonly<{
  id: string;
  kind: string;
  weight: number;
}>;

type MetricRow = Readonly<{ value: number | string | null }>;
type IdentityRow = Readonly<{ node_id: string; node_kind: string }>;
type ScoreRow = Readonly<{
  node_id: string;
  node_kind: string;
  score: number | string;
}>;

const DEFAULT_DAMPING_FACTOR = 0.85;
const DEFAULT_TOLERANCE = 1e-8;
const DEFAULT_MAX_ITERATIONS = 1000;
/** Each seed VALUES row binds its id, kind, and weight. */
const BIND_PARAMETERS_PER_SEED = 3;
/** The seed UPDATE statement also binds the graph and run identifiers. */
const RESERVED_SEED_STATEMENT_BIND_PARAMETERS = 2;

/** Computes global PageRank with a uniform teleport distribution. */
export async function executePageRank<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalPageRankOptions<G>,
): Promise<readonly PageRankScore[]> {
  return executePageRankOperation(ctx, options, undefined);
}

/** Computes personalized PageRank with a weighted multi-seed teleport vector. */
export async function executePersonalizedPageRank<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalPersonalizedPageRankOptions<G>,
): Promise<readonly PageRankScore[]> {
  return executePageRankOperation(ctx, options, normalizeSeeds(options.seeds));
}

function executePageRankOperation<G extends GraphDef>(
  ctx: AlgorithmContext,
  options: InternalPageRankOptions<G>,
  seeds: readonly NormalizedSeed[] | undefined,
): Promise<readonly PageRankScore[]> {
  const algorithm: PageRankAlgorithm =
    seeds === undefined ? "pageRank" : "personalizedPageRank";
  assertSemanticOptionsSupported(ctx, options, algorithm);
  assertEdgeKinds(ctx, options.edges);
  assertNodeKindScope(ctx, options.nodeKinds);
  assertGraphAnalyticsSupported(ctx, algorithm);
  const resolved = resolvePageRankOptions(options, algorithm);
  const traversalOptions: InternalTraversalOptions = {
    edges: options.edges,
    direction: options.direction ?? "out",
    ...pickTemporalOptions(options),
    ...pickSemanticOptions(options),
    ...(options.workingMemory === undefined ?
      {}
    : { workingMemory: options.workingMemory }),
    ...(resolved.edgeWeights === undefined ?
      {}
    : {
        weightProperty: resolved.edgeWeights.weightProperty,
        ...(resolved.edgeWeights.defaultWeight === undefined ?
          {}
        : { defaultWeight: resolved.edgeWeights.defaultWeight }),
      }),
  };

  return runIterativeGraphOperation(ctx, traversalOptions, {
    algorithm,
    maxIterations: resolved.maxIterations,
    createWorkingTable,
    populate: (context) =>
      populateWorkingTable(context, resolved.nodeKinds, resolved.edgeWeights),
    initialize: (context, populatedRowCount) =>
      initializeWorkingTable(context, populatedRowCount, seeds),
    runRound: (context, state) =>
      runPowerIterationRound(context, state, resolved.dampingFactor),
    hasConverged(state) {
      return state.maximumChange <= resolved.tolerance;
    },
    extractResult: (context, state) =>
      extractScores(context, state, resolved.topK),
  });
}

function resolvePageRankOptions<G extends GraphDef>(
  options: InternalPageRankOptions<G>,
  algorithm: PageRankAlgorithm,
): ResolvedPageRankOptions {
  const dampingFactor = options.dampingFactor ?? DEFAULT_DAMPING_FACTOR;
  if (
    !Number.isFinite(dampingFactor) ||
    dampingFactor < 0 ||
    dampingFactor >= 1
  ) {
    throw new ConfigurationError(
      `PageRank dampingFactor must be finite and in [0, 1), got ${String(dampingFactor)}.`,
      { dampingFactor },
    );
  }

  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new ConfigurationError(
      `PageRank tolerance must be finite and greater than 0, got ${String(tolerance)}.`,
      { tolerance },
    );
  }

  assertPositiveSafeIntegerOption(options.topK, algorithm, "topK");

  return {
    dampingFactor,
    tolerance,
    maxIterations: resolveMaxIterations(
      options.maxIterations,
      DEFAULT_MAX_ITERATIONS,
      algorithm,
    ),
    nodeKinds: options.nodeKinds,
    topK: options.topK,
    edgeWeights: resolveEdgeWeightSource(options, algorithm),
  };
}

function resolveEdgeWeightSource<G extends GraphDef>(
  options: InternalPageRankOptions<G>,
  algorithm: PageRankAlgorithm,
): EdgeWeightSource | undefined {
  const { weightProperty, defaultWeight } = options;
  if (weightProperty === undefined) {
    if (defaultWeight === undefined) return undefined;
    throw new ConfigurationError(
      `${algorithm} defaultWeight requires weightProperty.`,
      { defaultWeight },
    );
  }
  assertWeightOptions(algorithm, weightProperty, defaultWeight);
  return { weightProperty, defaultWeight };
}

function normalizeSeeds<G extends GraphDef>(
  seeds: readonly PersonalizedPageRankSeed<G>[],
): readonly NormalizedSeed[] {
  if (seeds.length === 0) {
    throw new ConfigurationError(
      "Personalized PageRank requires at least one seed.",
      { seeds },
    );
  }

  const combined = new Map<NodeIdentityKey, NormalizedSeed>();
  for (const seed of seeds) {
    // Keep seed identities portable to PostgreSQL, whose text type rejects NUL.
    if (
      typeof seed.id !== "string" ||
      seed.id.length === 0 ||
      seed.id.includes("\u0000") ||
      typeof seed.kind !== "string" ||
      seed.kind.length === 0 ||
      seed.kind.includes("\u0000")
    ) {
      throw new ConfigurationError(
        "Personalized PageRank seed id and kind must be non-empty strings without NUL characters.",
        { seed },
      );
    }
    const weight = seed.weight ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new ConfigurationError(
        `Personalized PageRank seed weight must be finite and greater than 0, got ${String(weight)}.`,
        { seed },
      );
    }
    const key = nodeIdentityKey(seed);
    const previous = combined.get(key);
    const combinedWeight = (previous?.weight ?? 0) + weight;
    if (!Number.isFinite(combinedWeight)) {
      throw new ConfigurationError(
        "Personalized PageRank seed weights overflowed while combining duplicate seeds.",
        { seed },
      );
    }
    combined.set(key, { id: seed.id, kind: seed.kind, weight: combinedWeight });
  }

  const combinedSeeds = [...combined.values()];
  let maximumWeight = 0;
  for (const seed of combinedSeeds) {
    maximumWeight = Math.max(maximumWeight, seed.weight);
  }
  const scaledTotal = combinedSeeds.reduce(
    (total, seed) => total + seed.weight / maximumWeight,
    0,
  );
  return combinedSeeds
    .map((seed) => {
      const weight = seed.weight / maximumWeight / scaledTotal;
      if (weight === 0) {
        throw new ConfigurationError(
          "Personalized PageRank seed weights differ too much to normalize without underflow.",
          { seed },
        );
      }
      return { id: seed.id, kind: seed.kind, weight };
    })
    .toSorted((left, right) => compareNodeIdentity(left, right));
}

function createWorkingTable(context: IterativeGraphRunContext): SqlFragment {
  return sql`
    CREATE TEMP TABLE ${context.workingTable} (
      graph_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_kind TEXT NOT NULL,
      score DOUBLE PRECISION NOT NULL,
      next_score DOUBLE PRECISION NOT NULL,
      personalization DOUBLE PRECISION NOT NULL,
      out_weight DOUBLE PRECISION NOT NULL,
      PRIMARY KEY (graph_id, run_id, node_kind, node_id)
    )
  `;
}

async function populateWorkingTable(
  context: IterativeGraphRunContext,
  nodeKinds: readonly string[] | undefined,
  edgeWeights: EdgeWeightSource | undefined,
): Promise<number> {
  // Before any working-table statement, so an invalid weight is reported the
  // same way whatever the node scope, seeds or reachability turn out to be.
  if (edgeWeights !== undefined) {
    await assertValidEdgeWeights(
      context.operation,
      edgeWeights.weightProperty,
      edgeWeights.defaultWeight,
    );
  }
  await seedWorkingTableFromNodes(context, nodeKinds, [
    { name: "score", value: sql.raw("0.0") },
    { name: "next_score", value: sql.raw("0.0") },
    { name: "personalization", value: sql.raw("0.0") },
    { name: "out_weight", value: sql.raw("0.0") },
  ]);
  return countWorkingTableRows(context);
}

async function initializeWorkingTable(
  context: IterativeGraphRunContext,
  workingTableSize: number,
  seeds: readonly NormalizedSeed[] | undefined,
): Promise<IterationState> {
  const { operation, workingTable, graphId, runId } = context;
  if (workingTableSize === 0) {
    if (seeds !== undefined) {
      throw missingSeedError(seeds);
    }
    return {
      activeScoreColumn: "score",
      maximumChange: 0,
      workingTableSize,
    };
  }

  if (seeds === undefined) {
    const uniformWeight = 1 / workingTableSize;
    await context.executeTemporary(sql`
      UPDATE ${workingTable}
      SET score = ${uniformWeight},
          personalization = ${uniformWeight}
      WHERE graph_id = ${graphId} AND run_id = ${runId}
    `);
  } else {
    await initializePersonalization(context, seeds);
  }

  for (const edgeChunk of orientedEdgeChunksFor(
    operation,
    operation.direction,
  )) {
    await accumulateOutWeights(context, edgeChunk);
  }
  return {
    activeScoreColumn: "score",
    maximumChange: Number.POSITIVE_INFINITY,
    workingTableSize,
  };
}

async function resolveCanonicalSeeds(
  context: IterativeGraphRunContext,
  seeds: readonly NormalizedSeed[],
): Promise<readonly NormalizedSeed[]> {
  if (!context.operation.resolveIdentity) return seeds;
  const resolvedMap = new Map<NodeIdentityKey, NormalizedSeed>();
  for (const seed of seeds) {
    const rows = await context.backend.execute<
      Readonly<{ class_id: string; class_kind: string }>
    >(
      asCompiledReadRowsSql(sql`
        SELECT
          COALESCE(c.class_id, n.id) AS class_id,
          COALESCE(c.class_kind, n.kind) AS class_kind
        FROM ${context.operation.schema.nodesTable} n
        LEFT JOIN ${context.operation.schema.identityClosureTable} c
          ON c.graph_id = ${context.graphId}
          AND c.member_kind = n.kind
          AND c.member_id = n.id
        WHERE n.graph_id = ${context.graphId}
          AND n.id = ${seed.id}
          AND n.kind = ${seed.kind}
          AND ${context.operation.nodeTemporalFilter}
        LIMIT 1
      `),
    );
    const canonical = rows[0];
    if (canonical === undefined) {
      throw missingSeedError([seed]);
    }
    const resolved: NormalizedSeed = {
      id: canonical.class_id,
      kind: canonical.class_kind,
      weight: seed.weight,
    };
    const key = nodeIdentityKey(resolved);
    const existing = resolvedMap.get(key);
    resolvedMap.set(key, {
      id: resolved.id,
      kind: resolved.kind,
      weight: (existing?.weight ?? 0) + resolved.weight,
    });
  }
  return [...resolvedMap.values()].toSorted((left, right) =>
    compareNodeIdentity(left, right),
  );
}

async function initializePersonalization(
  context: IterativeGraphRunContext,
  rawSeeds: readonly NormalizedSeed[],
): Promise<void> {
  const seeds = await resolveCanonicalSeeds(context, rawSeeds);
  const parameterLimit =
    context.operation.backend.capabilities.maxBindParameters ??
    DEFAULT_MAX_BIND_PARAMETERS;
  const seedChunkSize = Math.floor(
    (parameterLimit - RESERVED_SEED_STATEMENT_BIND_PARAMETERS) /
      BIND_PARAMETERS_PER_SEED,
  );
  if (seedChunkSize < 1) {
    throw new ConfigurationError(
      "Personalized PageRank cannot fit one seed within the backend bind-parameter limit.",
      { parameterLimit },
    );
  }

  for (let offset = 0; offset < seeds.length; offset += seedChunkSize) {
    const chunk = seeds.slice(offset, offset + seedChunkSize);
    const values = sql.join(
      chunk.map(
        (seed) =>
          sql`(${seed.id}, ${seed.kind}, CAST(${seed.weight} AS DOUBLE PRECISION))`,
      ),
      sql`, `,
    );
    await context.executeTemporary(sql`
      WITH seed_values(node_id, node_kind, weight) AS (VALUES ${values})
      UPDATE ${context.workingTable} AS target
      SET score = seed_values.weight,
          personalization = seed_values.weight
      FROM seed_values
      WHERE target.graph_id = ${context.graphId}
        AND target.run_id = ${context.runId}
        AND target.node_id = seed_values.node_id
        AND target.node_kind = seed_values.node_kind
    `);
  }

  const matchedRows = await context.backend.execute<IdentityRow>(
    asCompiledReadRowsSql(sql`
      SELECT node_id, node_kind
      FROM ${context.workingTable}
      WHERE graph_id = ${context.graphId}
        AND run_id = ${context.runId}
        AND personalization > 0
    `),
  );
  const matched = new Set(
    matchedRows.map((row) =>
      nodeIdentityKey({ id: row.node_id, kind: row.node_kind }),
    ),
  );
  const missing = seeds.filter((seed) => !matched.has(nodeIdentityKey(seed)));
  if (missing.length > 0) throw missingSeedError(missing);
}

function missingSeedError(
  seeds: readonly NormalizedSeed[],
): ConfigurationError {
  return new ConfigurationError(
    "Personalized PageRank seeds must identify visible nodes inside the selected induced subgraph.",
    { missingSeeds: seeds.map((seed) => ({ id: seed.id, kind: seed.kind })) },
  );
}

async function accumulateOutWeights(
  context: IterativeGraphRunContext,
  edgeChunk: OrientedEdgeChunk,
): Promise<void> {
  const { operation, workingTable, graphId, runId } = context;
  const expansion = compileWorkingTableEdgeExpansion(
    operation,
    workingTable,
    sql`w.graph_id = ${graphId} AND w.run_id = ${runId}`,
    operation.direction,
    edgeChunk,
  );
  const transitionWeight = compileTransitionWeight(operation);

  await context.executeTemporary(sql`
    WITH scoped_edges AS (
      SELECT
        expanded.source_id,
        expanded.source_kind,
        ${transitionWeight} AS transition_weight
      FROM (${expansion}) expanded
      JOIN ${workingTable} scoped_target
        ON scoped_target.graph_id = ${graphId}
        AND scoped_target.run_id = ${runId}
        AND scoped_target.node_id = expanded.target_id
        AND scoped_target.node_kind = expanded.target_kind
    ), degrees AS (
      SELECT source_id, source_kind, SUM(transition_weight) AS out_weight
      FROM scoped_edges
      GROUP BY source_id, source_kind
    )
    UPDATE ${workingTable} AS target
    SET out_weight = target.out_weight + degrees.out_weight
    FROM degrees
    WHERE target.graph_id = ${graphId}
      AND target.run_id = ${runId}
      AND target.node_id = degrees.source_id
      AND target.node_kind = degrees.source_kind
  `);
}

/**
 * The share of a source's rank one expanded edge row carries, before it is
 * divided by the source's total: the edge's weight on a weighted run (the
 * `weight` column every weighted expansion carries), one otherwise. Summed
 * per source it is the out-weight; a source whose total is zero is dangling,
 * weighted or not.
 *
 * `both` emits one row per edge endpoint, and a self-loop appears in both
 * branches, so each of its incidences must count half as much as any other
 * incidence for the physical edge to keep its own total. Parallel self-loops
 * remain distinct. The unweighted walk halves the self-loop's incidences.
 * The weighted walk doubles every other incidence instead: only the ratio of
 * a source's transition weights matters, doubling a double is exact, and
 * halving the smallest one would round to zero and erase the edge.
 */
function compileTransitionWeight(
  operation: IterativeGraphOperation,
): SqlFragment {
  const weighted = operation.weightExpression !== undefined;
  if (operation.direction !== "both") {
    return weighted ? sql`expanded.weight` : sql`1.0`;
  }
  const selfLoopIncidence = weighted ? sql`expanded.weight` : sql`0.5`;
  const otherIncidence = weighted ? sql`2.0 * expanded.weight` : sql`1.0`;
  return sql`
    CASE
      WHEN expanded.source_id = expanded.target_id
       AND expanded.source_kind = expanded.target_kind
      THEN ${selfLoopIncidence}
      ELSE ${otherIncidence}
    END
  `;
}

/**
 * One expanded edge row's contribution to its target. The weighted walk
 * normalizes the edge's weight by its source's total before multiplying by
 * the source's score: a weight's scale then never meets a score, so a lone
 * edge of any accepted weight carries its source's whole rank. The unweighted
 * walk keeps the order it has always had, and with it its exact scores.
 */
function compileEdgeContribution(
  operation: IterativeGraphOperation,
): SqlFragment {
  return operation.weightExpression === undefined ?
      sql`source_score * transition_weight / source_out_weight`
    : sql`source_score * (transition_weight / source_out_weight)`;
}

async function runPowerIterationRound(
  context: IterativeGraphRunContext,
  state: IterationState,
  dampingFactor: number,
): Promise<IterationState> {
  const sourceScoreColumn = state.activeScoreColumn;
  const targetScoreColumn: ScoreColumn =
    sourceScoreColumn === "score" ? "next_score" : "score";
  await resetTargetScores(
    context,
    sourceScoreColumn,
    targetScoreColumn,
    dampingFactor,
  );

  for (const edgeChunk of orientedEdgeChunksFor(
    context.operation,
    context.operation.direction,
  )) {
    await accumulateContributions(
      context,
      edgeChunk,
      dampingFactor,
      sourceScoreColumn,
      targetScoreColumn,
    );
  }

  const maximumChange = await readMaximumChange(
    context,
    sourceScoreColumn,
    targetScoreColumn,
  );
  return {
    activeScoreColumn: targetScoreColumn,
    maximumChange,
    workingTableSize: state.workingTableSize,
  };
}

async function resetTargetScores(
  context: IterativeGraphRunContext,
  sourceScoreColumn: ScoreColumn,
  targetScoreColumn: ScoreColumn,
  dampingFactor: number,
): Promise<void> {
  const sourceScore = sql.identifier(sourceScoreColumn);
  const targetScore = sql.identifier(targetScoreColumn);
  await context.executeTemporary(sql`
    UPDATE ${context.workingTable}
    SET ${targetScore} = personalization * (
      ${1 - dampingFactor} + ${dampingFactor} * (
        SELECT COALESCE(SUM(dangling.${sourceScore}), 0.0)
        FROM ${context.workingTable} dangling
        WHERE dangling.graph_id = ${context.graphId}
          AND dangling.run_id = ${context.runId}
          AND dangling.out_weight = 0.0
      )
    )
    WHERE graph_id = ${context.graphId} AND run_id = ${context.runId}
  `);
}

async function accumulateContributions(
  context: IterativeGraphRunContext,
  edgeChunk: OrientedEdgeChunk,
  dampingFactor: number,
  sourceScoreColumn: ScoreColumn,
  targetScoreColumn: ScoreColumn,
): Promise<void> {
  const { operation, workingTable, graphId, runId } = context;
  const sourceScore = sql.identifier(sourceScoreColumn);
  const targetScore = sql.identifier(targetScoreColumn);
  const expansion = compileWorkingTableEdgeExpansion(
    operation,
    workingTable,
    sql`w.graph_id = ${graphId} AND w.run_id = ${runId}`,
    operation.direction,
    edgeChunk,
    sql`w.${sourceScore} AS source_score, w.out_weight AS source_out_weight`,
  );
  const transitionWeight = compileTransitionWeight(operation);

  await context.executeTemporary(sql`
    WITH scoped_edges AS (
      SELECT
        expanded.target_id,
        expanded.target_kind,
        expanded.source_score,
        expanded.source_out_weight,
        ${transitionWeight} AS transition_weight
      FROM (${expansion}) expanded
      JOIN ${workingTable} scoped_target
        ON scoped_target.graph_id = ${graphId}
        AND scoped_target.run_id = ${runId}
        AND scoped_target.node_id = expanded.target_id
        AND scoped_target.node_kind = expanded.target_kind
      WHERE expanded.source_out_weight > 0.0
    ), contributions AS (
      SELECT
        target_id,
        target_kind,
        SUM(${compileEdgeContribution(operation)}) AS score
      FROM scoped_edges
      GROUP BY target_id, target_kind
    )
    UPDATE ${workingTable} AS target
    SET ${targetScore} = target.${targetScore} + ${dampingFactor} * contributions.score
    FROM contributions
    WHERE target.graph_id = ${graphId}
      AND target.run_id = ${runId}
      AND target.node_id = contributions.target_id
      AND target.node_kind = contributions.target_kind
  `);
}

async function readMaximumChange(
  context: IterativeGraphRunContext,
  sourceScoreColumn: ScoreColumn,
  targetScoreColumn: ScoreColumn,
): Promise<number> {
  const sourceScore = sql.identifier(sourceScoreColumn);
  const targetScore = sql.identifier(targetScoreColumn);
  const rows = await context.backend.execute<MetricRow>(
    asCompiledReadRowsSql(sql`
      SELECT COALESCE(MAX(ABS(${targetScore} - ${sourceScore})), 0.0) AS value
      FROM ${context.workingTable}
      WHERE graph_id = ${context.graphId} AND run_id = ${context.runId}
    `),
  );
  return Number(rows[0]?.value ?? 0);
}

async function extractScores(
  context: IterativeGraphRunContext,
  state: IterationState,
  topK: number | undefined,
): Promise<readonly PageRankScore[]> {
  const score = sql.identifier(state.activeScoreColumn);
  const nodeId = context.operation.ctx.dialect.binaryText(sql`node_id`);
  const nodeKind = context.operation.ctx.dialect.binaryText(sql`node_kind`);
  const limitClause = topK === undefined ? sql.empty() : sql`LIMIT ${topK}`;
  const rows = await context.backend.execute<ScoreRow>(
    asCompiledReadRowsSql(sql`
      SELECT node_id, node_kind, ${score} AS score
      FROM ${context.workingTable}
      WHERE graph_id = ${context.graphId} AND run_id = ${context.runId}
      ORDER BY ${score} DESC, ${nodeId}, ${nodeKind}
      ${limitClause}
    `),
  );
  return rows.map((row) => ({
    id: row.node_id,
    kind: row.node_kind,
    score: Number(row.score),
  }));
}
