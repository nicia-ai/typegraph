// Portable WebAssembly bridge + latch circuit breaker for Semantic CSR v2.

export const STATUS_OK = 0;
export const STATUS_INVALID_HANDLE = 1;
export const STATUS_INVALID_ARG = 2;
export const STATUS_BUFFER_TOO_SMALL = 3;
export const STATUS_NO_CONVERGENCE = 4;
export const STATUS_OSCILLATING = 5;
export const STATUS_SEARCH_LIMIT = 6;
export const STATUS_INVALID_SNAPSHOT = 7;
export const STATUS_NOT_FOUND = 8;
export const STATUS_INVALID_EDGE_WEIGHT = 9;
export const STATUS_FALLBACK = 10;

export const WEIGHT_OK = 0;
export const WEIGHT_MISSING = 1;
export const WEIGHT_NON_NUMERIC = 2;
export const WEIGHT_NEGATIVE = 3;
export const WEIGHT_OUT_OF_RANGE = 4;

export const METRIC_COSINE = 0;
export const METRIC_L2 = 1;
export const METRIC_INNER_PRODUCT = 2;

export const PREFILTER_AUTO = 0;
export const PREFILTER_BINARY = 1;
export const PREFILTER_NONE = 2;

export const FUSION_RRF = 0;
export const FUSION_WEIGHTED_SUM = 1;

export const INVALID_U32 = 0xff_ff_ff_ff;

const DEFAULT_SCRATCH_BYTES = 64 * 1024;
const ALIGN_16 = 16;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export class WasmTrappedError extends Error {
  readonly operation: string;
  constructor(operation: string, cause: unknown) {
    super(`CSR WASM trapped during ${operation}`, { cause });
    this.name = "WasmTrappedError";
    this.operation = operation;
  }
}

export class CsrStatusError extends Error {
  readonly status: number;
  readonly operation: string;
  constructor(operation: string, status: number) {
    super(`CSR ${operation} failed with status code ${status}`);
    this.name = "CsrStatusError";
    this.operation = operation;
    this.status = status;
  }
}

type CsrWasmExports = Readonly<{
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  csr_create: (payloadPtr: number, payloadLength: number) => bigint;
  csr_drop: (handle: bigint) => number;
  csr_node_count: (handle: bigint) => number;
  csr_edge_count: (handle: bigint) => number;
  csr_revision: (handle: bigint) => bigint;
  csr_graph_info: (
    handle: bigint,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_lookup_node: (
    handle: bigint,
    kind: number,
    idPtr: number,
    idLength: number,
    outIndexPtr: number,
  ) => number;
  csr_lookup_edge: (
    handle: bigint,
    kind: number,
    idPtr: number,
    idLength: number,
    outSlotPtr: number,
  ) => number;
  csr_lookup_nodes_by_id: (
    handle: bigint,
    idPtr: number,
    idLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_decode_nodes: (
    handle: bigint,
    indicesPtr: number,
    indicesLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_decode_edges: (
    handle: bigint,
    slotsPtr: number,
    slotsLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_apply_delta: (
    handle: bigint,
    deltaPtr: number,
    deltaLength: number,
  ) => number;
  csr_compact: (handle: bigint) => number;
  csr_export_snapshot: (
    handle: bigint,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_import_snapshot: (dataPtr: number, dataLength: number) => bigint;
  csr_degree: (
    handle: bigint,
    sourcesPtr: number,
    sourcesLength: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    outDegreePtr: number,
  ) => number;
  csr_bfs_reachable: (
    handle: bigint,
    sourcesPtr: number,
    sourcesLength: number,
    maxHops: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    excludeSource: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_shortest_path: (
    handle: bigint,
    sourcesPtr: number,
    sourcesLength: number,
    targetsPtr: number,
    targetsLength: number,
    maxHops: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_audit_weight_column: (
    handle: bigint,
    colIndex: number,
    edgeKindMask: bigint,
    hasDefault: number,
    defaultWeight: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_dijkstra_shortest_path: (
    handle: bigint,
    sourcesPtr: number,
    sourcesLength: number,
    targetsPtr: number,
    targetsLength: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    weightsPtr: number,
    weightsLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_pagerank: (
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    isBoth: number,
    resolveIdentity: number,
    damping: number,
    tolerance: number,
    maxIters: number,
    topK: number,
    seedNodesPtr: number,
    seedNodesLength: number,
    seedWeightsPtr: number,
    seedWeightsLength: number,
    edgeWeightsPtr: number,
    edgeWeightsLength: number,
    useEdgeWeights: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_local_ppr: (
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    isBoth: number,
    resolveIdentity: number,
    damping: number,
    approxEpsilon: number,
    maxPushes: number,
    topK: number,
    seedNodesPtr: number,
    seedNodesLength: number,
    seedWeightsPtr: number,
    seedWeightsLength: number,
    edgeWeightsPtr: number,
    edgeWeightsLength: number,
    useEdgeWeights: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_weakly_connected_components: (
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: number,
    minSize: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_tarjan_scc: (
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    cyclesOnly: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_find_cycles: (
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: number,
    maxCycles: number,
    maxLength: number,
    maxSteps: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_label_propagation: (
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: number,
    maxIters: number,
    throwOnMax: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_intersect_sorted_u32: (
    aPtr: number,
    aLength: number,
    bPtr: number,
    bLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_triangle_count: (
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: number,
    outCountPtr: number,
  ) => number;
  csr_vector_search: (
    handle: bigint,
    colIndex: number,
    queryPtr: number,
    queryLength: number,
    metric: number,
    nodeKindMask: bigint,
    resolveIdentity: number,
    k: number,
    hasMinScore: number,
    minScore: number,
    prefilterMode: number,
    oversample: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_hybrid_graph_rag: (
    handle: bigint,
    configPtr: number,
    configLength: number,
    queryPtr: number,
    queryLength: number,
    seedsPtr: number,
    seedsLength: number,
    seedWeightsPtr: number,
    seedWeightsLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_batch_traverse: (
    handle: bigint,
    specPtr: number,
    specLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_set_temporal_window: (
    handle: bigint,
    hasAsOf: number,
    asOfUs: bigint,
  ) => number;
  csr_temporal_diff_summary: (
    handle: bigint,
    t1Us: bigint,
    t2Us: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    sampleLimit: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
  csr_wcoj_match: (
    handle: bigint,
    specPtr: number,
    specLength: number,
    outPtr: number,
    outCap: number,
    outLengthPtr: number,
  ) => number;
}>;

export type BatchTraverseQuerySpec = Readonly<{
  minDepth: number;
  maxDepth: number;
  cyclePolicy: "prevent" | "allow";
  resolveIdentity: boolean;
  targetKindMask: bigint;
  fwdMask: bigint;
  invMask: bigint;
  seeds: readonly number[];
  targetFilterNodes?: readonly number[] | undefined;
}>;

export type RawBatchTraverseTuple = Readonly<{
  queryIdx: number;
  source: number;
  target: number;
  depth: number;
}>;

export type RawBatchTraverseResult =
  | Readonly<{ fallback: true }>
  | Readonly<{ fallback: false; tuples: readonly RawBatchTraverseTuple[] }>;

export type RawTemporalDiffSummary = Readonly<{
  addedNodesCount: number;
  removedNodesCount: number;
  addedEdgesCount: number;
  removedEdgesCount: number;
  addedNodeSamples: readonly number[];
  removedNodeSamples: readonly number[];
  addedEdgeSamples: readonly number[];
  removedEdgeSamples: readonly number[];
}>;

export type WcojVariableSpec = Readonly<{
  nodeKindMask: bigint;
  distinctFromMask?: number | undefined;
  pinnedIds?: readonly number[] | undefined;
}>;

export type WcojEdgeConstraint = Readonly<{
  srcVar: number;
  dstVar: number;
  fwdMask: bigint;
  invMask: bigint;
}>;

export type WcojMatchSpec = Readonly<{
  vars: readonly WcojVariableSpec[];
  edges: readonly WcojEdgeConstraint[];
  asOfUs?: bigint | undefined;
  resolveIdentity?: boolean | undefined;
  maxTuples?: number | undefined;
}>;

export type RawWcojMatchResult =
  | Readonly<{ fallback: true }>
  | Readonly<{
      fallback: false;
      varCount: number;
      tupleCount: number;
      flatNodes: Uint32Array;
    }>;
export type WasmSource = Readonly<{
  /** Pre-compiled WebAssembly.Module (required in Cloudflare workerd). */
  wasmModule?: WebAssembly.Module | undefined;
  /** Raw WASM bytes (works in Node.js, browsers, and tests). */
  wasmBytes?: Uint8Array | ArrayBuffer | undefined;
}>;

export type DecodedEntityRef = Readonly<{ id: string; kind: string }>;

type RawVectorColumnInfo = Readonly<{
  field: string;
  dims: number;
  stride: number;
  defaultMetric: number;
}>;

export type RawGraphInfo = Readonly<{
  revision: bigint;
  nodeCount: number;
  totalEdgeSlots: number;
  strArenaBytes: number;
  vectorBytes: number;
  graphId: string;
  nodeKindNames: readonly string[];
  edgeKindNames: readonly string[];
  weightColumnNames: readonly string[];
  vectorColumns: readonly RawVectorColumnInfo[];
  hasTemporal: boolean;
  hasCrossKindDupIds: boolean;
}>;

export type RawReachableEntry = Readonly<{ node: number; depth: number }>;
export type RawWeightedPath = Readonly<{
  totalWeight: number;
  nodes: readonly number[];
}>;
export type RawPageRankEntry = Readonly<{ node: number; score: number }>;
export type RawWccEntry = Readonly<{
  node: number;
  component: number;
  size: number;
}>;
export type RawSccEntry = Readonly<{
  node: number;
  component: number;
  size: number;
  hasCycle: boolean;
}>;
type RawCycleRecord = Readonly<{
  nodes: readonly number[];
  edges: readonly number[];
}>;
export type RawFindCyclesResult = Readonly<{
  truncated: boolean;
  cycles: readonly RawCycleRecord[];
}>;
export type RawLabelEntry = Readonly<{ node: number; label: number }>;

export type RawAuditWeightResult =
  | Readonly<{ ok: true; weights: Float64Array }>
  | Readonly<{ ok: false; edgeSlot: number; reason: number }>;

export type RawVectorSearchEntry = Readonly<{ node: number; score: number }>;

type RawRagResultEntry = Readonly<{
  node: number;
  score: number;
  hasVectorScore: boolean;
  vectorScore: number;
  seedWeight: number;
}>;

type RawRagSubgraphEdge = Readonly<{
  edgeSlot: number;
  fromNode: number;
  toNode: number;
}>;

type RawRagWitnessPath = Readonly<{
  seed: number;
  target: number;
  nodes: readonly number[];
}>;

export type RawHybridGraphRagResult = Readonly<{
  results: readonly RawRagResultEntry[];
  subgraphNodes: readonly number[];
  subgraphEdges: readonly RawRagSubgraphEdge[];
  paths: readonly RawRagWitnessPath[];
}>;

let cachedDefaultModule: Promise<WebAssembly.Module> | undefined;

async function resolveWasmModule(
  source: WasmSource,
): Promise<WebAssembly.Module> {
  if (source.wasmModule !== undefined) {
    return source.wasmModule;
  }
  if (source.wasmBytes !== undefined) {
    const buffer =
      source.wasmBytes instanceof Uint8Array ?
        source.wasmBytes
      : new Uint8Array(source.wasmBytes);
    return WebAssembly.compile(buffer as BufferSource);
  }
  cachedDefaultModule ??= (async () => {
    const fsModule = await import("node:fs/promises");
    const wasmUrl = new URL("../wasm/semantic_csr.wasm", import.meta.url);
    const bytes = await fsModule.readFile(wasmUrl);
    return WebAssembly.compile(bytes);
  })();
  return cachedDefaultModule;
}

export class CsrWasmEngine {
  readonly #exports: CsrWasmExports;
  #latched = false;
  #forceTrapNext = false;
  #scratchPtr = 0;
  #scratchCap = 0;
  readonly #outLenPtr: number;

  private constructor(exports: CsrWasmExports) {
    this.#exports = exports;
    exports.__wasm_call_ctors?.();
    this.#outLenPtr = this.#alloc(8, 8);
    this.#ensureScratch(DEFAULT_SCRATCH_BYTES);
  }

  static async instantiate(source: WasmSource = {}): Promise<CsrWasmEngine> {
    const module = await resolveWasmModule(source);
    const instance = await WebAssembly.instantiate(module, {});
    return new CsrWasmEngine(instance.exports as unknown as CsrWasmExports);
  }

  get isLatched(): boolean {
    return this.#latched;
  }

  get memoryByteLength(): number {
    return this.#exports.memory.buffer.byteLength;
  }

  /** Test-only hook to simulate a WASM trap and verify circuit-breaker recovery. */
  forceTrapOnNextCall(): void {
    this.#forceTrapNext = true;
  }

  #alloc(bytes: number, align = ALIGN_16): number {
    if (bytes === 0) return 0;
    const ptr = this.#exports.blood_alloc(bytes, align) >>> 0;
    if (ptr === 0) {
      throw new Error(`WASM allocator(${bytes}) returned NULL`);
    }
    return ptr;
  }

  #free(ptr: number, bytes: number): void {
    if (ptr === 0 || bytes === 0) return;
    this.#exports.blood_free(ptr, bytes);
  }

  #ensureScratch(minBytes: number): void {
    if (minBytes <= this.#scratchCap && this.#scratchPtr !== 0) return;
    const nextCap = Math.max(
      minBytes,
      this.#scratchCap * 2,
      DEFAULT_SCRATCH_BYTES,
    );
    if (this.#scratchPtr !== 0) {
      this.#free(this.#scratchPtr, this.#scratchCap);
      this.#scratchPtr = 0;
      this.#scratchCap = 0;
    }
    this.#scratchPtr = this.#alloc(nextCap, ALIGN_16);
    this.#scratchCap = nextCap;
  }

  #runGuarded<T>(operation: string, fn: () => T): T {
    if (this.#latched) {
      throw new WasmTrappedError(
        operation,
        new Error("WASM instance is already latched after a previous trap"),
      );
    }
    if (this.#forceTrapNext) {
      this.#forceTrapNext = false;
      this.#latched = true;
      throw new WasmTrappedError(
        operation,
        new WebAssembly.RuntimeError("Simulated WASM trap for circuit breaker"),
      );
    }
    try {
      return fn();
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        this.#latched = true;
        throw new WasmTrappedError(operation, error);
      }
      throw error;
    }
  }

  #copyU8In(bytes: Uint8Array): Readonly<{ ptr: number; len: number }> {
    if (bytes.byteLength === 0) return { ptr: 0, len: 0 };
    const ptr = this.#alloc(bytes.byteLength, ALIGN_16);
    new Uint8Array(this.#exports.memory.buffer, ptr, bytes.byteLength).set(
      bytes,
    );
    return { ptr, len: bytes.byteLength };
  }

  #copyU32In(
    values: Uint32Array,
  ): Readonly<{ ptr: number; len: number; bytes: number }> {
    if (values.length === 0) return { ptr: 0, len: 0, bytes: 0 };
    const bytes = values.length * 4;
    const ptr = this.#alloc(bytes, ALIGN_16);
    new Uint32Array(this.#exports.memory.buffer, ptr, values.length).set(
      values,
    );
    return { ptr, len: values.length, bytes };
  }

  #copyF32In(
    values: Float32Array,
  ): Readonly<{ ptr: number; len: number; bytes: number }> {
    if (values.length === 0) return { ptr: 0, len: 0, bytes: 0 };
    const bytes = values.length * 4;
    const ptr = this.#alloc(bytes, ALIGN_16);
    new Float32Array(this.#exports.memory.buffer, ptr, values.length).set(
      values,
    );
    return { ptr, len: values.length, bytes };
  }

  #copyF64In(
    values: Float64Array,
  ): Readonly<{ ptr: number; len: number; bytes: number }> {
    if (values.length === 0) return { ptr: 0, len: 0, bytes: 0 };
    const bytes = values.length * 8;
    const ptr = this.#alloc(bytes, ALIGN_16);
    new Float64Array(this.#exports.memory.buffer, ptr, values.length).set(
      values,
    );
    return { ptr, len: values.length, bytes };
  }

  #callIntoScratchWithStatus(
    operation: string,
    allowedExtraStatus: number | undefined,
    invoke: (outPtr: number, outCap: number, outLengthPtr: number) => number,
  ): Readonly<{ status: number; bytes: Uint8Array }> {
    return this.#runGuarded(operation, () => {
      let status = invoke(this.#scratchPtr, this.#scratchCap, this.#outLenPtr);
      if (status === STATUS_BUFFER_TOO_SMALL) {
        const required = new DataView(this.#exports.memory.buffer).getUint32(
          this.#outLenPtr,
          true,
        );
        this.#ensureScratch(required);
        status = invoke(this.#scratchPtr, this.#scratchCap, this.#outLenPtr);
      }
      if (status !== STATUS_OK && status !== allowedExtraStatus) {
        throw new CsrStatusError(operation, status);
      }
      const written = new DataView(this.#exports.memory.buffer).getUint32(
        this.#outLenPtr,
        true,
      );
      return {
        status,
        bytes: new Uint8Array(
          this.#exports.memory.buffer,
          this.#scratchPtr,
          written,
        ).slice(),
      };
    });
  }

  #callIntoScratch(
    operation: string,
    invoke: (outPtr: number, outCap: number, outLengthPtr: number) => number,
  ): Uint8Array {
    return this.#callIntoScratchWithStatus(operation, undefined, invoke).bytes;
  }

  create(payload: Uint8Array): bigint {
    return this.#runGuarded("csr_create", () => {
      const buf = this.#copyU8In(payload);
      try {
        const handle = this.#exports.csr_create(buf.ptr, buf.len);
        if (handle === 0n) {
          throw new CsrStatusError("csr_create", STATUS_INVALID_ARG);
        }
        return handle;
      } finally {
        this.#free(buf.ptr, buf.len);
      }
    });
  }

  drop(handle: bigint): void {
    if (this.#latched || handle === 0n) return;
    this.#runGuarded("csr_drop", () => {
      this.#exports.csr_drop(handle);
    });
  }

  nodeCount(handle: bigint): number {
    return this.#runGuarded(
      "csr_node_count",
      () => this.#exports.csr_node_count(handle) >>> 0,
    );
  }

  edgeCount(handle: bigint): number {
    return this.#runGuarded(
      "csr_edge_count",
      () => this.#exports.csr_edge_count(handle) >>> 0,
    );
  }

  revision(handle: bigint): bigint {
    return this.#runGuarded("csr_revision", () =>
      this.#exports.csr_revision(handle),
    );
  }

  graphInfo(handle: bigint): RawGraphInfo {
    const out = this.#callIntoScratch("csr_graph_info", (ptr, cap, lengthPtr) =>
      this.#exports.csr_graph_info(handle, ptr, cap, lengthPtr),
    );
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    let offset = 0;
    const revision = view.getBigUint64(offset, true);
    offset += 8;
    const nodeCount = view.getUint32(offset, true);
    offset += 4;
    const totalEdgeSlots = view.getUint32(offset, true);
    offset += 4;
    const stringArenaBytes = view.getUint32(offset, true);
    offset += 4;
    const vectorBytes = view.getUint32(offset, true);
    offset += 4;

    const graphIdLength = view.getUint32(offset, true);
    offset += 4;
    const graphId = utf8Decoder.decode(
      out.subarray(offset, offset + graphIdLength),
    );
    offset += graphIdLength;

    const readStringList = (): string[] => {
      const count = view.getUint32(offset, true);
      offset += 4;
      const items: string[] = [];
      for (let index = 0; index < count; index++) {
        const length = view.getUint16(offset, true);
        offset += 2;
        items.push(utf8Decoder.decode(out.subarray(offset, offset + length)));
        offset += length;
      }
      return items;
    };

    const nodeKindNames = readStringList();
    const edgeKindNames = readStringList();
    const weightColumnNames = readStringList();

    const vcCount = view.getUint32(offset, true);
    offset += 4;
    const vectorColumns: RawVectorColumnInfo[] = [];
    for (let index = 0; index < vcCount; index++) {
      const dims = view.getUint32(offset, true);
      const stride = view.getUint32(offset + 4, true);
      const defaultMetric = view.getUint32(offset + 8, true);
      const fieldLength = view.getUint16(offset + 12, true);
      offset += 14;
      const field = utf8Decoder.decode(
        out.subarray(offset, offset + fieldLength),
      );
      offset += fieldLength;
      vectorColumns.push({ field, dims, stride, defaultMetric });
    }

    const hasTemporal =
      offset < out.byteLength ? view.getUint8(offset) !== 0 : false;
    offset += 1;
    const hasCrossKindDupIds =
      offset < out.byteLength ? view.getUint8(offset) !== 0 : false;

    return {
      revision,
      nodeCount,
      totalEdgeSlots,
      strArenaBytes: stringArenaBytes,
      vectorBytes,
      graphId,
      nodeKindNames,
      edgeKindNames,
      weightColumnNames,
      vectorColumns,
      hasTemporal,
      hasCrossKindDupIds,
    };
  }

  lookupNode(handle: bigint, kindBit: number, id: string): number | undefined {
    const idBytes = utf8Encoder.encode(id);
    return this.#runGuarded("csr_lookup_node", () => {
      const buf = this.#copyU8In(idBytes);
      try {
        const status = this.#exports.csr_lookup_node(
          handle,
          kindBit,
          buf.ptr,
          buf.len,
          this.#outLenPtr,
        );
        if (status !== STATUS_OK) {
          throw new CsrStatusError("csr_lookup_node", status);
        }
        const index = new DataView(this.#exports.memory.buffer).getUint32(
          this.#outLenPtr,
          true,
        );
        return index === INVALID_U32 ? undefined : index;
      } finally {
        this.#free(buf.ptr, buf.len);
      }
    });
  }

  lookupEdge(handle: bigint, kindBit: number, id: string): number | undefined {
    const idBytes = utf8Encoder.encode(id);
    return this.#runGuarded("csr_lookup_edge", () => {
      const buf = this.#copyU8In(idBytes);
      try {
        const status = this.#exports.csr_lookup_edge(
          handle,
          kindBit,
          buf.ptr,
          buf.len,
          this.#outLenPtr,
        );
        if (status !== STATUS_OK) {
          throw new CsrStatusError("csr_lookup_edge", status);
        }
        const slot = new DataView(this.#exports.memory.buffer).getUint32(
          this.#outLenPtr,
          true,
        );
        return slot === INVALID_U32 ? undefined : slot;
      } finally {
        this.#free(buf.ptr, buf.len);
      }
    });
  }

  lookupNodesById(handle: bigint, id: string): Uint32Array {
    const idBytes = utf8Encoder.encode(id);
    const buf = this.#copyU8In(idBytes);
    try {
      const out = this.#callIntoScratch(
        "csr_lookup_nodes_by_id",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_lookup_nodes_by_id(
            handle,
            buf.ptr,
            buf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const count = view.getUint32(0, true);
      const indices = new Uint32Array(count);
      for (let index = 0; index < count; index++) {
        indices[index] = view.getUint32(4 + index * 4, true);
      }
      return indices;
    } finally {
      if (!this.#latched) this.#free(buf.ptr, buf.len);
    }
  }

  decodeNodes(
    handle: bigint,
    indices: Uint32Array,
    nodeKindNames: readonly string[],
  ): readonly DecodedEntityRef[] {
    if (indices.length === 0) return [];
    const buf = this.#copyU32In(indices);
    try {
      const out = this.#callIntoScratch(
        "csr_decode_nodes",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_decode_nodes(
            handle,
            buf.ptr,
            buf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      return parseDecodedEntities(out, nodeKindNames);
    } finally {
      if (!this.#latched) this.#free(buf.ptr, buf.bytes);
    }
  }

  decodeEdges(
    handle: bigint,
    slots: Uint32Array,
    edgeKindNames: readonly string[],
  ): readonly DecodedEntityRef[] {
    if (slots.length === 0) return [];
    const buf = this.#copyU32In(slots);
    try {
      const out = this.#callIntoScratch(
        "csr_decode_edges",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_decode_edges(
            handle,
            buf.ptr,
            buf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      return parseDecodedEntities(out, edgeKindNames);
    } finally {
      if (!this.#latched) this.#free(buf.ptr, buf.bytes);
    }
  }

  applyDelta(handle: bigint, deltaBytes: Uint8Array): void {
    this.#runGuarded("csr_apply_delta", () => {
      const buf = this.#copyU8In(deltaBytes);
      try {
        const status = this.#exports.csr_apply_delta(handle, buf.ptr, buf.len);
        if (status !== STATUS_OK) {
          throw new CsrStatusError("csr_apply_delta", status);
        }
      } finally {
        this.#free(buf.ptr, buf.len);
      }
    });
  }

  compact(handle: bigint): void {
    this.#runGuarded("csr_compact", () => {
      const status = this.#exports.csr_compact(handle);
      if (status !== STATUS_OK) {
        throw new CsrStatusError("csr_compact", status);
      }
    });
  }

  exportSnapshot(handle: bigint): Uint8Array {
    return this.#callIntoScratch("csr_export_snapshot", (ptr, cap, lengthPtr) =>
      this.#exports.csr_export_snapshot(handle, ptr, cap, lengthPtr),
    );
  }

  importSnapshot(data: Uint8Array): bigint {
    return this.#runGuarded("csr_import_snapshot", () => {
      const buf = this.#copyU8In(data);
      try {
        const handle = this.#exports.csr_import_snapshot(buf.ptr, buf.len);
        if (handle === 0n) {
          throw new CsrStatusError(
            "csr_import_snapshot",
            STATUS_INVALID_SNAPSHOT,
          );
        }
        return handle;
      } finally {
        this.#free(buf.ptr, buf.len);
      }
    });
  }

  auditWeightColumn(
    handle: bigint,
    colIndex: number,
    edgeKindMask: bigint,
    defaultWeight: number | undefined,
  ): RawAuditWeightResult {
    const { status, bytes } = this.#callIntoScratchWithStatus(
      "csr_audit_weight_column",
      STATUS_INVALID_EDGE_WEIGHT,
      (ptr, cap, lengthPtr) =>
        this.#exports.csr_audit_weight_column(
          handle,
          colIndex,
          edgeKindMask,
          defaultWeight === undefined ? 0 : 1,
          defaultWeight ?? 0,
          ptr,
          cap,
          lengthPtr,
        ),
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (status === STATUS_INVALID_EDGE_WEIGHT) {
      return {
        ok: false,
        edgeSlot: view.getUint32(0, true),
        reason: view.getUint8(4),
      };
    }
    const count = bytes.byteLength / 8;
    const weights = new Float64Array(count);
    for (let index = 0; index < count; index++) {
      weights[index] = view.getFloat64(index * 8, true);
    }
    return { ok: true, weights };
  }

  degree(
    handle: bigint,
    sources: Uint32Array,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
  ): number {
    return this.#runGuarded("csr_degree", () => {
      const source = this.#copyU32In(sources);
      try {
        const status = this.#exports.csr_degree(
          handle,
          source.ptr,
          source.len,
          fwdMask,
          invMask,
          resolveIdentity ? 1 : 0,
          this.#outLenPtr,
        );
        if (status !== STATUS_OK) {
          throw new CsrStatusError("csr_degree", status);
        }
        const value = new DataView(this.#exports.memory.buffer).getBigUint64(
          this.#outLenPtr,
          true,
        );
        return Number(value);
      } finally {
        this.#free(source.ptr, source.bytes);
      }
    });
  }

  bfsReachable(
    handle: bigint,
    sources: Uint32Array,
    maxHops: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
    excludeSource: boolean,
  ): readonly RawReachableEntry[] {
    const source = this.#copyU32In(sources);
    try {
      const out = this.#callIntoScratch(
        "csr_bfs_reachable",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_bfs_reachable(
            handle,
            source.ptr,
            source.len,
            maxHops,
            fwdMask,
            invMask,
            resolveIdentity ? 1 : 0,
            excludeSource ? 1 : 0,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const count = view.getUint32(0, true);
      const results: RawReachableEntry[] = [];
      for (let index = 0; index < count; index++) {
        const base = 4 + index * 8;
        results.push({
          node: view.getUint32(base, true),
          depth: view.getUint32(base + 4, true),
        });
      }
      return results;
    } finally {
      if (!this.#latched) this.#free(source.ptr, source.bytes);
    }
  }

  shortestPath(
    handle: bigint,
    sources: Uint32Array,
    targets: Uint32Array,
    maxHops: number,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
  ): readonly number[] | undefined {
    const source = this.#copyU32In(sources);
    const tgt = this.#copyU32In(targets);
    try {
      const out = this.#callIntoScratch(
        "csr_shortest_path",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_shortest_path(
            handle,
            source.ptr,
            source.len,
            tgt.ptr,
            tgt.len,
            maxHops,
            fwdMask,
            invMask,
            resolveIdentity ? 1 : 0,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const found = view.getUint32(0, true);
      if (found === 0) return undefined;
      const length = view.getUint32(4, true);
      const nodes: number[] = [];
      for (let index = 0; index < length; index++) {
        nodes.push(view.getUint32(8 + index * 4, true));
      }
      return nodes;
    } finally {
      if (!this.#latched) {
        this.#free(source.ptr, source.bytes);
        this.#free(tgt.ptr, tgt.bytes);
      }
    }
  }

  dijkstraShortestPath(
    handle: bigint,
    sources: Uint32Array,
    targets: Uint32Array,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
    edgeWeights: Float64Array,
  ): RawWeightedPath | undefined {
    const source = this.#copyU32In(sources);
    const tgt = this.#copyU32In(targets);
    const weights = this.#copyF64In(edgeWeights);
    try {
      const out = this.#callIntoScratch(
        "csr_dijkstra_shortest_path",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_dijkstra_shortest_path(
            handle,
            source.ptr,
            source.len,
            tgt.ptr,
            tgt.len,
            fwdMask,
            invMask,
            resolveIdentity ? 1 : 0,
            weights.ptr,
            weights.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const found = view.getUint32(0, true);
      if (found === 0) return undefined;
      const length = view.getUint32(4, true);
      const totalWeight = view.getFloat64(8, true);
      const nodes: number[] = [];
      for (let index = 0; index < length; index++) {
        nodes.push(view.getUint32(16 + index * 4, true));
      }
      return { totalWeight, nodes };
    } finally {
      if (!this.#latched) {
        this.#free(source.ptr, source.bytes);
        this.#free(tgt.ptr, tgt.bytes);
        this.#free(weights.ptr, weights.bytes);
      }
    }
  }

  pageRank(
    handle: bigint,
    params: Readonly<{
      nodeKindMask: bigint;
      fwdMask: bigint;
      invMask: bigint;
      isBoth: boolean;
      resolveIdentity: boolean;
      damping: number;
      tolerance: number;
      maxIters: number;
      topK: number;
      seedNodes: Uint32Array;
      seedWeights: Float64Array;
      edgeWeights: Float64Array;
      useEdgeWeights: boolean;
    }>,
  ): readonly RawPageRankEntry[] {
    const seeds = this.#copyU32In(params.seedNodes);
    const seedWeights = this.#copyF64In(params.seedWeights);
    const edgeWeights = this.#copyF64In(params.edgeWeights);
    try {
      const out = this.#callIntoScratch("csr_pagerank", (ptr, cap, lengthPtr) =>
        this.#exports.csr_pagerank(
          handle,
          params.nodeKindMask,
          params.fwdMask,
          params.invMask,
          params.isBoth ? 1 : 0,
          params.resolveIdentity ? 1 : 0,
          params.damping,
          params.tolerance,
          params.maxIters,
          params.topK,
          seeds.ptr,
          seeds.len,
          seedWeights.ptr,
          seedWeights.len,
          edgeWeights.ptr,
          edgeWeights.len,
          params.useEdgeWeights ? 1 : 0,
          ptr,
          cap,
          lengthPtr,
        ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const count = view.getUint32(0, true);
      const results: RawPageRankEntry[] = [];
      for (let index = 0; index < count; index++) {
        const base = 4 + index * 12;
        results.push({
          node: view.getUint32(base, true),
          score: view.getFloat64(base + 4, true),
        });
      }
      return results;
    } finally {
      if (!this.#latched) {
        this.#free(seeds.ptr, seeds.bytes);
        this.#free(seedWeights.ptr, seedWeights.bytes);
        this.#free(edgeWeights.ptr, edgeWeights.bytes);
      }
    }
  }

  localPageRank(
    handle: bigint,
    params: Readonly<{
      nodeKindMask: bigint;
      fwdMask: bigint;
      invMask: bigint;
      isBoth: boolean;
      resolveIdentity: boolean;
      damping: number;
      approxEpsilon: number;
      maxPushes: number;
      topK: number;
      seedNodes: Uint32Array;
      seedWeights: Float64Array;
      edgeWeights: Float64Array;
      useEdgeWeights: boolean;
    }>,
  ): readonly RawPageRankEntry[] {
    const seeds = this.#copyU32In(params.seedNodes);
    const seedWeights = this.#copyF64In(params.seedWeights);
    const edgeWeights = this.#copyF64In(params.edgeWeights);
    try {
      const out = this.#callIntoScratch(
        "csr_local_ppr",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_local_ppr(
            handle,
            params.nodeKindMask,
            params.fwdMask,
            params.invMask,
            params.isBoth ? 1 : 0,
            params.resolveIdentity ? 1 : 0,
            params.damping,
            params.approxEpsilon,
            params.maxPushes,
            params.topK,
            seeds.ptr,
            seeds.len,
            seedWeights.ptr,
            seedWeights.len,
            edgeWeights.ptr,
            edgeWeights.len,
            params.useEdgeWeights ? 1 : 0,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const count = view.getUint32(0, true);
      const results: RawPageRankEntry[] = [];
      for (let index = 0; index < count; index++) {
        const base = 4 + index * 12;
        results.push({
          node: view.getUint32(base, true),
          score: view.getFloat64(base + 4, true),
        });
      }
      return results;
    } finally {
      if (!this.#latched) {
        this.#free(seeds.ptr, seeds.bytes);
        this.#free(seedWeights.ptr, seedWeights.bytes);
        this.#free(edgeWeights.ptr, edgeWeights.bytes);
      }
    }
  }

  weaklyConnectedComponents(
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: boolean,
    minSize: number,
  ): readonly RawWccEntry[] {
    const out = this.#callIntoScratch(
      "csr_weakly_connected_components",
      (ptr, cap, lengthPtr) =>
        this.#exports.csr_weakly_connected_components(
          handle,
          nodeKindMask,
          edgeKindMask,
          resolveIdentity ? 1 : 0,
          minSize,
          ptr,
          cap,
          lengthPtr,
        ),
    );
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const count = view.getUint32(0, true);
    const results: RawWccEntry[] = [];
    for (let index = 0; index < count; index++) {
      const base = 4 + index * 12;
      results.push({
        node: view.getUint32(base, true),
        component: view.getUint32(base + 4, true),
        size: view.getUint32(base + 8, true),
      });
    }
    return results;
  }

  tarjanScc(
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
    cyclesOnly: boolean,
  ): readonly RawSccEntry[] {
    const out = this.#callIntoScratch("csr_tarjan_scc", (ptr, cap, lengthPtr) =>
      this.#exports.csr_tarjan_scc(
        handle,
        nodeKindMask,
        fwdMask,
        invMask,
        resolveIdentity ? 1 : 0,
        cyclesOnly ? 1 : 0,
        ptr,
        cap,
        lengthPtr,
      ),
    );
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const count = view.getUint32(0, true);
    const results: RawSccEntry[] = [];
    for (let index = 0; index < count; index++) {
      const base = 4 + index * 16;
      results.push({
        node: view.getUint32(base, true),
        component: view.getUint32(base + 4, true),
        size: view.getUint32(base + 8, true),
        hasCycle: view.getUint32(base + 12, true) !== 0,
      });
    }
    return results;
  }

  findCycles(
    handle: bigint,
    nodeKindMask: bigint,
    fwdMask: bigint,
    invMask: bigint,
    resolveIdentity: boolean,
    maxCycles: number,
    maxLength: number,
    maxSteps: number,
  ): RawFindCyclesResult {
    const out = this.#callIntoScratch(
      "csr_find_cycles",
      (ptr, cap, lengthPtr) =>
        this.#exports.csr_find_cycles(
          handle,
          nodeKindMask,
          fwdMask,
          invMask,
          resolveIdentity ? 1 : 0,
          maxCycles,
          maxLength,
          maxSteps,
          ptr,
          cap,
          lengthPtr,
        ),
    );
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const truncated = view.getUint32(0, true) !== 0;
    const cycleCount = view.getUint32(4, true);
    let offset = 8;
    const cycles: RawCycleRecord[] = [];
    for (let index = 0; index < cycleCount; index++) {
      const length = view.getUint32(offset, true);
      offset += 4;
      const nodes: number[] = [];
      for (let nodeIndex = 0; nodeIndex < length; nodeIndex++) {
        nodes.push(view.getUint32(offset, true));
        offset += 4;
      }
      const edges: number[] = [];
      for (let edgeIndex = 0; edgeIndex < length; edgeIndex++) {
        edges.push(view.getUint32(offset, true));
        offset += 4;
      }
      cycles.push({ nodes, edges });
    }
    return { truncated, cycles };
  }

  labelPropagation(
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: boolean,
    maxIters: number,
    throwOnMax: boolean,
  ): readonly RawLabelEntry[] {
    const out = this.#callIntoScratch(
      "csr_label_propagation",
      (ptr, cap, lengthPtr) =>
        this.#exports.csr_label_propagation(
          handle,
          nodeKindMask,
          edgeKindMask,
          resolveIdentity ? 1 : 0,
          maxIters,
          throwOnMax ? 1 : 0,
          ptr,
          cap,
          lengthPtr,
        ),
    );
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const count = view.getUint32(0, true);
    const results: RawLabelEntry[] = [];
    for (let index = 0; index < count; index++) {
      const base = 4 + index * 8;
      results.push({
        node: view.getUint32(base, true),
        label: view.getUint32(base + 4, true),
      });
    }
    return results;
  }

  intersectSortedU32(a: Uint32Array, b: Uint32Array): Uint32Array {
    return this.#runGuarded("csr_intersect_sorted_u32", () => {
      const bufA = this.#copyU32In(a);
      const bufB = this.#copyU32In(b);
      const capElements = Math.min(a.length, b.length);
      const outBytes = Math.max(4, capElements * 4);
      const outPtr = this.#alloc(outBytes, ALIGN_16);
      try {
        const status = this.#exports.csr_intersect_sorted_u32(
          bufA.ptr,
          bufA.len,
          bufB.ptr,
          bufB.len,
          outPtr,
          capElements,
          this.#outLenPtr,
        );
        if (status !== STATUS_OK) {
          throw new CsrStatusError("csr_intersect_sorted_u32", status);
        }
        const written = new DataView(this.#exports.memory.buffer).getUint32(
          this.#outLenPtr,
          true,
        );
        return new Uint32Array(
          this.#exports.memory.buffer,
          outPtr,
          written,
        ).slice();
      } finally {
        this.#free(bufA.ptr, bufA.bytes);
        this.#free(bufB.ptr, bufB.bytes);
        this.#free(outPtr, outBytes);
      }
    });
  }

  triangleCount(
    handle: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    resolveIdentity: boolean,
  ): number {
    return this.#runGuarded("csr_triangle_count", () => {
      const status = this.#exports.csr_triangle_count(
        handle,
        nodeKindMask,
        edgeKindMask,
        resolveIdentity ? 1 : 0,
        this.#outLenPtr,
      );
      if (status !== STATUS_OK) {
        throw new CsrStatusError("csr_triangle_count", status);
      }
      const value = new DataView(this.#exports.memory.buffer).getBigUint64(
        this.#outLenPtr,
        true,
      );
      return Number(value);
    });
  }

  vectorSearch(
    handle: bigint,
    params: Readonly<{
      colIdx: number;
      query: Float32Array;
      metric: number;
      nodeKindMask: bigint;
      resolveIdentity: boolean;
      k: number;
      minScore?: number | undefined;
      prefilterMode?: number | undefined;
      oversample?: number | undefined;
    }>,
  ): readonly RawVectorSearchEntry[] {
    const queryBuf = this.#copyF32In(params.query);
    try {
      const out = this.#callIntoScratch(
        "csr_vector_search",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_vector_search(
            handle,
            params.colIdx,
            queryBuf.ptr,
            queryBuf.len,
            params.metric,
            params.nodeKindMask,
            params.resolveIdentity ? 1 : 0,
            params.k,
            params.minScore === undefined ? 0 : 1,
            params.minScore ?? 0,
            params.prefilterMode ?? PREFILTER_AUTO,
            params.oversample ?? 16,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const count = view.getUint32(0, true);
      const results: RawVectorSearchEntry[] = [];
      for (let index = 0; index < count; index++) {
        const base = 4 + index * 12;
        results.push({
          node: view.getUint32(base, true),
          score: view.getFloat64(base + 4, true),
        });
      }
      return results;
    } finally {
      if (!this.#latched) this.#free(queryBuf.ptr, queryBuf.bytes);
    }
  }

  hybridGraphRag(
    handle: bigint,
    params: Readonly<{
      vectorColIdx: number;
      metric: number;
      vectorSeedK: number;
      minScore?: number | undefined;
      seedNodeKindMask: bigint;
      fusionMode: number;
      rrfK: number;
      vectorWeight: number;
      seedWeight: number;
      nodeKindMask: bigint;
      fwdMask: bigint;
      invMask: bigint;
      isBoth: boolean;
      resolveIdentity: boolean;
      damping: number;
      tolerance: number;
      approxEpsilon: number;
      maxIters: number;
      topK: number;
      maxBridgeHops: number;
      prefilterMode?: number | undefined;
      oversample?: number | undefined;
      query: Float32Array;
      explicitSeeds: Uint32Array;
      explicitSeedWeights: Float64Array;
    }>,
  ): RawHybridGraphRagResult {
    const config = new Uint8Array(140);
    const cv = new DataView(config.buffer);
    cv.setUint32(0, params.vectorColIdx >>> 0, true);
    cv.setUint32(4, params.metric >>> 0, true);
    cv.setUint32(8, params.vectorSeedK >>> 0, true);
    cv.setUint32(12, params.minScore === undefined ? 0 : 1, true);
    cv.setFloat64(16, params.minScore ?? 0, true);
    cv.setBigUint64(24, params.seedNodeKindMask, true);
    cv.setUint32(32, params.fusionMode >>> 0, true);
    cv.setUint32(36, 0, true);
    cv.setFloat64(40, params.rrfK, true);
    cv.setFloat64(48, params.vectorWeight, true);
    cv.setFloat64(56, params.seedWeight, true);
    cv.setBigUint64(64, params.nodeKindMask, true);
    cv.setBigUint64(72, params.fwdMask, true);
    cv.setBigUint64(80, params.invMask, true);
    cv.setUint32(88, params.isBoth ? 1 : 0, true);
    cv.setUint32(92, params.resolveIdentity ? 1 : 0, true);
    cv.setFloat64(96, params.damping, true);
    cv.setFloat64(104, params.tolerance, true);
    cv.setUint32(112, params.maxIters >>> 0, true);
    cv.setUint32(116, params.topK >>> 0, true);
    cv.setUint32(120, params.maxBridgeHops >>> 0, true);
    cv.setFloat64(124, params.approxEpsilon, true);
    cv.setUint32(132, (params.prefilterMode ?? PREFILTER_AUTO) >>> 0, true);
    cv.setUint32(136, (params.oversample ?? 16) >>> 0, true);

    const cfgBuf = this.#copyU8In(config);
    const queryBuf = this.#copyF32In(params.query);
    const seedsBuf = this.#copyU32In(params.explicitSeeds);
    const seedWeightsBuf = this.#copyF64In(params.explicitSeedWeights);
    try {
      const out = this.#callIntoScratch(
        "csr_hybrid_graph_rag",
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_hybrid_graph_rag(
            handle,
            cfgBuf.ptr,
            cfgBuf.len,
            queryBuf.ptr,
            queryBuf.len,
            seedsBuf.ptr,
            seedsBuf.len,
            seedWeightsBuf.ptr,
            seedWeightsBuf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
      let offset = 0;

      const resultCount = view.getUint32(offset, true);
      offset += 4;
      const results: RawRagResultEntry[] = [];
      for (let index = 0; index < resultCount; index++) {
        const node = view.getUint32(offset, true);
        const score = view.getFloat64(offset + 4, true);
        const hasVectorScore = view.getUint8(offset + 12) !== 0;
        const vectorScore = view.getFloat64(offset + 13, true);
        const seedWeight = view.getFloat64(offset + 21, true);
        offset += 29;
        results.push({
          node,
          score,
          hasVectorScore,
          vectorScore,
          seedWeight,
        });
      }

      const subNodeCount = view.getUint32(offset, true);
      offset += 4;
      const subgraphNodes: number[] = [];
      for (let index = 0; index < subNodeCount; index++) {
        subgraphNodes.push(view.getUint32(offset, true));
        offset += 4;
      }

      const subEdgeCount = view.getUint32(offset, true);
      offset += 4;
      const subgraphEdges: RawRagSubgraphEdge[] = [];
      for (let index = 0; index < subEdgeCount; index++) {
        const edgeSlot = view.getUint32(offset, true);
        const fromNode = view.getUint32(offset + 4, true);
        const toNode = view.getUint32(offset + 8, true);
        offset += 12;
        subgraphEdges.push({ edgeSlot, fromNode, toNode });
      }

      const pathCount = view.getUint32(offset, true);
      offset += 4;
      const paths: RawRagWitnessPath[] = [];
      for (let index = 0; index < pathCount; index++) {
        const seed = view.getUint32(offset, true);
        const target = view.getUint32(offset + 4, true);
        const length = view.getUint32(offset + 8, true);
        offset += 12;
        const nodes: number[] = [];
        for (let nodeIndex = 0; nodeIndex < length; nodeIndex++) {
          nodes.push(view.getUint32(offset, true));
          offset += 4;
        }
        paths.push({ seed, target, nodes });
      }

      return { results, subgraphNodes, subgraphEdges, paths };
    } finally {
      if (!this.#latched) {
        this.#free(cfgBuf.ptr, cfgBuf.len);
        this.#free(queryBuf.ptr, queryBuf.bytes);
        this.#free(seedsBuf.ptr, seedsBuf.bytes);
        this.#free(seedWeightsBuf.ptr, seedWeightsBuf.bytes);
      }
    }
  }

  batchTraverse(
    handle: bigint,
    specs: readonly BatchTraverseQuerySpec[],
    maxTuples = 100_000,
  ): RawBatchTraverseResult {
    let totalBytes = 8;
    for (const spec of specs) {
      totalBytes +=
        44 + spec.seeds.length * 4 + (spec.targetFilterNodes?.length ?? 0) * 4;
    }
    const payload = new Uint8Array(totalBytes);
    const view = new DataView(payload.buffer);
    let offset = 0;
    view.setUint32(offset, specs.length >>> 0, true);
    offset += 4;
    view.setUint32(offset, maxTuples >>> 0, true);
    offset += 4;

    for (const spec of specs) {
      view.setUint32(offset, spec.minDepth >>> 0, true);
      view.setUint32(offset + 4, spec.maxDepth >>> 0, true);
      view.setUint8(offset + 8, spec.cyclePolicy === "allow" ? 1 : 0);
      view.setUint8(offset + 9, spec.resolveIdentity ? 1 : 0);
      view.setUint8(offset + 10, spec.targetFilterNodes === undefined ? 0 : 1);
      view.setUint8(offset + 11, 0);
      view.setBigUint64(offset + 12, spec.targetKindMask, true);
      view.setBigUint64(offset + 20, spec.fwdMask, true);
      view.setBigUint64(offset + 28, spec.invMask, true);
      view.setUint32(offset + 36, spec.seeds.length >>> 0, true);
      offset += 40;
      for (const seed of spec.seeds) {
        view.setUint32(offset, seed >>> 0, true);
        offset += 4;
      }
      const tf = spec.targetFilterNodes ?? [];
      view.setUint32(offset, tf.length >>> 0, true);
      offset += 4;
      for (const target of tf) {
        view.setUint32(offset, target >>> 0, true);
        offset += 4;
      }
    }

    const specBuf = this.#copyU8In(payload);
    try {
      const { status, bytes } = this.#callIntoScratchWithStatus(
        "csr_batch_traverse",
        STATUS_FALLBACK,
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_batch_traverse(
            handle,
            specBuf.ptr,
            specBuf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      if (status === STATUS_FALLBACK) {
        return { fallback: true };
      }
      if (status !== STATUS_OK) {
        throw new CsrStatusError("csr_batch_traverse", status);
      }
      const outView = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const count = outView.getUint32(0, true);
      const tuples: RawBatchTraverseTuple[] = [];
      for (let index = 0; index < count; index++) {
        const base = 4 + index * 16;
        tuples.push({
          queryIdx: outView.getUint32(base, true),
          source: outView.getUint32(base + 4, true),
          target: outView.getUint32(base + 8, true),
          depth: outView.getUint32(base + 12, true),
        });
      }
      return { fallback: false, tuples };
    } finally {
      if (!this.#latched) this.#free(specBuf.ptr, specBuf.len);
    }
  }

  setTemporalWindow(handle: bigint, asOfUs: bigint | undefined): void {
    this.#runGuarded("csr_set_temporal_window", () => {
      const status = this.#exports.csr_set_temporal_window(
        handle,
        asOfUs === undefined ? 0 : 1,
        asOfUs ?? 0n,
      );
      if (status !== STATUS_OK) {
        throw new CsrStatusError("csr_set_temporal_window", status);
      }
    });
  }

  temporalDiffSummary(
    handle: bigint,
    t1Us: bigint,
    t2Us: bigint,
    nodeKindMask: bigint,
    edgeKindMask: bigint,
    sampleLimit: number,
  ): RawTemporalDiffSummary {
    const bytes = this.#callIntoScratch(
      "csr_temporal_diff_summary",
      (ptr, cap, lengthPtr) =>
        this.#exports.csr_temporal_diff_summary(
          handle,
          t1Us,
          t2Us,
          nodeKindMask,
          edgeKindMask,
          sampleLimit >>> 0,
          ptr,
          cap,
          lengthPtr,
        ),
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 0;
    const addedNodesCount = view.getUint32(offset, true);
    const removedNodesCount = view.getUint32(offset + 4, true);
    const addedEdgesCount = view.getUint32(offset + 8, true);
    const removedEdgesCount = view.getUint32(offset + 12, true);
    offset += 16;

    const readU32List = (): number[] => {
      const count = view.getUint32(offset, true);
      offset += 4;
      const items: number[] = [];
      for (let index = 0; index < count; index++) {
        items.push(view.getUint32(offset, true));
        offset += 4;
      }
      return items;
    };

    const addedNodeSamples = readU32List();
    const removedNodeSamples = readU32List();
    const addedEdgeSamples = readU32List();
    const removedEdgeSamples = readU32List();

    return {
      addedNodesCount,
      removedNodesCount,
      addedEdgesCount,
      removedEdgesCount,
      addedNodeSamples,
      removedNodeSamples,
      addedEdgeSamples,
      removedEdgeSamples,
    };
  }

  wcojMatch(handle: bigint, spec: WcojMatchSpec): RawWcojMatchResult {
    let totalBytes = 20 + 4 + spec.edges.length * 20;
    for (const v of spec.vars) {
      totalBytes += 20 + (v.pinnedIds?.length ?? 0) * 4;
    }
    const payload = new Uint8Array(totalBytes);
    const view = new DataView(payload.buffer);
    let offset = 0;
    view.setUint32(offset, spec.vars.length >>> 0, true);
    view.setUint8(offset + 4, spec.asOfUs === undefined ? 0 : 1);
    view.setUint8(offset + 5, spec.resolveIdentity === true ? 1 : 0);
    view.setUint16(offset + 6, 0, true);
    view.setBigInt64(offset + 8, spec.asOfUs ?? 0n, true);
    view.setUint32(offset + 16, (spec.maxTuples ?? 100_000) >>> 0, true);
    offset += 20;

    for (const v of spec.vars) {
      const pinned = v.pinnedIds ?? [];
      view.setBigUint64(offset, v.nodeKindMask, true);
      view.setUint32(offset + 8, (v.distinctFromMask ?? 0) >>> 0, true);
      view.setUint8(offset + 12, v.pinnedIds === undefined ? 0 : 1);
      view.setUint8(offset + 13, 0);
      view.setUint16(offset + 14, 0, true);
      view.setUint32(offset + 16, pinned.length >>> 0, true);
      offset += 20;
      for (const pid of pinned) {
        view.setUint32(offset, pid >>> 0, true);
        offset += 4;
      }
    }

    view.setUint32(offset, spec.edges.length >>> 0, true);
    offset += 4;
    for (const edge of spec.edges) {
      view.setUint8(offset, edge.srcVar & 0xff);
      view.setUint8(offset + 1, edge.dstVar & 0xff);
      view.setUint16(offset + 2, 0, true);
      view.setBigUint64(offset + 4, edge.fwdMask, true);
      view.setBigUint64(offset + 12, edge.invMask, true);
      offset += 20;
    }

    const specBuf = this.#copyU8In(payload);
    try {
      const { status, bytes } = this.#callIntoScratchWithStatus(
        "csr_wcoj_match",
        STATUS_FALLBACK,
        (ptr, cap, lengthPtr) =>
          this.#exports.csr_wcoj_match(
            handle,
            specBuf.ptr,
            specBuf.len,
            ptr,
            cap,
            lengthPtr,
          ),
      );
      if (status === STATUS_FALLBACK) {
        return { fallback: true };
      }
      if (status !== STATUS_OK) {
        throw new CsrStatusError("csr_wcoj_match", status);
      }
      const outView = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      const variableCount = outView.getUint32(0, true);
      const tupleCount = outView.getUint32(4, true);
      const flatCount = variableCount * tupleCount;
      const flatNodes = new Uint32Array(flatCount);
      for (let index = 0; index < flatCount; index++) {
        flatNodes[index] = outView.getUint32(8 + index * 4, true);
      }
      return {
        fallback: false,
        varCount: variableCount,
        tupleCount,
        flatNodes,
      };
    } finally {
      if (!this.#latched) this.#free(specBuf.ptr, specBuf.len);
    }
  }
}

function parseDecodedEntities(
  out: Uint8Array,
  kindNames: readonly string[],
): readonly DecodedEntityRef[] {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const count = view.getUint32(0, true);
  let offset = 4;
  const results: DecodedEntityRef[] = [];
  for (let index = 0; index < count; index++) {
    const kindBit = view.getUint16(offset, true);
    const idLength = view.getUint32(offset + 2, true);
    offset += 6;
    const id = utf8Decoder.decode(out.subarray(offset, offset + idLength));
    offset += idLength;
    results.push({ id, kind: kindNames[kindBit] ?? "" });
  }
  return results;
}
