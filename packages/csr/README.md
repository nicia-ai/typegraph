# `@nicia-ai/typegraph-csr` (Experimental RFC)

> **Experimental RFC (`0.0.1-experimental.0`):** This package is an experimental prototype built to gather community
> feedback on in-memory WebAssembly graph and vector acceleration for TypeGraph. APIs, binary snapshot layouts, and
> internal contracts may change without notice prior to stabilization.

`@nicia-ai/typegraph-csr` is a zero-native-dependency **Semantic CSR Graph + SIMD128 BQ1/SQ8 Vector + Hybrid GraphRAG
Accelerator** shipped as standalone WebAssembly (`wasm32-unknown-unknown`, SIMD128 enabled, **0 host imports**; kernel
currently implemented in [Blood](https://github.com/anomalyco/blood) under `blood/`).

It plugs into TypeGraph's experimental `GraphAlgorithmAccelerator` seam (`withGraphAccelerator` / `withCsr`) to
execute:

- **12 Semantic Graph Algorithms:** `pageRank`, `personalizedPageRank`, `weaklyConnectedComponents`,
  `labelPropagation`, `stronglyConnectedComponents`, `findCycles`, `shortestPath`, `weightedShortestPath`, `reachable`,
  `neighbors`, `canReach`, and `degree` — with full **Semantic Ontology (`subClassOf`, `implies`, `inverseOf`)** and
  **Operational Identity (`sameAs` / `identityClosure`)** resolution.
- **Two-Stage BQ1 + SQ8 SIMD128 Vector Search (`accelerator.vectorSearch`):** Automatic discovery of TypeGraph
  `embedding(dims, { metric })` fields, packing 1-bit sign codes (`BQ1`, `32×` compression, `48 B` per 384-dim vector)
  and 8-bit quantized codes (`SQ8`, `4×` compression). Stage A scans `BQ1` via WASM SIMD128 `u64x2` popcount (zero
  `O(N)` allocations), and Stage B re-ranks the top candidates with exact `i8x16` dot-product — **0.80 ms** over
  100,000 × 384-dim vectors at **98.7% recall@10**.
- **`store.query()` & `store.batchOnce()` Recursive & WCOJ Cyclic/Diamond Pushdown:** Executes variable-length
  `.traverse(..., { recursive: ... })` via `csr_batch_traverse` (breaking PostgreSQL's 25-plan `maxRecursiveBatchPlans`
  ceiling: **200 recursive queries in 3.31 ms** with **0 recursive CTEs**) AND executes cyclic/diamond multi-hop
  patterns (triangles, diamonds, ReBAC permission joins) via **Worst-Case Optimal Join (WCOJ / Leapfrog Triejoin)**
  SIMD128 sorted intersections (`csr_wcoj_match`) in $O(E^{1.5})$ — hydrating all distinct matched nodes in **1 flat
  SQL `SELECT`**.
- **Bitemporal Valid-Time Time-Travel (`temporalIndex: true`) & `compareAt(t1, t2)`:** Indexes lossless half-open
  `[validFrom, validTo)` `i64` microsecond columns inside WASM (0 bytes when disabled), running all 12 graph
  algorithms, `vectorSearch`, `hybridGraphRag`, and `store.query().temporal("asOf", t)` at any timestamp in
  milliseconds — plus zero-SQL `accelerator.compareAt(t1, t2)` structural attribution (`addedNodes`/`removedNodes`,
  `addedEdges`/`removedEdges`, `topMovers`, and WCC `mergedComponents`/`splitComponents`).
- **Fused Single-Call Hybrid GraphRAG (`accelerator.hybridGraphRag`):** Runs Stage 1 multi-modal seed fusion (BQ1+SQ8
  vector search + explicit/lexical seeds via RRF or weighted sum), Stage 2 $O(1/\epsilon)$ Local PPR, and Stage 3 single
  multi-source sparse BFS witness-path extraction + induced subgraph in **one WASM invocation**, with optional
  single-statement `UNION ALL` SQL hydration (`hydrate: true`) or **0-SQL cold-loaded retrieval** (`hydrate: false`).
- **Turnkey Platform Wrappers & Zero-V8-Heap `.tgcsr` v2 Snapshots:** Drop-in helpers for **Cloudflare Durable Objects**
  (`createDurableObjectCsr`), **Cloudflare D1 + R2 / Cache API** (`saveSnapshotToR2AndCache` /
  `loadSnapshotFromCacheOrR2`), **PostgreSQL & PGlite** (`createPostgresCsr`), and **Neon Serverless / `neon-http`**
  (`createNeonCsr`).

## Quick Start

### Cloudflare Durable Objects (`createDurableObjectCsr`)

3-line setup with automatic chunked DO SQLite snapshot provisioning (`512 KiB` chunks), cold-start auto-load,
write-through dirty tracking on `store.nodes.*` / `store.edges.*` / `store.transaction()`, and off-request-path
`onAlarm()` persistence:

```typescript
import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import { createSqliteBackend, tables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { createDurableObjectCsr } from "@nicia-ai/typegraph-csr";
import csrWasm from "@nicia-ai/typegraph-csr/wasm";

const [rawStore] = await createAdapterStoreWithSchema(graph, createSqliteBackend(drizzle(state.storage), { tables }));
const csr = createDurableObjectCsr(rawStore, state.storage, { wasmModule: csrWasm, alarmDelayMs: 5_000 });

// Automatic cold-start load from DO SQLite BLOB chunks + 0-SQL clean reads + query pushdown:
const ranks = await csr.store.algorithms.personalizedPageRank({ edges: ["cites"], expandOntology: true, seeds: [{ id: "d0", kind: "Document" }] });
// Inside your Durable Object's alarm() handler:
await csr.onAlarm();
```

### Cloudflare D1 + R2 / Workers Cache API

```typescript
import { loadSnapshotFromCacheOrR2, saveSnapshotToR2AndCache, withCsr } from "@nicia-ai/typegraph-csr";
import csrWasm from "@nicia-ai/typegraph-csr/wasm";

const { store, accelerator } = withCsr(d1Store, { wasmModule: csrWasm, syncMode: "manual" });
await loadSnapshotFromCacheOrR2(accelerator, { bucket: env.SNAP_BUCKET, cache: caches.default, key: "graph.tgcsr" });
const rag = await accelerator.hybridGraphRag({ query, edges: ["mentions"], expandOntology: true, hydrate: true });
```

### PostgreSQL & PGlite (`createPostgresCsr` + `batchOnce()` 0-CTE Pushdown)

```typescript
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import { createPostgresCsr } from "@nicia-ai/typegraph-csr";

const pgStore = await createLocalPgliteStore(graph, { vector: false });
const { store, saveSnapshotToPostgres, loadSnapshotFromPostgres } = createPostgresCsr(pgStore);

// Execute 50–200+ recursive queries in ONE batchOnce() with 0 recursive CTEs (bypasses Postgres's 25-plan limit!):
const results = await store.batchOnce(() =>
  seedIds.map((id) =>
    store.query().from("Person", "p").whereNode("p", (p) => p.id.eq(id))
      .traverse("knows", "e").recursive({ maxHops: 2, depth: "hops" }).to("Person", "f")
      .select((ctx) => ({ id: ctx.f.id, name: ctx.f.name, hops: ctx.hops })),
  ),
);

// Driver-portable hex BYTEA snapshot persistence (PGlite, node-postgres, postgres.js, neon-http):
await saveSnapshotToPostgres();
await loadSnapshotFromPostgres();
```

### Neon Serverless & `neon-http` (`createNeonCsr`)

Unlocks whole-graph analytics (`pageRank`, `personalizedPageRank`, `weaklyConnectedComponents`, `labelPropagation`),
`vectorSearch`, `hybridGraphRag`, and `batchOnce()` recursive pushdown even on transactionless `neon-http` (where SQL
`CREATE TEMP TABLE` is unavailable), with optional Cloudflare R2 + Workers Cache API or PostgreSQL `BYTEA` snapshots:

```typescript
import { createNeonCsr } from "@nicia-ai/typegraph-csr";

const neon = createNeonCsr(neonHttpStore, { r2: env.SNAP_BUCKET, cache: caches.default });
const ranks = await neon.store.algorithms.pageRank({ edges: ["cites"], expandOntology: true });
const hits = await neon.accelerator.vectorSearch({ query, k: 10, prefilter: "auto" });
```

### Node.js / Local SQLite (`withCsr`)

```typescript
import { createStoreWithSchema } from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { withCsr } from "@nicia-ai/typegraph-csr";

const { backend } = createLocalSqliteBackend();
await backend.bootstrapTables?.();
const [baseStore] = await createStoreWithSchema(graph, backend, { revisionTracking: true });
const { store, accelerator } = withCsr(baseStore);

const similar = await accelerator.vectorSearch({ query, k: 10, nodeKinds: ["Document"], expandOntology: true });
const rag = await accelerator.hybridGraphRag({ query, edges: ["cites"], expandOntology: true, topK: 10, hydrate: true });
```

### Bitemporal `asOf` Time-Travel & `compareAt(t1, t2)` Structural Attribution

```typescript
const { store, accelerator } = withCsr(baseStore, { temporalIndex: true });

// Query any historical valid-time instant across algorithms, vectors, GraphRAG, and store.query():
const ranks2024 = await store.algorithms.pageRank({
  edges: ["knows"],
  temporalMode: "asOf",
  asOf: "2024-06-01T00:00:00.000Z",
});
const diff = await accelerator.compareAt("2024-06-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z", {
  mode: "pagerank",
  edges: ["knows"],
  topK: 10,
});
// diff.addedNodes, diff.removedEdges, diff.topMovers, diff.clusterEvents.{mergedComponents, splitComponents}
```

### WCOJ Cyclic & Diamond Pattern Pushdown (`store.query()`)

```typescript
import { expr } from "@nicia-ai/typegraph";

// Automatically executes via SIMD128 Leapfrog Triejoin in WASM + 1 flat SQL SELECT:
const triangles = await store.query()
  .from("Person", "a").whereNode("a", (a) => a.id.eq("hub_0"))
  .traverse("knows", "e1").to("Person", "b")
  .traverse("knows", "e2").to("Person", "c")
  .traverse("knows", "e3").to("Person", "a2")
  .where((ctx) => expr.eq(ctx.a2.id, ctx.a.id))
  .select((ctx) => ({ a: ctx.a.id, b: ctx.b.id, c: ctx.c.id }))
  .execute();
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

### 4. Two-Stage BQ1 + SQ8 SIMD128 Vector Index (`blood/vector.blood`) & Fused Hybrid GraphRAG (`blood/rag.blood`)

- **BQ1 + SQ8 Quantization (`32×` / `4×` compression):** Automatically discovers `embedding(dims, { metric })` fields via
  TypeGraph's `resolveGraphVectorSlots`. Stores both 16-byte-aligned 1-bit sign words (`bq1_words: Vec<u64>`, 48 bytes
  per 384-dim vector, packed into `TAG_VECTORS` with `SNAPSHOT_FLAG_HAS_BQ1`) and 16-byte-padded `sq8_codes: Vec<i8>`
  (`[-127, 127]`), `vec_scale`, `vec_norm_sq`, and `has_vec_words`.
- **Two-Stage SIMD128 Search (`prefilter: "auto" | "binary" | "none"`, `oversample`):** Under `"auto"` on cosine graphs
  with >4,096 vectors, Stage A scans `bq1_words` 128 dimensions per instruction via `std.simd.u64x2.popcount` with a
  fixed-size max-heap (zero `O(N)` allocations), and Stage B re-ranks only the `max(128, k * oversample)` candidates
  with exact `std.simd.i8x16.sdot`. Honors zero-norm cosine exclusion, `minScore`, `expandOntology`, and
  `resolveIdentity` identically across both modes.
- **Single-Call `csr_hybrid_graph_rag` & $O(1/\epsilon)$ Local PPR:** Fuses Stage 1 vector + explicit seeds (RRF or
  weighted sum), Stage 2 Andersen–Chung–Lang Forward Push Local PPR (`approxEpsilon`, default `5e-4`; pass `0` for exact
  full-graph power iteration, also exposed standalone as `accelerator.localPersonalizedPageRank`), and Stage 3 single
  multi-source sparse forward BFS witness-path extraction (`maxBridgeHops`) + induced subgraph inside one WASM call,
  followed by optional **single-statement `UNION ALL` SQL entity hydration** (`hydrate: true`, 1 RTT on D1 / Postgres).

### 5. `store.query()` & `store.batchOnce()` Recursive & WCOJ Pushdown (`src/query-pushdown.ts`)

- **Recursive Pushdown (`csr_batch_traverse`):** Evaluates arbitrary batches of variable-length traversals inside one
  WASM call using iterative zero-allocation DFS matching TypeGraph's exact SQL `WITH RECURSIVE` `UNION ALL` simple-path
  multiplicity, `cyclePolicy: "prevent" | "allow"`, `inverseOf` self-loop duplicate guard, and `includeIdentityMembers`
  frontier widening (falling back via `STATUS_FALLBACK` if output exceeds the safety tuple cap).
- **WCOJ Cyclic & Diamond Pushdown (`csr_wcoj_match`):** Detects cyclic/diamond multi-traversal patterns (triangles,
  diamonds, ReBAC joins via `.where((ctx) => expr.eq(...))` / `expr.neq(...)`) and intersects 2+ bound sorted adjacency
  lists via 4-wide SIMD128 `u32x4` galloping (`intersect_sorted_u32`) while preserving exact SQL `JOIN` parallel-edge
  multiplicity.
- All distinct matched nodes across the entire query or `batchOnce()` hydrate in **1 flat non-recursive SQL `SELECT`**
  (`= ANY($1)` on Postgres / `json_each` on SQLite), with `compareCodePoints` ordering (`NULLS FIRST|LAST`), `limit`,
  `offset`, and exact `ExecutableQuery` row mapping. `store.batchOnce()` is strictly all-or-nothing.

### 6. Bitemporal Valid-Time Index (`temporalIndex: true`) & Trap-Proof ABI

- When `temporalIndex: true` is enabled, parallel `i64` microsecond `[valid_from, valid_to)` columns are stored for
  every non-deleted node and edge (persisted in `.tgcsr` v2 via `SNAPSHOT_FLAG_HAS_TEMPORAL` and updated incrementally
  in `csr_apply_delta`; 0 bytes when disabled). Lossy sub-microsecond timestamps cleanly fall back to SQL, and
  `resolveIdentity: true` remains strictly refused on `asOf` reads.
- Every `@export` validates buffer bounds explicitly and runs behind a latch circuit breaker that discards a trapped
  WASM instance and falls back to SQL (or re-instantiates once on backends without `graphAnalytics`, such as DO SQLite
  or `neon-http`).

## Measured Performance & Footprint

### Binary Artifact Size

| Artifact | Size |
|---|---|
| `wasm/semantic_csr.wasm` (raw) | **443,077 bytes (432.7 KiB)** |
| `wasm/semantic_csr.wasm` (`gzip`) | **120,062 bytes (117.2 KiB)** |
| Host WASM imports | **0** |

### WCOJ Cyclic & Diamond Pushdown: SQLite & PGlite vs. WASM Leapfrog Triejoin

Measured on a 2,000-node / 7,747-edge skewed hub graph (10 hubs with degree ~350, Apple Silicon, Node.js 24):

| Pattern (`store.query()`, exact row-for-row SQL parity) | SQLite SQL | PGlite SQL (`ANALYZE`) | CSR WCOJ (SQLite / PGlite) | Speedup |
|---|---:|---:|---:|---:|
| Hub-pinned triangle (`deg=350`, 37 rows) | 9.09 ms | 14.12 ms | **0.64 ms / 1.23 ms** | **14.2× / 11.5×** |
| Full-graph triangles (all `a`, 630 rows) | 43.88 ms | 47.16 ms | **6.06 ms / 7.25 ms** | **7.2× / 6.5×** |
| Hub-pinned diamond (`b != c`, 3,724 rows) | 379.19 ms | 25.37 ms | **19.29 ms / 19.53 ms** | **19.7× / 1.3×** |

### Bitemporal Time-Travel & `compareAt(t1, t2)` (5,000 nodes / 25,000 edges)

| Operation (Temporal `.tgcsr` v2: 1.74 MiB, cold-load: 3.19 ms) | Raw SQLite (SQL) | Temporal WASM CSR | Speedup |
|---|---:|---:|---:|
| `pageRank({ temporalMode: "asOf", asOf: t1 })` | 360.60 ms | **2.70 ms** | **133.4×** |
| `compareAt(t1, t2)` (dual PageRank + dual WCC + structural diff, **0 SQL**) | Unavailable | **12.09 ms** | **Unlocked** |

### 100,000 × 384-Dim Vector Search: Exact SQ8 vs. Two-Stage BQ1 + SQ8 (Apple Silicon, Node.js 24)

| Mode (100,000 × 384-dim, `.tgcsr` v2+BQ1: 45.04 MiB, cold-load: 14.98 ms) | Median Latency | Recall@10 vs. Exact `f32` | Speedup |
|---|---:|---:|---:|
| Exact SQ8 (`std.simd.i8x16.sdot`, `prefilter: "none"`) | 14.19 ms | 98.7% | 1.0× |
| **Two-Stage BQ1 (`u64x2.popcount`) + SQ8 (`oversample: 16`)** | **0.80 ms** | **98.7%** | **17.7×** |
| **Two-Stage BQ1 (`u64x2.popcount`) + SQ8 (`oversample: 32`)** | **0.88 ms** | **98.7%** | **16.1×** |

### PGlite (PostgreSQL) `batchOnce()` Recursive Pushdown (0 Recursive CTEs)

| `store.batchOnce()` Workload (`maxHops: 2`) | Raw PGlite (SQL `WITH RECURSIVE`) | WASM CSR (1 WASM + 1 Flat SQL) | Speedup |
|---|---:|---:|---:|
| 25 recursive queries | 29.06 ms | **0.96 ms** | **30.3×** |
| 50 recursive queries | Refused (`ConfigurationError`: `maxRecursiveBatchPlans=25`) | **1.34 ms** | **Unlocked** |
| 200 recursive queries | Refused (`ConfigurationError`: `maxRecursiveBatchPlans=25`) | **3.31 ms** | **Unlocked** |

### Local Graph Scale Benchmarks (Apple Silicon, Node.js 24, `blood 0.0.28` SIMD128)

| Workload | `.tgcsr` v2 Size | Cold-Load | V8 `heapUsed` Delta | Local PPR (`O(1/ε)`) | Fused `hybridGraphRag` (0 SQL) |
|---|---|---|---|---|---|
| 10,000 nodes / 50,000 edges / 384-dim | 6.40 MiB | **0.97 ms** | **+15.6 KiB** | **0.4 ms** | **2.19 ms** |
| 100,000 nodes / 1,000,000 edges | 32.4 MiB | **7.54 ms** | **< 32 KiB** | **0.96 ms** (vs 77.2 ms exact) | — |

### Live Cloudflare Edge Benchmarks (Durable Objects SQLite & D1 + R2 / Cache API, `WNAM`)

Measured live on Cloudflare Workers using differential slope timing `(median(reps=N) - median(reps=1)) / (N - 1)` on a
semantic knowledge graph (`subClassOf`, `inverseOf`, `implies`, numeric `weight`, 384-dim SQ8 embeddings):

#### Cloudflare Durable Objects SQLite

| Workload / Operation (`expandOntology: true`) | Raw DO SQLite (SQL) | WASM CSR (DO) | Speedup |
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

| Operation (`expandOntology: true`) | Raw D1 (Portable SQL) | WASM CSR (Worker) | Speedup |
|---|---|---|---|
| Cold-load `.tgcsr` v2 (715 KiB): D1 SQL hydrate → R2 → PoP Cache API | 444.2 ms (SQL) / 145.3 ms (D1 BLOB) | **61.4 ms (R2) / 6.83 ms (Cache)** | **65×** |
| `degree` | 41.55 ms | **0.024 ms** | **1,731×** |
| `shortestPath` (5 hops, `inverseOf`) | 512.37 ms | **0.107 ms** | **4,788×** |
| `weightedShortestPath` (`weight`) | 3,615 ms | **0.222 ms** | **16,284×** |
| `localPersonalizedPageRank` | Refused (`UNSUPPORTED_BACKEND_CAPABILITY`) | **0.236 ms** | **Unlocked** |
| `hybridGraphRag` (`hydrate: false`, 0 SQL) | Unavailable | **0.417 ms** | **Unlocked** |
| `hybridGraphRag` (`hydrate: true`, 1 `UNION ALL` D1 RTT) | Unavailable | **44.33 ms** (42.3 ms D1 I/O) | **Unlocked** |

## Rebuilding the WASM Artifact

The compiled `wasm/semantic_csr.wasm` binary is committed so TypeScript/JavaScript users and CI do not need Blood
installed. To rebuild it after editing `blood/*.blood` (requires `blood` and `wasm-ld` on `PATH`):

```bash
pnpm --filter @nicia-ai/typegraph-csr build:wasm
```

## Feedback & Open RFC Questions

1. **Snapshot persistence hook:** Should `withCsr` accept an optional `snapshotStorage` adapter (for automatic DO SQLite
   / R2 checkpointing on compaction)?
2. **Multi-vector columns:** `.tgcsr` v2 already supports `N` vector columns inside WASM; should `vectorSearch` /
   `hybridGraphRag` expose a `vectorField` query parameter when a graph declares multiple named embeddings?
3. **WCOJ query integration:** Beyond algorithms and GraphRAG, should `csr_intersect_sorted_u32` be wired into multi-hop
   triangle / cyclic pattern queries in `store.query()`?
