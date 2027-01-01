import { resolveRecursiveTraversal } from "../../backend/capabilities/recursive-traversal";
import type { GraphDef } from "../../core/define-graph";
import { GraphAlgorithmConvergenceError } from "../../errors";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledControlRowsSql,
  asCompiledReadRowsSql,
} from "../../query/sql-intent";
import {
  type AlgorithmContext,
  assertEdgeKinds,
  compileEndpointFilter,
  endpointNames,
  endpointsCanOverlap,
  type InternalTraversalOptions,
  type ResolvedNodeEndpoint,
  resolveMaxIterations,
  resolveNodeEndpoint,
} from "./context";
import {
  assertValidEdgeWeights,
  assertWeightOptions,
} from "./edge-weight-audit";
import {
  compareNodeIdentity,
  compileWorkingTableExpansion,
  fetchVisibleWorkingNodes,
  frontierIndexIdentifier,
  type IterativeGraphOperation,
  type IterativeGraphRunContext,
  type NodeExpansion,
  nodeIdentityFromRow,
  type NodeIdentityKey,
  nodeIdentityKey,
  orientedEdgeChunksFor,
  reduceExpandedWorkingSet,
  runIterativeGraphOperation,
  smallestSharedNode,
  supportsTemporaryIteration,
  withInlineIterativeGraphOperation,
} from "./iterative-graph-operation";
import { assertSemanticOptionsSupported } from "./semantic";
import type {
  InternalWeightedShortestPathOptions,
  NodeIdentifier,
  PathNode,
  WeightedShortestPathResult,
} from "./types";

const DEFAULT_WEIGHTED_SHORTEST_PATH_MAX_ITERATIONS = 1000;

const WEIGHTED_ALGORITHM_NAME = "weightedShortestPath";

/** Traversal options with the weight source guaranteed present. */
type WeightedTraversalOptions = InternalTraversalOptions &
  Readonly<{ weightProperty: string }>;

type WeightedState = Readonly<{
  frontierCount: number;
  workingTableSize: number;
  hasTarget: boolean;
  targets: readonly PathNode[];
  targetKeys: ReadonlySet<NodeIdentityKey>;
  /**
   * Cheapest known distance to any node with the target id, tracked in JS
   * from each round's RETURNING rows so the next round can prune with a
   * plain bound parameter instead of per-candidate subqueries.
   */
  bestTargetDistance: number | undefined;
}>;

type SeededRow = Readonly<{ node_id: string; node_kind: string }>;
type ImprovedRow = Readonly<{
  node_id: string;
  node_kind: string;
  distance: number | string;
}>;

type FrontierRound = Readonly<{
  frontierCount: number;
  bestTargetDistance: number | undefined;
}>;

type ChainRow = Readonly<{
  node_id: string;
  node_kind: string;
  distance: number | string;
  hops: number | string;
}>;

/**
 * A node settled by weighted relaxation: its best known distance from the
 * source, the hop count of the path achieving it, and the predecessor along
 * that path.
 */
type WeightedVisitedNode = Readonly<{
  id: string;
  kind: string;
  distance: number;
  hops: number;
  parentKey: NodeIdentityKey | undefined;
}>;

type WeightedCandidate = Readonly<{
  id: string;
  kind: string;
  distance: number;
  hops: number;
  parentId: string;
  parentKind: string;
}>;

/**
 * Finds the minimum-total-weight path from `from` to `to` by
 * frontier-based label-correcting relaxation: each round relaxes the edges
 * out of the nodes improved in the previous round, keeping one best
 * `(distance, predecessor)` per node identity, until no distance improves.
 * Weights must be non-negative, which makes pruning against the best known
 * target distance safe: a candidate costing strictly more than a path
 * already reaching the target can never win, while equal-cost candidates
 * stay admitted so the result tie-break sees every equal-cost target.
 */
export async function executeWeightedShortestPath<G extends GraphDef>(
  ctx: AlgorithmContext,
  from: NodeIdentifier,
  to: NodeIdentifier,
  options: InternalWeightedShortestPathOptions<G>,
): Promise<WeightedShortestPathResult | undefined> {
  assertSemanticOptionsSupported(ctx, options, WEIGHTED_ALGORITHM_NAME);
  assertEdgeKinds(ctx, options.edges);
  assertWeightOptions(
    WEIGHTED_ALGORITHM_NAME,
    options.weightProperty,
    options.defaultWeight,
  );
  const maxIterations = resolveMaxIterations(
    options.maxIterations,
    DEFAULT_WEIGHTED_SHORTEST_PATH_MAX_ITERATIONS,
    WEIGHTED_ALGORITHM_NAME,
  );
  // Structurally assignable — the internal options are the traversal options
  // plus the algorithm-only `maxIterations`, which the substrate ignores.
  const traversalOptions: WeightedTraversalOptions = options;

  const source = resolveNodeEndpoint(ctx, from);
  const target = resolveNodeEndpoint(ctx, to);

  // Non-negative weights make distance 0 unbeatable, so a self path needs
  // no relaxation rounds — only the weight audit (for deterministic data
  // errors) and a visibility check on the shared node. Endpoints that can
  // overlap but share no visible node have no path at all: the narrower of
  // the two then names no visible node.
  if (endpointsCanOverlap(source, target)) {
    return findWeightedSelfPath(ctx, source, target, traversalOptions);
  }

  if (supportsTemporaryIteration(ctx)) {
    return findWeightedShortestPathInWorkingTable(
      ctx,
      source,
      target,
      maxIterations,
      traversalOptions,
    );
  }
  return findWeightedShortestPathInline(
    ctx,
    source,
    target,
    maxIterations,
    traversalOptions,
  );
}

// ============================================================
// Working-table execution
// ============================================================

async function findWeightedShortestPathInWorkingTable(
  ctx: AlgorithmContext,
  source: ResolvedNodeEndpoint,
  target: ResolvedNodeEndpoint,
  maxIterations: number,
  options: WeightedTraversalOptions,
): Promise<WeightedShortestPathResult | undefined> {
  return runIterativeGraphOperation<
    WeightedState,
    WeightedShortestPathResult | undefined
  >(ctx, options, {
    algorithm: WEIGHTED_ALGORITHM_NAME,
    maxIterations,
    createWorkingTable,
    async initialize(context) {
      await assertValidEdgeWeights(
        context.operation,
        options.weightProperty,
        options.defaultWeight,
      );
      // A target no visible node carries can never be reached; converge
      // immediately instead of relaxing the source's entire component.
      if (context.operation.resolveIdentity) {
        const targets = await fetchVisibleWorkingNodes(context.operation, [
          target,
        ]);
        if (targets.length === 0) {
          return {
            frontierCount: 0,
            workingTableSize: 0,
            hasTarget: false,
            targets: [],
            targetKeys: new Set(),
            bestTargetDistance: undefined,
          };
        }
        const targetKeys = new Set(
          targets.map((node) => nodeIdentityKey(node)),
        );
        await context.executeTemporary(sql`
          CREATE INDEX ${frontierIndexIdentifier(context)}
          ON ${context.workingTable} (graph_id, run_id, improved_round)
        `);
        const seeded = await seedDistances(context, source);
        const sourceIsTarget = seeded.some((row) =>
          targetKeys.has(
            nodeIdentityKey({ id: row.node_id, kind: row.node_kind }),
          ),
        );
        return {
          frontierCount: sourceIsTarget ? 0 : seeded.length,
          workingTableSize: seeded.length,
          hasTarget: true,
          targets,
          targetKeys,
          bestTargetDistance: sourceIsTarget ? 0 : undefined,
        };
      }

      if (!(await hasVisibleNode(context.operation, target))) {
        return {
          frontierCount: 0,
          workingTableSize: 0,
          hasTarget: false,
          targets: [],
          targetKeys: new Set(),
          bestTargetDistance: undefined,
        };
      }
      // Each round scans only the previous round's frontier; without this
      // index that filter re-scans the whole (growing) working table, since
      // the identity primary key cannot serve an improved_round lookup.
      await context.executeTemporary(sql`
        CREATE INDEX ${frontierIndexIdentifier(context)}
        ON ${context.workingTable} (graph_id, run_id, improved_round)
      `);
      const seeded = await seedDistances(context, source);
      return {
        frontierCount: seeded.length,
        workingTableSize: seeded.length,
        hasTarget: true,
        targets: [],
        targetKeys: new Set(),
        // No seed is a target: endpoints that can name the same node are
        // short-circuited before this plan runs.
        bestTargetDistance: undefined,
      };
    },
    async runRound(context, state, iteration) {
      const round = await relaxFrontierRound(
        context,
        target,
        state.targetKeys,
        iteration,
        state.bestTargetDistance,
      );
      return {
        frontierCount: round.frontierCount,
        // Overcounts by re-improved existing rows (RETURNING includes
        // updates); acceptable because the size only paces the substrate's
        // ANALYZE refresh, where too-early merely refreshes stats sooner.
        workingTableSize: state.workingTableSize + round.frontierCount,
        hasTarget: state.hasTarget,
        targets: state.targets,
        targetKeys: state.targetKeys,
        bestTargetDistance: round.bestTargetDistance,
      };
    },
    hasConverged(state: WeightedState) {
      return state.frontierCount === 0;
    },
    async extractResult(context, state) {
      if (!state.hasTarget) return;
      // Selects rather than refuses: the working-table
      // path is gated on temp tables/RETURNING, not recursive traversal, so
      // an engine that can run every relaxation round but lacks the
      // recursive CTE still gets a working extraction instead of a refusal
      // that would take away an algorithm it can otherwise run in full.
      const recursiveTraversal = resolveRecursiveTraversal(
        ctx.backend.capabilities,
      );
      return recursiveTraversal.supported ?
          extractPathFromWorkingTable(
            context,
            target,
            state.targets,
            maxIterations,
          )
        : extractPathByPredecessorWalk(
            context,
            target,
            state.targets,
            maxIterations,
          );
    },
  });
}

/**
 * Point lookup: does the endpoint name any visible node?
 */
async function hasVisibleNode(
  operation: IterativeGraphOperation,
  endpoint: ResolvedNodeEndpoint,
): Promise<boolean> {
  const rows = await operation.backend.execute<Readonly<{ id: string }>>(
    asCompiledReadRowsSql(sql`
      SELECT n.id FROM ${operation.schema.nodesTable} n
      WHERE n.graph_id = ${operation.ctx.graphId}
        AND ${compileEndpointFilter(endpoint, sql`n.id`, sql`n.kind`)}
        AND ${operation.nodeTemporalFilter}
      LIMIT 1
    `),
  );
  return rows.length > 0;
}

function createWorkingTable(context: IterativeGraphRunContext): SqlFragment {
  // DOUBLE PRECISION is accepted by both engines: PostgreSQL's float8, and
  // REAL affinity on SQLite — the same IEEE 754 double either way.
  return sql`
    CREATE TEMP TABLE ${context.workingTable} (
      graph_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      node_kind TEXT NOT NULL,
      distance DOUBLE PRECISION NOT NULL,
      hops INTEGER NOT NULL,
      predecessor_id TEXT,
      predecessor_kind TEXT,
      improved_round INTEGER NOT NULL,
      PRIMARY KEY (graph_id, run_id, node_kind, node_id)
    )
  `;
}

async function seedDistances(
  context: IterativeGraphRunContext,
  source: ResolvedNodeEndpoint,
): Promise<readonly SeededRow[]> {
  const { operation, workingTable, graphId, runId } = context;
  if (operation.resolveIdentity) {
    return context.backend.execute<SeededRow>(
      asCompiledControlRowsSql(sql`
        INSERT INTO ${workingTable}
          (graph_id, run_id, node_id, node_kind, distance, hops,
           predecessor_id, predecessor_kind, improved_round)
        SELECT DISTINCT
          ${graphId}, ${runId},
          COALESCE(c.class_id, n.id),
          COALESCE(c.class_kind, n.kind),
          0, 0, NULL, NULL, 0
        FROM ${operation.schema.nodesTable} n
        LEFT JOIN ${operation.schema.identityClosureTable} c
          ON c.graph_id = ${graphId}
          AND c.member_kind = n.kind
          AND c.member_id = n.id
        WHERE n.graph_id = ${graphId}
          AND ${compileEndpointFilter(source, sql`n.id`, sql`n.kind`)}
          AND ${operation.nodeTemporalFilter}
        ON CONFLICT (graph_id, run_id, node_kind, node_id) DO NOTHING
        RETURNING node_id, node_kind
      `),
    );
  }
  return context.backend.execute<SeededRow>(
    asCompiledControlRowsSql(sql`
      INSERT INTO ${workingTable}
        (graph_id, run_id, node_id, node_kind, distance, hops,
         predecessor_id, predecessor_kind, improved_round)
      SELECT ${graphId}, ${runId}, n.id, n.kind, 0, 0, NULL, NULL, 0
      FROM ${operation.schema.nodesTable} n
      WHERE n.graph_id = ${graphId}
        AND ${compileEndpointFilter(source, sql`n.id`, sql`n.kind`)}
        AND ${operation.nodeTemporalFilter}
      ON CONFLICT (graph_id, run_id, node_kind, node_id) DO NOTHING
      RETURNING node_id
    `),
  );
}

/**
 * Relaxes one round: expands the previous round's frontier through visible
 * edges, keeps the cheapest candidate per target identity (ties broken by
 * source id then kind in binary collation, so both backends pick the same
 * predecessor), and upserts only strict distance improvements.
 *
 * Candidates costing strictly more than `roundBound` — the cheapest path to
 * the target known at round start, tracked in JS from RETURNING rows — are
 * pruned. Sound because the audit guarantees non-negative weights: no
 * extension of such a candidate can beat the known path. Equal-cost
 * candidates stay admitted, because zero-weight edges can extend an
 * equal-cost node to another node with the target id, and the documented
 * smallest-identity target tie-break must see that node; strict-improvement
 * upserts keep the equal-cost plateau finite. A bound parameter keeps the
 * pruning O(1) per candidate and applies the same round-start state on both
 * execution paths, so they run identical round sequences.
 */
async function relaxFrontierRound(
  context: IterativeGraphRunContext,
  target: ResolvedNodeEndpoint,
  targetKeys: ReadonlySet<NodeIdentityKey>,
  iteration: number,
  roundBound: number | undefined,
): Promise<FrontierRound> {
  const { operation, workingTable, graphId, runId } = context;
  const { dialect } = operation.ctx;
  let frontierCount = 0;
  let bestTargetDistance = roundBound;
  for (const edgeChunk of orientedEdgeChunksFor(
    operation,
    operation.direction,
  )) {
    const sourceFilter = sql`
      w.graph_id = ${graphId}
      AND w.run_id = ${runId}
      AND w.improved_round = ${iteration - 1}
    `;
    const expansion = compileWorkingTableExpansion(
      operation,
      workingTable,
      sourceFilter,
      operation.direction,
      edgeChunk,
    );
    const rows = await context.backend.execute<ImprovedRow>(
      asCompiledControlRowsSql(sql`
        INSERT INTO ${workingTable}
          (graph_id, run_id, node_id, node_kind, distance, hops,
           predecessor_id, predecessor_kind, improved_round)
        SELECT
          ${graphId}, ${runId}, ranked.target_id, ranked.target_kind,
          ranked.candidate_distance, ranked.candidate_hops,
          ranked.source_id, ranked.source_kind, ${iteration}
        FROM (
          SELECT candidates.*,
            ROW_NUMBER() OVER (
              PARTITION BY ${dialect.binaryText(sql`candidates.target_kind`)},
                ${dialect.binaryText(sql`candidates.target_id`)}
              ORDER BY candidates.candidate_distance,
                ${dialect.binaryText(sql`candidates.source_id`)},
                ${dialect.binaryText(sql`candidates.source_kind`)}
            ) AS candidate_rank
          FROM (
            SELECT expanded.source_id, expanded.source_kind,
              expanded.target_id, expanded.target_kind,
              frontier.distance + expanded.weight AS candidate_distance,
              frontier.hops + 1 AS candidate_hops
            FROM (${expansion}) expanded
            JOIN ${workingTable} frontier
              ON frontier.graph_id = ${graphId}
              AND frontier.run_id = ${runId}
              AND frontier.node_id = expanded.source_id
              AND frontier.node_kind = expanded.source_kind
          ) candidates
          WHERE ${
            roundBound === undefined ?
              sql`TRUE`
            : sql`candidates.candidate_distance <= ${roundBound}`
          }
        ) ranked
        WHERE ranked.candidate_rank = 1
        ON CONFLICT (graph_id, run_id, node_kind, node_id) DO UPDATE SET
          distance = excluded.distance,
          hops = excluded.hops,
          predecessor_id = excluded.predecessor_id,
          predecessor_kind = excluded.predecessor_kind,
          improved_round = excluded.improved_round
        WHERE excluded.distance < ${workingTable}.distance
        RETURNING node_id, distance, node_kind
      `),
    );
    frontierCount += rows.length;
    for (const row of rows) {
      const improved = { id: row.node_id, kind: row.node_kind };
      const matchesTarget =
        operation.resolveIdentity ?
          targetKeys.has(nodeIdentityKey(improved))
        : endpointNames(target, improved);
      if (!matchesTarget) continue;
      const distance = Number(row.distance);
      if (bestTargetDistance === undefined || distance < bestTargetDistance) {
        bestTargetDistance = distance;
      }
    }
  }
  return { frontierCount, bestTargetDistance };
}

/**
 * Extracts the result path directly in SQL: pick the cheapest row carrying
 * the target id (ties by kind in binary collation, matching the inline
 * path's code-point tie-break since the id is fixed), then walk predecessor
 * pointers through a recursive CTE. Transfer and JS memory stay
 * proportional to the path length instead of the visited set. The
 * `position` guard bounds recursion at the round budget — predecessor
 * chains cannot cycle, but a recursive CTE should never rely on that alone.
 */
async function extractPathFromWorkingTable(
  context: IterativeGraphRunContext,
  target: ResolvedNodeEndpoint,
  targets: readonly PathNode[],
  maxIterations: number,
): Promise<WeightedShortestPathResult | undefined> {
  const { workingTable, graphId, runId } = context;
  const rows = await context.backend.execute<ChainRow>(
    asCompiledReadRowsSql(sql`
      WITH RECURSIVE chain AS (
        SELECT best.node_id, best.node_kind, best.distance, best.hops,
          best.predecessor_id, best.predecessor_kind, 0 AS position
        FROM (${selectCheapestTargetRowSql(context, target, targets)}) best
        UNION ALL
        SELECT w.node_id, w.node_kind, w.distance, w.hops,
          w.predecessor_id, w.predecessor_kind, c.position + 1
        FROM chain c
        JOIN ${workingTable} w
          ON w.graph_id = ${graphId}
          AND w.run_id = ${runId}
          AND w.node_id = c.predecessor_id
          AND w.node_kind = c.predecessor_kind
        WHERE c.position <= ${maxIterations}
      )
      SELECT node_id, node_kind, distance, hops
      FROM chain
      ORDER BY position DESC
    `),
  );
  // position DESC orders source-first, target-last.
  const last = rows.at(-1);
  if (last === undefined) return undefined;
  return {
    nodes: rows.map((row) => ({ id: row.node_id, kind: row.node_kind })),
    depth: Number(last.hops),
    totalWeight: Number(last.distance),
  };
}

/**
 * The one owner of the "cheapest row carrying the target id" decision (ties
 * broken by id then kind in binary collation): the recursive extractor above
 * and the predecessor-walk fallback below both anchor on this fragment, so
 * their tie-break cannot drift apart the way a second inline copy of this
 * `ORDER BY` would let it.
 */
function selectCheapestTargetRowSql(
  context: IterativeGraphRunContext,
  target: ResolvedNodeEndpoint,
  targets: readonly PathNode[],
): SqlFragment {
  const { operation, workingTable, graphId, runId } = context;
  const { dialect } = operation.ctx;
  if (operation.resolveIdentity) {
    const targetFilter = sql`(${sql.join(
      targets.map(
        (resolvedTarget) =>
          sql`(node_id = ${resolvedTarget.id} AND node_kind = ${resolvedTarget.kind})`,
      ),
      sql` OR `,
    )})`;
    return sql`
      SELECT node_id, node_kind, distance, hops,
        predecessor_id, predecessor_kind
      FROM ${workingTable}
      WHERE graph_id = ${graphId}
        AND run_id = ${runId}
        AND ${targetFilter}
      ORDER BY distance ASC, ${dialect.binaryText(sql`node_id`)}, ${dialect.binaryText(sql`node_kind`)}
      LIMIT 1
    `;
  }
  return sql`
    SELECT node_id, node_kind, distance, hops,
      predecessor_id, predecessor_kind
    FROM ${workingTable}
    WHERE graph_id = ${graphId}
      AND run_id = ${runId}
      AND ${compileEndpointFilter(target, sql`node_id`, sql`node_kind`)}
    ORDER BY distance ASC, ${dialect.binaryText(sql`node_kind`)}
    LIMIT 1
  `;
}

/** @internal — the working-table row a predecessor walk reads. */
export type PredecessorChainRow = ChainRow &
  Readonly<{ predecessor_id: unknown; predecessor_kind: unknown }>;

/**
 * @internal — exported so the bound/termination axes are unit-testable
 * (precedent: `shouldRefreshWorkingTableStatistics`).
 *
 * Walks predecessor pointers target-first, starting at `first`, reproducing
 * the recursive CTE's own bound and termination exactly (ruling M-13,
 * behavior preservation):
 *
 * - **Termination**: a row's predecessor columns normalize to `undefined`
 *   through {@link nodeIdentityFromRow} exactly when the CTE's join on
 *   `predecessor_id`/`predecessor_kind` would fail on SQL NULL — the seeded
 *   source row ends the chain this way. The same predicate also ends the
 *   chain when a read returns no row, mirroring a join that yields nothing.
 * - **Bound**: the loop runs `position` from `0` through `maxIterations`
 *   inclusive — the same range as the CTE's recursive arm, gated on
 *   `position <= maxIterations` — and stops silently, without throwing, past
 *   it. The chain can therefore hold at most `maxIterations + 2` rows: `first`
 *   plus one row per loop iteration. The truncation this produces on an
 *   over-length chain is pre-existing contract, reproduced deliberately, not
 *   a new defect: it is unreachable through the public API, because
 *   `runWorkingTableRounds` (`iterative-graph-operation.ts:471-493`) raises
 *   `GraphAlgorithmConvergenceError` before extraction runs at all unless the
 *   plan converged, and a converged plan has at most `maxIterations - 1`
 *   hops (a node improved in round *i* has hops at most *i*, and convergence
 *   needs one round with an empty frontier). Follow-up **F11** asks whether
 *   either implementation should truncate at all — this function does not
 *   answer that question, only reproduces the existing one.
 */
export async function collectPredecessorChain(
  first: PredecessorChainRow,
  readPredecessor: (
    predecessor: PathNode,
  ) => Promise<PredecessorChainRow | undefined>,
  maxIterations: number,
): Promise<readonly PredecessorChainRow[]> {
  const chain: PredecessorChainRow[] = [first];
  let current = first;
  for (let position = 0; position <= maxIterations; position++) {
    const predecessor = nodeIdentityFromRow(
      current.predecessor_id,
      current.predecessor_kind,
    );
    if (predecessor === undefined) break;
    const predecessorRow = await readPredecessor(predecessor);
    if (predecessorRow === undefined) break;
    chain.push(predecessorRow);
    current = predecessorRow;
  }
  return chain;
}

/**
 * The predecessor-walk fallback for engines with temporary tables and
 * `RETURNING` but no recursive traversal (the recursive CTE `chain` above):
 * issues the shared selection once, then walks predecessor pointers with one
 * primary-key point read per hop instead of one recursive statement. Costs
 * `path length + 1` statements rather than 1, which is the applied-not-
 * refused answer for an engine that can run every relaxation round but
 * cannot run the final recursive read.
 */
async function extractPathByPredecessorWalk(
  context: IterativeGraphRunContext,
  target: ResolvedNodeEndpoint,
  targets: readonly PathNode[],
  maxIterations: number,
): Promise<WeightedShortestPathResult | undefined> {
  const rows = await context.backend.execute<PredecessorChainRow>(
    asCompiledReadRowsSql(selectCheapestTargetRowSql(context, target, targets)),
  );
  const first = rows[0];
  if (first === undefined) return undefined;

  const { workingTable, graphId, runId } = context;
  const chain = await collectPredecessorChain(
    first,
    async (predecessor) => {
      const predecessorRows =
        await context.backend.execute<PredecessorChainRow>(
          asCompiledReadRowsSql(sql`
            SELECT node_id, node_kind, distance, hops,
              predecessor_id, predecessor_kind
            FROM ${workingTable}
            WHERE graph_id = ${graphId} AND run_id = ${runId}
              AND node_kind = ${predecessor.kind} AND node_id = ${predecessor.id}
          `),
        );
      return predecessorRows[0];
    },
    maxIterations,
  );

  return {
    nodes: chain
      .map((row) => ({ id: row.node_id, kind: row.node_kind }))
      .toReversed(),
    depth: Number(first.hops),
    totalWeight: Number(first.distance),
  };
}

/**
 * Zero-weight self path: audits the weight domain (so data errors surface
 * identically to a full traversal) and resolves the visible node both
 * endpoints name, with no relaxation rounds. Several shared nodes resolve to
 * the smallest node identity, matching the traversal tie-break.
 */
async function findWeightedSelfPath(
  ctx: AlgorithmContext,
  source: ResolvedNodeEndpoint,
  target: ResolvedNodeEndpoint,
  options: WeightedTraversalOptions,
): Promise<WeightedShortestPathResult | undefined> {
  return withInlineIterativeGraphOperation(ctx, options, async (operation) => {
    await assertValidEdgeWeights(
      operation,
      options.weightProperty,
      options.defaultWeight,
    );
    let node: PathNode | undefined;
    if (operation.resolveIdentity) {
      const sources = await fetchVisibleWorkingNodes(operation, [source]);
      const targets =
        source.id === target.id && source.kind === target.kind ?
          sources
        : await fetchVisibleWorkingNodes(operation, [target]);
      node = smallestSharedNode(sources, targets);
    } else {
      const nodes = await fetchVisibleWorkingNodes(operation, [source, target]);
      node = smallestSharedNode(
        nodes.filter((candidate) => endpointNames(source, candidate)),
        nodes.filter((candidate) => endpointNames(target, candidate)),
      );
    }
    if (node === undefined) return;
    return { nodes: [node], depth: 0, totalWeight: 0 };
  });
}

// ============================================================
// Inline execution (backends without temporary-table support)
// ============================================================

async function findWeightedShortestPathInline(
  ctx: AlgorithmContext,
  source: ResolvedNodeEndpoint,
  target: ResolvedNodeEndpoint,
  maxIterations: number,
  options: WeightedTraversalOptions,
): Promise<WeightedShortestPathResult | undefined> {
  return withInlineIterativeGraphOperation(ctx, options, async (operation) => {
    await assertValidEdgeWeights(
      operation,
      options.weightProperty,
      options.defaultWeight,
    );
    let sources: readonly PathNode[];
    let targets: readonly PathNode[];
    if (operation.resolveIdentity) {
      sources = await fetchVisibleWorkingNodes(operation, [source]);
      targets = await fetchVisibleWorkingNodes(operation, [target]);
    } else {
      const endpoints = await fetchVisibleWorkingNodes(operation, [
        source,
        target,
      ]);
      sources = endpoints.filter((node) => endpointNames(source, node));
      targets = endpoints.filter((node) => endpointNames(target, node));
    }
    // A target no visible node carries can never be reached; skip relaxing
    // the source's entire component.
    if (sources.length === 0 || targets.length === 0) {
      return;
    }
    const targetKeys = new Set(targets.map((node) => nodeIdentityKey(node)));
    const overlappingSource = sources.find((node) =>
      targetKeys.has(nodeIdentityKey(node)),
    );
    if (overlappingSource !== undefined) {
      return { nodes: [overlappingSource], depth: 0, totalWeight: 0 };
    }

    const settled = new Map<NodeIdentityKey, WeightedVisitedNode>(
      sources.map((node) => [
        nodeIdentityKey(node),
        {
          id: node.id,
          kind: node.kind,
          distance: 0,
          hops: 0,
          parentKey: undefined,
        },
      ]),
    );
    let bestTargetDistance: number | undefined;
    let frontier: readonly PathNode[] = sources;
    let rounds = 0;

    while (frontier.length > 0) {
      if (rounds >= maxIterations) {
        throw new GraphAlgorithmConvergenceError(
          WEIGHTED_ALGORITHM_NAME,
          maxIterations,
        );
      }
      rounds++;

      const candidates = await reduceExpandedWorkingSet<WeightedCandidate>(
        operation,
        frontier,
        operation.direction,
        (existing, expansion) =>
          reduceWeightedCandidate(existing, expansion, settled),
      );

      // Prune against the best target distance as of the round start, the
      // same state the working-table round's pre-statement snapshot sees, so
      // both execution paths run identical round sequences.
      const roundBound = bestTargetDistance;
      const improved: PathNode[] = [];
      for (const [candidateKey, candidate] of candidates) {
        const existing = settled.get(candidateKey);
        if (existing !== undefined && existing.distance <= candidate.distance) {
          continue;
        }
        // Mirrors the working-table prune: only strictly-worse candidates
        // are dropped. Equal-cost ones stay admitted so zero-weight edges
        // from the equal-cost plateau can still reach a smaller-identity
        // node carrying the target id.
        if (roundBound !== undefined && candidate.distance > roundBound) {
          continue;
        }
        settled.set(candidateKey, {
          id: candidate.id,
          kind: candidate.kind,
          distance: candidate.distance,
          hops: candidate.hops,
          parentKey: nodeIdentityKey({
            id: candidate.parentId,
            kind: candidate.parentKind,
          }),
        });
        improved.push({ id: candidate.id, kind: candidate.kind });
        if (
          targetKeys.has(candidateKey) &&
          (bestTargetDistance === undefined ||
            candidate.distance < bestTargetDistance)
        ) {
          bestTargetDistance = candidate.distance;
        }
      }
      frontier = improved.toSorted((left, right) =>
        compareNodeIdentity(left, right),
      );
    }

    return buildWeightedPathResult(settled, targetKeys);
  });
}

/**
 * Keeps the cheapest candidate per target identity; ties break by source id
 * then kind, mirroring the working-table round's ROW_NUMBER ordering.
 */
function reduceWeightedCandidate(
  existing: WeightedCandidate | undefined,
  expansion: NodeExpansion,
  settled: ReadonlyMap<NodeIdentityKey, WeightedVisitedNode>,
): WeightedCandidate | undefined {
  // Unreachable on a weighted run — the substrate rejects NULL weights with
  // an invariant error — but the field is optional, so narrow it.
  const weight = expansion.weight;
  if (weight === undefined) return existing;
  const sourceEntry = settled.get(nodeIdentityKey(expansion.source));
  if (sourceEntry === undefined) return existing;
  const candidateDistance = sourceEntry.distance + weight;
  if (
    existing !== undefined &&
    (existing.distance < candidateDistance ||
      (existing.distance === candidateDistance &&
        compareNodeIdentity(
          { id: existing.parentId, kind: existing.parentKind },
          expansion.source,
        ) <= 0))
  ) {
    return existing;
  }
  return {
    id: expansion.target.id,
    kind: expansion.target.kind,
    distance: candidateDistance,
    hops: sourceEntry.hops + 1,
    parentId: expansion.source.id,
    parentKind: expansion.source.kind,
  };
}

// ============================================================
// Shared result construction
// ============================================================

/**
 * Selects the cheapest settled node the target names (ties by node id
 * then kind) and reconstructs the path by walking predecessors back to the
 * source. Returns `undefined` when the target was never settled.
 */
function buildWeightedPathResult(
  visited: ReadonlyMap<NodeIdentityKey, WeightedVisitedNode>,
  targetKeys: ReadonlySet<NodeIdentityKey>,
): WeightedShortestPathResult | undefined {
  let best: WeightedVisitedNode | undefined;
  for (const [key, node] of visited) {
    if (!targetKeys.has(key)) continue;
    if (
      best === undefined ||
      node.distance < best.distance ||
      (node.distance === best.distance && compareNodeIdentity(node, best) < 0)
    ) {
      best = node;
    }
  }
  if (best === undefined) return undefined;

  const reversedNodes: PathNode[] = [];
  let cursor: WeightedVisitedNode | undefined = best;
  while (cursor !== undefined) {
    reversedNodes.push({ id: cursor.id, kind: cursor.kind });
    cursor =
      cursor.parentKey === undefined ?
        undefined
      : visited.get(cursor.parentKey);
  }

  return {
    nodes: reversedNodes.toReversed(),
    depth: best.hops,
    totalWeight: best.distance,
  };
}
