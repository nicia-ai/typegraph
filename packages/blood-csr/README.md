# `@nicia-ai/typegraph-blood-csr` (Experimental RFC)

> **Experimental RFC (`0.0.1-experimental.0`):** This package is an experimental prototype built to gather community
> feedback on in-memory WebAssembly graph acceleration for TypeGraph. APIs, binary snapshot layouts, and internal
> contracts may change without notice prior to stabilization.

`@nicia-ai/typegraph-blood-csr` is a zero-native-dependency **Semantic CSR Graph Accelerator** compiled from
[Blood](https://github.com/anomalyco/blood) (`v0.0.28`) to standalone WebAssembly (`wasm32-unknown-unknown`, SIMD128
enabled, **0 host imports**).

It plugs into TypeGraph's experimental `GraphAlgorithmAccelerator` seam (`withGraphAccelerator` / `withBloodCsr`) to
execute `pageRank`, `personalizedPageRank`, `weaklyConnectedComponents`, `labelPropagation`,
`stronglyConnectedComponents`, `findCycles`, `shortestPath`, `weightedShortestPath`, `reachable`, `neighbors`,
`canReach`, and `degree` — including full **Semantic Ontology (`subClassOf`, `implies`, `inverseOf`)** and
**Operational Identity (`sameAs` / `identityClosure`)** resolution — in sub-millisecond WASM across Node.js, browsers,
and **Cloudflare Durable Objects (`workerd`) / D1** where `CREATE TEMP TABLE` is banned and
`capabilities.graphAnalytics.supported` is `false`.

## Quick Start

### Node.js / Local SQLite

```typescript
import { createStore } from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { withBloodCsr } from "@nicia-ai/typegraph-blood-csr";

const { backend } = createLocalSqliteBackend();
await backend.bootstrapTables?.();

const baseStore = createStore(graph, backend, { revisionTracking: true });
const { store, accelerator } = withBloodCsr(baseStore);

// Executes in Blood WASM with ontology expansion and identity collapse:
const ranks = await store.algorithms.personalizedPageRank({
  edges: ["knows"],
  nodeKinds: ["Person"],
  expandOntology: true,
  resolveIdentity: true,
  seeds: [{ id: "alice", kind: "Person" }],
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

// Unlocks PageRank, PPR, WCC, CDLP, and semantic traversals inside Durable Objects:
const { store, accelerator } = withBloodCsr(rawStore, {
  wasmModule: bloodCsrWasm,
});

// Persist and cold-hydrate a .tgcsr snapshot from DO SQLite or R2:
const snapshot = accelerator.exportSnapshot();
await coldAccelerator.loadSnapshot(snapshot);
```

## Architecture

### 1. Two-Tier Semantic Double-CSR (Zero `std.Unsafe`)

Inside Blood (`packages/blood-csr/blood/`), every graph handle is stored behind a `std.hot` opaque `u64` handle with
no mutable globals and no `std.Unsafe`:

- **Dense Vertex Table (`0..N`):**
  - `node_kinds: Vec<u16>` — compact kind tag per vertex.
  - `canonical_node: Vec<u32>` — $O(1)$ `sameAs` identity closure target (`u -> canonical_node[u]`), paired with
    intrusive `class_head` / `class_next` linked lists for $O(\text{class size})$ incident-edge iteration across merged
    entities.
  - `vertex_rank: Vec<u32>` — total code-point order `(id, kind)` so every TypeGraph tie-break compiles to a single
    unsigned integer comparison.
  - `alive_words: Vec<u64>` — 1-bit-per-vertex liveness bitset for soft-deleted vertices.
- **Immutable Packed Base Double-CSR:**
  - Forward (`fwd_offsets`, `fwd_targets`, `fwd_edge_ids`, `fwd_kinds`, `fwd_weights`) and reverse (`rev_*`) CSR arrays
    sorted by `(kind, target, edge_id)` per vertex for cache-friendly scanning and SIMD128 sorted intersections.
- **Dynamic Delta Overlay:**
  - `tombstoned_edges: Vec<u64>` bitset plus per-vertex `delta_fwd` / `delta_rev` vectors absorb incremental OLTP
    mutations in $O(1)$ amortized time without shifting base CSR arrays.
  - `compact()` merges Base + Delta minus tombstones into a fresh sorted Double-CSR once `delta_edge_count` exceeds the
    compaction threshold (`4,096` edges by default).

### 2. 64-Bit Semantic Ontology Bitmasks

TypeGraph's `resolveSemanticEdgeMembers` computes the exact closure under `implies` (preserving orientation) and
`inverseOf` (flipping physical orientation) and projects it into `(fwd_edge_kind_mask: u64, inv_edge_kind_mask: u64)`
alongside `node_kind_mask: u64` (expanded through `subClassOf` / `equivalentTo`). Every edge in the inner loop checks
ontology membership in 2 CPU instructions. Graphs with more than 64 node or edge kinds transparently fall back to
TypeGraph's SQL engine rather than truncating silently.

### 3. `revisionChanges` Incremental Sync & `.tgcsr` Snapshots

- When the backend's `revisionChanges` journal is installed (`revisionChangesJournalReady()`), the sync manager tails
  `revision > watermark` entries and applies incremental vertex upserts, edge tombstones, edge additions, and identity
  updates via `csr_apply_delta` in $O(\Delta)$.
- On stores without the revision journal, `"auto"` mode checks a lightweight aggregate fingerprint before serving from
  cache; `"manual"` mode trusts a loaded `.tgcsr` snapshot with zero SQL round trips.
- The `.tgcsr` binary codec (`magic "TGCSR001"`, little-endian packed arrays) is wrapped in a self-contained
  `"TGCSRE01"` envelope carrying string dictionaries so Durable Objects can persist and cold-load from a single SQLite
  `BLOB` row or R2 object.

### 4. Trap-Proof ABI & WASM Latch Circuit Breaker

- Every `@export` function validates buffer bounds explicitly and returns typed status codes (`0 = ok`,
  `STATUS_BUFFER_TOO_SMALL`, `STATUS_NO_CONVERGENCE`, `STATUS_OSCILLATING`, `STATUS_SEARCH_LIMIT`, etc.).
- Every WASM call runs behind a latch circuit breaker: on any `WebAssembly.RuntimeError` trap, the latched WASM
  instance is discarded. Where the SQL backend supports the operation, the accelerator returns `{ handled: false }` for
  transparent fallback; where SQL lacks `graphAnalytics` (such as DO SQLite), a clean WASM instance is re-instantiated
  and re-hydrated once.

### 5. SIMD128 Primitives

- `csr_intersect_sorted_u32` and `csr_triangle_count` combine 4-wide `std.simd.u32x4` probing with galloping binary
  search for skewed adjacency lists as a building block for worst-case optimal joins (WCOJ).
- `f64_max_abs_diff` uses 2-wide `std.simd.f64x2` for PageRank convergence checks.

## Measured Performance & Footprint

All measurements below were captured on Apple Silicon (Node.js 24, `blood 0.0.28`, `wasm32-unknown-unknown` with
SIMD128).

### Binary Artifact Size

| Artifact | Size |
|---|---|
| `wasm/blood_csr.wasm` (raw) | **195,365 bytes (190.8 KiB)** |
| `wasm/blood_csr.wasm` (`gzip -9`) | **59,050 bytes (57.7 KiB)** |
| Host WASM imports | **0** |

### Raw WASM Scale & Memory

| Graph Size | Build CSR | WASM Memory | `.tgcsr` Snapshot | Export / Cold Import | `shortestPath` | `WCC` | `PPR (top-20)` |
|---|---|---|---|---|---|---|---|
| 10k nodes / 100k edges | 10.60 ms | 8.50 MiB | 3.24 MiB | 6.22 ms / 5.25 ms | 0.931 ms | 6.76 ms | 7.70 ms |
| 100k nodes / 1M edges | 78.76 ms | 75.13 MiB | 32.37 MiB | 45.41 ms / 28.82 ms | 2.020 ms | 65.94 ms | 37.27 ms |

### Head-to-Head vs. Local SQLite (1,000 nodes / 5,000 edges, `expandOntology: true`)

Initial SQLite hydration into Blood CSR took **32.12 ms**; subsequent cached queries run purely in WASM:

| Algorithm | SQLite (Portable SQL) | Blood WASM CSR | Speedup |
|---|---|---|---|
| `shortestPath` (ontology) | 4.38 ms | 0.292 ms | **15.0x** |
| `weightedShortestPath` | 9.54 ms | 2.682 ms | **3.6x** |
| `stronglyConnectedComponents` | 39.29 ms | 1.705 ms | **23.0x** |
| `labelPropagation` (10 rounds) | 378.16 ms | 4.059 ms | **93.2x** |
| `pageRank` (global) | 239.86 ms | 0.821 ms | **292.2x** |
| `weaklyConnectedComponents` | 249.99 ms | 0.693 ms | **360.9x** |
| `personalizedPageRank` | 657.33 ms | 1.393 ms | **471.8x** |
| Cloudflare DO SQLite (`workerd`) analytics | Refused (`UNSUPPORTED_BACKEND_CAPABILITY`) | **Sub-millisecond** | **Unlocked** |

## Rebuilding the WASM Artifact

The compiled `wasm/blood_csr.wasm` binary is committed so TypeScript/JavaScript users and CI do not need Blood
installed. To rebuild it after editing `blood/*.blood` (requires `blood` and `wasm-ld` on `PATH`):

```bash
pnpm --filter @nicia-ai/typegraph-blood-csr build:wasm
```

## Feedback & Open RFC Questions

1. **Snapshot persistence hook:** Should `withBloodCsr` accept an optional `snapshotStorage` adapter (for automatic DO
   SQLite / R2 checkpointing on compaction)?
2. **>64 kinds:** Is a 128-bit/dynamic bitset fallback inside WASM worth the extra inner-loop word check, or is
   transparent SQL fallback above 64 kinds preferable?
3. **WCOJ query integration:** Beyond algorithms, should `csr_intersect_sorted_u32` be wired into multi-hop triangle /
   cyclic pattern queries in `store.query()`?
