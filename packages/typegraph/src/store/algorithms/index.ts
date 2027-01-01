import { type GraphBackend } from "../../backend/types";
import { type GraphDef, type NodeKinds } from "../../core/define-graph";
import { type TemporalMode } from "../../core/types";
import { ConfigurationError } from "../../errors";
import {
  createSqlSchema,
  type RecordedReadBinding,
  type SqlSchema,
} from "../../query/compiler/schema";
import { getDialect } from "../../query/dialect";
import { type KindRegistry } from "../../registry/kind-registry";
import { isObjectRecord } from "../../utils/object";
import { assertNoRecordedCoordinate } from "../recorded-coordinate-guard";
import type { GraphAlgorithmAccelerator } from "./accelerator";
import { type AlgorithmContext, resolveNodeEndpoint } from "./context";
import { executeDegree } from "./degree";
import { executeFindCycles } from "./find-cycles";
import { executeLabelPropagation } from "./label-propagation";
import { executePageRank, executePersonalizedPageRank } from "./page-rank";
import {
  executeCanReach,
  executeNeighbors,
  executeReachable,
} from "./reachable";
import { executeShortestPath } from "./shortest-path";
import { executeStronglyConnectedComponents } from "./strongly-connected-components";
import type {
  BaseTraversalOptions,
  DegreeOptions,
  FindCyclesOptions,
  FindCyclesResult,
  InternalBaseTraversalOptions,
  InternalDegreeOptions,
  InternalFindCyclesOptions,
  InternalLabelPropagationOptions,
  InternalNeighborsOptions,
  InternalPageRankOptions,
  InternalPersonalizedPageRankOptions,
  InternalReachableOptions,
  InternalShortestPathOptions,
  InternalStronglyConnectedComponentsOptions,
  InternalWeaklyConnectedComponentsOptions,
  InternalWeightedShortestPathOptions,
  InternalWidestPathScoresOptions,
  LabelPropagationMembership,
  LabelPropagationOptions,
  NeighborsOptions,
  NodeIdentifier,
  PageRankOptions,
  PageRankScore,
  PathNode,
  PersonalizedPageRankOptions,
  ReachableNode,
  ReachableOptions,
  ShortestPathOptions,
  ShortestPathResult,
  StronglyConnectedComponentMembership,
  StronglyConnectedComponentsOptions,
  WeaklyConnectedComponentMembership,
  WeaklyConnectedComponentsOptions,
  WeightedShortestPathOptions,
  WeightedShortestPathResult,
  WidestPathScore,
  WidestPathScoresOptions,
} from "./types";
import { executeWeaklyConnectedComponents } from "./weakly-connected-components";
import { executeWeightedShortestPath } from "./weighted-shortest-path";
import { executeWidestPathScores } from "./widest-path-scores";

export type GraphAlgorithms<G extends GraphDef> = Readonly<{
  /**
   * Finds the shortest directed path from `from` to `to` using the given
   * edge kinds. Returns `undefined` when no path exists within `maxHops`.
   *
   * @example
   * ```typescript
   * const path = await store.algorithms.shortestPath(alice, bob, {
   *   edges: ["knows"],
   *   maxHops: 6,
   * });
   * if (path) {
   *   console.log(`${path.depth} hops via`, path.nodes.map((n) => n.id));
   * }
   * ```
   */
  shortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: ShortestPathOptions<G>,
  ) => Promise<ShortestPathResult | undefined>;

  /**
   * Finds the minimum-total-weight path from `from` to `to`, weighting each
   * traversed edge by the numeric `weightProperty` stored on it. Returns
   * `undefined` when no path exists. Weights must be non-negative; a
   * negative, non-numeric, or (without `defaultWeight`) missing weight on
   * any visible edge of the selected kinds throws `InvalidEdgeWeightError`
   * before traversal starts.
   *
   * @example
   * ```typescript
   * const path = await store.algorithms.weightedShortestPath(alice, bob, {
   *   edges: ["knows"],
   *   weightProperty: "interactionCost",
   *   direction: "both",
   * });
   * if (path) {
   *   console.log(`total weight ${path.totalWeight} over ${path.depth} hops`);
   * }
   * ```
   */
  weightedShortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: WeightedShortestPathOptions<G>,
  ) => Promise<WeightedShortestPathResult | undefined>;

  /**
   * Returns the highest path bottleneck score for each reachable node. A path's
   * bottleneck is its lowest edge weight. Results are ordered by `(id, kind)`
   * in binary order and exclude the exact source. Returns an empty array when
   * the source is outside the visible graph.
   * Every TypeGraph store supplies this method; hand-authored facades may omit it.
   */
  widestPathScores?: (
    source: Readonly<{ kind: NodeKinds<G>; id: string }>,
    options: WidestPathScoresOptions<G>,
  ) => Promise<readonly WidestPathScore[]>;

  /**
   * Returns every node reachable from `from` within `maxHops` edges of the
   * allowed kinds. Each node carries its minimum discovered depth.
   */
  reachable: (
    from: NodeIdentifier,
    options: ReachableOptions<G>,
  ) => Promise<readonly ReachableNode[]>;

  /**
   * Fast boolean check: is `to` reachable from `from` within `maxHops`
   * edges? Uses bidirectional BFS and stops when the frontiers meet.
   */
  canReach: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: BaseTraversalOptions<G>,
  ) => Promise<boolean>;

  /**
   * Returns the k-hop neighborhood of a node. The source is always
   * excluded. `depth` defaults to 1, matching the common "immediate
   * neighbors" interpretation.
   */
  neighbors: (
    node: NodeIdentifier,
    options: NeighborsOptions<G>,
  ) => Promise<readonly ReachableNode[]>;

  /**
   * Counts the edges incident to `node`. An edge counts only when it and both
   * of its endpoint nodes are visible at the read coordinate. Parallel edges
   * each count.
   *
   * With `direction: "both"` (default), self-loops contribute once.
   */
  degree: (node: NodeIdentifier, options?: DegreeOptions<G>) => Promise<number>;

  /**
   * Runs deterministic synchronous label propagation over an undirected
   * projection of the selected edge kinds.
   */
  labelPropagation: (
    options: LabelPropagationOptions<G>,
  ) => Promise<readonly LabelPropagationMembership[]>;

  /**
   * Computes exact weakly connected components over the selected edge kinds.
   *
   * Iterative: runs multiple SQL rounds in one snapshot and requires
   * `backend.capabilities.graphAnalytics.supported`.
   */
  weaklyConnectedComponents: (
    options: WeaklyConnectedComponentsOptions<G>,
  ) => Promise<readonly WeaklyConnectedComponentMembership[]>;

  /**
   * Partitions the visible induced graph into groups of mutually reachable
   * nodes. Returns memberships ordered by component (id, kind), then node
   * (id, kind), in binary order, with the same representative rule and
   * `size` field as `weaklyConnectedComponents`. Every TypeGraph store supplies this method;
   * hand-authored facades may omit it.
   */
  stronglyConnectedComponents?: (
    options: StronglyConnectedComponentsOptions<G>,
  ) => Promise<readonly StronglyConnectedComponentMembership[]>;

  /**
   * Finds a bounded, deterministic, shortest-first set of elementary directed
   * cycles in the visible induced graph. When `maxCycles` truncates, the
   * longest cycles are the ones dropped. Every TypeGraph store supplies this method; hand-authored
   * facades may omit it.
   */
  findCycles?: (options: FindCyclesOptions<G>) => Promise<FindCyclesResult>;

  /**
   * Computes global PageRank over the visible induced graph. Scores sum to
   * approximately one and are returned from highest to lowest. With
   * `weightProperty`, rank follows each out-edge in proportion to its
   * weight.
   */
  pageRank: (options: PageRankOptions<G>) => Promise<readonly PageRankScore[]>;

  /**
   * Computes PageRank with teleport mass distributed across weighted seeds.
   * Takes the same `weightProperty` and `defaultWeight` as `pageRank`.
   */
  personalizedPageRank: (
    options: PersonalizedPageRankOptions<G>,
  ) => Promise<readonly PageRankScore[]>;
}>;

/** Graph algorithms provided by a concrete TypeGraph Store. */
export type ResolvedGraphAlgorithms<G extends GraphDef> = GraphAlgorithms<G> &
  Required<
    Pick<
      GraphAlgorithms<G>,
      "stronglyConnectedComponents" | "findCycles" | "widestPathScores"
    >
  >;

export type InternalGraphAlgorithms<G extends GraphDef> = Readonly<{
  shortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: InternalShortestPathOptions<G>,
  ) => Promise<ShortestPathResult | undefined>;
  weightedShortestPath: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: InternalWeightedShortestPathOptions<G>,
  ) => Promise<WeightedShortestPathResult | undefined>;
  widestPathScores?: (
    source: PathNode,
    options: InternalWidestPathScoresOptions<G>,
  ) => Promise<readonly WidestPathScore[]>;
  reachable: (
    from: NodeIdentifier,
    options: InternalReachableOptions<G>,
  ) => Promise<readonly ReachableNode[]>;
  canReach: (
    from: NodeIdentifier,
    to: NodeIdentifier,
    options: InternalBaseTraversalOptions<G>,
  ) => Promise<boolean>;
  neighbors: (
    node: NodeIdentifier,
    options: InternalNeighborsOptions<G>,
  ) => Promise<readonly ReachableNode[]>;
  degree: (
    node: NodeIdentifier,
    options?: InternalDegreeOptions<G>,
  ) => Promise<number>;
  labelPropagation: (
    options: InternalLabelPropagationOptions<G>,
  ) => Promise<readonly LabelPropagationMembership[]>;
  weaklyConnectedComponents: (
    options: InternalWeaklyConnectedComponentsOptions<G>,
  ) => Promise<readonly WeaklyConnectedComponentMembership[]>;
  stronglyConnectedComponents?: (
    options: InternalStronglyConnectedComponentsOptions<G>,
  ) => Promise<readonly StronglyConnectedComponentMembership[]>;
  findCycles?: (
    options: InternalFindCyclesOptions<G>,
  ) => Promise<FindCyclesResult>;
  pageRank: (
    options: InternalPageRankOptions<G>,
  ) => Promise<readonly PageRankScore[]>;
  personalizedPageRank: (
    options: InternalPersonalizedPageRankOptions<G>,
  ) => Promise<readonly PageRankScore[]>;
}>;

type ResolvedInternalGraphAlgorithms<G extends GraphDef> =
  InternalGraphAlgorithms<G> &
    Required<
      Pick<
        InternalGraphAlgorithms<G>,
        "stronglyConnectedComponents" | "findCycles" | "widestPathScores"
      >
    >;

export type CreateGraphAlgorithmsParams = Readonly<{
  graphId: string;
  graph: GraphDef;
  registry: KindRegistry;
  backend: GraphBackend;
  schema: SqlSchema | undefined;
  recordedReadBinding: RecordedReadBinding | undefined;
  defaultTemporalMode: TemporalMode;
  allowRecordedAsOf?: boolean;
  accelerator?: GraphAlgorithmAccelerator | undefined;
}>;

function assertRecordedAsOfInternalOnly(
  options: unknown,
  method: string,
  allowRecordedAsOf: boolean,
): void {
  if (allowRecordedAsOf) return;
  assertNoRecordedCoordinate(options, {
    code: "ALGORITHM_RECORDED_ASOF_INTERNAL_ONLY",
    message: `recordedAsOf is only available through store.asOfRecorded(...).${method}(...).`,
    context: { method },
    suggestion:
      "Use store.asOfRecorded(recordedAt) or a recorded StoreView instead of passing recordedAsOf directly.",
  });
}

export function createGraphAlgorithms<G extends GraphDef>(
  params: CreateGraphAlgorithmsParams,
): ResolvedInternalGraphAlgorithms<G> {
  const allowRecordedAsOf = params.allowRecordedAsOf === true;
  const accelerator = params.accelerator as
    GraphAlgorithmAccelerator<G> | undefined;
  const ctx: AlgorithmContext = {
    graphId: params.graphId,
    graph: params.graph,
    registry: params.registry,
    backend: params.backend,
    dialect: getDialect(params.backend.dialect),
    schema: params.schema ?? createSqlSchema(params.backend.tableNames),
    recordedReadBinding: params.recordedReadBinding,
    defaultTemporalMode: params.defaultTemporalMode,
  };

  return {
    shortestPath(from, to, options) {
      assertRecordedAsOfInternalOnly(
        options,
        "shortestPath",
        allowRecordedAsOf,
      );
      const accel = accelerator?.shortestPath;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, from, to, options);
          if (outcome.handled) return outcome.value;
          return await executeShortestPath(ctx, from, to, options);
        })();
      }
      return executeShortestPath(ctx, from, to, options);
    },
    weightedShortestPath(from, to, options) {
      assertRecordedAsOfInternalOnly(
        options,
        "weightedShortestPath",
        allowRecordedAsOf,
      );
      const accel = accelerator?.weightedShortestPath;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, from, to, options);
          if (outcome.handled) return outcome.value;
          return await executeWeightedShortestPath(ctx, from, to, options);
        })();
      }
      return executeWeightedShortestPath(ctx, from, to, options);
    },
    async widestPathScores(source: unknown, options) {
      const request = { ...options };
      assertRecordedAsOfInternalOnly(
        request,
        "widestPathScores",
        allowRecordedAsOf,
      );
      const reference = isObjectRecord(source) ? source : undefined;
      const kind = reference?.["kind"];
      const id = reference?.["id"];
      if (typeof kind !== "string" || typeof id !== "string") {
        throw new ConfigurationError(
          "widestPathScores requires a source with a string kind and id.",
          { code: "WIDEST_PATH_SCORES_INVALID_SOURCE" },
          { suggestion: "Pass a source node or a { kind, id } reference." },
        );
      }
      const endpoint = resolveNodeEndpoint(ctx, { kind, id });
      const edges = request.edges;
      if (!Array.isArray(edges)) {
        throw new ConfigurationError(
          "widestPathScores requires an array of edge kinds.",
        );
      }
      const normalizedOptions = { ...request, edges: [...request.edges] };
      if (accelerator?.widestPathScores !== undefined) {
        const outcome = await accelerator.widestPathScores(
          ctx,
          { kind, id },
          normalizedOptions,
        );
        if (outcome.handled) return outcome.value;
      }
      // Keep validation, the weight audit and every relaxation round on the same inputs.
      return await executeWidestPathScores(ctx, endpoint, normalizedOptions);
    },
    reachable(from, options) {
      assertRecordedAsOfInternalOnly(options, "reachable", allowRecordedAsOf);
      const accel = accelerator?.reachable;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, from, options);
          if (outcome.handled) return outcome.value;
          return await executeReachable(ctx, from, options);
        })();
      }
      return executeReachable(ctx, from, options);
    },
    canReach(from, to, options) {
      assertRecordedAsOfInternalOnly(options, "canReach", allowRecordedAsOf);
      const accel = accelerator?.canReach;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, from, to, options);
          if (outcome.handled) return outcome.value;
          return await executeCanReach(ctx, from, to, options);
        })();
      }
      return executeCanReach(ctx, from, to, options);
    },
    neighbors(node, options) {
      assertRecordedAsOfInternalOnly(options, "neighbors", allowRecordedAsOf);
      const accel = accelerator?.neighbors;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, node, options);
          if (outcome.handled) return outcome.value;
          return await executeNeighbors(ctx, node, options);
        })();
      }
      return executeNeighbors(ctx, node, options);
    },
    degree(node, options) {
      assertRecordedAsOfInternalOnly(options, "degree", allowRecordedAsOf);
      const normalizedOptions = options ?? {};
      const accel = accelerator?.degree;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, node, normalizedOptions);
          if (outcome.handled) return outcome.value;
          return await executeDegree(ctx, node, normalizedOptions);
        })();
      }
      return executeDegree(ctx, node, normalizedOptions);
    },
    labelPropagation(options) {
      assertRecordedAsOfInternalOnly(
        options,
        "labelPropagation",
        allowRecordedAsOf,
      );
      const accel = accelerator?.labelPropagation;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executeLabelPropagation(ctx, options);
        })();
      }
      return executeLabelPropagation(ctx, options);
    },
    weaklyConnectedComponents(options) {
      assertRecordedAsOfInternalOnly(
        options,
        "weaklyConnectedComponents",
        allowRecordedAsOf,
      );
      const accel = accelerator?.weaklyConnectedComponents;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executeWeaklyConnectedComponents(ctx, options);
        })();
      }
      return executeWeaklyConnectedComponents(ctx, options);
    },
    stronglyConnectedComponents(options) {
      assertRecordedAsOfInternalOnly(
        options,
        "stronglyConnectedComponents",
        allowRecordedAsOf,
      );
      const accel = accelerator?.stronglyConnectedComponents;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executeStronglyConnectedComponents(ctx, options);
        })();
      }
      return executeStronglyConnectedComponents(ctx, options);
    },
    findCycles(options) {
      assertRecordedAsOfInternalOnly(options, "findCycles", allowRecordedAsOf);
      const accel = accelerator?.findCycles;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executeFindCycles(ctx, options);
        })();
      }
      return executeFindCycles(ctx, options);
    },
    pageRank(options) {
      assertRecordedAsOfInternalOnly(options, "pageRank", allowRecordedAsOf);
      const accel = accelerator?.pageRank;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executePageRank(ctx, options);
        })();
      }
      return executePageRank(ctx, options);
    },
    personalizedPageRank(options) {
      assertRecordedAsOfInternalOnly(
        options,
        "personalizedPageRank",
        allowRecordedAsOf,
      );
      const accel = accelerator?.personalizedPageRank;
      if (accel !== undefined) {
        return (async () => {
          const outcome = await accel(ctx, options);
          if (outcome.handled) return outcome.value;
          return await executePersonalizedPageRank(ctx, options);
        })();
      }
      return executePersonalizedPageRank(ctx, options);
    },
  };
}

export {
  type AcceleratableStore,
  type AcceleratorEdgeRow,
  type AcceleratorEdgeWeightRow,
  type AcceleratorGraphSnapshot,
  type AcceleratorHydratedEntities,
  type AcceleratorHydratedNodeRow,
  type AcceleratorIdentityClosureRow,
  type AcceleratorLiveFingerprint,
  type AcceleratorNodeRow,
  type AcceleratorOutcome,
  type AcceleratorQueryInspection,
  type AcceleratorRevisionChange,
  type AcceleratorRevisionDelta,
  type AcceleratorSnapshotReadOptions,
  type AcceleratorTemporalReadWindow,
  type AcceleratorVectorSlot,
  createAcceleratorContext,
  type GraphAlgorithmAccelerator,
  type GraphQueryPushdownAccelerator,
  inspectAcceleratorQuery,
  readAcceleratorEdgesByKeys,
  readAcceleratorEdgeWeightsByProperty,
  readAcceleratorEntitiesForHydration,
  readAcceleratorGraphSnapshot,
  readAcceleratorIdentityClosure,
  readAcceleratorLiveFingerprint,
  readAcceleratorNodeRowsByKeys,
  readAcceleratorNodesByKeys,
  readAcceleratorRevisionDelta,
  resolveAcceleratorVectorSlots,
  withGraphAccelerator,
} from "./accelerator";
export type { AlgorithmContext } from "./context";
export {
  assertSemanticOptionsSupported,
  type OrientedEdgeKinds,
  pickSemanticOptions,
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
  resolveSemanticNodeKinds,
  type SemanticEdgeMember,
} from "./semantic";
export type {
  AlgorithmCyclePolicy,
  BaseTraversalOptions,
  DegreeOptions,
  ElementaryCycle,
  FindCyclesOptions,
  FindCyclesResult,
  InternalBaseTraversalOptions,
  InternalDegreeOptions,
  InternalFindCyclesOptions,
  InternalLabelPropagationOptions,
  InternalNeighborsOptions,
  InternalPageRankOptions,
  InternalPersonalizedPageRankOptions,
  InternalReachableOptions,
  InternalShortestPathOptions,
  InternalStronglyConnectedComponentsOptions,
  InternalTemporalAlgorithmOptions,
  InternalWeaklyConnectedComponentsOptions,
  InternalWeightedShortestPathOptions,
  InternalWidestPathScoresOptions,
  LabelPropagationMembership,
  LabelPropagationOptions,
  NeighborsOptions,
  NodeIdentifier,
  PageRankOptions,
  PageRankScore,
  PathEdge,
  PathNode,
  PersonalizedPageRankOptions,
  PersonalizedPageRankSeed,
  ReachableNode,
  ReachableOptions,
  SemanticAlgorithmOptions,
  ShortestPathOptions,
  ShortestPathResult,
  StronglyConnectedComponentMembership,
  StronglyConnectedComponentsOptions,
  TemporalAlgorithmOptions,
  TraversalDirection,
  WeaklyConnectedComponentMembership,
  WeaklyConnectedComponentsOptions,
  WeightedShortestPathOptions,
  WeightedShortestPathResult,
  WidestPathScore,
  WidestPathScoresOptions,
} from "./types";
