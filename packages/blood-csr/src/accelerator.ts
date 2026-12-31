import {
  ConfigurationError,
  type GraphDef,
  KindNotFoundError,
} from "@nicia-ai/typegraph";
import {
  GraphAlgorithmConvergenceError,
  GraphAlgorithmSearchLimitError,
  GraphAlgorithmWorkingSetLimitError,
  InvalidEdgeWeightError,
} from "@nicia-ai/typegraph/errors";
import {
  type AcceleratableStore,
  type AcceleratorOutcome,
  type AlgorithmContext,
  assertSemanticOptionsSupported,
  type FindCyclesResult,
  type GraphAlgorithmAccelerator,
  type LabelPropagationMembership,
  type PageRankScore,
  type PathNode,
  type PersonalizedPageRankSeed,
  type ReachableNode,
  resolveOrientedEdgeKinds,
  resolveSemanticEdgeMembers,
  resolveSemanticNodeKinds,
  type ShortestPathResult,
  type StronglyConnectedComponentMembership,
  type TraversalDirection,
  type WeaklyConnectedComponentMembership,
  type WeightedShortestPathResult,
  withGraphAccelerator,
} from "@nicia-ai/typegraph/store";

import {
  type BloodCsrSyncMode,
  type BloodCsrSyncStats,
  compareCodePoints,
  entityKey,
  SemanticCsrSyncManager,
} from "./sync-manager";
import {
  BloodCsrStatusError,
  STATUS_NO_CONVERGENCE,
  STATUS_OSCILLATING,
  STATUS_SEARCH_LIMIT,
  type WasmSource,
  WasmTrappedError,
} from "./wasm-bridge";

const DEFAULT_MAX_HOPS = 10;
const DEFAULT_NEIGHBOR_DEPTH = 1;
const MAX_EXPLICIT_HOPS = 1000;
const DEFAULT_MAX_ITERATIONS = 1000;
const DEFAULT_DAMPING_FACTOR = 0.85;
const DEFAULT_TOLERANCE = 1e-8;
const DEFAULT_MAX_CYCLES = 100;
const DEFAULT_MAX_CYCLE_LENGTH = 20;
const DEFAULT_MAX_SEARCH_STEPS = 1_000_000;
const DEFAULT_MAX_WORKING_SET_SIZE = 100_000;
const MAX_EDGE_WEIGHT = Number.MAX_VALUE / 2 ** 64;

const UNHANDLED: AcceleratorOutcome<never> = { handled: false };

/**
 * Optional test hook used by the load-bearing differential oracle to inject a
 * deliberate divergence (e.g. corrupting a bitmask) and prove the oracle fails.
 */
export type BloodCsrTestMutationHook = Readonly<{
  mutateEdgeMasks?: (
    masks: Readonly<{ fwdMask: bigint; invMask: bigint }>,
  ) => Readonly<{ fwdMask: bigint; invMask: bigint }>;
}>;

export type CreateBloodCsrAcceleratorOptions = WasmSource &
  Readonly<{
    /**
     * `"auto"` (default) keeps the CSR synchronized automatically via
     * `revisionChanges` delta tailing (when installed) or a lightweight
     * aggregate fingerprint check.
     *
     * `"manual"` trusts a loaded `.tgcsr` snapshot or explicit `sync()` calls
     * without issuing per-query SQL checks (ideal for cold-started Durable
     * Objects).
     */
    syncMode?: BloodCsrSyncMode | undefined;
    /** Internal test hook for load-bearing mutation checks. */
    __testMutationHook?: BloodCsrTestMutationHook | undefined;
  }>;

export type BloodCsrAccelerator<G extends GraphDef = GraphDef> =
  GraphAlgorithmAccelerator<G> &
    Readonly<{
      /** Exports a self-contained binary snapshot (metadata + `.tgcsr` bytes). */
      exportSnapshot: () => Uint8Array;
      /** Exports the raw Blood `.tgcsr` (`"TGCSR001"`) binary snapshot bytes. */
      exportCsrBytes: () => Uint8Array;
      /** Hydrates the WASM CSR engine directly from a previously exported snapshot. */
      loadSnapshot: (bytes: Uint8Array) => Promise<void>;
      /** Forces compaction of the dynamic delta overlay into packed base CSR. */
      compact: () => void;
      /** Invalidates the cached CSR handle so the next query re-hydrates. */
      invalidate: () => void;
      /** Counts undirected triangles using Blood's SIMD128 sorted intersection kernel. */
      triangleCount: (
        options?: Readonly<{
          edges?: readonly string[];
          nodeKinds?: readonly string[];
          expandOntology?: boolean;
          resolveIdentity?: boolean;
        }>,
      ) => Promise<number>;
      /** Direct access to Blood's SIMD128 sorted u32 intersection primitive. */
      intersectSortedU32: (
        a: Uint32Array,
        b: Uint32Array,
      ) => Promise<Uint32Array>;
      /** Runtime sync, memory, and circuit-breaker statistics. */
      stats: () => BloodCsrSyncStats;
      /** Test hook: forces the next WASM invocation to trip the latch circuit breaker. */
      forceTrapForTesting: () => void;
    }>;

function assertValidEdgeKinds(
  ctx: AlgorithmContext,
  edges: readonly string[],
): void {
  if (edges.length === 0) {
    throw new ConfigurationError(
      `Graph algorithms require at least one edge kind in 'edges'.`,
      { edges },
    );
  }
  for (const edgeKind of edges) {
    if (!ctx.registry.hasEdgeType(edgeKind)) {
      throw new KindNotFoundError(edgeKind, "edge");
    }
  }
}

function assertValidOptionalEdgeKinds(
  ctx: AlgorithmContext,
  edges: readonly string[] | undefined,
): void {
  if (edges === undefined) return;
  for (const edgeKind of edges) {
    if (!ctx.registry.hasEdgeType(edgeKind)) {
      throw new KindNotFoundError(edgeKind, "edge");
    }
  }
}

function assertValidNodeKinds(
  ctx: AlgorithmContext,
  nodeKinds: readonly string[] | undefined,
): void {
  if (nodeKinds === undefined) return;
  for (const kind of nodeKinds) {
    if (!ctx.registry.hasNodeType(kind)) {
      throw new KindNotFoundError(kind, "node");
    }
  }
}

function assertPositiveSafeInt(
  value: number | undefined,
  algorithm: string,
  optionName: string,
): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ConfigurationError(
      `${algorithm} ${optionName} must be a positive safe integer, got ${String(value)}.`,
      { [optionName]: value },
    );
  }
}

function resolveHops(
  raw: number | undefined,
  fallback: number,
  optionName: "maxHops" | "depth",
): number {
  const value = raw ?? fallback;
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new ConfigurationError(
      `Graph algorithm ${optionName} must be a finite integer, got ${String(value)}.`,
      { option: optionName, value },
    );
  }
  if (value < 1 || value > MAX_EXPLICIT_HOPS) {
    throw new ConfigurationError(
      `Graph algorithm ${optionName} (${value}) must be between 1 and ${MAX_EXPLICIT_HOPS}.`,
      { option: optionName, value },
    );
  }
  return value;
}

function assertWeightPropertyName(
  algorithm: string,
  weightProperty: string,
  defaultWeight: number | undefined,
): void {
  if (
    typeof weightProperty !== "string" ||
    weightProperty.length === 0 ||
    /^\d+$/.test(weightProperty) ||
    weightProperty === "-" ||
    weightProperty.includes('"') ||
    weightProperty.includes("\u0000")
  ) {
    throw new ConfigurationError(
      `${algorithm} weightProperty ${JSON.stringify(weightProperty)} is invalid.`,
      { weightProperty },
    );
  }
  if (
    defaultWeight !== undefined &&
    (!Number.isFinite(defaultWeight) ||
      defaultWeight < 0 ||
      Math.abs(defaultWeight) > MAX_EDGE_WEIGHT)
  ) {
    throw new ConfigurationError(
      `${algorithm} defaultWeight must be a non-negative finite number, got ${String(defaultWeight)}.`,
      { defaultWeight },
    );
  }
}

function extractAuditedEdgeWeights(
  sync: SemanticCsrSyncManager,
  selectedEdgeKinds: ReadonlySet<string>,
  weightProperty: string,
  defaultWeight: number | undefined,
): Float64Array {
  const edges = sync.edges;
  const weights = new Float64Array(edges.length);

  // Audit in edge-id code-point order so errors report the exact same first invalid edge as SQL
  const orderedIndices = edges
    .map((edge, slot) => ({ edge, slot }))
    .filter((item) => item.edge.alive && selectedEdgeKinds.has(item.edge.kind))
    .toSorted((left, right) => compareCodePoints(left.edge.id, right.edge.id));

  for (const { edge, slot } of orderedIndices) {
    const parsed = JSON.parse(edge.propsJson) as Record<string, unknown>;
    const raw = parsed[weightProperty];
    if (raw === undefined || raw === null) {
      if (defaultWeight === undefined) {
        throw new InvalidEdgeWeightError({
          edgeId: edge.id,
          edgeKind: edge.kind,
          property: weightProperty,
          reason: "missing",
        });
      }
      weights[slot] = defaultWeight;
      continue;
    }
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new InvalidEdgeWeightError({
        edgeId: edge.id,
        edgeKind: edge.kind,
        property: weightProperty,
        reason: "non_numeric",
        value: typeof raw === "string" ? raw : JSON.stringify(raw),
      });
    }
    if (raw < 0) {
      throw new InvalidEdgeWeightError({
        edgeId: edge.id,
        edgeKind: edge.kind,
        property: weightProperty,
        reason: "negative",
        value: String(raw),
      });
    }
    if (Math.abs(raw) > MAX_EDGE_WEIGHT) {
      throw new InvalidEdgeWeightError({
        edgeId: edge.id,
        edgeKind: edge.kind,
        property: weightProperty,
        reason: "out_of_range",
        value: String(raw),
      });
    }
    weights[slot] = raw;
  }

  return weights;
}

type NormalizedSeed = Readonly<{ id: string; kind: string; weight: number }>;

function normalizePprSeeds<G extends GraphDef>(
  seeds: readonly PersonalizedPageRankSeed<G>[],
): readonly NormalizedSeed[] {
  if (seeds.length === 0) {
    throw new ConfigurationError(
      "Personalized PageRank requires at least one seed.",
      { seeds },
    );
  }
  const combined = new Map<string, NormalizedSeed>();
  for (const seed of seeds) {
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
    const key = entityKey(seed.kind, seed.id);
    const previous = combined.get(key);
    const nextWeight = (previous?.weight ?? 0) + weight;
    if (!Number.isFinite(nextWeight)) {
      throw new ConfigurationError(
        "Personalized PageRank seed weights overflowed while combining duplicate seeds.",
        { seed },
      );
    }
    combined.set(key, { id: seed.id, kind: seed.kind, weight: nextWeight });
  }
  const values = [...combined.values()];
  let maxWeight = 0;
  for (const item of values) {
    maxWeight = Math.max(maxWeight, item.weight);
  }
  const scaledTotal = values.reduce(
    (sum, item) => sum + item.weight / maxWeight,
    0,
  );
  return values
    .map((item) => {
      const weight = item.weight / maxWeight / scaledTotal;
      if (weight === 0) {
        throw new ConfigurationError(
          "Personalized PageRank seed weights differ too much to normalize without underflow.",
          { seed: item },
        );
      }
      return { id: item.id, kind: item.kind, weight };
    })
    .toSorted(
      (left, right) =>
        compareCodePoints(left.id, right.id) ||
        compareCodePoints(left.kind, right.kind),
    );
}

function canAccelerateCoordinate(
  ctx: AlgorithmContext,
  options: Readonly<{
    temporalMode?: string | undefined;
    asOf?: string | undefined;
    recordedAsOf?: string | undefined;
  }>,
  sync: SemanticCsrSyncManager,
): boolean {
  if (sync.exceedsBitmaskCapacity) return false;
  if (options.recordedAsOf !== undefined) return false;
  if (options.asOf !== undefined) return false;
  const resolvedMode = options.temporalMode ?? ctx.defaultTemporalMode;
  return resolvedMode === "current";
}

function decodeNode(sync: SemanticCsrSyncManager, index: number): PathNode {
  const entry = sync.nodes[index];
  return { id: entry?.id ?? "", kind: entry?.kind ?? "" };
}

function resolveMasks(
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
  edges: readonly string[],
  direction: TraversalDirection,
  expandOntology: boolean | undefined,
  mutationHook: BloodCsrTestMutationHook | undefined,
): Readonly<{
  fwdMask: bigint;
  invMask: bigint;
  allEdgeKinds: readonly string[];
}> {
  const members = resolveSemanticEdgeMembers(ctx, edges, expandOntology);
  const oriented = resolveOrientedEdgeKinds(members, direction);
  let fwdMask = sync.edgeKindMask(oriented.forwardEdgeKinds);
  let invMask = sync.edgeKindMask(oriented.reverseEdgeKinds);
  if (mutationHook?.mutateEdgeMasks !== undefined) {
    const mutated = mutationHook.mutateEdgeMasks({ fwdMask, invMask });
    fwdMask = mutated.fwdMask;
    invMask = mutated.invMask;
  }
  return { fwdMask, invMask, allEdgeKinds: oriented.allEdgeKinds };
}

/**
 * Creates a Blood WASM SIMD128 Semantic CSR accelerator bound to `store`.
 */
export function createBloodCsrAccelerator<G extends GraphDef>(
  store: AcceleratableStore<G>,
  options: CreateBloodCsrAcceleratorOptions = {},
): BloodCsrAccelerator<G> {
  const sync = new SemanticCsrSyncManager(store.graph, options);
  const mutationHook = options.__testMutationHook;

  /**
   * Executes a WASM kernel with latch circuit-breaker handling:
   * - On any `WasmTrappedError`, discards the latched WASM instance.
   * - When `sqlSupportsFallback` is true, returns `{ handled: false }` so
   *   TypeGraph's portable SQL engine finishes the call seamlessly.
   * - When `sqlSupportsFallback` is false (e.g., Cloudflare DO SQLite where
   *   `graphAnalytics.supported === false`), re-instantiates & re-hydrates ONCE.
   */
  async function runWithCircuitBreaker<T>(
    ctx: AlgorithmContext,
    sqlSupportsFallback: boolean,
    run: () => T,
  ): Promise<AcceleratorOutcome<T>> {
    try {
      await sync.sync(ctx);
      return { handled: true, value: run() };
    } catch (error) {
      if (!(error instanceof WasmTrappedError)) {
        throw error;
      }
      sync.discardLatchedInstance();
      if (sqlSupportsFallback) {
        return UNHANDLED;
      }
      // SQL cannot execute this analytics algorithm on this backend (e.g. DO SQLite):
      // re-instantiate a clean WASM instance once and retry.
      await sync.hydrate(ctx);
      return { handled: true, value: run() };
    }
  }

  function requireEngineAndHandle(): Readonly<{
    engine: NonNullable<SemanticCsrSyncManager["engine"]>;
    handle: bigint;
  }> {
    const engine = sync.engine;
    if (engine === undefined || sync.handle === 0n) {
      throw new Error("Blood CSR engine is not initialized");
    }
    return { engine, handle: sync.handle };
  }

  return {
    async degree(ctx, node, options_) {
      assertSemanticOptionsSupported(ctx, options_, "degree");
      assertValidOptionalEdgeKinds(ctx, options_.edges);
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const requested = options_.edges ?? Object.keys(ctx.graph.edges);
      if (requested.length === 0) return { handled: true, value: 0 };
      const direction = options_.direction ?? "both";
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        requested,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const sources = sync.lookupNodeIndicesById(node);
        if (sources.length === 0) return 0;
        // Match degree.ts: without resolveIdentity, pick single kind if multiple share id
        const effectiveSources =
          options_.resolveIdentity === true ? sources : sources.subarray(0, 1);
        return engine.degree(
          handle,
          effectiveSources,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
        );
      });
    },

    async reachable(ctx, from, options_) {
      assertSemanticOptionsSupported(ctx, options_, "reachable");
      assertValidEdgeKinds(ctx, options_.edges);
      const maxHops = resolveHops(
        options_.maxHops,
        DEFAULT_MAX_HOPS,
        "maxHops",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const direction = options_.direction ?? "out";
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const sources = sync.lookupNodeIndicesById(from);
        if (sources.length === 0) return [];
        const raw = engine.bfsReachable(
          handle,
          sources,
          maxHops,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
          options_.excludeSource === true,
        );
        return raw.map((entry): ReachableNode => ({
          ...decodeNode(sync, entry.node),
          depth: entry.depth,
        }));
      });
    },

    async neighbors(ctx, node, options_) {
      assertSemanticOptionsSupported(ctx, options_, "neighbors");
      assertValidEdgeKinds(ctx, options_.edges);
      const depth = resolveHops(
        options_.depth,
        DEFAULT_NEIGHBOR_DEPTH,
        "depth",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const direction = options_.direction ?? "out";
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const sources = sync.lookupNodeIndicesById(node);
        if (sources.length === 0) return [];
        const raw = engine.bfsReachable(
          handle,
          sources,
          depth,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
          true,
        );
        return raw.map((entry): ReachableNode => ({
          ...decodeNode(sync, entry.node),
          depth: entry.depth,
        }));
      });
    },

    async canReach(ctx, from, to, options_) {
      assertSemanticOptionsSupported(ctx, options_, "canReach");
      assertValidEdgeKinds(ctx, options_.edges);
      const maxHops = resolveHops(
        options_.maxHops,
        DEFAULT_MAX_HOPS,
        "maxHops",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const direction = options_.direction ?? "out";
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const sources = sync.lookupNodeIndicesById(from);
        const targets = sync.lookupNodeIndicesById(to);
        if (sources.length === 0 || targets.length === 0) return false;
        const path = engine.shortestPath(
          handle,
          sources,
          targets,
          maxHops,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
        );
        return path !== undefined;
      });
    },

    async shortestPath(ctx, from, to, options_) {
      assertSemanticOptionsSupported(ctx, options_, "shortestPath");
      assertValidEdgeKinds(ctx, options_.edges);
      const maxHops = resolveHops(
        options_.maxHops,
        DEFAULT_MAX_HOPS,
        "maxHops",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const direction = options_.direction ?? "out";
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const sources = sync.lookupNodeIndicesById(from);
        const targets = sync.lookupNodeIndicesById(to);
        if (sources.length === 0 || targets.length === 0) return;
        const rawNodes = engine.shortestPath(
          handle,
          sources,
          targets,
          maxHops,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
        );
        if (rawNodes === undefined) return;
        const nodes = rawNodes.map((index) => decodeNode(sync, index));
        const result: ShortestPathResult = { nodes, depth: nodes.length - 1 };
        return result;
      });
    },

    async weightedShortestPath(ctx, from, to, options_) {
      assertSemanticOptionsSupported(ctx, options_, "weightedShortestPath");
      assertValidEdgeKinds(ctx, options_.edges);
      assertWeightPropertyName(
        "weightedShortestPath",
        options_.weightProperty,
        options_.defaultWeight,
      );
      assertPositiveSafeInt(
        options_.maxIterations,
        "weightedShortestPath",
        "maxIterations",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;
      const direction = options_.direction ?? "out";
      const { fwdMask, invMask, allEdgeKinds } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        const edgeWeights = extractAuditedEdgeWeights(
          sync,
          new Set(allEdgeKinds),
          options_.weightProperty,
          options_.defaultWeight,
        );
        const sources = sync.lookupNodeIndicesById(from);
        const targets = sync.lookupNodeIndicesById(to);
        if (sources.length === 0 || targets.length === 0) return;
        const raw = engine.dijkstraShortestPath(
          handle,
          sources,
          targets,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
          edgeWeights,
        );
        if (raw === undefined) return;
        const nodes = raw.nodes.map((index) => decodeNode(sync, index));
        const result: WeightedShortestPathResult = {
          nodes,
          depth: nodes.length - 1,
          totalWeight: raw.totalWeight,
        };
        return result;
      });
    },

    async pageRank(ctx, options_) {
      assertSemanticOptionsSupported(ctx, options_, "pageRank");
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      const damping = options_.dampingFactor ?? DEFAULT_DAMPING_FACTOR;
      if (!Number.isFinite(damping) || damping < 0 || damping >= 1) {
        throw new ConfigurationError(
          `PageRank dampingFactor must be finite and in [0, 1), got ${String(damping)}.`,
          { dampingFactor: damping },
        );
      }
      const tolerance = options_.tolerance ?? DEFAULT_TOLERANCE;
      if (!Number.isFinite(tolerance) || tolerance <= 0) {
        throw new ConfigurationError(
          `PageRank tolerance must be finite and greater than 0, got ${String(tolerance)}.`,
          { tolerance },
        );
      }
      const maxIters = options_.maxIterations ?? DEFAULT_MAX_ITERATIONS;
      assertPositiveSafeInt(maxIters, "pageRank", "maxIterations");
      assertPositiveSafeInt(options_.topK, "pageRank", "topK");
      if (options_.weightProperty !== undefined) {
        assertWeightPropertyName(
          "pageRank",
          options_.weightProperty,
          options_.defaultWeight,
        );
      } else if (options_.defaultWeight !== undefined) {
        throw new ConfigurationError(
          "pageRank defaultWeight requires weightProperty.",
          {
            defaultWeight: options_.defaultWeight,
          },
        );
      }
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const direction = options_.direction ?? "out";
      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask, invMask, allEdgeKinds } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, () => {
        const { engine, handle } = requireEngineAndHandle();
        const useEdgeWeights = options_.weightProperty !== undefined;
        const edgeWeights =
          useEdgeWeights ?
            extractAuditedEdgeWeights(
              sync,
              new Set(allEdgeKinds),
              options_.weightProperty,
              options_.defaultWeight,
            )
          : new Float64Array(0);
        try {
          const raw = engine.pageRank(handle, {
            nodeKindMask: nodeMask,
            fwdMask,
            invMask,
            isBoth: direction === "both",
            resolveIdentity: options_.resolveIdentity === true,
            damping,
            tolerance,
            maxIters,
            topK: options_.topK ?? 0,
            seedNodes: new Uint32Array(0),
            seedWeights: new Float64Array(0),
            edgeWeights,
            useEdgeWeights,
          });
          return raw.map((entry): PageRankScore => ({
            ...decodeNode(sync, entry.node),
            score: entry.score,
          }));
        } catch (error) {
          if (
            error instanceof BloodCsrStatusError &&
            error.status === STATUS_NO_CONVERGENCE
          ) {
            throw new GraphAlgorithmConvergenceError("pageRank", maxIters);
          }
          throw error;
        }
      });
    },

    async personalizedPageRank(ctx, options_) {
      assertSemanticOptionsSupported(ctx, options_, "personalizedPageRank");
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      const normalizedSeeds = normalizePprSeeds(options_.seeds);
      const damping = options_.dampingFactor ?? DEFAULT_DAMPING_FACTOR;
      if (!Number.isFinite(damping) || damping < 0 || damping >= 1) {
        throw new ConfigurationError(
          `PageRank dampingFactor must be finite and in [0, 1), got ${String(damping)}.`,
          { dampingFactor: damping },
        );
      }
      const tolerance = options_.tolerance ?? DEFAULT_TOLERANCE;
      if (!Number.isFinite(tolerance) || tolerance <= 0) {
        throw new ConfigurationError(
          `PageRank tolerance must be finite and greater than 0, got ${String(tolerance)}.`,
          { tolerance },
        );
      }
      const maxIters = options_.maxIterations ?? DEFAULT_MAX_ITERATIONS;
      assertPositiveSafeInt(maxIters, "personalizedPageRank", "maxIterations");
      assertPositiveSafeInt(options_.topK, "personalizedPageRank", "topK");
      if (options_.weightProperty !== undefined) {
        assertWeightPropertyName(
          "personalizedPageRank",
          options_.weightProperty,
          options_.defaultWeight,
        );
      } else if (options_.defaultWeight !== undefined) {
        throw new ConfigurationError(
          "personalizedPageRank defaultWeight requires weightProperty.",
          { defaultWeight: options_.defaultWeight },
        );
      }
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const direction = options_.direction ?? "out";
      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask, invMask, allEdgeKinds } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, () => {
        const { engine, handle } = requireEngineAndHandle();
        const useEdgeWeights = options_.weightProperty !== undefined;
        const edgeWeights =
          useEdgeWeights ?
            extractAuditedEdgeWeights(
              sync,
              new Set(allEdgeKinds),
              options_.weightProperty,
              options_.defaultWeight,
            )
          : new Float64Array(0);
        const seedNodeIndices = new Uint32Array(normalizedSeeds.length);
        const seedWeights = new Float64Array(normalizedSeeds.length);
        for (const [index, seed] of normalizedSeeds.entries()) {
          const nodeIndex = sync.lookupNodeIndex(seed.kind, seed.id);
          if (nodeIndex === undefined) {
            throw new ConfigurationError(
              "Personalized PageRank seeds must identify visible nodes inside the selected induced subgraph.",
              { missingSeeds: [{ id: seed.id, kind: seed.kind }] },
            );
          }
          seedNodeIndices[index] = nodeIndex;
          seedWeights[index] = seed.weight;
        }
        try {
          const raw = engine.pageRank(handle, {
            nodeKindMask: nodeMask,
            fwdMask,
            invMask,
            isBoth: direction === "both",
            resolveIdentity: options_.resolveIdentity === true,
            damping,
            tolerance,
            maxIters,
            topK: options_.topK ?? 0,
            seedNodes: seedNodeIndices,
            seedWeights,
            edgeWeights,
            useEdgeWeights,
          });
          return raw.map((entry): PageRankScore => ({
            ...decodeNode(sync, entry.node),
            score: entry.score,
          }));
        } catch (error) {
          if (error instanceof BloodCsrStatusError) {
            if (error.status === STATUS_NO_CONVERGENCE) {
              throw new GraphAlgorithmConvergenceError(
                "personalizedPageRank",
                maxIters,
              );
            }
            throw new ConfigurationError(
              "Personalized PageRank seeds must identify visible nodes inside the selected induced subgraph.",
            );
          }
          throw error;
        }
      });
    },

    async weaklyConnectedComponents(ctx, options_) {
      assertSemanticOptionsSupported(
        ctx,
        options_,
        "weaklyConnectedComponents",
      );
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      assertPositiveSafeInt(
        options_.minComponentSize,
        "weaklyConnectedComponents",
        "minComponentSize",
      );
      assertPositiveSafeInt(
        options_.maxIterations,
        "weaklyConnectedComponents",
        "maxIterations",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        "both",
        options_.expandOntology,
        mutationHook,
      );
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, () => {
        const { engine, handle } = requireEngineAndHandle();
        const raw = engine.weaklyConnectedComponents(
          handle,
          nodeMask,
          fwdMask,
          options_.resolveIdentity === true,
          options_.minComponentSize ?? 1,
        );
        return raw.map((entry): WeaklyConnectedComponentMembership => {
          const node = decodeNode(sync, entry.node);
          const comp = decodeNode(sync, entry.component);
          return {
            id: node.id,
            kind: node.kind,
            componentId: comp.id,
            componentKind: comp.kind,
            size: entry.size,
          };
        });
      });
    },

    async stronglyConnectedComponents(ctx, options_) {
      assertSemanticOptionsSupported(
        ctx,
        options_,
        "stronglyConnectedComponents",
      );
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      assertPositiveSafeInt(
        options_.maxWorkingSetSize,
        "stronglyConnectedComponents",
        "maxWorkingSetSize",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        "out",
        options_.expandOntology,
        mutationHook,
      );
      const maxWorkingSetSize =
        options_.maxWorkingSetSize ?? DEFAULT_MAX_WORKING_SET_SIZE;

      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        if (sync.nodes.length + sync.edges.length > maxWorkingSetSize) {
          throw new GraphAlgorithmWorkingSetLimitError(
            "stronglyConnectedComponents",
            maxWorkingSetSize,
          );
        }
        const raw = engine.tarjanScc(
          handle,
          nodeMask,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
          options_.cyclesOnly === true,
        );
        return raw.map((entry): StronglyConnectedComponentMembership => {
          const node = decodeNode(sync, entry.node);
          const comp = decodeNode(sync, entry.component);
          return {
            id: node.id,
            kind: node.kind,
            componentId: comp.id,
            componentKind: comp.kind,
            size: entry.size,
            hasCycle: entry.hasCycle,
          };
        });
      });
    },

    async findCycles(ctx, options_) {
      assertSemanticOptionsSupported(ctx, options_, "findCycles");
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      const maxCycles = options_.maxCycles ?? DEFAULT_MAX_CYCLES;
      const maxLength = options_.maxLength ?? DEFAULT_MAX_CYCLE_LENGTH;
      const maxSearchSteps =
        options_.maxSearchSteps ?? DEFAULT_MAX_SEARCH_STEPS;
      assertPositiveSafeInt(maxCycles, "findCycles", "maxCycles");
      assertPositiveSafeInt(maxLength, "findCycles", "maxLength");
      assertPositiveSafeInt(maxSearchSteps, "findCycles", "maxSearchSteps");
      assertPositiveSafeInt(
        options_.maxWorkingSetSize,
        "findCycles",
        "maxWorkingSetSize",
      );
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        "out",
        options_.expandOntology,
        mutationHook,
      );
      const maxWorkingSetSize =
        options_.maxWorkingSetSize ?? DEFAULT_MAX_WORKING_SET_SIZE;

      return runWithCircuitBreaker(ctx, true, () => {
        const { engine, handle } = requireEngineAndHandle();
        if (sync.nodes.length + sync.edges.length > maxWorkingSetSize) {
          throw new GraphAlgorithmWorkingSetLimitError(
            "findCycles",
            maxWorkingSetSize,
          );
        }
        try {
          const raw = engine.findCycles(
            handle,
            nodeMask,
            fwdMask,
            invMask,
            options_.resolveIdentity === true,
            maxCycles,
            maxLength,
            maxSearchSteps,
          );
          const result: FindCyclesResult = {
            truncated: raw.truncated,
            cycles: raw.cycles.map((cycle) => ({
              nodes: cycle.nodes.map((index) => decodeNode(sync, index)),
              edges: cycle.edges.map((slot) => {
                const edge = sync.edges[slot];
                return { id: edge?.id ?? "", kind: edge?.kind ?? "" };
              }),
              length: cycle.nodes.length,
            })),
          };
          return result;
        } catch (error) {
          if (
            error instanceof BloodCsrStatusError &&
            error.status === STATUS_SEARCH_LIMIT
          ) {
            throw new GraphAlgorithmSearchLimitError(
              "findCycles",
              maxSearchSteps,
            );
          }
          throw error;
        }
      });
    },

    async labelPropagation(ctx, options_) {
      assertSemanticOptionsSupported(ctx, options_, "labelPropagation");
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      const maxIters = options_.maxIterations ?? DEFAULT_MAX_ITERATIONS;
      assertPositiveSafeInt(maxIters, "labelPropagation", "maxIterations");
      if (!canAccelerateCoordinate(ctx, options_, sync)) return UNHANDLED;

      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const { fwdMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        "both",
        options_.expandOntology,
        mutationHook,
      );
      const throwOnMax = (options_.onMaxIterations ?? "throw") === "throw";
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, () => {
        const { engine, handle } = requireEngineAndHandle();
        try {
          const raw = engine.labelPropagation(
            handle,
            nodeMask,
            fwdMask,
            options_.resolveIdentity === true,
            maxIters,
            throwOnMax,
          );
          return raw.map((entry): LabelPropagationMembership => {
            const node = decodeNode(sync, entry.node);
            const label = decodeNode(sync, entry.label);
            return {
              id: node.id,
              kind: node.kind,
              labelId: label.id,
              labelKind: label.kind,
            };
          });
        } catch (error) {
          if (error instanceof BloodCsrStatusError) {
            if (error.status === STATUS_OSCILLATING) {
              throw new GraphAlgorithmConvergenceError(
                "labelPropagation",
                maxIters,
                { oscillating: true },
              );
            }
            if (error.status === STATUS_NO_CONVERGENCE) {
              throw new GraphAlgorithmConvergenceError(
                "labelPropagation",
                maxIters,
              );
            }
          }
          throw error;
        }
      });
    },

    exportSnapshot() {
      return sync.exportSnapshot();
    },

    exportCsrBytes() {
      return sync.exportCsrBytes();
    },

    loadSnapshot(bytes) {
      return sync.loadSnapshot(bytes);
    },

    compact() {
      sync.compact();
    },

    invalidate() {
      sync.invalidate();
    },

    triangleCount(options_ = {}) {
      const { engine, handle } = requireEngineAndHandle();
      const resolvedNodeKinds = resolveSemanticNodeKinds(
        { registry: store.registry },
        options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const edgeKinds = options_.edges ?? Object.keys(store.graph.edges);
      const members = resolveSemanticEdgeMembers(
        { registry: store.registry },
        edgeKinds,
        options_.expandOntology,
      );
      const oriented = resolveOrientedEdgeKinds(members, "both");
      const edgeMask = sync.edgeKindMask(oriented.allEdgeKinds);
      return Promise.resolve(
        engine.triangleCount(
          handle,
          nodeMask,
          edgeMask,
          options_.resolveIdentity === true,
        ),
      );
    },

    async intersectSortedU32(a, b) {
      const engine = await sync.ensureEngine();
      return engine.intersectSortedU32(a, b);
    },

    stats() {
      return sync.getStats();
    },

    forceTrapForTesting() {
      sync.engine?.forceTrapOnNextCall();
    },
  };
}

/**
 * Convenience helper: creates a Blood WASM Semantic CSR accelerator and
 * attaches it to `store` via {@link withGraphAccelerator}.
 */
export function withBloodCsr<TStore extends AcceleratableStore<GraphDef>>(
  store: TStore,
  options?: CreateBloodCsrAcceleratorOptions,
): Readonly<{
  store: TStore;
  accelerator: BloodCsrAccelerator<TStore["graph"]>;
}> {
  const accelerator = createBloodCsrAccelerator<TStore["graph"]>(
    store,
    options,
  );
  return {
    store: withGraphAccelerator(store, accelerator),
    accelerator,
  };
}
