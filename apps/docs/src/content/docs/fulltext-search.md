---
title: Fulltext Search
description: BM25-style fulltext search with hybrid retrieval for RAG applications
---

TypeGraph supports fulltext search directly in your SQLite or PostgreSQL
database — no external search service required. Combine it with semantic
search to get **hybrid retrieval**: the gold-standard pattern for RAG
applications.

## Overview

Vector search is great at finding *semantically* similar content, but it
misses exact matches: proper nouns, SKU numbers, code identifiers, rare
technical terms. Fulltext search handles those. Running both and fusing
the results with Reciprocal Rank Fusion typically beats either approach
alone.

**Key capabilities:**

- Declare `searchable()` string fields in your Zod schema
- Native BM25 ranking (SQLite FTS5) and `ts_rank_cd` (PostgreSQL tsvector)
- Google-style query syntax: quoted phrases, `-excluded`, `OR`
- `n.$fulltext.matches()` predicate composes with metadata filters and graph traversal
- Hybrid search via `$fulltext.matches()` + `.similarTo()` in one query, fused with RRF
- Tunable RRF via `.fuseWith({ k, weights })` on the query builder, or `store.search.hybrid({ fusion })`

## Use Cases

### Hybrid RAG

Combine exact-match retrieval with semantic similarity:

```typescript
const hits = await store.search.hybrid("Document", {
  limit: 10,
  vector: {
    fieldPath: "embedding",
    queryEmbedding: await embed(question),
  },
  fulltext: { query: question },
});

const context = hits.map((h) => h.node.content).join("\n\n");
```

### Multi-tenant fulltext with metadata filters

The most important composition — `$fulltext.matches()` in the same query as
any other predicate:

```typescript
const results = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext.matches("climate change", 20).and(d.tenantId.eq(tenant.id))
  )
  .select((ctx) => ctx.d)
  .execute();
```

### Authorised search via graph traversal

Only return documents the user is allowed to read:

```typescript
const results = await store
  .query()
  .from("User", "u")
  .whereNode("u", (u) => u.id.eq(currentUserId))
  .traverse("canRead", "e")
  .to("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches(userQuery, 10))
  .select((ctx) => ctx.d)
  .execute();
```

## Schema Design

### Declaring Searchable Fields

Use `searchable()` to mark string fields for fulltext indexing:

```typescript
import { defineNode, searchable } from "@nicia-ai/typegraph";
import { z } from "zod";

const Document = defineNode("Document", {
  schema: z.object({
    title: searchable({ language: "english" }),
    body: searchable({ language: "english" }),
    tenantId: z.string(),
    published: z.boolean(),
  }),
});
```

### Search field scope

Fulltext search addresses a node kind's declared searchable fields as one
indexed document. It has no public field selector. For the `Document` above,
`store.search.fulltext("Document", { query })` and `d.$fulltext.matches(query)`
search both `title` and `body`; their ranking is for that combined document.

| Search leg | Field scope |
| --- | --- |
| Fulltext | All declared `searchable()` fields on the selected kind |
| Vector | The embedding field named by `fieldPath` |
| Hybrid | Kind-wide fulltext plus the vector leg's selected `fieldPath` |

In `store.search.hybrid`, `vector.fieldPath` selects only the vector leg. It does
not restrict the fulltext leg to that field or to the source text used to produce
its embedding. An adapter must describe these scopes accurately rather than
presenting kind-wide matches as field-restricted fulltext results.

Post-filtering fulltext hits by a property does not implement field-restricted
search: omitted candidates cannot be recovered, scores still describe the
combined document, and paging and recall change. A future field selector needs
an explicit backend capability with defined indexing, ranking, and pagination
semantics; the current API provides no such selector.

Fulltext, vector, and hybrid indexes serve current-state search. Historical
views continue to refuse these search APIs; pinning a recorded or valid-time
coordinate does not turn a current index into a historical index.

### How Indexing Works

TypeGraph stores one fulltext row per node. When you create or update a
node, the values of every `searchable()` field are concatenated and
indexed as a single document. This single-document-per-node design lets a
single query find matches that span multiple source fields — a title hit
plus a body hit both contribute to the same score.

- **PostgreSQL**: the `typegraph_node_fulltext` table carries a
  `tsvector` column populated at INSERT time, with a GIN index.
- **SQLite**: the same shape is backed by an FTS5 virtual table with
  BM25 ranking.

Sync is automatic — the fulltext index stays in sync with node data
through every `create`, `update`, `upsert`, and `delete` (soft and hard).

### Searchable Options

```typescript
searchable({
  language: "english",  // Postgres regconfig / SQLite FTS5 tokenizer
})
```

- **`language`**: Postgres uses this as the `regconfig` for stemming
  (`english`, `spanish`, `french`, etc.). SQLite FTS5 tokenizer is fixed
  at table creation time, so the language is stored but treated as
  metadata.

### Adding `searchable()` to an Existing Graph

When you add `searchable()` to a field on a node kind that already has
rows in production, those pre-existing rows are not indexed until you
backfill the index:

```typescript
const stats = await store.search.rebuildFulltext();
console.log(
  `Upserted ${stats.upserted}, cleared ${stats.cleared}, ` +
    `skipped ${stats.skipped} across ${stats.kinds.length} kinds`,
);

if (stats.skippedIds && stats.skippedIds.length > 0) {
  console.warn("Nodes with corrupt props were skipped:", stats.skippedIds);
}

// For systemic corruption, raise the cap to collect the full list:
const forensic = await store.search.rebuildFulltext(undefined, {
  maxSkippedIds: 1_000_000,
});
```

`store.search.rebuildFulltext()` iterates nodes with keyset pagination on `id`
(stable under shared timestamps and light concurrent writes), transacts
per page, and cleans up stale fulltext rows for soft-deleted nodes.
Rebuild is a maintenance operation: concurrent hard-deletes between page
fetches can be missed by a single pass. Run during a maintenance window
for full consistency. Scope to a single kind with
`store.search.rebuildFulltext("Document")` to avoid scanning unrelated
data.

Also useful for:

- Recovering after a `DROP TABLE` / `TRUNCATE` of the fulltext table.
- Re-tokenizing after changing `language` on a `searchable()` field.
- Recovering from bulk inserts that bypassed the store layer.

### Checking Whether Search Is Ready

`store.search.rebuildFulltext()` fixes *content*. It cannot fix storage
that is missing, unattested, or provisioned at the wrong shape — and it
throws `StoreNotInitializedError` when it is, because the hot-path gate
refuses fulltext writes until both the deployment marker attests the shared
table and the graph-local activation marker admits this graph. To find out
which situation you are in without writing anything:

```typescript
const health = await store.probeContributions();
const fulltext = health.entries.find(
  (entry) => entry.contribution === "fulltext",
);

if (fulltext?.state !== "ready") {
  console.warn(`fulltext search is ${fulltext?.state}`, fulltext?.detail);
}
```

The probe writes nothing, so it is safe to call from a health check, on a
read path, or on a replica — which is the point: the alternative was to
run `store.repairContributions()`, a write with repair side effects, and
hope. When it reports `degraded`, escalate through the contribution health
ladder — probe, then `repairContributions()`, then
`rebuildContribution("fulltext")`, which is scoped to the calling graph: it
deletes and refills only that graph's rows in the shared fulltext table, and
drops and recreates the table itself only when no other graph has rows in
it. The three rungs, what each one writes, and when to stop are in
[Contribution health: probe, repair, rebuild](/troubleshooting#contribution-health-probe-repair-rebuild).

## Database Setup

### Initialization is required (boot via `createStoreWithSchema`)

Fulltext storage is **durably materialized once, at application boot**,
by `createStoreWithSchema`:

```typescript
// Run this once at startup — outside request handlers and transactions.
const [store] = await createStoreWithSchema(graph, backend);
```

`createStore(graph, backend)` is a synchronous, zero-I/O *attach*: it
does not create tables, repair DDL, or record that fulltext storage is
materialized. A fulltext read or write — a `searchable()` field write,
`store.search.fulltext()`, `store.search.hybrid()`,
`n.$fulltext.matches()`, `store.search.rebuildFulltext()`, or a
transaction that touches fulltext — against a database that was never
initialized throws `StoreNotInitializedError`. Use `createStore()` only
to attach to a database a prior `createStoreWithSchema` boot already
initialized. Graphs with no `searchable()` fields are unaffected.

### PostgreSQL

No extensions required. The built-in `tsvector` type and GIN indexes
work on every managed Postgres (RDS, Supabase, Neon, Cloud SQL, Aiven).

The fulltext table's DDL ships in `bootstrapTables()` and the migration
SQL. The first privileged `createStoreWithSchema` boot records one
deployment-scoped physical marker for that shared table plus a graph-local
activation marker. Later graphs reuse the physical attestation and need only
the DML activation write; fulltext operations require both markers (see above):

```typescript
import { generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

// Includes the fulltext table, tsvector column, GIN index, and pgvector
const migrationSQL = generatePostgresMigrationSQL();
```

### SQLite

No extensions required. FTS5 is compiled into the standard SQLite
distribution shipped with `better-sqlite3`, `libsql`, `bun:sqlite`, and
most other drivers. The FTS5 virtual table uses the
`porter unicode61 remove_diacritics 2` tokenizer.

## Querying

### `n.$fulltext.matches()` — The Query Predicate

`n.$fulltext.matches(query, k?, options?)` is a node-level fulltext
predicate. It's exposed on every `NodeAccessor`; at runtime it throws a
clear `UnsupportedPredicateError` if the node kind has no `searchable()`
fields, with a suggestion for how to fix the schema.

> **Visible in types, guarded at runtime.** `$fulltext` is present on every
> `NodeAccessor` at the TypeScript level for simplicity — a type-level
> brand would not survive modifiers like `.min(1).optional()`. The runtime
> check is the single source of truth: adding a `searchable()` field is
> what makes `.matches()` actually work. A query that type-checks can still
> throw `UnsupportedPredicateError` the first time it runs if no field
> was declared searchable.

```typescript
store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches("climate change"))
  .select((ctx) => ctx.d)
  .execute();
```

It compiles to a JOIN against the fulltext index, adds an ORDER BY on
relevance rank, and applies the top-k limit — all in a single SQL
statement that composes with every other query-builder feature.

**`k` vs `limit`**: `k` (the second positional arg) is the top-k cap
applied **inside the fulltext CTE** — how many candidates to pull from
the index before outer filtering and fusion. It defaults to `50`, which
is fine for single-predicate use. `.limit()` on the query controls the
**final result count**. When feeding into RRF (`store.search.hybrid` or
`.fuseWith()`), pass a larger `k` per predicate (e.g. 200) so there are
enough candidates for the fused ranking to be meaningful.

Traversal happens after candidate generation. A candidate can therefore fan
out into several match rows. Use query-level `.where((ctx) => ...)` to filter
those completed rows, then apply an explicit `.orderBy()` and `.limit()` for
the final result. The final order does not change which nodes entered the
top-k candidate set, and the final limit counts match rows rather than distinct
source nodes.

Match rows come in relevance order, then the `.orderBy()` terms, then the
row's identity, so rows tied on relevance have one order on every terminal.
`paginate()`, `page()` and `stream()` read exactly the rows `execute()` returns
in that order, with or without an `.orderBy()`; see
[Paging a full-text, vector or hybrid query](/queries/execute#paging-a-full-text-vector-or-hybrid-query).

A search predicate also composes with `groupBy()` and `aggregate()`. The top-k
candidates are grouped like any other matches, and the groups are ordered by
their best member under the backend's native scoring: the highest rank for
fulltext, the smallest distance for `similarTo()`, the highest fused score for
hybrid. Native scores differ between engines (SQLite's BM25 and PostgreSQL's
`ts_rank_cd` can rank the same documents differently), so the rule is the
same on every backend but the ranks it reads are not. `.orderBy()` terms,
including ones naming an `aggregate()` key, break ties between groups, and a
hybrid group still tied after them falls back to its smallest node id in byte
order on every backend. `.limit()` counts groups. Every terminal selects the same
groups in the same order: `execute()`, `first()`, `executeOn()`, `prepare()`,
`count()`, `exists()`, `store.batchOnce()` and `asRelation()`; groups tied on
every ordering term can come in either order on any of them. On a relation
built from a search query, an `orderBy()` added after `asRelation()` breaks
the ties the query's own ordering leaves, and `distinct()` orders each distinct row by its most
relevant occurrence.

```typescript
const categories = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches("climate change", 100))
  .groupBy("d", "category")
  .aggregate({ category: field("d", "category"), matches: count("d") })
  .orderBy("matches", "desc")
  .execute();
```

### Query Modes

```typescript
d.$fulltext.matches("climate -warming", 10, { mode: "websearch" })
//       Google-style: quoted phrases, -excluded terms, OR operator

d.$fulltext.matches("climate change", 10, { mode: "phrase" })
//       Exact phrase match

d.$fulltext.matches("climate change", 10, { mode: "plain" })
//       All terms must appear (implicit AND), no special syntax

d.$fulltext.matches("climate & !warming", 10, { mode: "raw" })
//       Dialect-native syntax (tsquery on Postgres, FTS5 on SQLite)
```

**When to use each:**

| Mode | Best For | Example |
|------|----------|---------|
| `websearch` (default) | User-facing search boxes | `"climate change" -hoax OR warming` |
| `phrase` | Proper nouns, exact quotes | `"New York Times"` |
| `plain` | Programmatic queries | `climate change` |
| `raw` | Advanced users who know the dialect syntax | `climate<->change` |

### Composing with Filters

Fulltext is just another predicate — combine with `.and()`:

```typescript
store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext
      .matches("machine learning", 20, { mode: "websearch" })
      .and(d.published.eq(true))
      .and(d.publishedAt.gte("2024-01-01T00:00:00.000Z"))
      .and(d.tenantId.eq(tenant))
  )
  .select((ctx) => ctx.d)
  .execute();
```

### Composing with Graph Traversal

`$fulltext.matches()` works inside any traversal:

```typescript
// Find documents matching "climate" that were written by someone I follow
const results = await store
  .query()
  .from("Person", "me")
  .whereNode("me", (p) => p.id.eq(currentUserId))
  .traverse("follows", "f")
  .to("Person", "author")
  .traverse("authored", "a", { direction: "in" })
  .to("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches("climate", 10))
  .select((ctx) => ({
    title: ctx.d.title,
    author: ctx.author.name,
  }))
  .execute();
```

On an `optionalTraverse()` target, `$fulltext.matches()` filters the optional side and keeps every
start row: a start row with no matching target comes back once with that side absent, and sorts after
every matched row. See [Optional Traversals](/queries/traverse#optional-traversals).

### Hybrid Search (Query Builder)

Use `$fulltext.matches()` and `.similarTo()` in the same query and
TypeGraph automatically fuses the two signals with Reciprocal Rank Fusion
at the SQL layer:

```typescript
const results = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext
      .matches("renewable energy", 50)
      .and(d.embedding.similarTo(queryVector, 50))
      .and(d.tenantId.eq(tenant))
  )
  .select((ctx) => ctx.d)
  .limit(10)
  .execute();
```

The compiled SQL builds two CTEs (one for the vector side, one for the
fulltext side), orders each by relevance, and the outer query sorts by
`1/(60 + rank_vector) + 1/(60 + rank_fulltext)`. One round-trip, fully
composable with any other predicate.

### Tuning RRF

Defaults (k=60, equal weights) suit most workloads. Bias toward fulltext
for exact-match queries, toward vectors for conceptual queries:

```typescript
store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext
      .matches("renewable energy", 50)
      .and(d.embedding.similarTo(queryVector, 50))
      .and(d.tenantId.eq(tenant))
  )
  .fuseWith({ k: 60, weights: { vector: 1.0, fulltext: 1.5 } })
  .select((ctx) => ctx.d)
  .limit(10)
  .execute();
```

`.fuseWith()` throws at compile time if the query lacks either a
`.similarTo()` or a `$fulltext.matches()`, or has a recursive traversal. Validation rejects non-finite
or negative `k`/weights. The same shape is accepted by
`store.search.hybrid({ fusion })` and validated by the same function on
both paths.

### Hybrid Search (Store API)

For tunable RRF parameters, use `store.search.hybrid()`. On the built-in
backends this runs as a **single SQL statement** — both sources, RRF
fusion, and node hydration composed together — so a hybrid query costs one
round trip instead of three. The saving scales with per-statement cost:
decisive on serverless HTTP drivers, Cloudflare D1 / Durable Objects, and
remote databases; on a local low-latency connection the two paths are
within a few milliseconds of each other. (Kind expansions via
`expansion`, and custom backends without the composed statement,
transparently use a multi-statement path with identical results.)

```typescript
const results = await store.search.hybrid("Document", {
  limit: 10,
  vector: {
    fieldPath: "embedding",
    queryEmbedding: await embed(question),
    metric: "cosine",
    k: 50,          // Candidates to retrieve from vector
  },
  fulltext: {
    query: question,
    k: 50,          // Candidates to retrieve from fulltext
    includeSnippets: true,
  },
  fusion: {
    method: "rrf",
    k: 60,          // RRF constant (classic default)
    weights: {
      vector: 1.0,
      fulltext: 1.5,  // Weight fulltext higher for exact-match workloads
    },
  },
});
```

Each hit carries sub-scores from both halves so you can debug ranking:

```typescript
for (const hit of results) {
  console.log(hit.node.title, hit.score);
  console.log("  vector rank:", hit.vector?.rank);
  console.log("  fulltext rank:", hit.fulltext?.rank);
  console.log("  snippet:", hit.fulltext?.snippet);
}
```

### Fulltext-Only Store API

For quick fulltext lookups that don't need the query builder:

```typescript
const hits = await store.search.fulltext("Document", {
  query: "quarterly earnings",
  limit: 10,
  mode: "websearch",
  includeSnippets: true,
});

for (const hit of hits) {
  console.log(hit.node.title, hit.score, hit.snippet);
}
```

#### Options reference

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `query` | `string` | — *(required)* | User-supplied query string. Parsed according to `mode`. |
| `limit` | `number` | — *(required)* | Max rows to return. Must be a positive integer. |
| `mode` | `"websearch" \| "phrase" \| "plain" \| "raw"` | `"websearch"` | Parser for `query`. See [Query Modes](#query-modes). |
| `language` | `string` | the kind's declared language | Override the stemming/tokenization language for this query. By default the query is parsed with the language the kind's `searchable()` fields declare — a plan-time constant, which is what lets PostgreSQL serve the match from the `tsv` GIN index (a per-row language reference makes the tsquery non-constant and forces a scan). Postgres only — SQLite FTS5's tokenizer is fixed at table-create time and a per-query override throws. |
| `minScore` | `number` | *(none)* | Drop hits whose backend-native score is below this threshold. Score units depend on the strategy. |
| `includeSnippets` | `boolean` | `false` | Return a highlighted `<mark>…</mark>` snippet per hit. Noticeably slower than plain search — request only for final-page results. |
| `where` | `(accessor) => Predicate` | *(none)* | Property predicate compiled into the search statement's candidate set — the engine ranks only matching rows, so a filter never shrinks results below `limit` when enough matches exist (libSQL DiskANN: bounded by its 4× over-fetch). Same accessor and semantics as `store.nodes.<kind>.find({ where })`. |
| `offset` | `number` | `0` | Rank-relative pagination: skip the first `offset` ranked hits. |
| `expansion` | `"exact" \| "subclasses"` | `"exact"` | `"subclasses"` also searches `subClassOf` descendant kinds and merges their scores into one ranking. |

`search()`'s `expansion` stays **opt-in** and defaults to `"exact"` —
a deliberate asymmetry with the query builder's `from()`/`to()`, which
default to `expansion: "subclasses"`, and `search()` does not follow
`queryDefaults.expansion` either. An expanded search can be refused where an
expanded query never is. A subclass that omits the searched field holds no
value there and is skipped, but one that redeclares the field without
`searchable()` (or, for a vector search, with an `embedding()` tag that
differs from its parent's) is refused because its rows are not in the index
the search reads, and a vector search across kinds refuses kinds that
declare different metrics (see [Semantic Search](/semantic-search)). If the
default expanded, adding such a subclass would turn a search call that works
today into a refusal. Opting in keeps that a decision made at the call.
[Scope at a glance](/queries/source#scope-at-a-glance) lists the default
scope of every query, collection and search surface side by side. A subclass
only a persisted [graph extension](/graph-extensions) declares is searched like
any other under `expansion: "subclasses"`, because the hit type is widened
whatever the compile-time graph declares (see below).

An expansion that would silently miss rows is refused rather than
under-returned, exactly where `$fulltext.matches()` refuses the same alias: if
a subclass redeclares a `searchable()` field without `searchable()`, its text
is not in the index, so `expansion: "subclasses"` throws `ConfigurationError`
(`SEARCH_EXPANSION_KIND_UNINDEXED`) naming the kind. The same holds for an
exact search of a kind that declares no `searchable()` field at all: it is
refused rather than returning nothing, as `$fulltext.matches()` refuses the
same alias. A subclass that merely omits the field holds no text there and is
searched as usual. Passing the
removed `includeSubClasses` option from untyped code is refused
(`QUERY_ALIAS_EXPANSION_INVALID`) rather than ignored.

A hit's type follows the stated axis. With `"exact"` (stated or omitted),
`hit.node` is the searched kind exactly. With `expansion: "subclasses"`,
`hit.node` keeps the searched kind's properties while its `kind` widens to
`string` and its `NodeId` brand widens, exactly as a
`from(kind, alias, { expansion: "subclasses" })` alias does: the row may be a
subclass, so its id is not accepted by the searched kind's own `update()`.
This holds even for a kind no compile-time subsumption relation names, since
a persisted extension can still subclass it. Narrowing `hit.node.kind` does
not narrow `hit.node` itself: the hit carries no correlation between its
`kind` and its id brand, so `hit.node.id` stays unaccepted by the narrowed
kind's collection. To work with one concrete kind, narrow the kind and resolve
the hit as a reference with
[`store.getNodeByRef`](/schemas-stores#storegetnodebyrefreference), which
types a literal-kind reference as that kind's node. An `expansion` value that
is not a literal at the call site (a variable typed `"exact" | "subclasses"`,
or an options value typed `FulltextSearchOptions` that a wrapper forwards)
also types the hit in the widened form.

```typescript
const hits = await store.search.fulltext("Content", {
  query: "climate",
  limit: 10,
  expansion: "subclasses",
});

for (const hit of hits) {
  hit.node.title; // typed: every subclass satisfies Content's properties
  hit.node.kind; // string — "Content", or any of its subclasses
  if (hit.node.kind === "Article") {
    // Node<typeof Article> | undefined
    const article = await store.getNodeByRef({
      kind: hit.node.kind,
      id: hit.node.id,
    });
  }
}
```

The same three options are available on `store.search.vector` and
`store.search.hybrid` (where `where` and `expansion` apply to both
halves). Search always follows current-read semantics: tombstoned nodes and
nodes outside their validity window never rank.

Returned hits are `FulltextSearchHit<Node<K>>` with `node`, `score`
(higher = more relevant), `rank` (1-based), and `snippet` (when
requested). Under `expansion: "subclasses"`, `Node<K>` is the widened form
described above.

## Reciprocal Rank Fusion

RRF is the de facto standard for combining ranked lists from multiple
retrievers. The formula:

```text
score(doc) = Σ weight_source / (k + rank_source)
```

Where `k` is the RRF constant (classic default: 60), `rank_source` is
the document's 1-based ordinal rank in each source, and `weight_source`
lets you bias toward one retriever.

**Why it works:** RRF is rank-based, not score-based. It doesn't care
that vector distances are in `[0, 2]` while BM25 scores are
unbounded — it only cares about ordinal position. That makes it robust
to heterogeneous score distributions across retrievers.

**Tuning tips:**

- Over-fetch from each side (default: 4× the requested limit). More
  candidates per source = better recall.
- Bump `weights.fulltext` higher when exact matches matter (names, IDs,
  proper nouns). Bump `weights.vector` for conceptual queries.
- Leave `k = 60` alone unless benchmarks show otherwise.

## Best Practices

### All Searchable Fields Share One Index

TypeGraph indexes all `searchable()` fields on a node as one document
(see [How Indexing Works](#how-indexing-works)). There's a single
`n.$fulltext` accessor per node — `searchable()` declarations on
individual fields are what bring it into existence and what determine
which text gets indexed.

### Use `includeSnippets` Sparingly

Highlighting (`ts_headline` on Postgres, `snippet()` on SQLite) is
noticeably slower than plain search. Request it only for final-page
results, not for large over-fetch pools.

### Pair with a Reranker for Top Quality

RRF is a strong baseline, but production RAG systems typically add a
cross-encoder reranker (Cohere Rerank, `bge-reranker`, etc.) as a final
stage. TypeGraph gives you the candidate set — the reranker picks the
winning order:

```typescript
const candidates = await store.search.hybrid("Document", {
  limit: 50,                 // Over-fetch for reranker
  vector: { fieldPath: "embedding", queryEmbedding },
  fulltext: { query },
});

const reranked = await cohere.rerank({
  query,
  documents: candidates.map((c) => c.node.content),
  top_n: 10,
});
```

### Filter Before You Fuse

Applying predicates via `.and()` shrinks the candidate pool before the
fusion ORDER BY, which improves both latency and ranking quality — there
are fewer irrelevant candidates competing for top positions:

```typescript
// Fast: tenant filter applied inside each CTE
.whereNode("d", (d) =>
  d.$fulltext.matches(query, 50)
    .and(d.embedding.similarTo(queryVec, 50))
    .and(d.tenantId.eq(tenant))
)

// Slow: tenant filter applied AFTER fusion
.whereNode("d", (d) =>
  d.$fulltext.matches(query, 5000)
    .and(d.embedding.similarTo(queryVec, 5000))
)
// ...then filter results in JS
```

## Limitations

### One Fulltext Predicate Per Query

A single query can contain at most one `$fulltext.matches()` predicate.
This mirrors the constraint on `.similarTo()` and keeps the RRF fusion
model well-defined. If you need to search multiple terms, combine them
into one query string using websearch mode:

```typescript
// Good
d.$fulltext.matches("climate change OR global warming", 20)

// Rejected (at query-build time, not by the type checker)
d.$fulltext.matches("climate", 10).and(d.$fulltext.matches("warming", 10))
```

This invariant is enforced when the query is compiled
(`UnsupportedPredicateError`), not by TypeScript — so a surprising
second `.matches()` call surfaces as a runtime error the first time
the query runs.

### No `.matches()` Under OR or NOT

Fulltext predicates must appear at top level or inside AND groups. They
rewrite query structure (adding a CTE and ORDER BY) in a way that isn't
compatible with disjunction or negation semantics.

### Not on a Recursive Traversal

`$fulltext.matches()` on an alias a recursive traversal (`recursive()`, `parts()` or `wholes()`)
walks from or to is refused with `UnsupportedPredicateError` (`details.reason` is
`"recursive_traversal"`) when the query is compiled, before any statement runs. The predicate selects
a ranked top-k match set and orders the rows by relevance, and a recursive statement has no relevance
ranking to apply either through. A one-hop traversal (`minHops` and `maxHops` both 1, with no `depth`, `path` or
`stopExpansion()`) that is the query's only traversal compiles to a fixed step and applies the
predicate. A fixed traversal chained with a recursive one applies it on its own aliases as a filter
only: it keeps the top-k matches, but the completed rows follow `orderBy()` alone, not relevance, and
`.fuseWith()` is refused on any query with a recursive traversal. Otherwise, or to rank, run the
search in a separate query and constrain the walk with the matched ids (`id.in(ids)`).
`.similarTo()` behaves the same way. See [Recursive traversal limitations](/queries/recursive#limitations).

### Not in `having()` or `whereEdge()`

A relevance predicate is applied only as a `whereNode()` match constraint on a node alias.
`having()` and `whereEdge()` refuse `$fulltext.matches()` or `.similarTo()` anywhere in the predicate
they are given, including one reused from a `whereNode()` call or nested under `.not()`, with
`UnsupportedPredicateError` when they are called (`details.reason` is `"having"` or
`"edge_predicate"`).

### Tokenizer Is Fixed on SQLite

FTS5 tokenizer options are set at CREATE VIRTUAL TABLE time. TypeGraph
ships with `porter unicode61 remove_diacritics 2` — a solid default for
English and accented Latin-script languages. For CJK or other tokenizers,
create the fulltext table manually with your preferred options.

### No Per-Field Weighting

All searchable fields on a node contribute equally to the combined
document. Postgres `setweight()`-style per-field bias is a planned
extension; today, structure your fields to put the most important text
first or split high-weight content into a dedicated kind. This
limitation applies even when you [swap in a custom
`FulltextStrategy`](#custom-fulltext-strategies) — TypeGraph
concatenates searchable fields into one `content` string before handing
it to the strategy.

## Custom Fulltext Strategies

`createPostgresBackend(db, { fulltext })` and
`createSqliteBackend(db, { fulltext })` accept a `FulltextStrategy`
that owns the **entire** fulltext pipeline — DDL, INSERT/UPSERT
(single + batch), DELETE (single + batch), MATCH condition, rank
expression, and snippet generation. The same strategy flows through
`store.search.fulltext()`, `store.search.hybrid()`,
`$fulltext.matches()` in the query builder,
`store.search.rebuildFulltext()`, and `bootstrapTables()` DDL.

Use this when the built-in `tsvector` isn't the right fit — for
example, BM25 inside Postgres (ParadeDB / `pg_search`), trigram
similarity (`pg_trgm`), or fulltext optimized for CJK languages
(`pgroonga`).

Most SQLite users should leave the default `fts5Strategy` in place.

### Constraints on alternate strategies

Before implementing a strategy, know what the abstraction does **not**
let you change today:

- **Side table is mandatory.** Every strategy writes one row per
  `(graph_id, node_kind, node_id)` to a dedicated fulltext table. A
  strategy cannot skip the side table and index a column on the main
  nodes table directly (e.g. a GIN trigram index on
  `typegraph_nodes.props`). Strategies *can* choose the column layout,
  index type, and any computed projection inside that side table.
- **Content is pre-concatenated.** TypeGraph joins every
  `searchable()` field value with `\n` before the strategy sees it —
  `UpsertFulltextParams.content` is a single string. Per-field
  indexing (`setweight`, per-column BM25 boosts, pgroonga
  per-column weights) is not plumbed through today; a richer
  per-field payload is planned but not yet part of the public
  strategy contract.
- **One language per row.** When a node has multiple `searchable()`
  fields with different `language` values, the first field's
  language wins and is recorded on the row. TypeGraph emits a
  one-time warning per conflicting schema; true multilingual
  indexing needs a dedicated node kind per language.

### Strategy skeleton

The `FulltextStrategy` contract and every type referenced by it are exported
from the Drizzle-free backend-authoring entrypoint.
Fields below are the minimum surface; see
`src/query/dialect/fulltext-strategy.ts` in the TypeGraph source for
`tsvectorStrategy` and `fts5Strategy` as full references.

```typescript
import {
  sql,
  type FulltextStrategy,
  type SqlFragment,
} from "@nicia-ai/typegraph/backend";

/**
 * Example: a trigram-based strategy on top of pg_trgm. Illustrative —
 * not production code. pg_trgm supports plain-term matching only, so
 * `supportedModes` advertises `"plain"` and rejects everything else at
 * compile time.
 */
export const pgTrgmStrategy: FulltextStrategy = {
  name: "pg_trgm",
  supportedModes: ["plain"],
  supportsSnippets: false,        // no native highlight; emit NULL snippet
  supportsPrefix: false,          // trigram similarity, not prefix
  supportsLanguageOverride: false,
  languages: ["simple"],

  matchCondition(table, query) {
    return sql`${sql.identifier(table)}."content" % ${query}`;
  },

  rankExpression(table, query) {
    return sql`similarity(${sql.identifier(table)}."content", ${query})`;
  },

  snippetExpression() {
    // `supportsSnippets: false` — callers get NULL and skip the field.
    return sql`NULL`;
  },

  // Declares the table(s) this strategy owns as authoritative
  // TableContributions. pg_trgm brings its own table (not the typed
  // Drizzle `tables.fulltext`), so it is emitted verbatim from
  // `createDdl` and is invisible to drizzle-kit unless you export your
  // own table object. `runtimeEnsure: true` because no
  // drizzle-kit-managed setup can create it.
  ownedTables(primaryTableName) {
    return [
      {
        logicalName: "fulltext",
        owner: "pg_trgm",
        tableName: primaryTableName,
        createDdl: [
          `CREATE EXTENSION IF NOT EXISTS pg_trgm;`,
          `CREATE TABLE IF NOT EXISTS "${primaryTableName}" (
             "graph_id" TEXT NOT NULL,
             "node_kind" TEXT NOT NULL,
             "node_id" TEXT NOT NULL,
             "content" TEXT NOT NULL,
             "language" TEXT NOT NULL,
             "updated_at" TIMESTAMPTZ NOT NULL,
             PRIMARY KEY ("graph_id", "node_kind", "node_id")
           );`,
          `CREATE INDEX IF NOT EXISTS "${primaryTableName}_trgm_idx"
             ON "${primaryTableName}" USING GIN ("content" gin_trgm_ops);`,
        ],
        runtimeEnsure: true,
      },
    ];
  },

  buildUpsert(table, params, timestamp) {
    return [
      sql`
        INSERT INTO ${sql.identifier(table)}
          ("graph_id", "node_kind", "node_id", "content", "language", "updated_at")
        VALUES (${params.graphId}, ${params.nodeKind}, ${params.nodeId},
                ${params.content}, ${params.language}, ${timestamp})
        ON CONFLICT ("graph_id", "node_kind", "node_id")
        DO UPDATE SET
          "content" = EXCLUDED."content",
          "language" = EXCLUDED."language",
          "updated_at" = EXCLUDED."updated_at"
      `,
    ];
  },

  buildBatchUpsert(table, params, timestamp) {
    if (params.rows.length === 0) return [];
    // Dedup last-write-wins by nodeId, then emit a single multi-VALUES INSERT.
    // Postgres ON CONFLICT rejects repeated conflict keys inside one statement.
    // (The shipped helpers in fulltext-strategy.ts show this pattern.)
    return [/* … */];
  },

  buildDelete(table, params) {
    return [
      sql`
        DELETE FROM ${sql.identifier(table)}
        WHERE "graph_id" = ${params.graphId}
          AND "node_kind" = ${params.nodeKind}
          AND "node_id" = ${params.nodeId}
      `,
    ];
  },

  buildBatchDelete(table, params) {
    if (params.nodeIds.length === 0) return [];
    return [/* DELETE … WHERE node_id IN (…) */];
  },
};
```

Wire it in at backend construction:

```typescript
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

const backend = createPostgresBackend(db, { fulltext: pgTrgmStrategy });
```

Capabilities (`phraseQueries`, `prefixQueries`, `highlighting`,
`languages`) are derived automatically from the strategy, so
`store.search.fulltext({ mode: "websearch" })` now throws
`ConfigurationError` before any SQL is generated — the strategy's
`supportedModes` is the source of truth.

## Troubleshooting

### `StoreNotInitializedError: fulltext storage … is not initialized`

The database was never booted through `createStoreWithSchema`, so the
deployment-scoped physical marker or this graph's activation marker is missing
(or it is `stale` — the strategy/DDL changed since it was recorded, or
`failed` — the last boot-time attempt errored). Bare `createStore()`
deliberately does **not** self-heal this on the hot path.

Fix: call `createStoreWithSchema(graph, backend)` once at application
startup — outside request handlers and adopted transactions — before any
fulltext operation. If you previously relied on fulltext tables being
created lazily on first write via `createStore()`, that path was removed;
move the initialization to an explicit boot step. A `stale` reason means
the recorded shape no longer matches the active strategy/DDL: migrate or
drop the fulltext table and re-run the boot, or restore the original
strategy.

`ContributionUnavailableError` with `state: "physical-storage-missing"` is
different: the physical fulltext table disappeared after initialization. Gated
fulltext searches and searchable node writes raise this typed error; compiled
query-builder predicates can still surface the engine's missing-relation error.
Run `store.rebuildContribution("fulltext")`; rerunning ordinary initialization
cannot reconstruct the missing indexed content. Use `probeContributions()` at
startup when an application must detect this out-of-band catalog damage before
the first dependent read or write.

### `Cannot call .$fulltext.matches() on alias "x"`

`$fulltext` is exposed on every node accessor at the type level, but
calling `.matches()` requires the node kind to have at least one
`searchable()` field — otherwise there's no indexed content to search.
The runtime guard throws a clear error pointing at the alias:

```text
Cannot call .$fulltext.matches() on alias "d" — its node kind has no
fields declared with searchable(). Add at least one:
`title: searchable({ language: "english" })`.
```

Fix by adding a searchable field to the schema:

```typescript
// Before:
title: z.string(),

// After:
title: searchable({ language: "english" }),
```

Refinements like `.min(1)` and `.trim()` are preserved — you can write
`searchable({ language: "english" }).min(1)` and the field is still
indexed.

### Empty fulltext results after bulk insert

TypeGraph syncs the fulltext index inline with each node write. If you
bulk-inserted via raw SQL that bypassed the store layer, the fulltext
table won't have entries. Re-run the inserts through
`store.nodes.X.create()` / `.bulkCreate()`, run
`store.search.rebuildFulltext()` to populate the index from existing rows,
or issue `backend.upsertFulltext()` / `backend.upsertFulltextBatch()`
calls directly.

### After adding `searchable()` to existing data

See [Adding `searchable()` to an Existing Graph](#adding-searchable-to-an-existing-graph)
above for the rebuild recipe and the caveats that apply to concurrent
workloads.

### `"Fulltext match predicates cannot be nested under OR or NOT"`

See [No `.matches()` Under OR or NOT](#no-matches-under-or-or-not)
above. Move the `$fulltext.matches()` to the top level or inside an
`.and()`.

### Hybrid results miss obvious matches

Increase the per-source `k` (over-fetch). The default is 4× the final
`limit`, which is tuned for small result pages. Large corpora benefit
from `k: 200` or higher on each side.

### Postgres: `text search configuration "xyz" does not exist`

The `language` you passed to `searchable({ language })` must be an
installed `regconfig` on your Postgres server. Every stock install ships
`simple`, `english`, `french`, `german`, `italian`, `portuguese`,
`russian`, `spanish`, and `swedish`; anything else requires an extension
(`zhparser` for Chinese, `pg_trgm` for trigram-based matching, or a
custom dictionary).

TypeGraph emits a `console.warn` at query time when you pass a language
outside the backend-advertised list, but a typo or missing extension
only fails when Postgres tries to build the `tsvector`. To diagnose:

```sql
SELECT cfgname FROM pg_ts_config;
```

Pick a name from that list, or install the extension that provides the
one you want. If you're running a managed Postgres (RDS, Supabase, Neon,
Cloud SQL, Aiven), check the provider's docs for which language extensions
are enabled — some require a restart or explicit enabling.

### Swapping to a custom fulltext strategy

See [Custom Fulltext Strategies](#custom-fulltext-strategies) for the
full interface, constraints, and a skeleton implementation.

## API Reference

- **Schema**: [`searchable()`](/queries/predicates#searchable)
- **Predicate**: [`n.$fulltext.matches()`](/queries/predicates#searchable)
- **Tunable fusion**: `QueryBuilder.fuseWith({ k, weights })`
- **Rebuild**: `store.search.rebuildFulltext(nodeKind?, { pageSize? })`
- **Store API**: `store.search.fulltext()` and `store.search.hybrid()` —
  see the [Schemas & Stores reference](/schemas-stores).

See also:

- [Semantic Search](/semantic-search) — vector embeddings and
  `.similarTo()`
- [Predicates reference](/queries/predicates) — complete predicate
  catalog
- [Knowledge Graph for RAG](/examples/knowledge-graph-rag) — end-to-end
  example combining fulltext, vector, and graph traversal
