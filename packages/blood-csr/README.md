# `@nicia-ai/typegraph-blood-csr` (Experimental RFC)

> **Experimental RFC (`0.0.1-experimental.0`):** This package is an experimental prototype built to gather community
> feedback on in-memory WebAssembly graph and vector acceleration for TypeGraph. APIs, binary snapshot layouts, and
> internal contracts may change without notice prior to stabilization.

`@nicia-ai/typegraph-blood-csr` is a zero-native-dependency **Semantic CSR Graph + SIMD128 SQ8 Vector + Hybrid GraphRAG
Accelerator** compiled from [Blood](https://github.com/anomalyco/blood) (`v0.0.28`) to standalone WebAssembly
(`wasm32-unknown-unknown`, SIMD128 enabled, **0 host imports**).

It plugs into TypeGraph's experimental `GraphAlgorithmAccelerator` seam (`withGraphAccelerator` / `withBloodCsr`) to
execute:

- **12 Semantic Graph Algorithms:** `pageRank`, `personalizedPageRank`, `weaklyConnectedComponents`,
  `labelPropagation`, `stronglyConnectedComponents`, `findCycles`, `shortestPath`, `weightedShortestPath`, `reachable`,
  `neighbors`, `canReach`, and `degree` — with full **Semantic Ontology (`subClassOf`, `implies`, `inverseOf`)** and
  **Operational Identity (`sameAs` / `identityClosure`)** resolution.
- **In-Process SIMD128 SQ8 Vector Search (`accelerator.vectorSearch`):** Automatic discovery of TypeGraph
  `embedding(dims, { metric })` fields, quantized to 16-byte-aligned `i8` codes (`4x` memory reduction vs `float32`) and
  scored via WASM SIMD128 `std.simd.i8x16.sdot` across `cosine`, `l2`, and `inner_product` with ontology + identity
  filtering.
- **Fused Single-Call Hybrid GraphRAG (`accelerator.hybridGraphRag`):** Runs Stage 1 multi-modal seed fusion (SQ8 vector
  search + explicit/lexical seeds via RRF or weighted sum), Stage 2 Semantic Personalized PageRank, and Stage 3 induced
  subgraph + bounded witness path extraction in **one WASM invocation**, with optional single-batch SQL entity
  hydration (`hydrate: true`, default) or **0-SQL cold-loaded retrieval** (`hydrate: false`).
- **Zero-V8-Heap `.tgcsr` v2 (`"TGCSR002"`) Binary Snapshots:** All node/edge UTF-8 IDs, FNV-1a 64-bit open-addressing
  lookup tables, audited numeric edge weight columns, Double-CSR arrays, and SQ8 vector columns live inside Blood WASM
  linear memory — zero per-node/per-edge V8 mirrors, zero JSON envelopes, and ~15 KiB V8 heap delta on 10k-node cold
  loads inside **Cloudflare Durable Objects (`workerd`) / D1**.

## Quick Start

### Node.js / Local SQLite (Graph Algorithms + Vector Search + Hybrid GraphRAG)

```typescript
import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { withBloodCsr } from "@nicia-ai/typegraph-blood-csr";
import { z } from "zod";

const { backend } = createLocalSqliteBackend();
await backend.bootstrapTables?.();

const [baseStore] = await createStoreWithSchema(graph, backend, {
  revisionTracking: true,
});
const { store, accelerator } = withBloodCsr(baseStore);

// 1. Semantic Personalized PageRank in Blood WASM:
const ranks = await store.algorithms.personalizedPageRank({
  edges: ["knows"],
  nodeKinds: ["Person"],
  expandOntology: true,
  resolveIdentity: true,
  seeds: [{ id: "alice", kind: "Person" }],
});

// 2. SIMD128 SQ8 vector similarity search with ontology + identity resolution:
const similar = await accelerator.vectorSearch({
  query: queryEmbedding,
  k: 10,
  nodeKinds: ["Document"],
  expandOntology: true,
  resolveIdentity: true,
});

// 3. Fused single-call Hybrid GraphRAG (SQ8 seed fusion -> PPR -> subgraph + witness paths):
const rag = await accelerator.hybridGraphRag({
  query: queryEmbedding,
  seeds: [{ id: "doc_pinned", kind: "Document", weight: 1 }],
  fusion: "rrf",
  edges: ["cites"],
  expandOntology: true,
  resolveIdentity: true,
  topK: 10,
  maxBridgeHops: 2,
  hydrate: true, // single batched SQL read per table (or false for 0 SQL)
});
```

### Cloudflare Durable Objects (`workerd`)

In `workerd`, import the pre-compiled `.wasm` artifact statically and pass it via `wasmModule`:

```typescript
import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import {
  createSqliteBackend,
  tables,
} from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { withBloodCsr } from "@nicia-ai/typegraph-blood-csr";
import bloodCsrWasm from "@nicia-ai/typegraph-blood-csr/wasm";

const backend = createSqliteBackend(drizzle(state.storage), { tables });
const [rawStore] = await createAdapterStoreWithSchema(graph, backend);

// Unlocks PageRank, PPR, WCC, CDLP, SQ8 vectorSearch, and hybridGraphRag inside Durable Objects:
const { store, accelerator } = withBloodCsr(rawStore, {
  wasmModule: bloodCsrWasm,
});

// Export self-contained 16-byte-aligned "TGCSR002" binary snapshot (0 JSON, 0 V8 mirrors):
const snapshot = accelerator.exportSnapshot();

// Cold-hydrate in a fresh DO instance from SQLite BLOB or R2 and run 0-SQL GraphRAG:
const { accelerator: coldAccelerator } = withBloodCsr(rawStore, {
  wasmModule: bloodCsrWasm,
  syncMode: "manual",
});
await coldAccelerator.loadSnapshot(snapshot);
const coldRag = await coldAccelerator.hybridGraphRag({
  query: queryEmbedding,
  edges: ["cites"],
  expandOntology: true,
  hydrate: false,
});
```

## Architecture

### 1. Zero-V8-Heap WASM String Interning & Columnar Edge Weights (`blood/dict.blood`)

All per-node and per-edge state lives strictly inside Blood's WASM linear memory behind a `std.hot` opaque `u64` handle
(zero `std.Unsafe`, zero mutable globals):

- **WASM-Resident UTF-8 String Arena (`str_arena`):** Stores `graph_id`, kind names, node IDs, edge IDs, weight column
  names, and vector field names in a flat contiguous `Vec<u8>`, indexed by `node_id_offs`/`lens` and
  `edge_id_offs`/`lens`.
- **Open-Addressing FNV-1a 64-Bit Hash Tables:** `node_key_table` and `node_id_table` + `node_id_next` (cross-kind ID
  chains) provide $O(1)$ string-to-index lookup directly inside WASM (`csr_lookup_node`, `csr_lookup_nodes_by_id`),
  while `edge_key_table` is built **lazily** on first delta mutation or edge lookup (`csr_apply_delta`,
  `csr_lookup_edge`) so cold snapshot loads skip hashing every edge. `csr_decode_nodes` and `csr_decode_edges`
  batch-decode only the returned top-K entities with `u32` byte-length framing.
- **Audited Columnar Edge Weights:** Top-level numeric properties discovered from Zod edge schemas (plus any explicit
  `weightProperties` option) are stored in WASM as dense `f64` arrays paired with 1-byte validity tags (`WEIGHT_OK`,
  `WEIGHT_MISSING`, `WEIGHT_NON_NUMERIC`, `WEIGHT_NEGATIVE`, `WEIGHT_OUT_OF_RANGE`). `csr_audit_weight_column` validates
  in exact code-point ID order for 100% `InvalidEdgeWeightError` parity with SQL without retaining raw `propsJson` in
  V8. Undeclared dynamic `weightProperty` queries fall back lazily to a single dialect-portable SQL extract.

### 2. Two-Tier Semantic Double-CSR & 64-Bit Ontology Bitmasks (`blood/csr.blood`)

- **Dense Vertex Table (`0..N`):** `node_kinds: Vec<u16>`, `canonical_node: Vec<u32>` + intrusive `class_head` /
  `class_next` linked lists for $O(\text{class size})$ `sameAs` identity resolution, `vertex_rank: Vec<u32>` for
  deterministic code-point tie-breaks, and `alive_words: Vec<u64>` liveness bitset.
- **Immutable Packed Base Double-CSR + Dynamic Delta Overlay:** Forward (`fwd_*`) and reverse (`rev_*`) sorted CSR
  arrays absorb OLTP mutations via `tombstoned_edges` + `delta_fwd` / `delta_rev` in $O(1)$ amortized time via
  `csr_apply_delta` (keyed directly by UTF-8 strings) and auto-compact into packed CSR when `delta_edge_count` reaches
  `4,096`.
- **64-Bit Ontology Bitmasks:** TypeGraph's `resolveSemanticEdgeMembers` projects `subClassOf`, `implies`, and
  `inverseOf` closures into `(node_kind_mask, fwd_mask, inv_mask)` checked in 2 CPU instructions per edge. Graphs with
  more than 64 node or edge kinds fall back transparently to SQL.

### 3. Self-Contained 16-Byte-Aligned `.tgcsr` v2 (`"TGCSR002"`) Binary Snapshots (`blood/codec.blood`)

- Replaces the legacy `"TGCSRE01"` JSON envelope + `"TGCSR001"` format with a single flat binary containing a 64-byte
  header (`magic "TGCSR002"`), an 8-entry 16-byte-aligned section directory (`STR_ARENA`, `KINDS`, `VERTICES`,
  `FWD_CSR`, `REV_CSR`, `EDGE_META`, `WEIGHTS`, `VECTORS`), and 16-byte-aligned payload sections loaded via WASM SIMD128
  bulk vector copies (`i8x16`, `u32x4`, `f32x4`, `f64x2`) with lazy `edge_key_table` initialization.
- Zero `JSON.stringify`/`JSON.parse`, zero V8 mirrors, and strict trap-free bounds/alignment validation returning
  `STATUS_INVALID_SNAPSHOT` on malformed or truncated inputs.
- Includes zero-dependency Cloudflare R2 + Workers Cache API helpers (`saveSnapshotToR2AndCache`,
  `loadSnapshotFromCacheOrR2`) for ~6.8 ms PoP-cached cold loads in stateless Workers.

### 4. SIMD128 SQ8 Vector Index (`blood/vector.blood`) & Fused Hybrid GraphRAG (`blood/rag.blood`)

- **SQ8 Quantization (`4x` compression):** Automatically discovers `embedding(dims, { metric })` fields via TypeGraph's
  `resolveGraphVectorSlots` (with optional `vectorField` override; 0 SQL/memory overhead for non-vector graphs). Vectors
  are padded to a multiple of 16 (`stride = ceil(dims / 16) * 16`) and stored as `sq8_codes: Vec<i8>` (`[-127, 127]`),
  `vec_scale: Vec<f32>` (`max_abs / 127`), `vec_norm_sq: Vec<f32>`, and `has_vec_words: Vec<u64>`.
- **WASM SIMD128 `std.simd.i8x16.sdot` Kernel:** Scores 16 `i8` lanes per instruction into `i32x4` accumulators across
  `cosine`, `l2`, and `inner_product`, honoring TypeGraph's exact zero-norm cosine exclusion (stored and query),
  `minScore` filtering, `expandOntology` node-kind bitmasks, `resolveIdentity` canonical collapse, and incremental
  `revisionChanges` delta updates.
- **Single-Call `csr_hybrid_graph_rag` & $O(1/\epsilon)$ Local PPR:** Fuses Stage 1 vector + explicit seeds (RRF or
  weighted sum), Stage 2 Andersen–Chung–Lang Forward Push Local PPR (`approxEpsilon`, default `5e-4`; pass `0` for exact
  full-graph power iteration, also exposed standalone as `accelerator.localPersonalizedPageRank`), and Stage 3 single
  multi-source sparse forward BFS witness-path extraction (`maxBridgeHops`) + induced subgraph inside one WASM call,
  followed by optional **single-statement `UNION ALL` SQL entity hydration** (`hydrate: true`, 1 RTT on D1 / Postgres).

### 5. Trap-Proof ABI, Circuit Breaker & SIMD128 Graph Primitives

- Every `@export` validates buffer bounds explicitly and runs behind a latch circuit breaker that discards a trapped
  WASM instance and falls back to SQL (or re-instantiates once on backends without `graphAnalytics`, such as DO SQLite).
- `csr_intersect_sorted_u32` and `csr_triangle_count` use 4-wide `std.simd.u32x4` probing + galloping binary search;
  `f64_max_abs_diff` uses 2-wide `std.simd.f64x2` for PageRank convergence checks.

## Measured Performance & Footprint

### Binary Artifact Size

| Artifact | Size |
|---|---|
| `wasm/blood_csr.wasm` (raw) | **371,977 bytes (363.3 KiB)** |
| `wasm/blood_csr.wasm` (`gzip`) | **100,866 bytes (98.5 KiB)** |
| Host WASM imports | **0** |

### Local Scale Benchmarks (Apple Silicon, Node.js 24, `blood 0.0.28` SIMD128)

| Workload | `.tgcsr` v2 Size | Cold-Load | V8 `heapUsed` Delta | SQ8 `vectorSearch` | Local PPR (`O(1/ε)`) | Fused `hybridGraphRag` (0 SQL) |
|---|---|---|---|---|---|---|
| 10,000 nodes / 50,000 edges / 384-dim | 6.40 MiB | **0.97 ms** | **+15.6 KiB** | **1.22 ms** | **0.4 ms** | **2.19 ms** |
| 100,000 nodes / 1,000,000 edges | 32.4 MiB | **7.54 ms** | **< 32 KiB** | **17.64 ms** (384-dim) | **0.96 ms** (vs 77.2 ms exact) | — |

### Live Cloudflare Edge Benchmarks (Durable Objects SQLite & D1 + R2 / Cache API, `WNAM`)

Measured live on Cloudflare Workers using differential slope timing `(median(reps=N) - median(reps=1)) / (N - 1)` on a
semantic knowledge graph (`subClassOf`, `inverseOf`, `implies`, numeric `weight`, 384-dim SQ8 embeddings):

#### Cloudflare Durable Objects SQLite

| Workload / Operation (`expandOntology: true`) | Raw DO SQLite (SQL) | Blood WASM CSR (DO) | Speedup |
|---|---|---|---|
| **1k nodes / 5k edges / 384-dim** — Cold-load `.tgcsr` v2 BLOB (715 KiB) | 187.3 ms (SQL hydrate) | **3.79 ms** | **49×** |
| 1k/5k `shortestPath` (5 hops, `inverseOf`) | 9.36 ms | **0.131 ms** | **71×** |
| 1k/5k `weightedShortestPath` (`weight`) | 81.89 ms | **0.733 ms** | **112×** |
| 1k/5k `pageRank` / `ppr` / `wcc` / `cdlp` | Refused (`UNSUPPORTED_BACKEND_CAPABILITY`) | **0.49 – 6.61 ms** | **Unlocked** |
| 1k/5k `vectorSearch` (384-dim SQ8, top-10) | Unavailable | **0.298 ms** | **Unlocked** |
| 1k/5k `hybridGraphRag` (`hydrate: false` / `true`) | Unavailable | **0.626 ms / 1.37 ms** | **Unlocked** |
| **5k nodes / 25k edges / 384-dim** — Cold-load `.tgcsr` v2 BLOB (3.41 MiB) | 344.8 ms (SQL hydrate) | **10.28 ms** | **34×** |
| 5k/25k `localPersonalizedPageRank` (vs 5.19 ms exact) | Refused | **0.363 ms** | **Unlocked** |
| 5k/25k `vectorSearch` (384-dim SQ8, top-10) | Unavailable | **1.13 ms** | **Unlocked** |
| 5k/25k `hybridGraphRag` (`hydrate: false` / `true`) | Unavailable | **1.62 ms / 2.14 ms** | **Unlocked** |

#### Cloudflare D1 + R2 / Workers Cache API (1,000 nodes / 5,000 edges / 384-dim)

| Operation (`expandOntology: true`) | Raw D1 (Portable SQL) | Blood WASM CSR (Worker) | Speedup |
|---|---|---|---|
| Cold-load `.tgcsr` v2 (715 KiB): D1 SQL hydrate → R2 → PoP Cache API | 444.2 ms (SQL) / 145.3 ms (D1 BLOB) | **61.4 ms (R2) / 6.83 ms (Cache)** | **65×** |
| `degree` | 41.55 ms | **0.024 ms** | **1,731×** |
| `shortestPath` (5 hops, `inverseOf`) | 512.37 ms | **0.107 ms** | **4,788×** |
| `weightedShortestPath` (`weight`) | 3,615 ms | **0.222 ms** | **16,284×** |
| `localPersonalizedPageRank` | Refused (`UNSUPPORTED_BACKEND_CAPABILITY`) | **0.236 ms** | **Unlocked** |
| `hybridGraphRag` (`hydrate: false`, 0 SQL) | Unavailable | **0.417 ms** | **Unlocked** |
| `hybridGraphRag` (`hydrate: true`, 1 `UNION ALL` D1 RTT) | Unavailable | **44.33 ms** (42.3 ms D1 I/O) | **Unlocked** |

## Rebuilding the WASM Artifact

The compiled `wasm/blood_csr.wasm` binary is committed so TypeScript/JavaScript users and CI do not need Blood
installed. To rebuild it after editing `blood/*.blood` (requires `blood` and `wasm-ld` on `PATH`):

```bash
pnpm --filter @nicia-ai/typegraph-blood-csr build:wasm
```

## Feedback & Open RFC Questions

1. **Snapshot persistence hook:** Should `withBloodCsr` accept an optional `snapshotStorage` adapter (for automatic DO
   SQLite / R2 checkpointing on compaction)?
2. **Multi-vector columns:** `.tgcsr` v2 already supports `N` vector columns inside WASM; should `vectorSearch` /
   `hybridGraphRag` expose a `vectorField` query parameter when a graph declares multiple named embeddings?
3. **WCOJ query integration:** Beyond algorithms and GraphRAG, should `csr_intersect_sorted_u32` be wired into multi-hop
   triangle / cyclic pattern queries in `store.query()`?
