import {
  ConfigurationError,
  type Edge,
  type GraphDef,
  KindNotFoundError,
  type Node,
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
  createAcceleratorContext,
  type FindCyclesResult,
  type GraphAlgorithmAccelerator,
  type LabelPropagationMembership,
  type NodeIdentifier,
  type PageRankScore,
  type PathNode,
  type PersonalizedPageRankSeed,
  type ReachableNode,
  readAcceleratorEdgeWeightsByProperty,
  readAcceleratorEntitiesForHydration,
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

import { createBloodCsrQueryPushdown } from "./query-pushdown";
import {
  classifyWeightValue,
  compareCodePoints,
  MAX_EDGE_WEIGHT,
  metricNameToCode,
  type VectorMetricName,
} from "./schema-discovery";
import {
  type BloodCsrSyncMode,
  type BloodCsrSyncStats,
  entityKey,
  SemanticCsrSyncManager,
} from "./sync-manager";
import {
  BloodCsrStatusError,
  type DecodedEntityRef,
  FUSION_RRF,
  FUSION_WEIGHTED_SUM,
  INVALID_U32,
  PREFILTER_AUTO,
  PREFILTER_BINARY,
  PREFILTER_NONE,
  STATUS_NO_CONVERGENCE,
  STATUS_OSCILLATING,
  STATUS_SEARCH_LIMIT,
  type WasmSource,
  WasmTrappedError,
  WEIGHT_MISSING,
  WEIGHT_NEGATIVE,
  WEIGHT_NON_NUMERIC,
  WEIGHT_OK,
  WEIGHT_OUT_OF_RANGE,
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
const DEFAULT_RAG_VECTOR_SEED_K = 20;
const DEFAULT_RAG_TOP_K = 10;
const DEFAULT_RAG_RRF_K = 60;
const DEFAULT_RAG_MAX_BRIDGE_HOPS = 2;
const DEFAULT_LOCAL_PPR_EPSILON = 5e-4;
const DEFAULT_LOCAL_PPR_MAX_PUSHES = 200_000;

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
     * `"manual"` trusts a loaded `.tgcsr` v2 snapshot or explicit `sync()` calls
     * without issuing per-query SQL checks (ideal for cold-started Durable
     * Objects).
     */
    syncMode?: BloodCsrSyncMode | undefined;
    /**
     * Additional edge property names to store as WASM-resident columnar f64
     * weight sidecars beyond numeric properties auto-discovered from Zod edge
     * schemas.
     */
    weightProperties?: readonly string[] | undefined;
    /**
     * Explicit node embedding field name to quantize into the WASM SQ8 vector
     * column. When omitted, auto-discovers the first `embedding(dims, { metric })`
     * field declared on the graph's node schemas (0 overhead for non-vector graphs).
     */
    vectorField?: string | undefined;
    /**
     * Enables `store.query()` and `store.batchOnce()` recursive traversal
     * pushdown into Blood WASM + single-statement flat SQL hydration (default: `true`).
     */
    enableQueryPushdown?: boolean | undefined;
    /** Internal test hook for load-bearing mutation checks. */
    __testMutationHook?: BloodCsrTestMutationHook | undefined;
  }>;

export type VectorPrefilterMode = "auto" | "binary" | "none";

const DEFAULT_BQ1_OVERSAMPLE = 16;

function resolvePrefilterMode(
  mode: VectorPrefilterMode | undefined,
  operation: string,
): number {
  switch (mode ?? "auto") {
    case "auto": {
      return PREFILTER_AUTO;
    }
    case "binary": {
      return PREFILTER_BINARY;
    }
    case "none": {
      return PREFILTER_NONE;
    }
    default: {
      throw new ConfigurationError(
        `${operation} prefilter must be "auto", "binary", or "none", got ${String(mode)}.`,
        { prefilter: mode },
      );
    }
  }
}

export type VectorSearchOptions<G extends GraphDef = GraphDef> = Readonly<{
  query: readonly number[] | Float32Array;
  k: number;
  /** Optional embedding field name; must match the hydrated vector column when specified. */
  field?: string | undefined;
  metric?: VectorMetricName | undefined;
  minScore?: number | undefined;
  /**
   * Two-stage BQ1 (`u64x2.popcount`) + SQ8 (`i8x16.sdot`) prefilter mode:
   * - `"auto"` (default): uses BQ1 prefiltering on cosine graphs with >4,096 vectors.
   * - `"binary"`: forces BQ1 prefiltering + SQ8 re-ranking on cosine searches.
   * - `"none"`: scans all eligible vectors with exact SQ8 `i8x16.sdot`.
   */
  prefilter?: VectorPrefilterMode | undefined;
  /** Candidate pool oversample factor for BQ1 prefilter (`max(128, k * oversample)`, default `16`). */
  oversample?: number | undefined;
  nodeKinds?: readonly (keyof G["nodes"] & string)[] | undefined;
  expandOntology?: boolean | undefined;
  resolveIdentity?: boolean | undefined;
}>;

export type VectorSearchResult = Readonly<{
  id: string;
  kind: string;
  score: number;
}>;

export type HybridGraphRagFusionMode = "rrf" | "weighted_sum";

export type HybridGraphRagOptions<G extends GraphDef = GraphDef> = Readonly<{
  /** Query vector for SIMD128 SQ8 Stage 1 retrieval. */
  query?: readonly number[] | Float32Array | undefined;
  /** Optional embedding field name; must match the hydrated vector column when specified. */
  vectorField?: string | undefined;
  /** Optional explicit/lexical seeds fused with vector search hits. */
  seeds?: readonly PersonalizedPageRankSeed<G>[] | undefined;
  /** Vector metric override (defaults to the schema-declared metric). */
  metric?: VectorMetricName | undefined;
  /** Number of top vector hits kept as Stage 1 seeds (default: 20). */
  vectorSeedK?: number | undefined;
  /** Optional score threshold for Stage 1 vector hits. */
  minScore?: number | undefined;
  /** Two-stage BQ1 + SQ8 prefilter mode for Stage 1 vector search (default: `"auto"`). */
  prefilter?: VectorPrefilterMode | undefined;
  /** Candidate pool oversample factor for BQ1 prefiltering (default: `16`). */
  oversample?: number | undefined;
  /** Restricts Stage 1 vector search to these node kinds (defaults to `nodeKinds`). */
  seedNodeKinds?: readonly (keyof G["nodes"] & string)[] | undefined;
  /** Multi-modal seed fusion strategy: `"rrf"` (default) or `"weighted_sum"`. */
  fusion?: HybridGraphRagFusionMode | undefined;
  /** RRF constant `k` (default: 60). */
  rrfK?: number | undefined;
  /** Weight of vector hits in seed fusion (default: 1.0). */
  vectorWeight?: number | undefined;
  /** Weight of explicit seeds in seed fusion (default: 1.0). */
  seedWeight?: number | undefined;
  /** Edge kinds traversed during Stage 2 PPR and Stage 3 subgraph/witness extraction. */
  edges: readonly (keyof G["edges"] & string)[];
  /** Edge traversal direction (default: `"both"`). */
  direction?: TraversalDirection | undefined;
  /** Node kinds in the active reasoning scope (default: all kinds). */
  nodeKinds?: readonly (keyof G["nodes"] & string)[] | undefined;
  /** Expand nodeKinds/edges via subClassOf/subPropertyOf/inverseOf. */
  expandOntology?: boolean | undefined;
  /** Collapse sameAs/equivalentTo identity classes. */
  resolveIdentity?: boolean | undefined;
  /** PPR damping factor in `[0, 1)` (default: `0.85`). */
  dampingFactor?: number | undefined;
  /** PPR convergence tolerance for exact mode (default: `1e-8`). */
  tolerance?: number | undefined;
  /**
   * Andersen–Chung–Lang Forward Push residual threshold (`> 0`, default: `1e-4`)
   * for $O(1/\epsilon)$ local PPR independent of total graph size $N$.
   * Pass `0` to run exact full-graph power iteration instead.
   */
  approxEpsilon?: number | undefined;
  /** Maximum PPR iterations (default: `1000`). */
  maxIterations?: number | undefined;
  /** Number of top-ranked reasoning nodes returned (default: `10`). */
  topK?: number | undefined;
  /** Max bridge hops for Stage 3 witness paths back to seeds (default: `2`; `0` disables). */
  maxBridgeHops?: number | undefined;
  /**
   * Hydrates full TypeGraph `Node` and `Edge` objects in a single batched SQL
   * query per table (default: `true`). Set `false` for 0-SQL retrieval on
   * cold-loaded `.tgcsr` v2 snapshots.
   */
  hydrate?: boolean | undefined;
}>;

export type HybridGraphRagNodeResult = Readonly<{
  id: string;
  kind: string;
  score: number;
  vectorScore?: number | undefined;
  seedWeight: number;
  node?: Node | undefined;
}>;

export type HybridGraphRagSubgraphEdgeRef = Readonly<{
  id: string;
  kind: string;
  fromId: string;
  fromKind: string;
  toId: string;
  toKind: string;
  edge?: Edge | undefined;
}>;

export type HybridGraphRagWitnessPath = Readonly<{
  seed: PathNode;
  target: PathNode;
  nodes: readonly PathNode[];
}>;

export type HybridGraphRagResult = Readonly<{
  results: readonly HybridGraphRagNodeResult[];
  subgraph: Readonly<{
    nodes: readonly PathNode[];
    edges: readonly HybridGraphRagSubgraphEdgeRef[];
    hydratedNodes?: readonly Node[] | undefined;
    hydratedEdges?: readonly Edge[] | undefined;
  }>;
  paths: readonly HybridGraphRagWitnessPath[];
}>;

export type LocalPersonalizedPageRankOptions<G extends GraphDef = GraphDef> =
  Readonly<{
    edges: readonly (keyof G["edges"] & string)[];
    seeds: readonly PersonalizedPageRankSeed<G>[];
    direction?: TraversalDirection | undefined;
    nodeKinds?: readonly (keyof G["nodes"] & string)[] | undefined;
    expandOntology?: boolean | undefined;
    resolveIdentity?: boolean | undefined;
    dampingFactor?: number | undefined;
    /** Residual push threshold `ε > 0` (default: `1e-4`). Smaller = higher precision. */
    approxEpsilon?: number | undefined;
    /** Safety ceiling on forward-push steps (default: `200_000`). */
    maxPushes?: number | undefined;
    topK?: number | undefined;
    weightProperty?: string | undefined;
    defaultWeight?: number | undefined;
  }>;

export type BloodCsrAccelerator<G extends GraphDef = GraphDef> =
  GraphAlgorithmAccelerator<G> &
    Readonly<{
      /** Exports a self-contained 16-byte-aligned `.tgcsr` v2 (`"TGCSR002"`) binary snapshot. */
      exportSnapshot: () => Uint8Array;
      /** Alias for {@link exportSnapshot}: returns the raw `"TGCSR002"` binary bytes. */
      exportCsrBytes: () => Uint8Array;
      /** Cold-loads a `.tgcsr` v2 (`"TGCSR002"`) snapshot directly into WASM (0 V8 mirrors). */
      loadSnapshot: (bytes: Uint8Array) => Promise<void>;
      /** Forces compaction of the dynamic delta overlay into packed base CSR. */
      compact: () => void;
      /** Invalidates the cached CSR handle so the next query re-hydrates. */
      invalidate: () => void;
      /** Marks the CSR dirty so the next read syncs (delta-sync or re-hydrate) even in `"manual"` mode. */
      markDirty: () => void;
      /** Explicitly syncs (or hydrates) the WASM CSR against the backing store. */
      sync: () => Promise<void>;
      /** Returns whether a live WASM CSR snapshot is currently resident in memory. */
      isHydrated: () => boolean;
      /** SIMD128 SQ8 (`i8x16.sdot`) vector similarity search with ontology + identity filters. */
      vectorSearch: (
        options: VectorSearchOptions<G>,
      ) => Promise<readonly VectorSearchResult[]>;
      /** O(1/ε) Andersen–Chung–Lang Forward Push Local PPR (independent of total graph size N). */
      localPersonalizedPageRank: (
        options: LocalPersonalizedPageRankOptions<G>,
      ) => Promise<readonly PageRankScore[]>;
      /** Fused single-call Hybrid GraphRAG (SQ8 seed fusion + semantic PPR + subgraph & witness paths). */
      hybridGraphRag: (
        options: HybridGraphRagOptions<G>,
      ) => Promise<HybridGraphRagResult>;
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
      /** Runtime sync, memory, string arena, vector, and circuit-breaker statistics. */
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

function assertValidEndpointKind(
  ctx: AlgorithmContext,
  identifier: NodeIdentifier,
): void {
  if (typeof identifier === "string") return;
  if (identifier.kind === undefined) return;
  if (!ctx.registry.hasNodeType(identifier.kind)) {
    throw new KindNotFoundError(identifier.kind, "node");
  }
}

function resolveEndpointIndices(
  sync: SemanticCsrSyncManager,
  identifier: NodeIdentifier,
): Uint32Array {
  if (typeof identifier === "string") {
    return sync.lookupNodeIndicesById(identifier);
  }
  if (identifier.kind === undefined) {
    return sync.lookupNodeIndicesById(identifier.id);
  }
  const index = sync.lookupNodeIndex(identifier.kind, identifier.id);
  return index === undefined ? new Uint32Array(0) : Uint32Array.of(index);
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

function mapWeightReasonCode(
  code: number,
): "missing" | "non_numeric" | "negative" | "out_of_range" {
  switch (code) {
    case WEIGHT_NON_NUMERIC: {
      return "non_numeric";
    }
    case WEIGHT_NEGATIVE: {
      return "negative";
    }
    case WEIGHT_OUT_OF_RANGE: {
      return "out_of_range";
    }
    default: {
      return "missing";
    }
  }
}

/**
 * Resolves audited edge weights in WASM (0 SQL) when `weightProperty` is a
 * schema-discovered or declared weight column, or falls back lazily to a single
 * SQL read when `weightProperty` is an undeclared dynamic property.
 */
async function resolveAuditedEdgeWeights(
  ctx: AlgorithmContext,
  sync: SemanticCsrSyncManager,
  selectedEdgeKinds: readonly string[],
  edgeKindMask: bigint,
  weightProperty: string,
  defaultWeight: number | undefined,
): Promise<Float64Array> {
  const engine = sync.engine;
  const handle = sync.handle;
  if (engine === undefined || handle === 0n) {
    throw new Error("Blood CSR engine is not initialized");
  }

  const colIndex = sync.weightColumnIndex(weightProperty);
  if (colIndex !== undefined) {
    const audit = engine.auditWeightColumn(
      handle,
      colIndex,
      edgeKindMask,
      defaultWeight,
    );
    if (audit.ok) {
      return audit.weights;
    }
    const decoded = sync.decodeEdges([audit.edgeSlot])[0];
    throw new InvalidEdgeWeightError({
      edgeId: decoded?.id ?? "",
      edgeKind: decoded?.kind ?? "",
      property: weightProperty,
      reason: mapWeightReasonCode(audit.reason),
    });
  }

  // Lazy SQL fallback for undeclared dynamic weight properties (never retains props in V8)
  const info = engine.graphInfo(handle);
  const weights = new Float64Array(info.totalEdgeSlots);
  const rows = await readAcceleratorEdgeWeightsByProperty(
    ctx,
    weightProperty,
    selectedEdgeKinds,
  );
  const orderedRows = [...rows].toSorted(
    (left, right) =>
      compareCodePoints(left.id, right.id) ||
      compareCodePoints(left.kind, right.kind),
  );

  for (const row of orderedRows) {
    const slot = sync.lookupEdgeSlot(row.kind, row.id);
    if (slot === undefined) continue;
    const classified = classifyWeightValue(row.weight_raw);
    if (classified.status === WEIGHT_OK) {
      weights[slot] = classified.value;
    } else if (
      classified.status === WEIGHT_MISSING &&
      defaultWeight !== undefined
    ) {
      weights[slot] = defaultWeight;
    } else {
      const formattedValue =
        row.weight_raw === undefined || row.weight_raw === null ? undefined
        : typeof row.weight_raw === "string" ? row.weight_raw
        : JSON.stringify(row.weight_raw);
      throw new InvalidEdgeWeightError({
        edgeId: row.id,
        edgeKind: row.kind,
        property: weightProperty,
        reason: mapWeightReasonCode(classified.status),
        ...(formattedValue === undefined ? {} : { value: formattedValue }),
      });
    }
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

function batchDecodeNodes(
  sync: SemanticCsrSyncManager,
  indices: Iterable<number>,
): ReadonlyMap<number, PathNode> {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const index of indices) {
    if (!seen.has(index)) {
      seen.add(index);
      unique.push(index);
    }
  }
  const map = new Map<number, PathNode>();
  if (unique.length === 0) return map;
  const decoded = sync.decodeNodes(unique);
  for (const [position, index] of unique.entries()) {
    const entry = decoded[position];
    map.set(index, { id: entry?.id ?? "", kind: entry?.kind ?? "" });
  }
  return map;
}

function batchDecodeEdges(
  sync: SemanticCsrSyncManager,
  slots: Iterable<number>,
): ReadonlyMap<number, DecodedEntityRef> {
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const slot of slots) {
    if (!seen.has(slot)) {
      seen.add(slot);
      unique.push(slot);
    }
  }
  const map = new Map<number, DecodedEntityRef>();
  if (unique.length === 0) return map;
  const decoded = sync.decodeEdges(unique);
  for (const [position, slot] of unique.entries()) {
    const entry = decoded[position];
    map.set(slot, { id: entry?.id ?? "", kind: entry?.kind ?? "" });
  }
  return map;
}

function assertWithinBitmaskCapacity(
  sync: SemanticCsrSyncManager,
  operation: string,
): void {
  if (!sync.exceedsBitmaskCapacity) return;
  throw new ConfigurationError(
    `Blood CSR ${operation} supports at most 64 node kinds and 64 edge kinds (graph has ${sync.nodeKindNames.length} node kinds and ${sync.edgeKindNames.length} edge kinds).`,
    {
      operation,
      nodeKindCount: sync.nodeKindNames.length,
      edgeKindCount: sync.edgeKindNames.length,
      maxBitmaskKinds: 64,
    },
  );
}

function resolveHydratedVectorColumn(
  sync: SemanticCsrSyncManager,
  requestedField: string | undefined,
  requestedMetric: VectorMetricName | undefined,
  operation: string,
): Readonly<{
  vecCol: NonNullable<SemanticCsrSyncManager["vectorColumn"]>;
  metricCode: number;
}> {
  const vecCol = sync.vectorColumn;
  if (vecCol === undefined) {
    throw new ConfigurationError(
      `${operation} requires a node embedding field declared via embedding() or configured via vectorField.`,
      requestedField === undefined ?
        { operation }
      : { operation, requestedField },
    );
  }
  if (requestedField !== undefined && requestedField !== vecCol.field) {
    throw new ConfigurationError(
      `${operation} requested vector field "${requestedField}", but Blood CSR is hydrated with vector column "${vecCol.field}".`,
      {
        operation,
        requestedField,
        hydratedField: vecCol.field,
      },
    );
  }
  if (
    requestedMetric === undefined &&
    vecCol.conflictingMetrics !== undefined
  ) {
    const conflicts = vecCol.conflictingMetrics.map(
      (entry) => `${entry.nodeKind}(${entry.metric})`,
    );
    throw new ConfigurationError(
      `${operation} cannot infer a default metric because embedding field "${vecCol.field}" declares conflicting metrics across node kinds (${conflicts.join(", ")}). Pass an explicit 'metric' option.`,
      {
        operation,
        field: vecCol.field,
        conflictingMetrics: vecCol.conflictingMetrics,
      },
    );
  }
  const metricCode =
    requestedMetric === undefined ?
      vecCol.defaultMetric
    : metricNameToCode(requestedMetric);
  return { vecCol, metricCode };
}

function toFloat32Query(
  query: readonly number[] | Float32Array,
  expectedDims: number,
  algorithm: string,
): Float32Array {
  if (query.length !== expectedDims) {
    throw new ConfigurationError(
      `${algorithm} query dimension mismatch: expected ${expectedDims}, got ${query.length}.`,
      { expectedDims, actualDims: query.length },
    );
  }
  const out = new Float32Array(expectedDims);
  for (let index = 0; index < expectedDims; index++) {
    const value = query[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ConfigurationError(
        `${algorithm} query contains non-finite value at index ${index}.`,
        { index, value },
      );
    }
    out[index] = value;
  }
  return out;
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

  async function runWithCircuitBreaker<T>(
    ctx: AlgorithmContext,
    sqlSupportsFallback: boolean,
    run: () => T | Promise<T>,
  ): Promise<AcceleratorOutcome<T>> {
    try {
      await sync.sync(ctx);
      return { handled: true, value: await run() };
    } catch (error) {
      if (!(error instanceof WasmTrappedError)) {
        throw error;
      }
      sync.discardLatchedInstance();
      if (sqlSupportsFallback) {
        return UNHANDLED;
      }
      await sync.hydrate(ctx);
      return { handled: true, value: await run() };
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

  const queryPushdown =
    options.enableQueryPushdown === false ?
      undefined
    : createBloodCsrQueryPushdown(sync);

  return {
    ...(queryPushdown === undefined ? {} : { queryPushdown }),
    async degree(ctx, node, options_) {
      assertSemanticOptionsSupported(ctx, options_, "degree");
      assertValidEndpointKind(ctx, node);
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
        const sources = resolveEndpointIndices(sync, node);
        if (sources.length === 0) return 0;
        return engine.degree(
          handle,
          sources,
          fwdMask,
          invMask,
          options_.resolveIdentity === true,
        );
      });
    },

    async reachable(ctx, from, options_) {
      assertSemanticOptionsSupported(ctx, options_, "reachable");
      assertValidEndpointKind(ctx, from);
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
        const sources = resolveEndpointIndices(sync, from);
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
        const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
        return raw.map((entry, index): ReachableNode => ({
          id: decoded[index]?.id ?? "",
          kind: decoded[index]?.kind ?? "",
          depth: entry.depth,
        }));
      });
    },

    async neighbors(ctx, node, options_) {
      assertSemanticOptionsSupported(ctx, options_, "neighbors");
      assertValidEndpointKind(ctx, node);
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
        const sources = resolveEndpointIndices(sync, node);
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
        const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
        return raw.map((entry, index): ReachableNode => ({
          id: decoded[index]?.id ?? "",
          kind: decoded[index]?.kind ?? "",
          depth: entry.depth,
        }));
      });
    },

    async canReach(ctx, from, to, options_) {
      assertSemanticOptionsSupported(ctx, options_, "canReach");
      assertValidEndpointKind(ctx, from);
      assertValidEndpointKind(ctx, to);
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
        const sources = resolveEndpointIndices(sync, from);
        const targets = resolveEndpointIndices(sync, to);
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
      assertValidEndpointKind(ctx, from);
      assertValidEndpointKind(ctx, to);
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
        const sources = resolveEndpointIndices(sync, from);
        const targets = resolveEndpointIndices(sync, to);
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
        const nodes = sync.decodeNodes(rawNodes);
        const result: ShortestPathResult = { nodes, depth: nodes.length - 1 };
        return result;
      });
    },

    async weightedShortestPath(ctx, from, to, options_) {
      assertSemanticOptionsSupported(ctx, options_, "weightedShortestPath");
      assertValidEndpointKind(ctx, from);
      assertValidEndpointKind(ctx, to);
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
      const allEdgeMask = sync.edgeKindMask(allEdgeKinds);
      return runWithCircuitBreaker(ctx, true, async () => {
        const { engine, handle } = requireEngineAndHandle();
        const edgeWeights = await resolveAuditedEdgeWeights(
          ctx,
          sync,
          allEdgeKinds,
          allEdgeMask,
          options_.weightProperty,
          options_.defaultWeight,
        );
        const sources = resolveEndpointIndices(sync, from);
        const targets = resolveEndpointIndices(sync, to);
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
        const nodes = sync.decodeNodes(raw.nodes);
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
      const allEdgeMask = sync.edgeKindMask(allEdgeKinds);
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, async () => {
        const { engine, handle } = requireEngineAndHandle();
        const useEdgeWeights = options_.weightProperty !== undefined;
        const edgeWeights =
          useEdgeWeights ?
            await resolveAuditedEdgeWeights(
              ctx,
              sync,
              allEdgeKinds,
              allEdgeMask,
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
          const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
          return raw.map((entry, index): PageRankScore => ({
            id: decoded[index]?.id ?? "",
            kind: decoded[index]?.kind ?? "",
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
      const allEdgeMask = sync.edgeKindMask(allEdgeKinds);
      const sqlSupports =
        ctx.backend.capabilities.graphAnalytics?.supported === true;

      return runWithCircuitBreaker(ctx, sqlSupports, async () => {
        const { engine, handle } = requireEngineAndHandle();
        const useEdgeWeights = options_.weightProperty !== undefined;
        const edgeWeights =
          useEdgeWeights ?
            await resolveAuditedEdgeWeights(
              ctx,
              sync,
              allEdgeKinds,
              allEdgeMask,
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
          const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
          return raw.map((entry, index): PageRankScore => ({
            id: decoded[index]?.id ?? "",
            kind: decoded[index]?.kind ?? "",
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
        const nodeMap = batchDecodeNodes(
          sync,
          raw.flatMap((entry) => [entry.node, entry.component]),
        );
        return raw.map((entry): WeaklyConnectedComponentMembership => {
          const node = nodeMap.get(entry.node);
          const comp = nodeMap.get(entry.component);
          return {
            id: node?.id ?? "",
            kind: node?.kind ?? "",
            componentId: comp?.id ?? "",
            componentKind: comp?.kind ?? "",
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
        if (sync.nodeCount() + sync.edgeCount() > maxWorkingSetSize) {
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
        const nodeMap = batchDecodeNodes(
          sync,
          raw.flatMap((entry) => [entry.node, entry.component]),
        );
        return raw.map((entry): StronglyConnectedComponentMembership => {
          const node = nodeMap.get(entry.node);
          const comp = nodeMap.get(entry.component);
          return {
            id: node?.id ?? "",
            kind: node?.kind ?? "",
            componentId: comp?.id ?? "",
            componentKind: comp?.kind ?? "",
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
        if (sync.nodeCount() + sync.edgeCount() > maxWorkingSetSize) {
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
          const nodeMap = batchDecodeNodes(
            sync,
            raw.cycles.flatMap((cycle) => cycle.nodes),
          );
          const edgeMap = batchDecodeEdges(
            sync,
            raw.cycles.flatMap((cycle) => cycle.edges),
          );
          const result: FindCyclesResult = {
            truncated: raw.truncated,
            cycles: raw.cycles.map((cycle) => ({
              nodes: cycle.nodes.map(
                (index) => nodeMap.get(index) ?? { id: "", kind: "" },
              ),
              edges: cycle.edges.map(
                (slot) => edgeMap.get(slot) ?? { id: "", kind: "" },
              ),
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
          const nodeMap = batchDecodeNodes(
            sync,
            raw.flatMap((entry) => [entry.node, entry.label]),
          );
          return raw.map((entry): LabelPropagationMembership => {
            const node = nodeMap.get(entry.node);
            const label = nodeMap.get(entry.label);
            return {
              id: node?.id ?? "",
              kind: node?.kind ?? "",
              labelId: label?.id ?? "",
              labelKind: label?.kind ?? "",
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

    async vectorSearch(options_) {
      assertWithinBitmaskCapacity(sync, "vectorSearch");
      const ctx = createAcceleratorContext(store);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      assertPositiveSafeInt(options_.k, "vectorSearch", "k");
      if (
        options_.minScore !== undefined &&
        !Number.isFinite(options_.minScore)
      ) {
        throw new ConfigurationError(
          `vectorSearch minScore must be finite, got ${String(options_.minScore)}.`,
          { minScore: options_.minScore },
        );
      }

      const prefilterMode = resolvePrefilterMode(
        options_.prefilter,
        "vectorSearch",
      );
      const oversample = options_.oversample ?? DEFAULT_BQ1_OVERSAMPLE;
      assertPositiveSafeInt(oversample, "vectorSearch", "oversample");

      const outcome = await runWithCircuitBreaker(ctx, false, () => {
        const { engine, handle } = requireEngineAndHandle();
        const { vecCol, metricCode } = resolveHydratedVectorColumn(
          sync,
          options_.field,
          options_.metric,
          "vectorSearch",
        );
        const queryF32 = toFloat32Query(
          options_.query,
          vecCol.dims,
          "vectorSearch",
        );
        const resolvedNodeKinds = resolveSemanticNodeKinds(
          ctx,
          options_.nodeKinds,
          options_.expandOntology,
        );
        const nodeMask = sync.nodeKindMask(resolvedNodeKinds);

        const raw = engine.vectorSearch(handle, {
          colIdx: 0,
          query: queryF32,
          metric: metricCode,
          nodeKindMask: nodeMask,
          resolveIdentity: options_.resolveIdentity === true,
          k: options_.k,
          minScore: options_.minScore,
          prefilterMode,
          oversample,
        });
        const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
        return raw.map((entry, index): VectorSearchResult => ({
          id: decoded[index]?.id ?? "",
          kind: decoded[index]?.kind ?? "",
          score: entry.score,
        }));
      });

      return outcome.handled ? outcome.value : [];
    },

    async localPersonalizedPageRank(options_) {
      assertWithinBitmaskCapacity(sync, "localPersonalizedPageRank");
      const ctx = createAcceleratorContext(store);
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      const normalizedSeeds = normalizePprSeeds(options_.seeds);
      const damping = options_.dampingFactor ?? DEFAULT_DAMPING_FACTOR;
      if (!Number.isFinite(damping) || damping < 0 || damping >= 1) {
        throw new ConfigurationError(
          `localPersonalizedPageRank dampingFactor must be finite and in [0, 1), got ${String(damping)}.`,
          { dampingFactor: damping },
        );
      }
      const approxEpsilon = options_.approxEpsilon ?? DEFAULT_LOCAL_PPR_EPSILON;
      if (!Number.isFinite(approxEpsilon) || approxEpsilon <= 0) {
        throw new ConfigurationError(
          `localPersonalizedPageRank approxEpsilon must be finite and > 0, got ${String(approxEpsilon)}.`,
          { approxEpsilon },
        );
      }
      const maxPushes = options_.maxPushes ?? DEFAULT_LOCAL_PPR_MAX_PUSHES;
      assertPositiveSafeInt(
        maxPushes,
        "localPersonalizedPageRank",
        "maxPushes",
      );
      assertPositiveSafeInt(options_.topK, "localPersonalizedPageRank", "topK");
      if (options_.weightProperty !== undefined) {
        assertWeightPropertyName(
          "localPersonalizedPageRank",
          options_.weightProperty,
          options_.defaultWeight,
        );
      } else if (options_.defaultWeight !== undefined) {
        throw new ConfigurationError(
          "localPersonalizedPageRank defaultWeight requires weightProperty.",
          { defaultWeight: options_.defaultWeight },
        );
      }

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
      const allEdgeMask = sync.edgeKindMask(allEdgeKinds);

      const outcome = await runWithCircuitBreaker(ctx, false, async () => {
        const { engine, handle } = requireEngineAndHandle();
        const useEdgeWeights = options_.weightProperty !== undefined;
        const edgeWeights =
          useEdgeWeights ?
            await resolveAuditedEdgeWeights(
              ctx,
              sync,
              allEdgeKinds,
              allEdgeMask,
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
              "localPersonalizedPageRank seeds must identify visible nodes inside the selected induced subgraph.",
              { missingSeeds: [{ id: seed.id, kind: seed.kind }] },
            );
          }
          seedNodeIndices[index] = nodeIndex;
          seedWeights[index] = seed.weight;
        }
        const raw = engine.localPageRank(handle, {
          nodeKindMask: nodeMask,
          fwdMask,
          invMask,
          isBoth: direction === "both",
          resolveIdentity: options_.resolveIdentity === true,
          damping,
          approxEpsilon,
          maxPushes,
          topK: options_.topK ?? 0,
          seedNodes: seedNodeIndices,
          seedWeights,
          edgeWeights,
          useEdgeWeights,
        });
        const decoded = sync.decodeNodes(raw.map((entry) => entry.node));
        return raw.map((entry, index): PageRankScore => ({
          id: decoded[index]?.id ?? "",
          kind: decoded[index]?.kind ?? "",
          score: entry.score,
        }));
      });
      return outcome.handled ? outcome.value : [];
    },

    async hybridGraphRag(options_) {
      assertWithinBitmaskCapacity(sync, "hybridGraphRag");
      const ctx = createAcceleratorContext(store);
      assertValidEdgeKinds(ctx, options_.edges);
      assertValidNodeKinds(ctx, options_.nodeKinds);
      assertValidNodeKinds(ctx, options_.seedNodeKinds);

      const hasQuery = options_.query !== undefined;
      const hasSeeds =
        options_.seeds !== undefined && options_.seeds.length > 0;
      if (!hasQuery && !hasSeeds) {
        throw new ConfigurationError(
          "hybridGraphRag requires at least one of 'query' or non-empty 'seeds'.",
        );
      }

      const vectorSeedK = options_.vectorSeedK ?? DEFAULT_RAG_VECTOR_SEED_K;
      const topK = options_.topK ?? DEFAULT_RAG_TOP_K;
      const maxIters = options_.maxIterations ?? DEFAULT_MAX_ITERATIONS;
      const maxBridgeHops =
        options_.maxBridgeHops ?? DEFAULT_RAG_MAX_BRIDGE_HOPS;
      assertPositiveSafeInt(vectorSeedK, "hybridGraphRag", "vectorSeedK");
      assertPositiveSafeInt(topK, "hybridGraphRag", "topK");
      assertPositiveSafeInt(maxIters, "hybridGraphRag", "maxIterations");
      if (!Number.isSafeInteger(maxBridgeHops) || maxBridgeHops < 0) {
        throw new ConfigurationError(
          `hybridGraphRag maxBridgeHops must be a non-negative integer, got ${String(maxBridgeHops)}.`,
          { maxBridgeHops },
        );
      }

      const damping = options_.dampingFactor ?? DEFAULT_DAMPING_FACTOR;
      if (!Number.isFinite(damping) || damping < 0 || damping >= 1) {
        throw new ConfigurationError(
          `hybridGraphRag dampingFactor must be finite and in [0, 1), got ${String(damping)}.`,
          { dampingFactor: damping },
        );
      }
      const tolerance = options_.tolerance ?? DEFAULT_TOLERANCE;
      if (!Number.isFinite(tolerance) || tolerance <= 0) {
        throw new ConfigurationError(
          `hybridGraphRag tolerance must be finite and greater than 0, got ${String(tolerance)}.`,
          { tolerance },
        );
      }
      const approxEpsilon = options_.approxEpsilon ?? DEFAULT_LOCAL_PPR_EPSILON;
      if (!Number.isFinite(approxEpsilon) || approxEpsilon < 0) {
        throw new ConfigurationError(
          `hybridGraphRag approxEpsilon must be finite and >= 0, got ${String(approxEpsilon)}.`,
          { approxEpsilon },
        );
      }
      const rrfK = options_.rrfK ?? DEFAULT_RAG_RRF_K;
      const vectorWeight = options_.vectorWeight ?? 1;
      const seedWeight = options_.seedWeight ?? 1;
      if (
        !Number.isFinite(rrfK) ||
        rrfK <= 0 ||
        !Number.isFinite(vectorWeight) ||
        vectorWeight < 0 ||
        !Number.isFinite(seedWeight) ||
        seedWeight < 0
      ) {
        throw new ConfigurationError(
          "hybridGraphRag fusion weights and rrfK must be finite non-negative numbers (rrfK > 0).",
          { rrfK, vectorWeight, seedWeight },
        );
      }
      const normalizedSeeds =
        options_.seeds !== undefined && options_.seeds.length > 0 ?
          normalizePprSeeds(options_.seeds)
        : [];

      const direction = options_.direction ?? "both";
      const resolvedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.nodeKinds,
        options_.expandOntology,
      );
      const resolvedSeedNodeKinds = resolveSemanticNodeKinds(
        ctx,
        options_.seedNodeKinds ?? options_.nodeKinds,
        options_.expandOntology,
      );
      const nodeMask = sync.nodeKindMask(resolvedNodeKinds);
      const seedNodeMask = sync.nodeKindMask(resolvedSeedNodeKinds);
      const { fwdMask, invMask } = resolveMasks(
        ctx,
        sync,
        options_.edges,
        direction,
        options_.expandOntology,
        mutationHook,
      );
      const prefilterMode = resolvePrefilterMode(
        options_.prefilter,
        "hybridGraphRag",
      );
      const oversample = options_.oversample ?? DEFAULT_BQ1_OVERSAMPLE;
      assertPositiveSafeInt(oversample, "hybridGraphRag", "oversample");

      const fusionCode =
        (options_.fusion ?? "rrf") === "weighted_sum" ?
          FUSION_WEIGHTED_SUM
        : FUSION_RRF;

      const outcome = await runWithCircuitBreaker(ctx, false, async () => {
        const { engine, handle } = requireEngineAndHandle();
        let queryF32: Float32Array = new Float32Array(0);
        let vectorColIndex = INVALID_U32;
        let metricCode = 0;

        if (
          options_.query !== undefined ||
          options_.vectorField !== undefined
        ) {
          const { vecCol, metricCode: resolvedMetricCode } =
            resolveHydratedVectorColumn(
              sync,
              options_.vectorField,
              options_.metric,
              "hybridGraphRag",
            );
          if (options_.query !== undefined) {
            queryF32 = toFloat32Query(
              options_.query,
              vecCol.dims,
              "hybridGraphRag",
            );
            vectorColIndex = 0;
            metricCode = resolvedMetricCode;
          }
        }

        const explicitSeeds = new Uint32Array(normalizedSeeds.length);
        const explicitSeedWeights = new Float64Array(normalizedSeeds.length);
        let validSeedCount = 0;
        for (const seed of normalizedSeeds) {
          const index = sync.lookupNodeIndex(seed.kind, seed.id);
          if (index !== undefined) {
            explicitSeeds[validSeedCount] = index;
            explicitSeedWeights[validSeedCount] = seed.weight;
            validSeedCount += 1;
          }
        }

        let raw;
        try {
          raw = engine.hybridGraphRag(handle, {
            vectorColIdx: vectorColIndex,
            metric: metricCode,
            vectorSeedK,
            minScore: options_.minScore,
            seedNodeKindMask: seedNodeMask,
            fusionMode: fusionCode,
            rrfK,
            vectorWeight,
            seedWeight,
            nodeKindMask: nodeMask,
            fwdMask,
            invMask,
            isBoth: direction === "both",
            resolveIdentity: options_.resolveIdentity === true,
            damping,
            tolerance,
            approxEpsilon,
            maxIters,
            topK,
            maxBridgeHops,
            prefilterMode,
            oversample,
            query: queryF32,
            explicitSeeds: explicitSeeds.subarray(0, validSeedCount),
            explicitSeedWeights: explicitSeedWeights.subarray(
              0,
              validSeedCount,
            ),
          });
        } catch (error) {
          if (
            error instanceof BloodCsrStatusError &&
            error.status === STATUS_NO_CONVERGENCE
          ) {
            throw new GraphAlgorithmConvergenceError(
              "hybridGraphRag",
              maxIters,
            );
          }
          throw error;
        }

        const allNodeIndices: number[] = [
          ...raw.results.map((entry) => entry.node),
          ...raw.subgraphNodes,
          ...raw.subgraphEdges.flatMap((edge) => [edge.fromNode, edge.toNode]),
          ...raw.paths.flatMap((path) => [
            path.seed,
            path.target,
            ...path.nodes,
          ]),
        ];
        const nodeMap = batchDecodeNodes(sync, allNodeIndices);
        const edgeMap = batchDecodeEdges(
          sync,
          raw.subgraphEdges.map((edge) => edge.edgeSlot),
        );

        const decodedSubgraphNodes = raw.subgraphNodes.map(
          (index) => nodeMap.get(index) ?? { id: "", kind: "" },
        );
        const decodedSubgraphEdges = raw.subgraphEdges.map((edge) => {
          const edgeRef = edgeMap.get(edge.edgeSlot) ?? { id: "", kind: "" };
          const fromRef = nodeMap.get(edge.fromNode) ?? { id: "", kind: "" };
          const toRef = nodeMap.get(edge.toNode) ?? { id: "", kind: "" };
          return {
            id: edgeRef.id,
            kind: edgeRef.kind,
            fromId: fromRef.id,
            fromKind: fromRef.kind,
            toId: toRef.id,
            toKind: toRef.kind,
          };
        });

        const shouldHydrate = options_.hydrate ?? true;
        let hydratedNodeMap: Map<string, Node> | undefined;
        let hydratedEdgeMap: Map<string, Edge> | undefined;
        let hydratedNodes: readonly Node[] | undefined;
        let hydratedEdges: readonly Edge[] | undefined;

        if (
          shouldHydrate &&
          (decodedSubgraphNodes.length > 0 || decodedSubgraphEdges.length > 0)
        ) {
          const hydrated = await readAcceleratorEntitiesForHydration(
            ctx,
            decodedSubgraphNodes,
            decodedSubgraphEdges,
          );
          hydratedNodes = hydrated.nodes;
          hydratedEdges = hydrated.edges;
          hydratedNodeMap = new Map(
            hydrated.nodes.map((node) => [entityKey(node.kind, node.id), node]),
          );
          hydratedEdgeMap = new Map(
            hydrated.edges.map((edge) => [entityKey(edge.kind, edge.id), edge]),
          );
        }

        const results: HybridGraphRagNodeResult[] = raw.results.map((entry) => {
          const ref = nodeMap.get(entry.node) ?? { id: "", kind: "" };
          const hydratedNode = hydratedNodeMap?.get(
            entityKey(ref.kind, ref.id),
          );
          return {
            id: ref.id,
            kind: ref.kind,
            score: entry.score,
            ...(entry.hasVectorScore ? { vectorScore: entry.vectorScore } : {}),
            seedWeight: entry.seedWeight,
            ...(hydratedNode === undefined ? {} : { node: hydratedNode }),
          };
        });

        const subgraphEdges: HybridGraphRagSubgraphEdgeRef[] =
          decodedSubgraphEdges.map((edge) => {
            const hydratedEdge = hydratedEdgeMap?.get(
              entityKey(edge.kind, edge.id),
            );
            return hydratedEdge === undefined ? edge : (
                { ...edge, edge: hydratedEdge }
              );
          });

        const paths: HybridGraphRagWitnessPath[] = raw.paths.map((path) => ({
          seed: nodeMap.get(path.seed) ?? { id: "", kind: "" },
          target: nodeMap.get(path.target) ?? { id: "", kind: "" },
          nodes: path.nodes.map(
            (index) => nodeMap.get(index) ?? { id: "", kind: "" },
          ),
        }));

        const result: HybridGraphRagResult = {
          results,
          subgraph: {
            nodes: decodedSubgraphNodes,
            edges: subgraphEdges,
            ...(hydratedNodes === undefined ? {} : { hydratedNodes }),
            ...(hydratedEdges === undefined ? {} : { hydratedEdges }),
          },
          paths,
        };
        return result;
      });

      return outcome.handled ?
          outcome.value
        : { results: [], subgraph: { nodes: [], edges: [] }, paths: [] };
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

    markDirty() {
      sync.markDirty();
    },

    async sync() {
      const ctx = createAcceleratorContext(store);
      await sync.sync(ctx);
    },

    isHydrated() {
      return sync.isHydrated;
    },

    async triangleCount(options_ = {}) {
      assertWithinBitmaskCapacity(sync, "triangleCount");
      const ctx = createAcceleratorContext(store);
      const outcome = await runWithCircuitBreaker(ctx, false, () => {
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
        return engine.triangleCount(
          handle,
          nodeMask,
          edgeMask,
          options_.resolveIdentity === true,
        );
      });
      return outcome.handled ? outcome.value : 0;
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
