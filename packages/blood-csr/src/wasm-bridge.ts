// Portable WebAssembly bridge + latch circuit breaker for Blood Semantic CSR.

export const STATUS_OK = 0;
export const STATUS_INVALID_HANDLE = 1;
export const STATUS_INVALID_ARG = 2;
export const STATUS_BUFFER_TOO_SMALL = 3;
export const STATUS_NO_CONVERGENCE = 4;
export const STATUS_OSCILLATING = 5;
export const STATUS_SEARCH_LIMIT = 6;
export const STATUS_INVALID_SNAPSHOT = 7;
export const STATUS_NOT_FOUND = 8;

const DEFAULT_SCRATCH_BYTES = 64 * 1024;
const ALIGN_16 = 16;

export class WasmTrappedError extends Error {
  readonly operation: string;
  constructor(operation: string, cause: unknown) {
    super(`Blood CSR WASM trapped during ${operation}`, { cause });
    this.name = "WasmTrappedError";
    this.operation = operation;
  }
}

export class BloodCsrStatusError extends Error {
  readonly status: number;
  readonly operation: string;
  constructor(operation: string, status: number) {
    super(`Blood CSR ${operation} failed with status code ${status}`);
    this.name = "BloodCsrStatusError";
    this.operation = operation;
    this.status = status;
  }
}

type BloodCsrExports = Readonly<{
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  csr_create: (payloadPtr: number, payloadLength: number) => bigint;
  csr_drop: (handle: bigint) => number;
  csr_node_count: (handle: bigint) => number;
  csr_edge_count: (handle: bigint) => number;
  csr_revision: (handle: bigint) => bigint;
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
}>;

export type WasmSource = Readonly<{
  /** Pre-compiled WebAssembly.Module (required in Cloudflare workerd). */
  wasmModule?: WebAssembly.Module | undefined;
  /** Raw WASM bytes (works in Node.js, browsers, and tests). */
  wasmBytes?: Uint8Array | ArrayBuffer | undefined;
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
export type RawCycleRecord = Readonly<{
  nodes: readonly number[];
  edges: readonly number[];
}>;
export type RawFindCyclesResult = Readonly<{
  truncated: boolean;
  cycles: readonly RawCycleRecord[];
}>;
export type RawLabelEntry = Readonly<{ node: number; label: number }>;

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
    const wasmUrl = new URL("../wasm/blood_csr.wasm", import.meta.url);
    const bytes = await fsModule.readFile(wasmUrl);
    return WebAssembly.compile(bytes);
  })();
  return cachedDefaultModule;
}

export class BloodCsrWasmEngine {
  readonly #exports: BloodCsrExports;
  #latched = false;
  #forceTrapNext = false;
  #scratchPtr = 0;
  #scratchCap = 0;
  readonly #outLenPtr: number;

  private constructor(exports: BloodCsrExports) {
    this.#exports = exports;
    exports.__wasm_call_ctors?.();
    this.#outLenPtr = this.#alloc(8, 8);
    this.#ensureScratch(DEFAULT_SCRATCH_BYTES);
  }

  static async instantiate(
    source: WasmSource = {},
  ): Promise<BloodCsrWasmEngine> {
    const module = await resolveWasmModule(source);
    const instance = await WebAssembly.instantiate(module, {});
    return new BloodCsrWasmEngine(
      instance.exports as unknown as BloodCsrExports,
    );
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
      throw new Error(`blood_alloc(${bytes}) returned NULL`);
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

  #callIntoScratch(
    operation: string,
    invoke: (outPtr: number, outCap: number, outLengthPtr: number) => number,
  ): Uint8Array {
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
      if (status !== STATUS_OK) {
        throw new BloodCsrStatusError(operation, status);
      }
      const written = new DataView(this.#exports.memory.buffer).getUint32(
        this.#outLenPtr,
        true,
      );
      return new Uint8Array(
        this.#exports.memory.buffer,
        this.#scratchPtr,
        written,
      ).slice();
    });
  }

  create(payload: Uint8Array): bigint {
    return this.#runGuarded("csr_create", () => {
      const buf = this.#copyU8In(payload);
      try {
        const handle = this.#exports.csr_create(buf.ptr, buf.len);
        if (handle === 0n) {
          throw new BloodCsrStatusError("csr_create", STATUS_INVALID_ARG);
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

  applyDelta(handle: bigint, deltaBytes: Uint8Array): void {
    this.#runGuarded("csr_apply_delta", () => {
      const buf = this.#copyU8In(deltaBytes);
      try {
        const status = this.#exports.csr_apply_delta(handle, buf.ptr, buf.len);
        if (status !== STATUS_OK) {
          throw new BloodCsrStatusError("csr_apply_delta", status);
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
        throw new BloodCsrStatusError("csr_compact", status);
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
          throw new BloodCsrStatusError(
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
          throw new BloodCsrStatusError("csr_degree", status);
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
      const capBytes = Math.max(4, capElements * 4);
      const outPtr = this.#alloc(capBytes, ALIGN_16);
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
          throw new BloodCsrStatusError("csr_intersect_sorted_u32", status);
        }
        const count = new DataView(this.#exports.memory.buffer).getUint32(
          this.#outLenPtr,
          true,
        );
        return new Uint32Array(
          this.#exports.memory.buffer,
          outPtr,
          count,
        ).slice();
      } finally {
        this.#free(bufA.ptr, bufA.bytes);
        this.#free(bufB.ptr, bufB.bytes);
        this.#free(outPtr, capBytes);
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
        throw new BloodCsrStatusError("csr_triangle_count", status);
      }
      const count = new DataView(this.#exports.memory.buffer).getBigUint64(
        this.#outLenPtr,
        true,
      );
      return Number(count);
    });
  }
}
