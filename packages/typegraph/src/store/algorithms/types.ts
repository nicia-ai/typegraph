/**
 * Shared types for Tier 1 graph algorithms.
 *
 * Algorithms operate over one or more edge kinds and may traverse edges
 * in the forward direction ("out"), reverse ("in"), or undirected ("both").
 */
import type { EdgeKinds, GraphDef, NodeKinds } from "../../core/define-graph";
import type { RecordedInstant } from "../../core/temporal";
import type { TemporalMode } from "../../core/types";
import type { RecursiveCyclePolicy, TraversalExpansion } from "../../query/ast";
import type { DefaultAliasExpansionAxis } from "../../query/builder/alias-expansion";
import type { NoRecordedCoordinate } from "../types";

/**
 * Direction of edge traversal.
 *
 * - `"out"` — follow edges from source to target (default)
 * - `"in"` — follow edges from target back to source
 * - `"both"` — undirected traversal over either endpoint
 */
export type TraversalDirection = "out" | "in" | "both";

/**
 * Cycle-handling option retained for compatibility with recursive query-builder
 * traversals. Store algorithms are set-based and visit each node once at its
 * minimum depth, so `"prevent"` and `"allow"` produce the same algorithm
 * result. Aliased to `RecursiveCyclePolicy` so both APIs share one union.
 */
export type AlgorithmCyclePolicy = RecursiveCyclePolicy;

/**
 * Temporal filter options shared by every algorithm.
 *
 * Algorithms honor the same temporal model as the rest of the store: both
 * nodes and edges are filtered according to the resolved mode. `asOf` is
 * required when the resolved mode is `"asOf"` and rejected for every other
 * mode. If neither option is supplied, the algorithm falls back to
 * `graph.defaults.temporalMode`.
 */
export type TemporalAlgorithmOptions = NoRecordedCoordinate &
  Readonly<{
    /** Temporal mode. Defaults to the graph's configured default. */
    temporalMode?: TemporalMode;
    /**
     * ISO-8601 timestamp pinning the read. Required when `temporalMode` is
     * `"asOf"`; rejected (throws `ValidationError`) for every other mode.
     */
    asOf?: string;
  }>;

export type InternalTemporalAlgorithmOptions = Omit<
  TemporalAlgorithmOptions,
  "recordedAsOf"
> &
  Readonly<{ recordedAsOf?: RecordedInstant }>;

/**
 * Semantic ontology and identity resolution options shared across graph
 * algorithms.
 */
export type SemanticAlgorithmOptions = Readonly<{
  /**
   * Ontology expansion mode for `edges`.
   *
   * Defaults to `"none"` (does not inherit `queryDefaults.traversalExpansion`;
   * note that `traverse()` defaults to `"inverse"`).
   * - `"none"` — only the listed edge kinds
   * - `"implying"` — adds edge kinds that transitively imply the listed kinds
   * - `"inverse"` — adds declared inverse edge kinds in the opposite physical direction
   * - `"all"` — fixpoint closure under both `implies` and `inverseOf`
   */
  expand?: TraversalExpansion | undefined;
  /**
   * When `true`, collapses `sameAs`-equivalent entities through
   * `identityClosure` onto their canonical `(class_kind, class_id)` vertex.
   * Supported strictly in `"current"` valid-time mode without `asOf` or
   * `recordedAsOf`; refused with `ConfigurationError` otherwise.
   */
  resolveIdentity?: boolean | undefined;
}>;

/**
 * Opt-in, transaction-scoped override of the session's working memory for
 * iterative graph rounds.
 *
 * When set, PostgreSQL applies it with `SET LOCAL work_mem` semantics inside
 * the operation's own transaction — the override ends with the transaction
 * and the session and server settings are never modified. When omitted (the
 * default), the operation inherits the server's configured `work_mem`.
 *
 * `work_mem` is a threshold each sort/hash operator (and each parallel
 * worker) may allocate up to, NOT a per-operation budget: a single round can
 * allocate several multiples of it, and concurrent algorithm calls multiply
 * again. Raise it deliberately — e.g. `"64MB"` for large single-tenant
 * analytical runs where the configured default spills whole-graph sorts to
 * disk — not as a blanket setting on a shared cluster.
 *
 * The value must be a plain integer with a `kB`, `MB`, or `GB` suffix within
 * PostgreSQL's accepted `work_mem` range (`64kB` to `2147483647kB`); both
 * backends reject malformed or out-of-range values identically. SQLite has
 * no equivalent setting and otherwise ignores the option.
 */
export type IterativeMemoryOptions = Readonly<{
  /**
   * Transaction-scoped `work_mem` override, e.g. `"64MB"`. Omit to inherit
   * the server's configured setting.
   */
  workingMemory?: string;
}>;

/**
 * Base options for traversal-style algorithms.
 */
export type BaseTraversalOptions<G extends GraphDef> =
  TemporalAlgorithmOptions &
    SemanticAlgorithmOptions &
    IterativeMemoryOptions &
    Readonly<{
      /** Edge kinds to follow. At least one kind is required. */
      edges: readonly EdgeKinds<G>[];
      /**
       * Maximum number of hops to traverse. Defaults to 10.
       * Must be between 1 and 1000.
       */
      maxHops?: number;
      /** Direction of traversal (default: `"out"`). */
      direction?: TraversalDirection;
      /** Compatibility option; set-based algorithms always visit a node once. */
      cyclePolicy?: AlgorithmCyclePolicy;
    }>;

export type InternalBaseTraversalOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<BaseTraversalOptions<G>, keyof TemporalAlgorithmOptions>;

/**
 * Raw node id or any object with an `id: string` field. Covers `Node`,
 * `NodeRef`, and the lightweight `ReachableNode` / `PathNode` shapes
 * returned by the algorithms themselves.
 *
 * Nodes of different kinds may share an id. An object that carries a `kind`
 * names exactly that `(kind, id)` node, and the kind must be registered on the
 * graph. A raw id, or an object without a kind, names every visible node
 * holding the id, whatever its kind.
 *
 * The kind is not tied to the graph's type parameter on purpose, so that
 * `ReachableNode`, cache entries and `{ id }` records pass straight through.
 */
export type NodeIdentifier = string | Readonly<{ id: string; kind?: string }>;

/**
 * A node reached during traversal, annotated with the shortest depth at which
 * it was first discovered.
 */
export type ReachableNode = Readonly<{
  id: string;
  kind: string;
  /** Number of edges traversed from the source. 0 for the source itself. */
  depth: number;
}>;

/**
 * A node along a shortest path. Endpoints are included.
 */
export type PathNode = Readonly<{
  id: string;
  kind: string;
}>;

/**
 * Result of `shortestPath`: the ordered node sequence and its length in hops.
 */
export type ShortestPathResult = Readonly<{
  /** Ordered nodes from source to target (inclusive). */
  nodes: readonly PathNode[];
  /** Number of edges traversed. Equals `nodes.length - 1`. */
  depth: number;
}>;

/**
 * Options for `shortestPath` and `canReach`. Reuses the base traversal
 * options; cycle policy defaults to `"prevent"` since both algorithms only
 * care about the first time a target is reached.
 */
export type ShortestPathOptions<G extends GraphDef> = BaseTraversalOptions<G>;

export type InternalShortestPathOptions<G extends GraphDef> =
  InternalBaseTraversalOptions<G>;

/**
 * Options for `weightedShortestPath`.
 *
 * Each traversed edge contributes the value of `weightProperty` — a JSON
 * number stored on the edge — to the path's total weight. The traversal
 * fails fast with `InvalidEdgeWeightError` (before any rounds run) when any
 * visible edge of the selected kinds has a negative, non-numeric, or
 * out-of-range weight, or is missing the property with no `defaultWeight`
 * configured. Weight arithmetic uses IEEE 754 doubles on both backends:
 * total weights are always backend-identical, and — unless the `edges` list
 * is large enough to exceed the backend's bind-parameter budget (hundreds
 * of kinds in one call, where equal-weight predecessor ties may resolve
 * differently) — so is the returned node sequence.
 *
 * Unlike `shortestPath`, there is no `maxHops`: cost-ordered discovery does
 * not settle nodes in hop order, so a hop bound is not a natural stopping
 * rule. `maxIterations` caps relaxation rounds purely as a runaway backstop
 * — the algorithm normally converges (and prunes against the best known
 * target distance) long before reaching it.
 */
export type WeightedShortestPathOptions<G extends GraphDef> = Omit<
  BaseTraversalOptions<G>,
  "maxHops" | "cyclePolicy"
> &
  Readonly<{
    /**
     * Top-level edge property supplying each edge's non-negative numeric
     * weight. An all-digit name, `"-"`, or a name containing a double quote
     * or a NUL character throws `ConfigurationError`: a JSON path cannot
     * address it as an object key on every backend.
     */
    weightProperty: string;
    /**
     * Weight substituted for edges missing `weightProperty`. Must be a
     * non-negative number within the same upper bound the audit applies to
     * stored weights (~9.7e288, so accumulated path sums can never
     * overflow). Without it, a missing weight throws
     * `InvalidEdgeWeightError`.
     */
    defaultWeight?: number;
    /** Maximum relaxation rounds before throwing. Defaults to 1000. */
    maxIterations?: number;
  }>;

export type InternalWeightedShortestPathOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<WeightedShortestPathOptions<G>, keyof TemporalAlgorithmOptions>;

/**
 * Result of `weightedShortestPath`: the minimum-total-weight node sequence
 * from source to target.
 */
export type WeightedShortestPathResult = Readonly<{
  /** Ordered nodes from source to target (inclusive). */
  nodes: readonly PathNode[];
  /** Number of edges traversed. Equals `nodes.length - 1`. */
  depth: number;
  /** Sum of the traversed edges' weights. 0 for a self-path. */
  totalWeight: number;
}>;

/**
 * Options for `widestPathScores`. The option names, defaults and validation
 * match `WeightedShortestPathOptions`: the same traversal options minus
 * `maxHops` and `cyclePolicy`, plus `weightProperty`, `defaultWeight` and
 * `maxIterations`. Unlike `weightedShortestPath`, weights may be negative,
 * because a bottleneck is a minimum rather than a sum. NaN, infinite and
 * non-numeric weights throw `InvalidEdgeWeightError` on both algorithms.
 */
export type WidestPathScoresOptions<G extends GraphDef> = Omit<
  BaseTraversalOptions<G>,
  "maxHops" | "cyclePolicy"
> &
  Readonly<{
    /**
     * Non-empty top-level edge property supplying a numeric weight. A
     * missing weight without `defaultWeight` or an invalid weight on a
     * visible selected edge throws `InvalidEdgeWeightError`.
     */
    weightProperty: string;
    /**
     * Weight for an absent or JSON-null `weightProperty`. Both stored and default
     * weights may be negative and must have magnitude at most ~9.7e288.
     */
    defaultWeight?: number;
    /**
     * Maximum relaxation rounds before throwing. Must be a positive safe
     * integer. Defaults to 1000.
     */
    maxIterations?: number;
  }>;

export type InternalWidestPathScoresOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<WidestPathScoresOptions<G>, keyof TemporalAlgorithmOptions>;

/** The highest minimum edge weight on a path to this node. */
export type WidestPathScore = Readonly<{
  id: string;
  kind: string;
  score: number;
}>;

/**
 * Options for `reachable`.
 *
 * Returns every node reachable from the source within `maxHops`, each
 * annotated with its minimum discovered depth. `depth: 0` refers to the
 * source itself and is included unless `excludeSource` is `true`.
 */
export type ReachableOptions<G extends GraphDef> = BaseTraversalOptions<G> &
  Readonly<{
    /** Exclude the source node from the result set (default: `false`). */
    excludeSource?: boolean;
  }>;

export type InternalReachableOptions<G extends GraphDef> =
  InternalBaseTraversalOptions<G> &
    Omit<ReachableOptions<G>, keyof BaseTraversalOptions<G>>;

/**
 * Options for `neighbors`.
 *
 * Like `reachable`, but the parameter is named `depth` for readability —
 * "2-hop neighbors" reads more naturally than "reachable with maxHops=2".
 * The source is always excluded.
 */
export type NeighborsOptions<G extends GraphDef> = TemporalAlgorithmOptions &
  SemanticAlgorithmOptions &
  IterativeMemoryOptions &
  Readonly<{
    /** Edge kinds to follow. At least one kind is required. */
    edges: readonly EdgeKinds<G>[];
    /** Maximum neighborhood depth (default: 1). Must be between 1 and 1000. */
    depth?: number;
    /** Direction of traversal (default: `"out"`). */
    direction?: TraversalDirection;
    /** Compatibility option; set-based algorithms always visit a node once. */
    cyclePolicy?: AlgorithmCyclePolicy;
  }>;

export type InternalNeighborsOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<NeighborsOptions<G>, keyof TemporalAlgorithmOptions>;

/**
 * Options for `degree`.
 *
 * Counts the edges incident to a node that are visible together with both of
 * their endpoint nodes. With `direction: "both"`, an edge that happens to be a
 * self-loop (from === to) is counted once, not twice.
 */
export type DegreeOptions<G extends GraphDef> = TemporalAlgorithmOptions &
  SemanticAlgorithmOptions &
  Readonly<{
    /**
     * Edge kinds to count. If omitted, counts across all edge kinds in the
     * graph.
     */
    edges?: readonly EdgeKinds<G>[];
    /** Direction (default: `"both"`). */
    direction?: TraversalDirection;
  }>;

export type InternalDegreeOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<DegreeOptions<G>, keyof TemporalAlgorithmOptions>;

/**
 * Options for exact weakly connected components.
 *
 * Selected edges are treated as undirected, regardless of their declared
 * direction. By default every visible graph node is returned; `nodeKinds`
 * restricts the operation to the induced subgraph over those kinds. Nodes in
 * scope with no selected incident edge form singleton components.
 */
export type WeaklyConnectedComponentsOptions<G extends GraphDef> =
  TemporalAlgorithmOptions &
    SemanticAlgorithmOptions &
    IterativeMemoryOptions &
    Readonly<{
      /** Edge kinds whose undirected projection defines connectivity. */
      edges: readonly EdgeKinds<G>[];
      /**
       * Optional node kinds defining the induced subgraph to analyze. Each
       * kind is matched according to `expansion` (default `"exact"`).
       */
      nodeKinds?: readonly NodeKinds<G>[];
      /**
       * Node-kind expansion axis for `nodeKinds` (default `"exact"`; does not
       * inherit `queryDefaults.expansion`). Pass `"subclasses"` to include
       * `subClassOf` and `equivalentTo` descendants. Refused with
       * `ConfigurationError` when `"subclasses"` is passed without `nodeKinds`.
       */
      expansion?: DefaultAliasExpansionAxis | undefined;
      /**
       * Return only components containing at least this many nodes. Must be a
       * positive safe integer.
       */
      minComponentSize?: number;
      /** Maximum label-propagation rounds before throwing. Defaults to 1000. */
      maxIterations?: number;
    }>;

export type InternalWeaklyConnectedComponentsOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<WeaklyConnectedComponentsOptions<G>, keyof TemporalAlgorithmOptions>;

/** One node's membership in an exact weakly connected component. */
export type WeaklyConnectedComponentMembership = Readonly<{
  id: string;
  kind: string;
  /** Deterministic minimum node id in this component. */
  componentId: string;
  /** Kind paired with `componentId`; node identity is `(kind, id)`. */
  componentKind: string;
  /** Number of visible nodes in this component. */
  size: number;
}>;

/** Options for exact directed strongly connected components. */
export type StronglyConnectedComponentsOptions<G extends GraphDef> =
  TemporalAlgorithmOptions &
    SemanticAlgorithmOptions &
    Readonly<{
      /** Edge kinds to follow in their stored direction. At least one is required. */
      edges: readonly EdgeKinds<G>[];
      /** Node kinds in the induced subgraph. Defaults to all node kinds. */
      nodeKinds?: readonly NodeKinds<G>[];
      /**
       * Node-kind expansion axis for `nodeKinds` (default `"exact"`; does not
       * inherit `queryDefaults.expansion`). Pass `"subclasses"` to include
       * `subClassOf` and `equivalentTo` descendants. Refused with
       * `ConfigurationError` when `"subclasses"` is passed without `nodeKinds`.
       */
      expansion?: DefaultAliasExpansionAxis | undefined;
      /** Omit singletons without a visible self-loop. Defaults to false. */
      cyclesOnly?: boolean;
      /**
       * Maximum total visible node and edge rows in the induced subgraph.
       * Parallel edges count individually. Must be a positive safe integer.
       * Defaults to 100,000. Exceeding it throws GraphAlgorithmWorkingSetLimitError.
       */
      maxWorkingSetSize?: number;
    }>;

export type InternalStronglyConnectedComponentsOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<StronglyConnectedComponentsOptions<G>, keyof TemporalAlgorithmOptions>;

/** One visible node's membership in an exact strongly connected component. */
export type StronglyConnectedComponentMembership = Readonly<{
  id: string;
  kind: string;
  /** Deterministic minimum node id in this component, as in `WeaklyConnectedComponentMembership`. */
  componentId: string;
  /** Kind paired with `componentId`; node identity is `(kind, id)`. */
  componentKind: string;
  /** Number of visible nodes in this component. */
  size: number;
  /**
   * True when the component has multiple members or a visible self-loop.
   *
   * Note: under `expand: "inverse"` or `"all"` with a self-inverse edge
   * (`inverseOf(peer, peer)`), a single physical edge connects its two
   * endpoints in both directions, so `hasCycle` can be `true` for that pair
   * even though `findCycles` excludes 2-cycles that reuse one physical edge.
   */
  hasCycle: boolean;
}>;

/**
 * Options for bounded enumeration of elementary directed cycles.
 *
 * Cycles that reuse the same physical edge more than once (for example,
 * traversing a single self-inverse `inverseOf(peer, peer)` edge forward and
 * backward as a 2-cycle) are excluded and do not count toward `maxCycles` or
 * `truncated`. Real two-edge 2-cycles and length-1 self-loops are kept.
 */
export type FindCyclesOptions<G extends GraphDef> = TemporalAlgorithmOptions &
  SemanticAlgorithmOptions &
  Readonly<{
    /** Edge kinds to follow in their stored direction. At least one is required. */
    edges: readonly EdgeKinds<G>[];
    /** Node kinds in the induced subgraph. Defaults to all node kinds. */
    nodeKinds?: readonly NodeKinds<G>[];
    /**
     * Node-kind expansion axis for `nodeKinds` (default `"exact"`; does not
     * inherit `queryDefaults.expansion`). Pass `"subclasses"` to include
     * `subClassOf` and `equivalentTo` descendants. Refused with
     * `ConfigurationError` when `"subclasses"` is passed without `nodeKinds`.
     */
    expansion?: DefaultAliasExpansionAxis | undefined;
    /** Maximum number of cycles to return. Defaults to 100. */
    maxCycles?: number;
    /** Maximum number of edges in a qualifying cycle. Defaults to 20. */
    maxLength?: number;
    /**
     * Maximum total visible node and edge rows in the induced subgraph.
     * Parallel edges count individually. Defaults to 100,000.
     * Exceeding it throws GraphAlgorithmWorkingSetLimitError.
     */
    maxWorkingSetSize?: number;
    /**
     * Maximum cycle search steps. Each hop examined during forward search
     * or reverse distance pruning costs one step. Recording a cycle of
     * length L costs L - 1 more steps.
     * Defaults to 1,000,000. Exceeding it throws GraphAlgorithmSearchLimitError.
     */
    maxSearchSteps?: number;
  }>;

export type InternalFindCyclesOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<FindCyclesOptions<G>, keyof TemporalAlgorithmOptions>;

/** The physical edge chosen for one directed hop. */
export type PathEdge = Readonly<{ id: string; kind: string }>;

/** One directed cycle with no repeated node identities. */
export type ElementaryCycle = Readonly<{
  /** Nodes in traversal order starting at the least (kind, id) in binary order. */
  nodes: readonly PathNode[];
  /**
   * edges[i] connects nodes[i] to nodes[(i + 1) % length].
   * Parallel hops use the smallest edge ID in binary order, then edge kind.
   */
  edges: readonly PathEdge[];
  /** Number of edges, equal to the number of nodes. A self-loop has length 1. */
  length: number;
}>;

export type FindCyclesResult = Readonly<{
  /**
   * The deterministic depth-first sample, ordered by length and then by
   * canonical node sequence. A truncated sample may omit shorter cycles.
   */
  cycles: readonly ElementaryCycle[];
  /** True when another qualifying cycle exists beyond the maxCycles cap. */
  truncated: boolean;
}>;

/**
 * Options for deterministic Community Detection using Label Propagation
 * (CDLP).
 *
 * Selected edges are treated as undirected. Every synchronous round assigns
 * each node the most frequent label among its visible neighbors from the
 * previous round; ties resolve to the minimum `(id, kind)` label under binary
 * ordering. Isolated nodes retain their own identity as a singleton label.
 */
export type LabelPropagationOptions<G extends GraphDef> =
  TemporalAlgorithmOptions &
    SemanticAlgorithmOptions &
    IterativeMemoryOptions &
    Readonly<{
      /** Edge kinds whose undirected projection supplies neighbor votes. */
      edges: readonly EdgeKinds<G>[];
      /**
       * Optional node kinds defining the induced subgraph to analyze. Each
       * kind is matched according to `expansion` (default `"exact"`).
       */
      nodeKinds?: readonly NodeKinds<G>[];
      /**
       * Node-kind expansion axis for `nodeKinds` (default `"exact"`; does not
       * inherit `queryDefaults.expansion`). Pass `"subclasses"` to include
       * `subClassOf` and `equivalentTo` descendants. Refused with
       * `ConfigurationError` when `"subclasses"` is passed without `nodeKinds`.
       */
      expansion?: DefaultAliasExpansionAxis | undefined;
      /** Maximum synchronous rounds. Defaults to `1000`. */
      maxIterations?: number;
      /**
       * Completion contract when `maxIterations` rounds elapse without
       * convergence. `"throw"` (default) raises
       * `GraphAlgorithmConvergenceError` — immediately once a periodic
       * oscillation is detected, since no budget can converge it. `"return"`
       * yields the exact labeling after `maxIterations` synchronous rounds,
       * matching fixed-round Graphalytics CDLP; synchronous rounds are
       * deterministic, so that labeling is identical on every backend.
       */
      onMaxIterations?: "throw" | "return";
    }>;

export type InternalLabelPropagationOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<LabelPropagationOptions<G>, keyof TemporalAlgorithmOptions>;

/** One visible node's membership in a deterministic CDLP community. */
export type LabelPropagationMembership = Readonly<{
  id: string;
  kind: string;
  /** Final propagated label id. */
  labelId: string;
  /** Kind paired with `labelId`; node identity is `(kind, id)`. */
  labelKind: string;
}>;

/** Options shared by global and personalized PageRank. */
export type PageRankOptions<G extends GraphDef> = TemporalAlgorithmOptions &
  SemanticAlgorithmOptions &
  IterativeMemoryOptions &
  Readonly<{
    /** Edge kinds defining the transition graph. */
    edges: readonly EdgeKinds<G>[];
    /**
     * Optional node kinds defining the induced subgraph to rank. Each kind is
     * matched according to `expansion` (default `"exact"`).
     */
    nodeKinds?: readonly NodeKinds<G>[];
    /**
     * Node-kind expansion axis for `nodeKinds` (default `"exact"`; does not
     * inherit `queryDefaults.expansion`). Pass `"subclasses"` to include
     * `subClassOf` and `equivalentTo` descendants. Refused with
     * `ConfigurationError` when `"subclasses"` is passed without `nodeKinds`.
     */
    expansion?: DefaultAliasExpansionAxis | undefined;
    /** Transition direction. Defaults to `"out"`. */
    direction?: TraversalDirection;
    /**
     * Top-level edge property supplying each edge's non-negative numeric
     * weight. When set, a node's rank is distributed over its out-edges in
     * proportion to their weights instead of equally, and a node whose
     * out-edge weights sum to zero is treated as dangling. The same audit as
     * `weightedShortestPath` runs before any round: a negative, non-numeric
     * or out-of-range weight on any visible edge of the selected kinds, or a
     * missing one with no `defaultWeight`, throws `InvalidEdgeWeightError`.
     * Only the ratio between one node's out-edge weights matters. Rank that
     * shrinks below the double range along very light edges (one ratio, or
     * a product of ratios along a path, under about 1e-308) is rounded to
     * zero by SQLite and raised as SQLSTATE 22003 by PostgreSQL. An
     * all-digit name, `"-"`, or a name containing a double quote or a NUL
     * character throws `ConfigurationError`. Omit it for the unweighted
     * walk.
     */
    weightProperty?: string;
    /**
     * Weight substituted for edges missing `weightProperty`. Must be a
     * non-negative number within the audit's upper bound (~9.7e288), and
     * requires `weightProperty`.
     */
    defaultWeight?: number;
    /** Probability of following an edge. Defaults to `0.85`. */
    dampingFactor?: number;
    /** Maximum accepted per-node score change. Defaults to `1e-8`. */
    tolerance?: number;
    /** Maximum power-iteration rounds before throwing. Defaults to `1000`. */
    maxIterations?: number;
    /**
     * Return only the first this many scores after deterministic ordering.
     * Must be a positive safe integer.
     */
    topK?: number;
  }>;

export type InternalPageRankOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<PageRankOptions<G>, keyof TemporalAlgorithmOptions>;

/** One weighted teleport target for personalized PageRank. */
export type PersonalizedPageRankSeed<G extends GraphDef> = Readonly<{
  id: string;
  kind: NodeKinds<G>;
  /** Relative teleport weight. Defaults to `1`; must be finite and positive. */
  weight?: number;
}>;

/** Personalized PageRank options with one or more weighted teleport seeds. */
export type PersonalizedPageRankOptions<G extends GraphDef> =
  PageRankOptions<G> &
    Readonly<{
      seeds: readonly PersonalizedPageRankSeed<G>[];
    }>;

export type InternalPersonalizedPageRankOptions<G extends GraphDef> =
  InternalTemporalAlgorithmOptions &
    Omit<PersonalizedPageRankOptions<G>, keyof TemporalAlgorithmOptions>;

/** One visible node's normalized PageRank score. */
export type PageRankScore = Readonly<{
  id: string;
  kind: string;
  score: number;
}>;
