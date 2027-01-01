import type { GraphDef } from "@nicia-ai/typegraph";
import {
  type AcceleratorEdgeRow,
  type AcceleratorIdentityClosureRow,
  type AcceleratorLiveFingerprint,
  type AcceleratorNodeRow,
  type AlgorithmContext,
  readAcceleratorEdgesByKeys,
  readAcceleratorGraphSnapshot,
  readAcceleratorIdentityClosure,
  readAcceleratorLiveFingerprint,
  readAcceleratorNodesByKeys,
  readAcceleratorRevisionDelta,
} from "@nicia-ai/typegraph/store";

import {
  bq1WordCountFor,
  classifyWeightValue,
  compareCodePoints,
  discoverEdgeWeightProperties,
  type DiscoveredVectorColumn,
  discoverVectorColumn,
  metricCodeToName,
  parseAndQuantizeEmbeddingSq8,
} from "./schema-discovery";
import { I64_MAX, I64_MIN, parseIsoUtcToMicros } from "./temporal";
import {
  CsrWasmEngine,
  type DecodedEntityRef,
  type WasmSource,
} from "./wasm-bridge";

const MAX_BITMASK_KINDS = 64;
const utf8Encoder = new TextEncoder();

export type CsrSyncMode = "auto" | "manual";

export type CsrSyncStats = Readonly<{
  hydrations: number;
  deltaSyncs: number;
  cacheHits: number;
  trapRecoveries: number;
  nodeCount: number;
  edgeCount: number;
  totalEdgeSlots: number;
  revision: bigint;
  journalReady: boolean;
  wasmMemoryBytes: number;
  strArenaBytes: number;
  vectorBytes: number;
}>;

export function entityKey(kind: string, id: string): string {
  return JSON.stringify([kind, id]);
}

function wordCountFor(bits: number): number {
  if (bits === 0) return 0;
  return Math.floor((bits - 1) / 64) + 1;
}

function fingerprintsEqual(
  left: AcceleratorLiveFingerprint | undefined,
  right: AcceleratorLiveFingerprint,
): boolean {
  if (left === undefined) return false;
  return (
    left.nodeCount === right.nodeCount &&
    left.nodeVersionSum === right.nodeVersionSum &&
    left.nodeMaxUpdatedAt === right.nodeMaxUpdatedAt &&
    left.edgeCount === right.edgeCount &&
    left.edgeMaxUpdatedAt === right.edgeMaxUpdatedAt &&
    left.edgePropsLengthSum === right.edgePropsLengthSum &&
    left.identityCount === right.identityCount &&
    left.nodeValidFromCount === right.nodeValidFromCount &&
    left.nodeValidToCount === right.nodeValidToCount &&
    left.edgeValidFromCount === right.edgeValidFromCount &&
    left.edgeValidToCount === right.edgeValidToCount
  );
}

class Utf8ArenaBuilder {
  #chunks: Uint8Array[] = [];
  #byteLength = 0;

  push(text: string): Readonly<{ off: number; len: number }> {
    const encoded = utf8Encoder.encode(text);
    const off = this.#byteLength;
    if (encoded.byteLength > 0) {
      this.#chunks.push(encoded);
      this.#byteLength += encoded.byteLength;
    }
    return { off, len: encoded.byteLength };
  }

  get byteLength(): number {
    return this.#byteLength;
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.#byteLength);
    let offset = 0;
    for (const chunk of this.#chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.#chunks = [];
    return out;
  }
}

function parsePropsRecord(
  raw: string | Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type ByteBufferWriter = Readonly<{
  buffer: Uint8Array;
  view: DataView;
  writeU8: (value: number) => void;
  writeU16: (value: number) => void;
  writeU32: (value: number) => void;
  writeU64: (value: bigint) => void;
  writeI64: (value: bigint) => void;
  writeF32: (value: number) => void;
  writeF64: (value: number) => void;
  writeBytes: (bytes: Uint8Array) => void;
  finish: () => Uint8Array;
}>;

function createByteWriter(initialCapacity: number): ByteBufferWriter {
  let buffer = new Uint8Array(Math.max(64, initialCapacity));
  let view = new DataView(buffer.buffer);
  let offset = 0;

  function ensure(extra: number): void {
    if (offset + extra <= buffer.byteLength) return;
    let nextCap = buffer.byteLength * 2;
    while (nextCap < offset + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(buffer.subarray(0, offset), 0);
    buffer = next;
    view = new DataView(buffer.buffer);
  }

  return {
    get buffer() {
      return buffer;
    },
    get view() {
      return view;
    },
    writeU8(value: number) {
      ensure(1);
      buffer[offset] = value & 0xff;
      offset += 1;
    },
    writeU16(value: number) {
      ensure(2);
      view.setUint16(offset, value & 0xff_ff, true);
      offset += 2;
    },
    writeU32(value: number) {
      ensure(4);
      view.setUint32(offset, value >>> 0, true);
      offset += 4;
    },
    writeU64(value: bigint) {
      ensure(8);
      view.setBigUint64(offset, value, true);
      offset += 8;
    },
    writeI64(value: bigint) {
      ensure(8);
      view.setBigInt64(offset, value, true);
      offset += 8;
    },
    writeF32(value: number) {
      ensure(4);
      view.setFloat32(offset, value, true);
      offset += 4;
    },
    writeF64(value: number) {
      ensure(8);
      view.setFloat64(offset, value, true);
      offset += 8;
    },
    writeBytes(bytes: Uint8Array) {
      if (bytes.byteLength === 0) return;
      ensure(bytes.byteLength);
      buffer.set(bytes, offset);
      offset += bytes.byteLength;
    },
    finish() {
      return buffer.subarray(0, offset);
    },
  };
}

export type SemanticCsrSyncManagerOptions = WasmSource &
  Readonly<{
    syncMode?: CsrSyncMode | undefined;
    weightProperties?: readonly string[] | undefined;
    vectorField?: string | undefined;
    temporalIndex?: boolean | undefined;
  }>;

export class SemanticCsrSyncManager {
  readonly #graphId: string;
  readonly #wasmSource: WasmSource;
  readonly #syncMode: CsrSyncMode;
  readonly #temporalIndex: boolean;
  #nodeKindNames: readonly string[];
  #edgeKindNames: readonly string[];
  #nodeKindToBit: ReadonlyMap<string, number>;
  #edgeKindToBit: ReadonlyMap<string, number>;
  #weightColumnNames: readonly string[];
  #weightColumnToIndex: ReadonlyMap<string, number>;
  #vectorColumn: DiscoveredVectorColumn | undefined;
  readonly exceedsBitmaskCapacity: boolean;

  #engine: CsrWasmEngine | undefined;
  #handle = 0n;
  #revision = 0n;
  #journalRowCount = 0;
  #journalReady = false;
  #dirty = false;
  #hasTemporal = false;
  #hasCrossKindDupIds = false;
  #hasLossyStoredTimestamp = false;
  #lastFingerprint: AcceleratorLiveFingerprint | undefined;

  #hydrations = 0;
  #deltaSyncs = 0;
  #cacheHits = 0;
  #trapRecoveries = 0;

  constructor(graph: GraphDef, options: SemanticCsrSyncManagerOptions = {}) {
    this.#graphId = graph.id;
    this.#wasmSource = options;
    this.#syncMode = options.syncMode ?? "auto";
    this.#temporalIndex = options.temporalIndex === true;

    this.#nodeKindNames = Object.keys(graph.nodes).toSorted((left, right) =>
      compareCodePoints(left, right),
    );
    this.#edgeKindNames = Object.keys(graph.edges).toSorted((left, right) =>
      compareCodePoints(left, right),
    );
    this.exceedsBitmaskCapacity =
      this.#nodeKindNames.length > MAX_BITMASK_KINDS ||
      this.#edgeKindNames.length > MAX_BITMASK_KINDS;

    this.#nodeKindToBit = buildIndexMap(this.#nodeKindNames);
    this.#edgeKindToBit = buildIndexMap(this.#edgeKindNames);

    this.#weightColumnNames = discoverEdgeWeightProperties(
      graph,
      options.weightProperties,
    );
    this.#weightColumnToIndex = buildIndexMap(this.#weightColumnNames);
    this.#vectorColumn = discoverVectorColumn(graph, options.vectorField);
  }

  async ensureEngine(): Promise<CsrWasmEngine> {
    if (this.#engine !== undefined && !this.#engine.isLatched) {
      return this.#engine;
    }
    this.#engine = await CsrWasmEngine.instantiate(this.#wasmSource);
    this.#handle = 0n;
    return this.#engine;
  }

  discardLatchedInstance(): void {
    this.#trapRecoveries += 1;
    this.#engine = undefined;
    this.#handle = 0n;
    this.#lastFingerprint = undefined;
  }

  get engine(): CsrWasmEngine | undefined {
    return this.#engine;
  }

  get handle(): bigint {
    return this.#handle;
  }

  get nodeKindNames(): readonly string[] {
    return this.#nodeKindNames;
  }

  get edgeKindNames(): readonly string[] {
    return this.#edgeKindNames;
  }

  get vectorColumn(): DiscoveredVectorColumn | undefined {
    return this.#vectorColumn;
  }

  weightColumnIndex(propertyName: string): number | undefined {
    return this.#weightColumnToIndex.get(propertyName);
  }

  nodeCount(): number {
    if (this.#engine === undefined || this.#handle === 0n) return 0;
    return this.#engine.nodeCount(this.#handle);
  }

  edgeCount(): number {
    if (this.#engine === undefined || this.#handle === 0n) return 0;
    return this.#engine.edgeCount(this.#handle);
  }

  getStats(): CsrSyncStats {
    if (
      this.#engine !== undefined &&
      this.#handle !== 0n &&
      !this.#engine.isLatched
    ) {
      const info = this.#engine.graphInfo(this.#handle);
      return {
        hydrations: this.#hydrations,
        deltaSyncs: this.#deltaSyncs,
        cacheHits: this.#cacheHits,
        trapRecoveries: this.#trapRecoveries,
        nodeCount: info.nodeCount,
        edgeCount: this.#engine.edgeCount(this.#handle),
        totalEdgeSlots: info.totalEdgeSlots,
        revision: info.revision,
        journalReady: this.#journalReady,
        wasmMemoryBytes: this.#engine.memoryByteLength,
        strArenaBytes: info.strArenaBytes,
        vectorBytes: info.vectorBytes,
      };
    }
    return {
      hydrations: this.#hydrations,
      deltaSyncs: this.#deltaSyncs,
      cacheHits: this.#cacheHits,
      trapRecoveries: this.#trapRecoveries,
      nodeCount: 0,
      edgeCount: 0,
      totalEdgeSlots: 0,
      revision: this.#revision,
      journalReady: this.#journalReady,
      wasmMemoryBytes: this.#engine?.memoryByteLength ?? 0,
      strArenaBytes: 0,
      vectorBytes: 0,
    };
  }

  nodeKindMask(kinds: readonly string[] | undefined): bigint {
    if (kinds === undefined) {
      if (this.#nodeKindNames.length === 0) return 0n;
      return (1n << BigInt(this.#nodeKindNames.length)) - 1n;
    }
    let mask = 0n;
    for (const kind of kinds) {
      const bit = this.#nodeKindToBit.get(kind);
      if (bit !== undefined) mask |= 1n << BigInt(bit);
    }
    return mask;
  }

  edgeKindMask(kinds: readonly string[]): bigint {
    let mask = 0n;
    for (const kind of kinds) {
      const bit = this.#edgeKindToBit.get(kind);
      if (bit !== undefined) mask |= 1n << BigInt(bit);
    }
    return mask;
  }

  lookupNodeIndicesById(id: string): Uint32Array {
    if (this.#engine === undefined || this.#handle === 0n) {
      return new Uint32Array(0);
    }
    return this.#engine.lookupNodesById(this.#handle, id);
  }

  lookupNodeIndex(kind: string, id: string): number | undefined {
    if (this.#engine === undefined || this.#handle === 0n) return undefined;
    const bit = this.#nodeKindToBit.get(kind);
    if (bit === undefined) return undefined;
    return this.#engine.lookupNode(this.#handle, bit, id);
  }

  lookupEdgeSlot(kind: string, id: string): number | undefined {
    if (this.#engine === undefined || this.#handle === 0n) return undefined;
    const bit = this.#edgeKindToBit.get(kind);
    if (bit === undefined) return undefined;
    return this.#engine.lookupEdge(this.#handle, bit, id);
  }

  decodeNodes(
    indices: readonly number[] | Uint32Array,
  ): readonly DecodedEntityRef[] {
    if (
      this.#engine === undefined ||
      this.#handle === 0n ||
      indices.length === 0
    ) {
      return [];
    }
    const u32 =
      indices instanceof Uint32Array ? indices : Uint32Array.from(indices);
    return this.#engine.decodeNodes(this.#handle, u32, this.#nodeKindNames);
  }

  decodeEdges(
    slots: readonly number[] | Uint32Array,
  ): readonly DecodedEntityRef[] {
    if (
      this.#engine === undefined ||
      this.#handle === 0n ||
      slots.length === 0
    ) {
      return [];
    }
    const u32 = slots instanceof Uint32Array ? slots : Uint32Array.from(slots);
    return this.#engine.decodeEdges(this.#handle, u32, this.#edgeKindNames);
  }

  get temporalIndexEnabled(): boolean {
    return this.#temporalIndex;
  }

  get hasTemporal(): boolean {
    return this.#hasTemporal;
  }

  get hasCrossKindDupIds(): boolean {
    return this.#hasCrossKindDupIds;
  }

  get hasLossyStoredTimestamp(): boolean {
    return this.#hasLossyStoredTimestamp;
  }

  async withTemporalWindow<T>(
    asOfUs: bigint | undefined,
    run: () => T | Promise<T>,
  ): Promise<T> {
    if (
      this.#engine === undefined ||
      this.#handle === 0n ||
      !this.#hasTemporal
    ) {
      return run();
    }
    this.#engine.setTemporalWindow(this.#handle, asOfUs);
    try {
      return await run();
    } finally {
      if (!this.#engine.isLatched && this.#handle !== 0n) {
        this.#engine.setTemporalWindow(this.#handle, undefined);
      }
    }
  }

  get isDirty(): boolean {
    return this.#dirty;
  }

  get isHydrated(): boolean {
    return (
      this.#handle !== 0n &&
      this.#engine !== undefined &&
      !this.#engine.isLatched
    );
  }

  markDirty(): void {
    this.#dirty = true;
  }

  invalidate(): void {
    this.#dirty = false;
    this.#lastFingerprint = undefined;
    if (
      this.#engine !== undefined &&
      this.#handle !== 0n &&
      !this.#engine.isLatched
    ) {
      this.#engine.drop(this.#handle);
    }
    this.#handle = 0n;
  }

  compact(): void {
    if (this.#engine !== undefined && this.#handle !== 0n) {
      this.#engine.compact(this.#handle);
    }
  }

  exportCsrBytes(): Uint8Array {
    if (this.#engine === undefined || this.#handle === 0n) {
      throw new Error(
        "CSR snapshot is not hydrated yet. Run an algorithm or call sync() before exporting.",
      );
    }
    return this.#engine.exportSnapshot(this.#handle);
  }

  /**
   * Exports a self-contained 16-byte-aligned `.tgcsr` v2 (`"TGCSR002"`) binary
   * snapshot directly from WASM — zero JSON, zero V8 mirrors.
   */
  exportSnapshot(): Uint8Array {
    return this.exportCsrBytes();
  }

  /**
   * Cold-loads a `.tgcsr` v2 (`"TGCSR002"`) binary snapshot directly into WASM
   * linear memory with zero V8 node/edge allocations.
   */
  async loadSnapshot(bytes: Uint8Array): Promise<void> {
    const engine = await this.ensureEngine();
    const newHandle = engine.importSnapshot(bytes);
    const info = engine.graphInfo(newHandle);
    if (info.graphId !== this.#graphId) {
      engine.drop(newHandle);
      throw new Error(
        `CSR snapshot graphId mismatch: expected "${this.#graphId}", got "${info.graphId}".`,
      );
    }
    if (this.#handle !== 0n) {
      engine.drop(this.#handle);
    }
    this.#handle = newHandle;
    this.#revision = info.revision;
    this.#nodeKindNames = info.nodeKindNames;
    this.#edgeKindNames = info.edgeKindNames;
    this.#nodeKindToBit = buildIndexMap(this.#nodeKindNames);
    this.#edgeKindToBit = buildIndexMap(this.#edgeKindNames);
    this.#weightColumnNames = info.weightColumnNames;
    this.#weightColumnToIndex = buildIndexMap(this.#weightColumnNames);
    const loadedVec = info.vectorColumns[0];
    const previousConflictingMetrics =
      loadedVec !== undefined && this.#vectorColumn?.field === loadedVec.field ?
        this.#vectorColumn.conflictingMetrics
      : undefined;
    this.#vectorColumn =
      loadedVec === undefined ? undefined : (
        {
          field: loadedVec.field,
          dims: loadedVec.dims,
          stride: loadedVec.stride,
          defaultMetric: loadedVec.defaultMetric,
          defaultMetricName: metricCodeToName(loadedVec.defaultMetric),
          ...(previousConflictingMetrics === undefined ?
            {}
          : { conflictingMetrics: previousConflictingMetrics }),
        }
      );
    this.#hasTemporal = info.hasTemporal;
    this.#hasCrossKindDupIds = info.hasCrossKindDupIds;
    this.#hasLossyStoredTimestamp = false;
    this.#dirty = false;
    this.#lastFingerprint = undefined;
  }

  async hydrate(ctx: AlgorithmContext): Promise<void> {
    const engine = await this.ensureEngine();
    const needEdgeProps = this.#weightColumnNames.length > 0;
    const includeTemporal = this.#temporalIndex;
    const snapshot = await readAcceleratorGraphSnapshot(ctx, {
      vectorField: this.#vectorColumn?.field,
      includeEdgeProps: needEdgeProps,
      includeEndedValidTime: includeTemporal,
    });

    const sortedNodes = [...snapshot.nodes].toSorted(
      (left, right) =>
        compareCodePoints(left.id, right.id) ||
        compareCodePoints(left.kind, right.kind),
    );
    const sortedEdges = [...snapshot.edges].toSorted(
      (left, right) =>
        compareCodePoints(left.id, right.id) ||
        compareCodePoints(left.kind, right.kind),
    );

    // Transient arena & key lookup used ONLY for building the flat WASM payload
    // and immediately eligible for GC once `engine.create(payload)` completes.
    const arena = new Utf8ArenaBuilder();
    const graphIdSpan = arena.push(this.#graphId);
    const nodeKindSpans = this.#nodeKindNames.map((name) => arena.push(name));
    const edgeKindSpans = this.#edgeKindNames.map((name) => arena.push(name));
    const weightColSpans = this.#weightColumnNames.map((name) =>
      arena.push(name),
    );
    const vecColSpan =
      this.#vectorColumn === undefined ?
        undefined
      : arena.push(this.#vectorColumn.field);

    const nodeCount = sortedNodes.length;
    const nodeKeyToIndex = new Map<string, number>();
    const nodeKinds = new Uint16Array(nodeCount);
    const canonicalNode = new Uint32Array(nodeCount);
    const vertexRank = new Uint32Array(nodeCount);
    const aliveWordCount = wordCountFor(nodeCount);
    const aliveWords = new BigUint64Array(aliveWordCount);
    const nodeIdOffs = new Uint32Array(nodeCount);
    const nodeIdLens = new Uint32Array(nodeCount);

    const vecCol = this.#vectorColumn;
    const bq1WordCount =
      vecCol === undefined ? 0 : bq1WordCountFor(vecCol.dims);
    const sq8Codes =
      vecCol === undefined ? undefined : (
        new Int8Array(nodeCount * vecCol.stride)
      );
    const bq1Words =
      vecCol === undefined ? undefined : (
        new BigUint64Array(nodeCount * bq1WordCount)
      );
    const vecScale =
      vecCol === undefined ? undefined : new Float32Array(nodeCount);
    const vecNormSq =
      vecCol === undefined ? undefined : new Float32Array(nodeCount);
    const hasVecWords =
      vecCol === undefined ? undefined : new BigUint64Array(aliveWordCount);

    for (let index = 0; index < nodeCount; index++) {
      const row = sortedNodes[index];
      if (row === undefined) continue;
      nodeKeyToIndex.set(entityKey(row.kind, row.id), index);
      nodeKinds[index] = this.#nodeKindToBit.get(row.kind) ?? 0;
      canonicalNode[index] = index;
      vertexRank[index] = index;
      const wordIndex = Math.floor(index / 64);
      const bit = 1n << BigInt(index % 64);
      aliveWords[wordIndex] = (aliveWords[wordIndex] ?? 0n) | bit;
      const span = arena.push(row.id);
      nodeIdOffs[index] = span.off;
      nodeIdLens[index] = span.len;

      if (
        vecCol !== undefined &&
        sq8Codes !== undefined &&
        bq1Words !== undefined &&
        vecScale !== undefined &&
        vecNormSq !== undefined &&
        hasVecWords !== undefined
      ) {
        const q = parseAndQuantizeEmbeddingSq8(
          row.embedding_raw,
          vecCol.dims,
          vecCol.stride,
        );
        if (q.present) {
          sq8Codes.set(q.codes, index * vecCol.stride);
          bq1Words.set(q.bq1Words, index * bq1WordCount);
          vecScale[index] = q.scale;
          vecNormSq[index] = q.normSq;
          hasVecWords[wordIndex] = (hasVecWords[wordIndex] ?? 0n) | bit;
        }
      }
    }

    // Apply identity closure canon mapping
    for (const row of snapshot.identityClosure) {
      const memberIndex = nodeKeyToIndex.get(
        entityKey(row.member_kind, row.member_id),
      );
      const classIndex = nodeKeyToIndex.get(
        entityKey(row.class_kind, row.class_id),
      );
      if (memberIndex !== undefined && classIndex !== undefined) {
        canonicalNode[memberIndex] = classIndex;
      }
    }

    // Filter visible edges whose endpoints are both alive
    const liveEdges: Readonly<{
      row: AcceleratorEdgeRow;
      from: number;
      to: number;
    }>[] = [];
    for (const row of sortedEdges) {
      const from = nodeKeyToIndex.get(entityKey(row.from_kind, row.from_id));
      const to = nodeKeyToIndex.get(entityKey(row.to_kind, row.to_id));
      if (from === undefined || to === undefined) continue;
      liveEdges.push({ row, from, to });
    }

    const edgeCount = liveEdges.length;
    const edgeFroms = new Uint32Array(edgeCount);
    const edgeTos = new Uint32Array(edgeCount);
    const edgeKinds = new Uint16Array(edgeCount);
    const edgeWeights = new Float32Array(edgeCount);
    const edgeRanks = new Uint32Array(edgeCount);
    const edgeIdOffs = new Uint32Array(edgeCount);
    const edgeIdLens = new Uint32Array(edgeCount);

    const wcCount = this.#weightColumnNames.length;
    const weightValues = Array.from(
      { length: wcCount },
      () => new Float64Array(edgeCount),
    );
    const weightStatuses = Array.from(
      { length: wcCount },
      () => new Uint8Array(edgeCount),
    );

    for (let index = 0; index < edgeCount; index++) {
      const item = liveEdges[index];
      if (item === undefined) continue;
      edgeFroms[index] = item.from;
      edgeTos[index] = item.to;
      edgeKinds[index] = this.#edgeKindToBit.get(item.row.kind) ?? 0;
      edgeWeights[index] = 1;
      edgeRanks[index] = index;
      const span = arena.push(item.row.id);
      edgeIdOffs[index] = span.off;
      edgeIdLens[index] = span.len;

      if (wcCount > 0) {
        const parsedProps = parsePropsRecord(item.row.props);
        for (let colIndex = 0; colIndex < wcCount; colIndex++) {
          const propertyName = this.#weightColumnNames[colIndex];
          const classified = classifyWeightValue(
            propertyName === undefined ? undefined : (
              parsedProps?.[propertyName]
            ),
          );
          const colVals = weightValues[colIndex];
          const colSt = weightStatuses[colIndex];
          if (colVals !== undefined) colVals[index] = classified.value;
          if (colSt !== undefined) colSt[index] = classified.status;
        }
      }
    }

    const arenaBytes = arena.finish();
    const vcCount = vecCol === undefined ? 0 : 1;
    let hasLossyStoredTimestamp = false;
    const nodeValidFrom =
      includeTemporal ? new BigInt64Array(nodeCount) : undefined;
    const nodeValidTo =
      includeTemporal ? new BigInt64Array(nodeCount) : undefined;
    const edgeValidFrom =
      includeTemporal ? new BigInt64Array(edgeCount) : undefined;
    const edgeValidTo =
      includeTemporal ? new BigInt64Array(edgeCount) : undefined;

    if (
      includeTemporal &&
      nodeValidFrom !== undefined &&
      nodeValidTo !== undefined &&
      edgeValidFrom !== undefined &&
      edgeValidTo !== undefined
    ) {
      for (let index = 0; index < nodeCount; index++) {
        const row = sortedNodes[index];
        const vf = parseIsoUtcToMicros(row?.valid_from, "start");
        const vt = parseIsoUtcToMicros(row?.valid_to, "end");
        if (vf === undefined || vt === undefined) {
          hasLossyStoredTimestamp = true;
        }
        nodeValidFrom[index] = vf ?? I64_MIN;
        nodeValidTo[index] = vt ?? I64_MAX;
      }
      for (let index = 0; index < edgeCount; index++) {
        const item = liveEdges[index];
        const vf = parseIsoUtcToMicros(item?.row.valid_from, "start");
        const vt = parseIsoUtcToMicros(item?.row.valid_to, "end");
        if (vf === undefined || vt === undefined) {
          hasLossyStoredTimestamp = true;
        }
        edgeValidFrom[index] = vf ?? I64_MIN;
        edgeValidTo[index] = vt ?? I64_MAX;
      }
    }

    const estimatedBytes =
      64 +
      arenaBytes.byteLength +
      (nodeKindSpans.length + edgeKindSpans.length) * 8 +
      nodeCount * 18 +
      aliveWordCount * 8 +
      edgeCount * 26 +
      wcCount * (8 + edgeCount * 9) +
      (vecCol === undefined ? 0 : (
        20 +
        nodeCount * (vecCol.stride + bq1WordCount * 8 + 8) +
        aliveWordCount * 8
      )) +
      (includeTemporal ? (nodeCount + edgeCount) * 16 : 0);

    const writer = createByteWriter(estimatedBytes);
    // Header (48 bytes)
    writer.writeU64(snapshot.revision);
    writer.writeU32(nodeCount);
    writer.writeU32(edgeCount);
    writer.writeU32(nodeKindSpans.length);
    writer.writeU32(edgeKindSpans.length);
    writer.writeU32(wcCount);
    writer.writeU32(vcCount);
    writer.writeU32(arenaBytes.byteLength);
    writer.writeU32(graphIdSpan.off);
    writer.writeU32(graphIdSpan.len);
    writer.writeU32(includeTemporal ? 1 : 0);

    // Arena & kind spans
    writer.writeBytes(arenaBytes);
    for (const span of nodeKindSpans) {
      writer.writeU32(span.off);
      writer.writeU32(span.len);
    }
    for (const span of edgeKindSpans) {
      writer.writeU32(span.off);
      writer.writeU32(span.len);
    }

    // Vertices
    for (let index = 0; index < nodeCount; index++)
      writer.writeU16(nodeKinds[index] ?? 0);
    for (let index = 0; index < nodeCount; index++)
      writer.writeU32(canonicalNode[index] ?? index);
    for (let index = 0; index < nodeCount; index++)
      writer.writeU32(vertexRank[index] ?? index);
    for (let index = 0; index < aliveWordCount; index++)
      writer.writeU64(aliveWords[index] ?? 0n);
    for (let index = 0; index < nodeCount; index++)
      writer.writeU32(nodeIdOffs[index] ?? 0);
    for (let index = 0; index < nodeCount; index++)
      writer.writeU32(nodeIdLens[index] ?? 0);

    // Edges
    for (let index = 0; index < edgeCount; index++)
      writer.writeU32(edgeFroms[index] ?? 0);
    for (let index = 0; index < edgeCount; index++)
      writer.writeU32(edgeTos[index] ?? 0);
    for (let index = 0; index < edgeCount; index++)
      writer.writeU16(edgeKinds[index] ?? 0);
    for (let index = 0; index < edgeCount; index++)
      writer.writeF32(edgeWeights[index] ?? 1);
    for (let index = 0; index < edgeCount; index++)
      writer.writeU32(edgeRanks[index] ?? index);
    for (let index = 0; index < edgeCount; index++)
      writer.writeU32(edgeIdOffs[index] ?? 0);
    for (let index = 0; index < edgeCount; index++)
      writer.writeU32(edgeIdLens[index] ?? 0);

    // Weight columns
    for (let colIndex = 0; colIndex < wcCount; colIndex++) {
      const span = weightColSpans[colIndex];
      writer.writeU32(span?.off ?? 0);
      writer.writeU32(span?.len ?? 0);
      const colVals = weightValues[colIndex];
      const colSt = weightStatuses[colIndex];
      for (let index = 0; index < edgeCount; index++)
        writer.writeF64(colVals?.[index] ?? 0);
      if (colSt !== undefined) writer.writeBytes(colSt);
    }

    // Vector column (at most 1 currently)
    if (
      vecCol !== undefined &&
      vecColSpan !== undefined &&
      sq8Codes !== undefined &&
      bq1Words !== undefined &&
      vecScale !== undefined &&
      vecNormSq !== undefined &&
      hasVecWords !== undefined
    ) {
      writer.writeU32(vecColSpan.off);
      writer.writeU32(vecColSpan.len);
      writer.writeU32(vecCol.dims);
      writer.writeU32(vecCol.stride);
      writer.writeU32(vecCol.defaultMetric);
      writer.writeBytes(
        new Uint8Array(
          sq8Codes.buffer,
          sq8Codes.byteOffset,
          sq8Codes.byteLength,
        ),
      );
      for (let index = 0; index < nodeCount; index++)
        writer.writeF32(vecScale[index] ?? 0);
      for (let index = 0; index < nodeCount; index++)
        writer.writeF32(vecNormSq[index] ?? 0);
      for (let index = 0; index < aliveWordCount; index++)
        writer.writeU64(hasVecWords[index] ?? 0n);
      for (const word of bq1Words) {
        writer.writeU64(word);
      }
    }

    if (
      includeTemporal &&
      nodeValidFrom !== undefined &&
      nodeValidTo !== undefined &&
      edgeValidFrom !== undefined &&
      edgeValidTo !== undefined
    ) {
      for (const value of nodeValidFrom) writer.writeI64(value);
      for (const value of nodeValidTo) writer.writeI64(value);
      for (const value of edgeValidFrom) writer.writeI64(value);
      for (const value of edgeValidTo) writer.writeI64(value);
    }

    if (this.#handle !== 0n) {
      engine.drop(this.#handle);
    }
    this.#handle = engine.create(writer.finish());
    const createdInfo = engine.graphInfo(this.#handle);
    this.#hasTemporal = createdInfo.hasTemporal;
    this.#hasCrossKindDupIds = createdInfo.hasCrossKindDupIds;
    this.#hasLossyStoredTimestamp = hasLossyStoredTimestamp;
    this.#revision = snapshot.revision;
    this.#journalRowCount = snapshot.journalRowCount;
    this.#journalReady = snapshot.journalReady;
    this.#dirty = false;
    this.#hydrations += 1;
    if (!this.#journalReady) {
      this.#lastFingerprint = await readAcceleratorLiveFingerprint(ctx, {
        includeEndedValidTime: includeTemporal,
      });
    }
  }

  async sync(ctx: AlgorithmContext): Promise<void> {
    if (
      this.#handle !== 0n &&
      this.#engine !== undefined &&
      !this.#engine.isLatched
    ) {
      if (this.#syncMode === "manual" && !this.#dirty) {
        this.#cacheHits += 1;
        return;
      }

      if (this.#journalReady) {
        const delta = await readAcceleratorRevisionDelta(ctx, this.#revision);
        if (!delta.journalReady) {
          this.#journalReady = false;
          await this.hydrate(ctx);
          return;
        }
        if (delta.changes.length === 0) {
          if (delta.journalRowCount === this.#journalRowCount) {
            this.#dirty = false;
            this.#cacheHits += 1;
            return;
          }
          await this.hydrate(ctx);
          return;
        }
        if (!delta.complete) {
          await this.hydrate(ctx);
          return;
        }
        await this.#applyRevisionDelta(
          ctx,
          delta.maxRevision,
          delta.journalRowCount,
          delta.changes,
        );
        return;
      }

      const fingerprint = await readAcceleratorLiveFingerprint(ctx, {
        includeEndedValidTime: this.#temporalIndex,
      });
      if (fingerprintsEqual(this.#lastFingerprint, fingerprint)) {
        this.#dirty = false;
        this.#cacheHits += 1;
        return;
      }
      await this.hydrate(ctx);
      return;
    }

    await this.hydrate(ctx);
  }

  async #applyRevisionDelta(
    ctx: AlgorithmContext,
    newRevision: bigint,
    newJournalRowCount: number,
    changes: readonly Readonly<{ entity: string; kind: string; id: string }>[],
  ): Promise<void> {
    const engine = await this.ensureEngine();
    const nodeKeyMap = new Map<
      string,
      Readonly<{ kind: string; id: string }>
    >();
    const edgeKeyMap = new Map<
      string,
      Readonly<{ kind: string; id: string }>
    >();
    let identityChanged = false;

    for (const change of changes) {
      switch (change.entity) {
        case "node": {
          nodeKeyMap.set(entityKey(change.kind, change.id), {
            kind: change.kind,
            id: change.id,
          });
          break;
        }
        case "edge": {
          edgeKeyMap.set(entityKey(change.kind, change.id), {
            kind: change.kind,
            id: change.id,
          });
          break;
        }
        case "identity": {
          identityChanged = true;
          break;
        }
        // No default
      }
    }

    const vecCol = this.#vectorColumn;
    const needEdgeProps = this.#weightColumnNames.length > 0;
    const includeTemporal = this.#hasTemporal;
    const currentNodes = await readAcceleratorNodesByKeys(
      ctx,
      [...nodeKeyMap.values()],
      { vectorField: vecCol?.field, includeEndedValidTime: includeTemporal },
    );
    const currentNodeMap = new Map<string, AcceleratorNodeRow>(
      currentNodes.map((row) => [entityKey(row.kind, row.id), row]),
    );
    const currentEdges = await readAcceleratorEdgesByKeys(
      ctx,
      [...edgeKeyMap.values()],
      {
        includeEdgeProps: needEdgeProps,
        includeEndedValidTime: includeTemporal,
      },
    );
    const currentEdgeMap = new Map<string, AcceleratorEdgeRow>(
      currentEdges.map((row) => [entityKey(row.kind, row.id), row]),
    );

    const closureRows: readonly AcceleratorIdentityClosureRow[] =
      identityChanged ? await readAcceleratorIdentityClosure(ctx) : [];

    // Partition edge changes into tombstones (deleted edges) and upserts (live edges;
    // WASM automatically tombstones any previous slot for an upserted edge).
    const edgeTombstones: Readonly<{ kind: string; id: string }>[] = [];
    const edgeUpserts: AcceleratorEdgeRow[] = [];
    for (const [key, ref] of edgeKeyMap) {
      const liveRow = currentEdgeMap.get(key);
      if (liveRow === undefined) {
        edgeTombstones.push(ref);
      } else {
        edgeUpserts.push(liveRow);
      }
    }

    const writer = createByteWriter(256 + changes.length * 64);
    // Header (28 bytes)
    writer.writeU64(newRevision);
    writer.writeU32(nodeKeyMap.size);
    writer.writeU32(edgeTombstones.length);
    writer.writeU32(edgeUpserts.length);
    writer.writeU32(identityChanged ? 1 : 0);
    writer.writeU32(closureRows.length);

    // 1. Node upserts (with optional SQ8 vector updates)
    for (const [key, ref] of nodeKeyMap) {
      const liveRow = currentNodeMap.get(key);
      const alive = liveRow !== undefined;
      const idBytes = utf8Encoder.encode(ref.id);
      const hasVecUpdate = vecCol !== undefined;
      writer.writeU16(this.#nodeKindToBit.get(ref.kind) ?? 0);
      writer.writeU8(alive ? 1 : 0);
      writer.writeU8(hasVecUpdate ? 1 : 0);
      writer.writeU16(idBytes.byteLength);
      writer.writeU16(0);
      writer.writeBytes(idBytes);

      if (includeTemporal) {
        const vf =
          alive ? parseIsoUtcToMicros(liveRow.valid_from, "start") : I64_MIN;
        const vt =
          alive ? parseIsoUtcToMicros(liveRow.valid_to, "end") : I64_MAX;
        if (vf === undefined || vt === undefined) {
          this.#hasLossyStoredTimestamp = true;
        }
        writer.writeI64(vf ?? I64_MIN);
        writer.writeI64(vt ?? I64_MAX);
      }

      if (vecCol !== undefined) {
        writer.writeU32(0); // col_idx 0
        const q =
          alive ?
            parseAndQuantizeEmbeddingSq8(
              liveRow.embedding_raw,
              vecCol.dims,
              vecCol.stride,
            )
          : {
              present: false,
              scale: 0,
              normSq: 0,
              codes: new Int8Array(0),
              bq1Words: new BigUint64Array(0),
            };
        writer.writeU8(q.present ? 1 : 0);
        writer.writeU8(0);
        writer.writeU16(0);
        if (q.present) {
          writer.writeF32(q.scale);
          writer.writeF32(q.normSq);
          writer.writeBytes(
            new Uint8Array(
              q.codes.buffer,
              q.codes.byteOffset,
              q.codes.byteLength,
            ),
          );
          for (const word of q.bq1Words) {
            writer.writeU64(word);
          }
        }
      }
    }

    // 2. Edge tombstones
    for (const ref of edgeTombstones) {
      const idBytes = utf8Encoder.encode(ref.id);
      writer.writeU16(this.#edgeKindToBit.get(ref.kind) ?? 0);
      writer.writeU16(idBytes.byteLength);
      writer.writeBytes(idBytes);
    }

    // 3. Edge upserts (with classified weight columns)
    for (const row of edgeUpserts) {
      const eidBytes = utf8Encoder.encode(row.id);
      const fidBytes = utf8Encoder.encode(row.from_id);
      const tidBytes = utf8Encoder.encode(row.to_id);
      writer.writeU16(this.#edgeKindToBit.get(row.kind) ?? 0);
      writer.writeU16(eidBytes.byteLength);
      writer.writeU16(this.#nodeKindToBit.get(row.from_kind) ?? 0);
      writer.writeU16(fidBytes.byteLength);
      writer.writeU16(this.#nodeKindToBit.get(row.to_kind) ?? 0);
      writer.writeU16(tidBytes.byteLength);
      writer.writeBytes(eidBytes);
      writer.writeBytes(fidBytes);
      writer.writeBytes(tidBytes);

      if (this.#weightColumnNames.length > 0) {
        const parsedProps = parsePropsRecord(row.props);
        for (const propertyName of this.#weightColumnNames) {
          const classified = classifyWeightValue(parsedProps?.[propertyName]);
          writer.writeU8(classified.status);
          writer.writeF64(classified.value);
        }
      }
      if (includeTemporal) {
        const vf = parseIsoUtcToMicros(row.valid_from, "start");
        const vt = parseIsoUtcToMicros(row.valid_to, "end");
        if (vf === undefined || vt === undefined) {
          this.#hasLossyStoredTimestamp = true;
        }
        writer.writeI64(vf ?? I64_MIN);
        writer.writeI64(vt ?? I64_MAX);
      }
    }

    // 4. Identity closure pairs
    for (const row of closureRows) {
      const midBytes = utf8Encoder.encode(row.member_id);
      const cidBytes = utf8Encoder.encode(row.class_id);
      writer.writeU16(this.#nodeKindToBit.get(row.member_kind) ?? 0);
      writer.writeU16(midBytes.byteLength);
      writer.writeU16(this.#nodeKindToBit.get(row.class_kind) ?? 0);
      writer.writeU16(cidBytes.byteLength);
      writer.writeBytes(midBytes);
      writer.writeBytes(cidBytes);
    }

    engine.applyDelta(this.#handle, writer.finish());
    const updatedInfo = engine.graphInfo(this.#handle);
    this.#hasCrossKindDupIds = updatedInfo.hasCrossKindDupIds;
    this.#revision = newRevision;
    this.#journalRowCount = newJournalRowCount;
    this.#dirty = false;
    this.#deltaSyncs += 1;
  }
}

function buildIndexMap(names: readonly string[]): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const [index, name] of names.entries()) {
    map.set(name, index);
  }
  return map;
}
