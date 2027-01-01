import type { GraphDef } from "@nicia-ai/typegraph";
import {
  type AcceleratorEdgeRow,
  type AcceleratorIdentityClosureRow,
  type AcceleratorLiveFingerprint,
  type AlgorithmContext,
  readAcceleratorEdgesByKeys,
  readAcceleratorGraphSnapshot,
  readAcceleratorIdentityClosure,
  readAcceleratorLiveFingerprint,
  readAcceleratorNodesByKeys,
  readAcceleratorRevisionDelta,
} from "@nicia-ai/typegraph/store";

import {
  decodeSnapshotEnvelope,
  encodeSnapshotEnvelope,
  type SnapshotEdgeEntry,
  type SnapshotNodeEntry,
} from "./snapshot";
import { BloodCsrWasmEngine, type WasmSource } from "./wasm-bridge";

const MAX_BITMASK_KINDS = 64;

export type BloodCsrSyncMode = "auto" | "manual";

export type BloodCsrSyncStats = Readonly<{
  hydrations: number;
  deltaSyncs: number;
  cacheHits: number;
  trapRecoveries: number;
  nodeCount: number;
  edgeCount: number;
  revision: bigint;
  journalReady: boolean;
  wasmMemoryBytes: number;
}>;

export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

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
    left.identityCount === right.identityCount
  );
}

function computeDenseVertexRanks(
  nodes: readonly SnapshotNodeEntry[],
): Uint32Array {
  const order = nodes.map((entry, index) => ({
    index,
    id: entry.id,
    kind: entry.kind,
  }));
  order.sort(
    (left, right) =>
      compareCodePoints(left.id, right.id) ||
      compareCodePoints(left.kind, right.kind),
  );
  const ranks = new Uint32Array(nodes.length);
  for (const [rank, item] of order.entries()) {
    ranks[item.index] = rank;
  }
  return ranks;
}

function computeDenseEdgeRanks(
  edges: readonly SnapshotEdgeEntry[],
): Uint32Array {
  const order = edges.map((entry, index) => ({
    index,
    id: entry.id,
    kind: entry.kind,
  }));
  order.sort(
    (left, right) =>
      compareCodePoints(left.id, right.id) ||
      compareCodePoints(left.kind, right.kind),
  );
  const ranks = new Uint32Array(edges.length);
  for (const [rank, item] of order.entries()) {
    ranks[item.index] = rank;
  }
  return ranks;
}

function buildCreatePayload(
  params: Readonly<{
    revision: bigint;
    nodeKinds: Uint16Array;
    canonicalNode: Uint32Array;
    vertexRank: Uint32Array;
    aliveWords: BigUint64Array;
    edgeFroms: Uint32Array;
    edgeTos: Uint32Array;
    edgeKinds: Uint16Array;
    edgeWeights: Float32Array;
    edgeRanks: Uint32Array;
  }>,
): Uint8Array {
  const nodeCount = params.nodeKinds.length;
  const edgeCount = params.edgeFroms.length;
  const aliveWordCount = params.aliveWords.length;
  const totalBytes = 16 + nodeCount * 10 + aliveWordCount * 8 + edgeCount * 18;
  const buffer = new Uint8Array(totalBytes);
  const view = new DataView(buffer.buffer);

  view.setBigUint64(0, params.revision, true);
  view.setUint32(8, nodeCount, true);
  view.setUint32(12, edgeCount, true);

  let offset = 16;
  for (let index = 0; index < nodeCount; index++) {
    view.setUint16(offset, params.nodeKinds[index] ?? 0, true);
    offset += 2;
  }
  for (let index = 0; index < nodeCount; index++) {
    view.setUint32(offset, params.canonicalNode[index] ?? index, true);
    offset += 4;
  }
  for (let index = 0; index < nodeCount; index++) {
    view.setUint32(offset, params.vertexRank[index] ?? index, true);
    offset += 4;
  }
  for (let index = 0; index < aliveWordCount; index++) {
    view.setBigUint64(offset, params.aliveWords[index] ?? 0n, true);
    offset += 8;
  }
  for (let index = 0; index < edgeCount; index++) {
    view.setUint32(offset, params.edgeFroms[index] ?? 0, true);
    offset += 4;
  }
  for (let index = 0; index < edgeCount; index++) {
    view.setUint32(offset, params.edgeTos[index] ?? 0, true);
    offset += 4;
  }
  for (let index = 0; index < edgeCount; index++) {
    view.setUint16(offset, params.edgeKinds[index] ?? 0, true);
    offset += 2;
  }
  for (let index = 0; index < edgeCount; index++) {
    view.setFloat32(offset, params.edgeWeights[index] ?? 1, true);
    offset += 4;
  }
  for (let index = 0; index < edgeCount; index++) {
    view.setUint32(offset, params.edgeRanks[index] ?? index, true);
    offset += 4;
  }
  return buffer;
}

type DeltaVertexUpsert = Readonly<{
  u: number;
  kind: number;
  alive: boolean;
  canonical: number;
  rank: number;
}>;

type DeltaEdgeAdd = Readonly<{
  from: number;
  to: number;
  kind: number;
  weight: number;
  rank: number;
}>;

type RankUpdate = Readonly<{ index: number; rank: number }>;

function buildDeltaPayload(
  params: Readonly<{
    newRevision: bigint;
    vertexUpserts: readonly DeltaVertexUpsert[];
    edgeTombstones: readonly number[];
    edgeAdds: readonly DeltaEdgeAdd[];
    vertexRankUpdates: readonly RankUpdate[];
    edgeRankUpdates: readonly RankUpdate[];
  }>,
): Uint8Array {
  const totalBytes =
    28 +
    params.vertexUpserts.length * 16 +
    params.edgeTombstones.length * 4 +
    params.edgeAdds.length * 20 +
    params.vertexRankUpdates.length * 8 +
    params.edgeRankUpdates.length * 8;
  const buffer = new Uint8Array(totalBytes);
  const view = new DataView(buffer.buffer);

  view.setBigUint64(0, params.newRevision, true);
  view.setUint32(8, params.vertexUpserts.length, true);
  view.setUint32(12, params.edgeTombstones.length, true);
  view.setUint32(16, params.edgeAdds.length, true);
  view.setUint32(20, params.vertexRankUpdates.length, true);
  view.setUint32(24, params.edgeRankUpdates.length, true);

  let offset = 28;
  for (const item of params.vertexUpserts) {
    view.setUint32(offset, item.u, true);
    view.setUint16(offset + 4, item.kind, true);
    view.setUint16(offset + 6, item.alive ? 1 : 0, true);
    view.setUint32(offset + 8, item.canonical, true);
    view.setUint32(offset + 12, item.rank, true);
    offset += 16;
  }
  for (const edgeId of params.edgeTombstones) {
    view.setUint32(offset, edgeId, true);
    offset += 4;
  }
  for (const edge of params.edgeAdds) {
    view.setUint32(offset, edge.from, true);
    view.setUint32(offset + 4, edge.to, true);
    view.setUint16(offset + 8, edge.kind, true);
    view.setUint16(offset + 10, 0, true);
    view.setFloat32(offset + 12, edge.weight, true);
    view.setUint32(offset + 16, edge.rank, true);
    offset += 20;
  }
  for (const update of params.vertexRankUpdates) {
    view.setUint32(offset, update.index, true);
    view.setUint32(offset + 4, update.rank, true);
    offset += 8;
  }
  for (const update of params.edgeRankUpdates) {
    view.setUint32(offset, update.index, true);
    view.setUint32(offset + 4, update.rank, true);
    offset += 8;
  }
  return buffer;
}

export class SemanticCsrSyncManager {
  readonly #graphId: string;
  readonly #wasmSource: WasmSource;
  readonly #syncMode: BloodCsrSyncMode;
  readonly #nodeKindNames: readonly string[];
  readonly #edgeKindNames: readonly string[];
  readonly #nodeKindToBit: ReadonlyMap<string, number>;
  readonly #edgeKindToBit: ReadonlyMap<string, number>;
  readonly exceedsBitmaskCapacity: boolean;

  #engine: BloodCsrWasmEngine | undefined;
  #handle = 0n;
  #revision = 0n;
  #journalRowCount = 0;
  #journalReady = false;
  #lastFingerprint: AcceleratorLiveFingerprint | undefined;
  #nodes: SnapshotNodeEntry[] = [];
  #edges: SnapshotEdgeEntry[] = [];
  readonly #nodeKeyToIndex = new Map<string, number>();
  readonly #nodeIdToIndices = new Map<string, number[]>();
  readonly #edgeKeyToSlot = new Map<string, number>();
  readonly #canonicalMap = new Map<
    string,
    Readonly<{ kind: string; id: string }>
  >();

  #hydrations = 0;
  #deltaSyncs = 0;
  #cacheHits = 0;
  #trapRecoveries = 0;

  constructor(
    graph: GraphDef,
    options: WasmSource &
      Readonly<{ syncMode?: BloodCsrSyncMode | undefined }> = {},
  ) {
    this.#graphId = graph.id;
    this.#wasmSource = options;
    this.#syncMode = options.syncMode ?? "auto";

    this.#nodeKindNames = Object.keys(graph.nodes).toSorted((left, right) =>
      compareCodePoints(left, right),
    );
    this.#edgeKindNames = Object.keys(graph.edges).toSorted((left, right) =>
      compareCodePoints(left, right),
    );
    this.exceedsBitmaskCapacity =
      this.#nodeKindNames.length > MAX_BITMASK_KINDS ||
      this.#edgeKindNames.length > MAX_BITMASK_KINDS;

    const nodeMap = new Map<string, number>();
    for (const [bit, name] of this.#nodeKindNames.entries()) {
      nodeMap.set(name, bit);
    }
    this.#nodeKindToBit = nodeMap;

    const edgeMap = new Map<string, number>();
    for (const [bit, name] of this.#edgeKindNames.entries()) {
      edgeMap.set(name, bit);
    }
    this.#edgeKindToBit = edgeMap;
  }

  async ensureEngine(): Promise<BloodCsrWasmEngine> {
    if (this.#engine !== undefined && !this.#engine.isLatched) {
      return this.#engine;
    }
    this.#engine = await BloodCsrWasmEngine.instantiate(this.#wasmSource);
    this.#handle = 0n;
    return this.#engine;
  }

  discardLatchedInstance(): void {
    this.#trapRecoveries += 1;
    this.#engine = undefined;
    this.#handle = 0n;
    this.#lastFingerprint = undefined;
  }

  get engine(): BloodCsrWasmEngine | undefined {
    return this.#engine;
  }

  get handle(): bigint {
    return this.#handle;
  }

  get nodes(): readonly SnapshotNodeEntry[] {
    return this.#nodes;
  }

  get edges(): readonly SnapshotEdgeEntry[] {
    return this.#edges;
  }

  getStats(): BloodCsrSyncStats {
    return {
      hydrations: this.#hydrations,
      deltaSyncs: this.#deltaSyncs,
      cacheHits: this.#cacheHits,
      trapRecoveries: this.#trapRecoveries,
      nodeCount: this.#nodes.length,
      edgeCount: this.#edges.length,
      revision: this.#revision,
      journalReady: this.#journalReady,
      wasmMemoryBytes: this.#engine?.memoryByteLength ?? 0,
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
    const indices = this.#nodeIdToIndices.get(id);
    if (indices === undefined || indices.length === 0) {
      return new Uint32Array(0);
    }
    const alive: number[] = [];
    for (const index of indices) {
      if (this.#nodes[index]?.alive === true) alive.push(index);
    }
    return Uint32Array.from(alive);
  }

  lookupNodeIndex(kind: string, id: string): number | undefined {
    const index = this.#nodeKeyToIndex.get(entityKey(kind, id));
    if (index === undefined) return undefined;
    return this.#nodes[index]?.alive === true ? index : undefined;
  }

  invalidate(): void {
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
        "Blood CSR snapshot is not hydrated yet. Run an algorithm or call sync() before exporting.",
      );
    }
    return this.#engine.exportSnapshot(this.#handle);
  }

  exportSnapshot(): Uint8Array {
    const csrBytes = this.exportCsrBytes();
    return encodeSnapshotEnvelope(
      {
        graphId: this.#graphId,
        revision: this.#revision.toString(),
        nodeKindNames: this.#nodeKindNames,
        edgeKindNames: this.#edgeKindNames,
        nodes: this.#nodes,
        edges: this.#edges,
      },
      csrBytes,
    );
  }

  async loadSnapshot(bytes: Uint8Array): Promise<void> {
    const { metadata, csrBytes } = decodeSnapshotEnvelope(bytes);
    if (metadata.graphId !== this.#graphId) {
      throw new Error(
        `Blood CSR snapshot graphId mismatch: expected "${this.#graphId}", got "${metadata.graphId}".`,
      );
    }
    const engine = await this.ensureEngine();
    if (this.#handle !== 0n) {
      engine.drop(this.#handle);
      this.#handle = 0n;
    }
    this.#handle = engine.importSnapshot(csrBytes);
    this.#revision = BigInt(metadata.revision);
    this.#nodes = [...metadata.nodes];
    this.#edges = [...metadata.edges];
    this.#rebuildJsIndexes();
    this.#lastFingerprint = undefined;
  }

  #rebuildJsIndexes(): void {
    this.#nodeKeyToIndex.clear();
    this.#nodeIdToIndices.clear();
    this.#edgeKeyToSlot.clear();
    for (const [index, node] of this.#nodes.entries()) {
      this.#nodeKeyToIndex.set(entityKey(node.kind, node.id), index);
      const list = this.#nodeIdToIndices.get(node.id);
      if (list === undefined) {
        this.#nodeIdToIndices.set(node.id, [index]);
      } else {
        list.push(index);
      }
    }
    for (const [slot, edge] of this.#edges.entries()) {
      if (edge.alive) {
        this.#edgeKeyToSlot.set(entityKey(edge.kind, edge.id), slot);
      }
    }
  }

  #applyIdentityClosureMap(
    rows: readonly AcceleratorIdentityClosureRow[],
  ): void {
    this.#canonicalMap.clear();
    for (const row of rows) {
      this.#canonicalMap.set(entityKey(row.member_kind, row.member_id), {
        kind: row.class_kind,
        id: row.class_id,
      });
    }
  }

  #resolveCanonicalIndex(nodeIndex: number): number {
    const entry = this.#nodes[nodeIndex];
    if (entry === undefined) return nodeIndex;
    const mapped = this.#canonicalMap.get(entityKey(entry.kind, entry.id));
    if (mapped === undefined) return nodeIndex;
    const targetIndex = this.#nodeKeyToIndex.get(
      entityKey(mapped.kind, mapped.id),
    );
    return targetIndex ?? nodeIndex;
  }

  async hydrate(ctx: AlgorithmContext): Promise<void> {
    const engine = await this.ensureEngine();
    const snapshot = await readAcceleratorGraphSnapshot(ctx);

    // Sort visible nodes and edges in exact TypeGraph code-point order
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

    this.#nodes = sortedNodes.map((row) => ({
      id: row.id,
      kind: row.kind,
      alive: true,
    }));
    this.#applyIdentityClosureMap(snapshot.identityClosure);

    // Build preliminary node lookup so edges and canonical indices resolve in O(1)
    this.#nodeKeyToIndex.clear();
    this.#nodeIdToIndices.clear();
    for (const [index, node] of this.#nodes.entries()) {
      this.#nodeKeyToIndex.set(entityKey(node.kind, node.id), index);
      const list = this.#nodeIdToIndices.get(node.id);
      if (list === undefined) {
        this.#nodeIdToIndices.set(node.id, [index]);
      } else {
        list.push(index);
      }
    }

    // Ensure any canonical class referenced in identityClosure exists in vertex table
    // (only possible if a class representative differs from live rows)
    const filteredEdges: SnapshotEdgeEntry[] = [];
    for (const row of sortedEdges) {
      const fromIndex = this.#nodeKeyToIndex.get(
        entityKey(row.from_kind, row.from_id),
      );
      const toIndex = this.#nodeKeyToIndex.get(
        entityKey(row.to_kind, row.to_id),
      );
      if (fromIndex === undefined || toIndex === undefined) {
        continue;
      }
      filteredEdges.push({
        id: row.id,
        kind: row.kind,
        from: fromIndex,
        to: toIndex,
        alive: true,
        propsJson: row.props,
      });
    }
    this.#edges = filteredEdges;
    this.#edgeKeyToSlot.clear();
    for (const [slot, edge] of this.#edges.entries()) {
      this.#edgeKeyToSlot.set(entityKey(edge.kind, edge.id), slot);
    }

    const nodeCount = this.#nodes.length;
    const edgeCount = this.#edges.length;
    const nodeKinds = new Uint16Array(nodeCount);
    const canonicalNode = new Uint32Array(nodeCount);
    const vertexRank = new Uint32Array(nodeCount);
    const aliveWords = new BigUint64Array(wordCountFor(nodeCount));

    for (let index = 0; index < nodeCount; index++) {
      const node = this.#nodes[index];
      if (node === undefined) continue;
      nodeKinds[index] = this.#nodeKindToBit.get(node.kind) ?? 0;
      canonicalNode[index] = this.#resolveCanonicalIndex(index);
      vertexRank[index] = index;
      const wordIndex = Math.floor(index / 64);
      const bit = BigInt(index % 64);
      aliveWords[wordIndex] = (aliveWords[wordIndex] ?? 0n) | (1n << bit);
    }

    const edgeFroms = new Uint32Array(edgeCount);
    const edgeTos = new Uint32Array(edgeCount);
    const edgeKinds = new Uint16Array(edgeCount);
    const edgeWeights = new Float32Array(edgeCount);
    const edgeRanks = new Uint32Array(edgeCount);

    for (let index = 0; index < edgeCount; index++) {
      const edge = this.#edges[index];
      if (edge === undefined) continue;
      edgeFroms[index] = edge.from;
      edgeTos[index] = edge.to;
      edgeKinds[index] = this.#edgeKindToBit.get(edge.kind) ?? 0;
      edgeWeights[index] = 1;
      edgeRanks[index] = index;
    }

    const payload = buildCreatePayload({
      revision: snapshot.revision,
      nodeKinds,
      canonicalNode,
      vertexRank,
      aliveWords,
      edgeFroms,
      edgeTos,
      edgeKinds,
      edgeWeights,
      edgeRanks,
    });

    if (this.#handle !== 0n) {
      engine.drop(this.#handle);
    }
    this.#handle = engine.create(payload);
    this.#revision = snapshot.revision;
    this.#journalRowCount = snapshot.journalRowCount;
    this.#journalReady = snapshot.journalReady;
    this.#hydrations += 1;
    if (!this.#journalReady) {
      this.#lastFingerprint = await readAcceleratorLiveFingerprint(ctx);
    }
  }

  async sync(ctx: AlgorithmContext): Promise<void> {
    if (
      this.#handle !== 0n &&
      this.#engine !== undefined &&
      !this.#engine.isLatched
    ) {
      if (this.#syncMode === "manual") {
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
            this.#cacheHits += 1;
            return;
          }
          // Journal grew without advancing revision (e.g. non-revisionTracking writes)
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

      // Non-journaled store: check lightweight aggregate fingerprint
      const fingerprint = await readAcceleratorLiveFingerprint(ctx);
      if (fingerprintsEqual(this.#lastFingerprint, fingerprint)) {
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

    const currentNodes = await readAcceleratorNodesByKeys(ctx, [
      ...nodeKeyMap.values(),
    ]);
    const currentNodeSet = new Set(
      currentNodes.map((row) => entityKey(row.kind, row.id)),
    );
    const currentEdges = await readAcceleratorEdgesByKeys(ctx, [
      ...edgeKeyMap.values(),
    ]);
    const currentEdgeMap = new Map<string, AcceleratorEdgeRow>(
      currentEdges.map((row) => [entityKey(row.kind, row.id), row]),
    );

    if (identityChanged) {
      const closureRows = await readAcceleratorIdentityClosure(ctx);
      this.#applyIdentityClosureMap(closureRows);
    }

    const vertexUpserts: DeltaVertexUpsert[] = [];
    let addedNewVertex = false;

    for (const [key, ref] of nodeKeyMap) {
      const isAlive = currentNodeSet.has(key);
      let index = this.#nodeKeyToIndex.get(key);
      if (index === undefined) {
        if (!isAlive) continue;
        index = this.#nodes.length;
        this.#nodes.push({ id: ref.id, kind: ref.kind, alive: true });
        this.#nodeKeyToIndex.set(key, index);
        const list = this.#nodeIdToIndices.get(ref.id);
        if (list === undefined) {
          this.#nodeIdToIndices.set(ref.id, [index]);
        } else {
          list.push(index);
        }
        addedNewVertex = true;
      } else {
        this.#nodes[index] = { id: ref.id, kind: ref.kind, alive: isAlive };
      }
      vertexUpserts.push({
        u: index,
        kind: this.#nodeKindToBit.get(ref.kind) ?? 0,
        alive: isAlive,
        canonical: this.#resolveCanonicalIndex(index),
        rank: index,
      });
    }

    // If identity closure changed, refresh canonical pointers for all vertices
    if (identityChanged) {
      const updatedSet = new Set(vertexUpserts.map((item) => item.u));
      for (const [index, node] of this.#nodes.entries()) {
        if (updatedSet.has(index)) continue;
        vertexUpserts.push({
          u: index,
          kind: this.#nodeKindToBit.get(node.kind) ?? 0,
          alive: node.alive,
          canonical: this.#resolveCanonicalIndex(index),
          rank: index,
        });
      }
    }

    const edgeTombstones: number[] = [];
    const edgeAdds: DeltaEdgeAdd[] = [];
    let addedNewEdge = false;

    for (const [key] of edgeKeyMap) {
      const existingSlot = this.#edgeKeyToSlot.get(key);
      if (existingSlot !== undefined) {
        edgeTombstones.push(existingSlot);
        const previous = this.#edges[existingSlot];
        if (previous !== undefined) {
          this.#edges[existingSlot] = { ...previous, alive: false };
        }
        this.#edgeKeyToSlot.delete(key);
      }
      const row = currentEdgeMap.get(key);
      if (row !== undefined) {
        const fromIndex = this.#nodeKeyToIndex.get(
          entityKey(row.from_kind, row.from_id),
        );
        const toIndex = this.#nodeKeyToIndex.get(
          entityKey(row.to_kind, row.to_id),
        );
        if (fromIndex !== undefined && toIndex !== undefined) {
          const newSlot = this.#edges.length;
          this.#edges.push({
            id: row.id,
            kind: row.kind,
            from: fromIndex,
            to: toIndex,
            alive: true,
            propsJson: row.props,
          });
          this.#edgeKeyToSlot.set(key, newSlot);
          edgeAdds.push({
            from: fromIndex,
            to: toIndex,
            kind: this.#edgeKindToBit.get(row.kind) ?? 0,
            weight: 1,
            rank: newSlot,
          });
          addedNewEdge = true;
        }
      }
    }

    const vertexRankUpdates: RankUpdate[] = [];
    if (addedNewVertex) {
      const denseRanks = computeDenseVertexRanks(this.#nodes);
      for (const [index, denseRank] of denseRanks.entries()) {
        vertexRankUpdates.push({ index, rank: denseRank });
      }
    }

    const edgeRankUpdates: RankUpdate[] = [];
    if (addedNewEdge) {
      const denseEdgeRanks = computeDenseEdgeRanks(this.#edges);
      for (const [index, denseEdgeRank] of denseEdgeRanks.entries()) {
        edgeRankUpdates.push({ index, rank: denseEdgeRank });
      }
    }

    const payload = buildDeltaPayload({
      newRevision,
      vertexUpserts,
      edgeTombstones,
      edgeAdds,
      vertexRankUpdates,
      edgeRankUpdates,
    });
    engine.applyDelta(this.#handle, payload);
    this.#revision = newRevision;
    this.#journalRowCount = newJournalRowCount;
    this.#deltaSyncs += 1;
  }
}
