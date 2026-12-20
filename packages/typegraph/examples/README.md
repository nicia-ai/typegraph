# TypeGraph Examples

Runnable examples demonstrating TypeGraph features. Each example is self-contained and can be run independently.

## Running Examples

Every example except the PostgreSQL setup example uses an in-memory SQLite backend and requires no external database setup.

```bash
# From the packages/typegraph directory
npx tsx examples/01-basic-usage.ts

# Or run any example directly
npx tsx examples/<example-name>.ts

# Run every SQLite example from the repository root
pnpm test:examples

# Run the PostgreSQL example with a configured database
POSTGRES_URL=postgresql://typegraph:typegraph@127.0.0.1:5432/typegraph_test \
  pnpm test:examples:postgres
```

## Examples Overview

### Core Concepts

| Example | Description |
|---------|-------------|
| [01-basic-usage.ts](./01-basic-usage.ts) | Getting started with nodes, edges, and queries |
| [02-schema-validation.ts](./02-schema-validation.ts) | Zod schema validation for nodes and edges |

### Ontology Features

| Example | Description |
|---------|-------------|
| [03-subclass-hierarchy.ts](./03-subclass-hierarchy.ts) | Type hierarchies with `subClassOf`: shared base schemas, polymorphic edge endpoints, `expansion: "subclasses"` query expansion (and what it excludes), and registry introspection |
| [04-disjoint-constraints.ts](./04-disjoint-constraints.ts) | Mutual exclusion with `disjointWith` |
| [05-edge-implications.ts](./05-edge-implications.ts) | Edge hierarchies with `implies` |
| [06-inverse-edges.ts](./06-inverse-edges.ts) | Bidirectional relationships with `inverseOf` |
| [08-custom-ontology.ts](./08-custom-ontology.ts) | The core meta-edges working together (`broader`, `equivalentTo`, `disjointWith`, `partOf`, `inverseOf`, `implies`) plus free-form type-level semantics via `defineGraph({ annotations })` — persisted, introspectable, and serialized, with the vocabulary interpreted by your application |
| [33-composition-lifecycle.ts](./33-composition-lifecycle.ts) | Whole/part composition with `partOf` and `existence: "required"`: a bare create of a required part is refused, `getOrCreateByConstraint`'s attachment postcondition, `reparent` between wholes, `subgraph({ composition: true })` exporting the complete owned unit, `planDelete` previewing a delete, and the delete cascade's `cascadedParts` on both an `onOperationEnd` hook and a `transactionWithReceipt` receipt |
| [35-ontology-end-to-end.ts](./35-ontology-end-to-end.ts) | One documentation graph, five declarations: `subClassOf` expansion, `partOf` cascade with `planDelete` and a guarded delete, `acyclic: true` with a cycle witness, `targetCardinality`, a schema tightening checked against stored rows, and identity `replay` |

### Data Management

| Example | Description |
|---------|-------------|
| [07-delete-behaviors.ts](./07-delete-behaviors.ts) | Cascade, restrict, and disconnect on delete |
| [17-bulk-find-by-index.ts](./17-bulk-find-by-index.ts) | Batched candidate lookup by declared index for import reconciliation and dedup, with null-safe matching and `limitPerInput` |
| [18-fhir-graph-merge.ts](./18-fhir-graph-merge.ts) | Branch and merge overlapping FHIR-style records into a canonical patient care graph with conflict and provenance reporting |
| [19-incremental-merge.ts](./19-incremental-merge.ts) | Incrementally ingest a new source into a live graph with `mergeIncremental()` — recall an already-committed entity by its unique key (no duplicate), flag the conflict, and persist queryable provenance |
| [24-bulk-writes.ts](./24-bulk-writes.ts) | High-throughput sync with `bulkCreate`, `bulkInsert`, `bulkUpsertById`, and `bulkDelete` — created-vs-updated tracking, atomic failure semantics, and a per-row-loop timing comparison |
| [25-transactions.ts](./25-transactions.ts) | Atomic multi-write operations with `store.transaction()`: commit-or-rollback guarantees, rollback proof, and joining a caller-owned transaction via `withTransaction()` |

### Querying and Composition

| Example | Description |
|---------|-------------|
| [09-pagination-streaming.ts](./09-pagination-streaming.ts) | Stable ordering, cursor pagination, and result streaming |
| [13-aggregates.ts](./13-aggregates.ts) | `GROUP BY`, `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, and `HAVING` |
| [27-typed-expressions.ts](./27-typed-expressions.ts) | Typed database filtering, arithmetic, projection, grouping, aggregation, and row mapping |
| [28-relational-composition.ts](./28-relational-composition.ts) | Derived aggregates, visible-column set operations, typed prepared batches, and deterministic streaming |
| [29-match-stages.ts](./29-match-stages.ts) | Per-hop match constraints, completed-row filters, and recursive stop expansion |
| [30-shared-subgraphs-and-paths.ts](./30-shared-subgraphs-and-paths.ts) | Shared hydration for overlapping subgraph batches, qualified paths across multiple recursive stages, mixed fixed/recursive traversals, and optional first recursion |
| [31-ordered-collections.ts](./31-ordered-collections.ts) | Ordered scalar collections and top-N record collections per parent, including childless groups, typed preparation, and batching |

### Time Travel, Views & Bitemporal

| Example | Description |
|---------|-------------|
| [20-bitemporal-time-travel.ts](./20-bitemporal-time-travel.ts) | Valid time (`store.asOf`) + recorded time (`store.asOfRecorded`, `history: true`): corrections, effective dating, and the bitemporal 2×2 — what TypeGraph captured as true at a recorded instant |
| [21-agent-decision-replay.ts](./21-agent-decision-replay.ts) | Reconstruct the exact knowledge graph an AI agent saw at decision time and replay the *same* `query()` / `degree()` over it — point-in-time-correct reasoning for audit, eval, and debugging |
| [22-breach-forensics.ts](./22-breach-forensics.ts) | Bitemporal + graph: valid-time-windowed grants (`validFrom`/`validTo`), composed pins (`store.asOf(breachAt).asOfRecorded(alertAnchor)`), `reachable()` for the true blast radius, and a pinned `shortestPath()` that names the attack path incident response later deleted |
| [26-store-views.ts](./26-store-views.ts) | Read lenses over one graph: view modes (current / includeTombstones / includeEnded), asOf-pinned edge reads, consistent snapshots, and the read-only refusal contract |
| [34-identity-history.ts](./34-identity-history.ts) | Operational identity over time: paginated `transitionsOf` and `replay` reading a lineage a page at a time via `nextCursor`, `pruneIdentityTransitions` retention with its no-op-below-the-watermark guarantee, and the `restored` marker an archival export/import round trip stamps on a transplanted transition |

### Provenance & Retraction

| Example | Description |
|---------|-------------|
| [23-provenance-retraction.ts](./23-provenance-retraction.ts) | Retract bad scanner/vendor sources, keep facts with alternate support, close unsupported terminal facts, and replay the before/after belief state with recorded time |
| [27-durable-merge-review.ts](./27-durable-merge-review.ts) | Persist candidate merge reviews, revalidate retained candidates, and apply approved plans under the revision fence |

Docs walkthroughs for the temporal examples (20–23):
[Bitemporal Time Travel](https://typegraph.dev/examples/bitemporal-time-travel)
· [Agent Decision Replay](https://typegraph.dev/examples/agent-decision-replay)
· [Breach Forensics](https://typegraph.dev/examples/breach-forensics)
· [Provenance Retraction](https://typegraph.dev/examples/provenance-retraction)

### Backend Configuration

| Example | Description |
|---------|-------------|
| [10-postgresql.ts](./10-postgresql.ts) | PostgreSQL backend setup, JSONB props, transactions, traversal queries |

For wiring `createPostgresBackend` against `postgres-js`, `@neondatabase/serverless`
(WebSockets), or `@neondatabase/serverless` (HTTP) instead of `node-postgres`, see the
runtime-to-driver matrix and per-driver setup snippets in the
[backend setup docs](https://typegraph.dev/backend-setup#choosing-a-postgresql-driver) —
the only diff from example 10 is the import line and connection setup.

### Semantic Search & RAG

| Example | Description |
|---------|-------------|
| [11-semantic-search.ts](./11-semantic-search.ts) | Vector embeddings and similarity search |
| [12-knowledge-graph-rag.ts](./12-knowledge-graph-rag.ts) | What graph structure adds to RAG beyond vector similarity: entity linking, multi-hop traversal, context window expansion via chunk chains, and hybrid vector + graph retrieval |
| [14-research-copilot.ts](./14-research-copilot.ts) | End-to-end showcase: semantic search + ontology-expanded topics + point-query graph algorithms (`shortestPath`, `reachable`, `canReach`, `neighbors`, `degree`) over a citation graph |
| [15-fulltext-hybrid-search.ts](./15-fulltext-hybrid-search.ts) | BM25 fulltext + hybrid (vector + fulltext) retrieval with RRF, query modes, and index rebuild |

### Graph Algorithms

| Example | Description |
|---------|-------------|
| [32-graph-analytics.ts](./32-graph-analytics.ts) | The next chapter of 14-research-copilot: whole-graph analytics over the same citation DAG — `weaklyConnectedComponents`, `weightedShortestPath` (fewest hops vs. cheapest lineage under a convex cost), `pageRank` vs. raw citation count, `personalizedPageRank` seeded on one paper, and `labelPropagation` community detection (including the oscillate-then-fixed-round contract) |

### Runtime Schema & Application Showcases

| Example | Description |
|---------|-------------|
| [16-graph-extensions.ts](./16-graph-extensions.ts) | Runtime schema evolution with operator-approved graph extensions, dynamic kinds, fulltext, indexes, and removal |

## Prerequisites

### All Examples (except PostgreSQL)

```bash
npm pkg set 'overrides.drizzle-orm.postgres=^3.4.0'
npm install @nicia-ai/typegraph zod drizzle-orm better-sqlite3
```

### PostgreSQL Example (10)

Requires a running PostgreSQL instance. Example 10 uses `node-postgres`; for other drivers
(postgres-js, neon-serverless, neon-http), see the [backend setup docs](https://typegraph.dev/backend-setup#choosing-a-postgresql-driver).

```bash
# node-postgres driver
npm install pg

# Using Docker
docker run -d --name typegraph-pg \
  -e POSTGRES_PASSWORD=postgres \
  -p 5432:5432 \
  postgres:16

export POSTGRES_URL="postgresql://postgres:postgres@localhost:5432/postgres"
npx tsx examples/10-postgresql.ts
```

### Semantic Search with Native Vector Similarity

For native vector similarity search (`.similarTo()` predicate), you need:

**PostgreSQL with pgvector:**

```sql
CREATE EXTENSION vector;
```

**SQLite with sqlite-vec:**

```bash
npm install sqlite-vec
```

Without these extensions, embeddings are stored but similarity search must be performed manually (as shown in example 11).

## Example Structure

Each example follows a consistent pattern:

1. **Schema Definition** - Define nodes, edges, and graph structure
2. **Setup** - Create backend and store
3. **Operations** - Demonstrate CRUD and queries
4. **Cleanup** - Close backend connections

## Suggested Learning Path

1. Start with **01-basic-usage** to understand core concepts
2. Learn schema validation with **02-schema-validation**
3. Explore ontology features (03-06, 08) based on your needs
4. Understand data lifecycle with **07-delete-behaviors**
5. Learn efficient data access with **09-pagination-streaming**
6. Learn aggregate queries with **13-aggregates**
7. Continue through the query pipeline with **27-typed-expressions**,
   **28-relational-composition**, **29-match-stages**, and
   **30-shared-subgraphs-and-paths**
8. Make multi-write invariants atomic with **25-transactions**
9. Move high-volume ingestion to **24-bulk-writes**, and reconcile imports
   and find dedup candidates with **17-bulk-find-by-index**
10. Merge independently edited graph branches with **18-fhir-graph-merge**, then
    ingest into a live graph in waves with **19-incremental-merge** and review
    durable candidates with **27-durable-merge-review**
11. For production, see **10-postgresql** for backend configuration
12. For AI/ML applications, see **11-semantic-search** and **12-knowledge-graph-rag**
13. For end-to-end application demos, see **14-research-copilot**, then see
    **32-graph-analytics** for the whole-graph algorithms (PageRank,
    communities, weighted paths) over the same corpus
14. For read lenses over one graph — view modes, pinned reads, consistent
    snapshots — see **26-store-views**
15. For time travel and bitemporal history, start with **20-bitemporal-time-travel**,
    then see **21-agent-decision-replay** (reconstruct what an agent saw) and
    **22-breach-forensics** (bitemporal reachability)
16. For source lineage and belief transitions, run
    **23-provenance-retraction**
