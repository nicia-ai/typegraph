---
title: Schemas & Stores
description: Schema definition functions and store API reference
---

This reference documents the schema definition functions and store API for TypeGraph.

## Schema Definition

### `defineGraph(config)` annotations

`defineGraph` accepts consumer-owned JSON metadata for the schema as a whole:

```typescript
const graph = defineGraph({
  id: "support",
  annotations: {
    displayName: "Support knowledge graph",
    description: "Queryable product and incident knowledge",
    capabilities: { search: true, temporal: true },
  },
  nodes: { Incident: { type: Incident } },
  edges: {},
});
```

The value is available as `graph.annotations`, is persisted in
`SerializedSchema.annotations`, and is returned by
`store.introspect().annotations`. It follows the same JSON-only validation and
canonical hashing rules as per-kind annotations. An absent or empty object is
omitted from canonical form and retains legacy hashes.

### `defineNode(name, options)`

Creates a node type definition.

```typescript
import { defineNode } from "@nicia-ai/typegraph";

function defineNode<K extends string, S extends z.ZodObject<any>>(
  name: K,
  options: {
    schema: S;
    description?: string;
    annotations?: Readonly<Record<string, JsonValue>>;
  },
): NodeType<K, S>;
```

**Parameters:**

| Parameter             | Type              | Description                                                                                      |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `name`                | `string`          | Unique name for this node type                                                                   |
| `options.schema`      | `z.ZodObject`     | Zod object schema for node properties                                                            |
| `options.description` | `string`          | Optional description                                                                             |
| `options.annotations` | `KindAnnotations` | Optional consumer-owned per-kind annotations. See [Per-kind annotations](#per-kind-annotations). |

**Example:**

```typescript
const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    email: z.string().email().optional(),
  }),
  description: "A person in the system",
});
```

**With annotations:**

```typescript
const Incident = defineNode("Incident", {
  schema: z.object({
    title: z.string(),
    summary: z.string(),
    occurredAt: z.string().datetime(),
  }),
  annotations: {
    ui: {
      titleField: "title",
      temporalField: "occurredAt",
      icon: "alert-triangle",
    },
    audit: {
      pii: false,
      retentionDays: 365,
    },
  },
});
```

### `defineEdge(name, options?)`

Creates an edge type definition.

```typescript
import { defineEdge } from "@nicia-ai/typegraph";

function defineEdge<K extends string, S extends z.ZodObject<any>>(
  name: K,
  options?: {
    schema?: S;
    description?: string;
    annotations?: Readonly<Record<string, JsonValue>>;
    from?: NodeType[];
    to?: NodeType[];
  },
): EdgeType<K, S>;
```

**Parameters:**

| Parameter             | Type              | Description                                                                                      |
| --------------------- | ----------------- | ------------------------------------------------------------------------------------------------ |
| `name`                | `string`          | Unique name for this edge type                                                                   |
| `options.schema`      | `z.ZodObject`     | Optional Zod object schema (defaults to empty object)                                            |
| `options.description` | `string`          | Optional description                                                                             |
| `options.annotations` | `KindAnnotations` | Optional consumer-owned per-kind annotations. See [Per-kind annotations](#per-kind-annotations). |
| `options.from`        | `NodeType[]`      | Optional domain constraint (valid source node types)                                             |
| `options.to`          | `NodeType[]`      | Optional range constraint (valid target node types)                                              |

**Example:**

```typescript
const worksAt = defineEdge("worksAt", {
  schema: z.object({
    role: z.string(),
    startDate: z.string().optional(),
  }),
});

const knows = defineEdge("knows"); // No schema needed
```

**With annotations:**

```typescript
const reportedBy = defineEdge("reportedBy", {
  schema: z.object({ channel: z.string() }),
  from: [Incident],
  to: [Person],
  annotations: {
    ui: { showInTimeline: true, badge: "report" },
  },
});
```

**With Domain/Range Constraints:**

When `from` and `to` are specified, the edge carries its endpoint constraints intrinsically:

```typescript
const worksAt = defineEdge("worksAt", {
  schema: z.object({
    role: z.string(),
    startDate: z.string().optional(),
  }),
  from: [Person], // Domain: only Person can be the source
  to: [Company], // Range: only Company can be the target
});
```

**Unconstrained Edges:**

Edges without `from`/`to` are unconstrained — they can connect any node type to any node type:

```typescript
const sameAs = defineEdge("sameAs");
const related = defineEdge("related", {
  schema: z.object({ reason: z.string() }),
});
```

**Direct use in defineGraph:**

Any edge type can be used directly in `defineGraph` without an `EdgeRegistration` wrapper:

```typescript
const graph = defineGraph({
  id: "my_graph",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt, // Constrained — uses built-in from/to
    sameAs, // Unconstrained — connects any node to any node
  },
});
```

See [Core Concepts](/core-concepts#domain-and-range-constraints) for detailed documentation on domain/range constraints.

### Per-kind annotations

Both `defineNode` and `defineEdge` accept an optional `annotations` field — a
plain JSON object for consumer-owned, structured per-kind data that doesn't
belong in the Zod schema. Common uses:

- **Generic UI rendering.** Which property is the title for list views? Which
  is the canonical date for sorting? Which icon represents the kind?
- **Audit and compliance hints.** Mark a kind as PII, set retention windows,
  attach data-classification labels.
- **Tooling annotations.** Group kinds in catalogs, mark provenance
  ("originated from agent run X"), attach feature-flag gates.

```typescript
const Incident = defineNode("Incident", {
  schema: z.object({
    title: z.string(),
    occurredAt: z.string().datetime(),
  }),
  annotations: {
    ui: { titleField: "title", temporalField: "occurredAt", icon: "alert-triangle" },
    audit: { pii: false, retentionDays: 365 },
  },
});
```

Reading annotations back from a kind:

```typescript
const titleField = (Incident.annotations?.ui as { titleField?: string })?.titleField;
```

Or from a stored schema:

```typescript
import { getSchemaChanges, getActiveSchema } from "@nicia-ai/typegraph/schema";

const stored = await getActiveSchema(backend, "my_graph");
const incidentMeta = stored?.nodes.Incident?.annotations;
```

**Key guarantees and constraints:**

- **TypeGraph never reads, validates, or interprets keys inside `annotations`.**
  Consumers own the entire namespace — no reserved prefixes, no `x-typegraph`
  extension convention. Future library-owned per-kind state, if needed, will
  use a separate sibling field rather than carving out keys here.
- **Annotations participate in schema hashing and migration diffs.** Changing
  `annotations` bumps the schema version like any other structural change, and
  the diff is reported as a `safe`-severity change per kind. See
  [Schema Evolution](/schema-evolution#changing-annotations).
- **Values must be JSON-serializable.** Strings, numbers, booleans, `null`,
  arrays, and plain objects only. `bigint`, `function`, `symbol`, `undefined`,
  `Date`, `Map`, `Set`, and other class instances are rejected at definition
  time with a `ConfigurationError` so they can never silently break hashing or
  storage round-trips.
- **Default is `undefined`, not `{}`.** Graphs that never set `annotations`
  produce identical canonical-form hashes to graphs from before this field
  existed — adoption requires no migration. An explicit empty object (`{}`)
  is a structural opt-in and bumps the hash.
- **Annotations are not a typed contract.** TypeScript types them as
  `Readonly<Record<string, JsonValue>>`. Wrap reads in your own typed
  accessors at consumer boundaries if you need stronger guarantees.

### `embedding(dimensions, options?)`

Creates a Zod schema for vector embeddings with dimension validation.
Carries optional vector-index configuration that the auto-derivation
pass at `defineGraph()` time reads to produce
`VectorIndexDeclaration` entries — see [Graph Extensions →
Vector indexes](/graph-extensions#vector-indexes) for the full
materialization flow.

```typescript
import { embedding } from "@nicia-ai/typegraph";

function embedding<D extends number>(dimensions: D, options?: EmbeddingIndexOptions): EmbeddingSchema<D>;

type EmbeddingIndexOptions = Readonly<{
  /** Distance metric. Default `"cosine"`. */
  metric?: "cosine" | "l2" | "inner_product";
  /** Vector index implementation. Default `"hnsw"`. */
  indexType?: "hnsw" | "ivfflat" | "none";
  /** HNSW: max connections per layer. Default `16`. */
  m?: number;
  /** HNSW: build-time search depth. Default `64`. */
  efConstruction?: number;
  /** IVFFlat: number of inverted-list partitions. */
  lists?: number;
}>;
```

**Parameters:**

| Parameter    | Type                     | Description                                                                                                                                                                     |
| ------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dimensions` | `number`                 | Number of dimensions (e.g., 384, 512, 768, 1536, 3072)                                                                                                                          |
| `options`    | `EmbeddingIndexOptions?` | Optional index configuration. Defaults match pgvector recommendations. Pass `{ indexType: "none" }` to opt out of automatic materialization while keeping the embedding column. |

**Example:**

```typescript
// Defaults: cosine similarity, HNSW index, m=16, ef_construction=64.
const Document = defineNode("Document", {
  schema: z.object({
    title: z.string(),
    content: z.string(),
    embedding: embedding(1536), // OpenAI ada-002
  }),
});

// Override at the brand site — this is the load-bearing place to
// signal index intent because the metric usually reflects model
// output (cosine-normalized vs. raw inner-product).
const Image = defineNode("Image", {
  schema: z.object({
    embedding: embedding(512, { metric: "l2", m: 32, efConstruction: 100 }),
  }),
});

// Opt out of automatic materialization while keeping the embedding column.
const Manual = defineNode("Manual", {
  schema: z.object({
    embedding: embedding(384, { indexType: "none" }),
  }),
});

// Optional embeddings work as before — the brand survives `.optional()` /
// `.nullable()` wrappers and auto-derivation walks through them.
const Article = defineNode("Article", {
  schema: z.object({
    content: z.string(),
    embedding: embedding(1536).optional(),
  }),
});
```

See [Semantic Search](/semantic-search) for query usage and
[Graph Extensions](/graph-extensions#vector-indexes) for how the
auto-derived index flows through `materializeIndexes()`.

### `externalRef(table)`

Creates a Zod schema for referencing external data sources. Use this for hybrid
overlay patterns where TypeGraph stores relationships while your existing tables
remain the source of truth.

```typescript
import { externalRef } from "@nicia-ai/typegraph";

function externalRef<T extends string>(table: T): ExternalRefSchema<T>;
```

**Parameters:**

| Parameter | Type     | Description                                                    |
| --------- | -------- | -------------------------------------------------------------- |
| `table`   | `string` | Identifier for the external table (e.g., "users", "documents") |

**Example:**

```typescript
const Document = defineNode("Document", {
  schema: z.object({
    source: externalRef("documents"),
    embedding: embedding(1536).optional(),
  }),
});

// Create with explicit table reference
await store.nodes.Document.create({
  source: { table: "documents", id: "doc_123" },
});

// Query the external reference
const results = await store
  .query()
  .from("Document", "d")
  .select((ctx) => ctx.d.source)
  .execute();
// results[0].source = { table: "documents", id: "doc_123" }
```

### `createExternalRef(table)`

Factory helper to create external reference values without repeating the table name.

```typescript
import { createExternalRef } from "@nicia-ai/typegraph";

function createExternalRef<T extends string>(table: T): (id: string) => ExternalRefValue<T>;
```

**Example:**

```typescript
const docRef = createExternalRef("documents");

await store.nodes.Document.create({
  source: docRef("doc_123"), // { table: "documents", id: "doc_123" }
});
```

### `defineGraph(config)`

Creates a graph definition combining nodes, edges, and ontology.

```typescript
import { defineGraph } from "@nicia-ai/typegraph";

function defineGraph<G extends GraphDef>(config: {
  id: string;
  annotations?: GraphAnnotations;
  nodes: Record<string, NodeRegistration>;
  edges: Record<string, EdgeRegistration | EdgeType>;
  ontology?: OntologyRelation[];
  identity?: GraphIdentityConfig;
  indexes?: IndexDeclaration[];
  defaults?: {
    onNodeDelete?: DeleteBehavior;
    temporalMode?: TemporalMode;
  };
}): G;
```

**Parameters:**

| Parameter     | Type                                           | Description                                                                                                                                                                                              |
| ------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | `string`                                       | Unique identifier for this graph                                                                                                                                                                         |
| `annotations` | `GraphAnnotations`                             | Optional consumer-owned JSON metadata; see [`defineGraph(config)` annotations](#definegraphconfig-annotations)                                                                                           |
| `nodes`       | `Record<string, NodeRegistration>`             | Node type registrations                                                                                                                                                                                  |
| `edges`       | `Record<string, EdgeRegistration \| EdgeType>` | Edge registrations or edge types directly                                                                                                                                                                |
| `ontology`    | `OntologyRelation[]`                           | Optional semantic relationships                                                                                                                                                                          |
| `identity`    | `GraphIdentityConfig`                          | Optional identity profile (`sameIdAcrossKinds`, ...); see [Identity](/identity)                                                                                                                          |
| `indexes`     | `IndexDeclaration[]`                           | Optional explicit index declarations from `defineNodeIndex` / `defineEdgeIndex`. Vector indexes are auto-derived from `embedding()` brands; explicit declarations win on `(kind, fieldPath)` collisions. |
| `defaults`    | `{ onNodeDelete?, temporalMode? }`             | Optional graph-wide defaults. `onNodeDelete` defaults to `"restrict"`; `temporalMode` defaults to `"current"`.                                                                                           |

Edge entries can be:

- **`EdgeRegistration`** — explicit `{ type, from, to }` with optional `cardinality`, `targetCardinality` and
  `acyclic` (see [Edge Constraints](/core-concepts#edge-constraints)); an unknown value raises `ConfigurationError`
  with `details.code: "EDGE_INTEGRITY_OPTION_INVALID"`
- **`EdgeType` with `from`/`to`** — uses built-in constraints
- **`EdgeType` without `from`/`to`** — unconstrained, connects any node to any node

Every node kind an edge names in `from` or `to` (including the values of a
source-to-target map and an `EdgeType`'s own endpoints) must be registered in
`nodes`. `defineGraph` refuses an edge that names an unregistered kind with a
`ConfigurationError` whose `details` carry `code:
"EDGE_ENDPOINT_KIND_NOT_REGISTERED"`, the `edge`, the `endpoint` (`"from"` or
`"to"`), and the `kind`.

**Example:**

```typescript
const graph = defineGraph({
  id: "my_graph",
  nodes: {
    Person: { type: Person },
    Company: { type: Company, onDelete: "cascade" },
  },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "many",
    },
    sameAs, // Unconstrained — any→any
  },
  ontology: [disjointWith(Person, Company)],
});
```

### Graph identity and the kind namespace

`id` is the isolation boundary, and it is the most important operational fact
about a TypeGraph deployment: **kinds are scoped to the `graph_id`** — not to the
module, file, or proposal that declared them.

Everything committed under one `id` shares a single schema document and a single
set of physical collections:

- Two graphs with the **same `id`** share one kind namespace. Committing a graph
  that declares `Invoice` makes `Invoice` part of _that graph's_ schema for every
  process that opens it — including ones whose compile-time graph never mentioned
  it. Re-committing a different graph under the same `id` is a **schema change**,
  diffed against what is already committed; it is not a separate scope.
- Two graphs with **different `id`s** are fully independent: separate kind
  namespaces, separate data, separate schema versions. They can hold divergent
  schemas in the same database.

The practical consequence: a namespace _is_ a `graph_id`. If you want two units
(tenants, test suites, per-customer graphs) to declare kinds without colliding,
give them different `id`s — do not rely on separate declaration sites, module
boundaries, or naming conventions to isolate them. A shared test database where
every suite commits under one `id` will see those suites fight over one schema.

See [Multi-Tenant Architecture](/integration#multi-tenant-architecture) for
running many `graph_id`s in a single database.

### Pre-flighting a schema change

Committing a schema is a privileged, migration-gated operation — in a
least-privilege deployment the runtime role cannot run DDL at all. Both of these
are **SELECT-only**: they report what a commit _would_ do without attempting it.

```typescript
import { classifySchemaChanges } from "@nicia-ai/typegraph/schema";

// Cheapest check: does this need the privileged path at all?
if (await store.requiresMigration()) {
  // Route to the privileged bootstrap instead of failing mid-request.
}

// Or decide additive-vs-incompatible before committing:
const diff = await store.schemaChanges();
const classification = diff === undefined ? "uninitialized" : classifySchemaChanges(diff);
// "identical" | "additive" | "incompatible"
```

`requiresMigration()` is `true` when the committed schema is behind the graph
**and** when nothing has been committed yet, since both need the privileged path.

If a commit does fail, branch on the structured outcome rather than the message
text (which is free to be reworded in any release): `MigrationError.details.reason`
is a stable discriminant (`MIGRATION_FAILURE_REASONS`), and `details.diff` carries
the same structured diff — with per-change `severity` — that `getSchemaChanges`
returns. See [Handling Breaking Changes](/schema-management#handling-breaking-changes).

## Store Creation

### `createStore(graph, backend, options?)`

Creates the portable store contract for a graph definition. It contains the
complete TypeGraph API and graph-owned transactions, but deliberately omits
adapter-native handles, caller-owned transaction adoption, and mutable backend
internals. This synchronous factory performs no database I/O, including schema
shape checks. Use an async factory below when startup must verify storage.
Because it carries no committed schema-version metadata, its writes are raw and
are not fenced against concurrent schema changes.

```typescript
import { createStore } from "@nicia-ai/typegraph";

function createStore<G extends GraphDef>(graph: G, backend: GraphBackend, options?: StoreOptions): Store<G>;
```

**Options:**

| Option                             | Type                         | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks`                            | `StoreHooks`                 | Observability hooks for monitoring operations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `history`                          | `boolean`                    | Enable built-in recorded / system-time capture: every committed TypeGraph node/edge write is captured into the recorded-time relations read by [`store.asOfRecorded(T)`](/queries/temporal#recorded-time-bitemporal) (default: `false`)                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `recordedRead`                     | `ExternalRecordedReadSource` | Bind an already-populated recorded relation for `store.asOfRecorded(T)` reads without enabling TypeGraph-managed capture. Must be created with `recordedRelation({ schema })` using a `createSqlSchema(...)` schema; the store validates those factory descriptors at runtime. Use `history: true` when TypeGraph should capture writes and advance `store.recordedNow()`.                                                                                                                                                                                                                                                                                                             |
| `schema`                           | `SqlSchema`                  | Custom table name configuration created with `createSqlSchema(...)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `queryDefaults.traversalExpansion` | `TraversalExpansion`         | Default ontology expansion mode for traversals (default: `"inverse"`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `queryDefaults.expansion`          | `"exact" \| "subclasses"`    | Default expansion axis for `from`/`to`/`fromDynamic`/`toDynamic` when an alias states no `expansion` (default: `"subclasses"` — a supertype query is polymorphic by default; see [Ontology](/ontology#subsumption-type-inheritance) and [Scope at a glance](/queries/source#scope-at-a-glance)). It applies to list sources, `from([...])`, too. `"narrower"` is not a store-wide default. `search()` takes its own `expansion` option (default `"exact"`) and the collection APIs stay exact-kind; neither follows this default. Any other value, `"narrower"` included, is refused at store construction (`QUERY_ALIAS_EXPANSION_INVALID`)                                           |
| `autoRefreshStatistics`            | `false \| number`            | Row threshold at which a single autocommit `bulkCreate`/`bulkInsert` can trigger an automatic planner-statistics refresh (default: `1000`); later calls for the same kind refresh again once it has grown by half. `false` disables. See [Refreshing planner statistics](/backend-setup#refreshing-planner-statistics-after-bulk-loads).                                                                                                                                                                                                                                                                                                                                               |
| `coalesceUnchangedUpserts`         | `boolean`                    | Skip the write for an `upsertById` or endpoint get-or-create update whose validated props and requested window already equal the existing live row; bulk forms behave identically (default: `false`). Node `getOrCreateByConstraint` updates are not coalesced; use `upsertById` for replay projectors that must avoid unchanged node history churn. For at-least-once / replay materializers: a byte-identical re-delivery performs no write, no history row, and no revision advance. See [`upsertById`](#upsertbyidid-props-options), [`getOrCreateByEndpoints`](#getorcreatebyendpointsfrom-to-props-options), and [Materializing external event logs](/materializing-event-logs). |

**Example:**

```typescript
const store = createStore(graph, backend);
```

When an application owns an adapter connection and must coordinate native SQL
with TypeGraph, use `createAdapterStore(graph, adapterBackend)` instead. It
returns `AdapterStore<G, TNativeTransaction>`, which adds precisely typed
`tx.sql`, `withTransaction`, `withRecordedTransaction`, and the adapter backend
surface. A plain `GraphBackend` cannot be passed to this factory.

`createAdapterStore` is likewise raw unless passed a cached `{ reconciled }`
snapshot. Writes issued directly through a backend are always outside the Store
schema fence.

Override the default traversal expansion:

```typescript
const store = createStore(graph, backend, {
  queryDefaults: { traversalExpansion: "none" },
});
```

Restore the earlier exact-kind query rows (no subclass expansion) everywhere. This
changes which rows an alias returns, not its type: aliases over a kind the ontology
can affect stay widened, and `{ expansion: "exact" }` on the call keeps the literal type:

```typescript
const store = createStore(graph, backend, {
  queryDefaults: { expansion: "exact" },
});
```

### `createStoreWithSchema(graph, backend, options?)`

Creates a store and ensures the database schema is initialized or migrated.
This is the recommended factory for production use, and it is **required**
for any graph with `searchable()` fields: it durably materializes the
fulltext storage. Bare `createStore()` does not, and the first fulltext
operation against an uninitialized database throws
`StoreNotInitializedError`.

The privileged open also adopts versioned, deployment-wide physical base
storage even when the per-graph TypeGraph schema document is unchanged.
Base-schema version 1 covers the durable graph-template relation and nullable
edge match-identity columns and arbiter. Fresh and published schemas also carry
the nullable-pair CHECK; SQLite adoption does not require rebuilding an
externally managed table solely to add that defensive constraint. The marker
advances only after all adoption steps succeed. A database provisioned by an
older release must either be opened once with `createStoreWithSchema()` under a
DDL-capable role or receive the published additive migration before a DML-only
runtime attaches.

With `history: true`, the async open also verifies the recorded node, edge, and
clock column shapes before returning. Databases created by the timestamp-only
recorded-time preview must run `migrateLegacyRecordedTime({ backend })` first;
an unmigrated schema throws a typed `ConfigurationError` with
`details.code === "RECORDED_SCHEMA_INCOMPATIBLE"` at open rather than on the
first write.

For an existing history-enabled database that predates identity enablement,
open it once through `createStoreWithSchema(...)` after adding
`defineGraph(...).identity`. Bundled backends provision the identity relations
before the migration preflight. A later missing relation reports
`details.code === "IDENTITY_STORAGE_MISSING"` instead of opening over silently
empty state. Restore a missing assertion ledger from backup. If only the
derived closure is missing, recreate that relation with TypeGraph's standard
DDL, then run `rebuildIdentityClosure()` before serving traffic. Any
`history: true` open of an identity-enabled graph verifies the recorded
identity relation exists and reports `RECORDED_IDENTITY_SCHEMA_MISSING` if it
does not; bundled backends provision it, so this is rare there and more likely
on a custom backend that skipped it. Restore that recorded ledger from backup;
recreating it empty would silently discard identity history. Provision an empty
relation through the backend's privileged setup path only when this is confirmed
first-time identity enablement with no identity history to preserve. Malformed
columns in an existing relation continue to report
`RECORDED_SCHEMA_INCOMPATIBLE`.

```typescript
import { createStoreWithSchema } from "@nicia-ai/typegraph";

function createStoreWithSchema<G extends GraphDef>(graph: G, backend: GraphBackend, options?: StoreOptions & SchemaManagerOptions): Promise<[Store<G>, SchemaValidationResult]>;
```

**Returns:** A tuple of `[store, validationResult]`

The validation result indicates what happened:

- `status: "initialized"` - Schema created for the first time
- `status: "unchanged"` - Schema matches, no changes needed
- `status: "migrated"` - Safe changes auto-applied (additive only)
- `status: "pending"` - Safe changes detected but `autoMigrate` is `false`
- `status: "breaking"` - Breaking changes detected, action required

For `initialized` and `migrated`, the result also includes
`committedRow: SchemaVersionRow`, which is the row TypeGraph just committed.
Most callers can ignore it; it is useful when building schema metadata without
performing another active-schema lookup.

**Example:**

```typescript
const [store, result] = await createStoreWithSchema(graph, backend);

if (result.status === "initialized") {
  console.log("Schema initialized at version", result.version);
} else if (result.status === "migrated") {
  console.log(`Migrated from v${result.fromVersion} to v${result.toVersion}`);
} else if (result.status === "pending") {
  console.log(`Safe changes pending at version ${result.version}`);
}
```

**Throws:** `MigrationError` if breaking changes are detected and
`throwOnBreaking` is `true` (the default).

Use `createAdapterStoreWithSchema` for the same provisioning behavior with an
`AdapterStore` result. This explicit factory is required for native transaction
adoption or `tx.sql`; schema provisioning alone does not expose adapter
capabilities on the portable `Store`.

#### Schema-managed write fence

A Store is schema-managed when
`store.introspect().schemaVersion !== undefined`. This includes Stores opened by
`createStoreWithSchema`, `createAdapterStoreWithSchema`, `createVerifiedStore`,
or `createVerifiedAdapterStore`; `createAdapterStore(..., { reconciled })`;
Stores returned by `evolve()`; and Stores rebound from an already-managed Store.

The official transactional backends fence and revalidate every managed write
against schema commits. Rechecking matters when adapter-native SQL rolls back to
a savepoint, because PostgreSQL releases row locks acquired after that
savepoint. A custom or non-transactional backend without fence support fails
closed when a managed write is attempted rather than racing. Raw Stores and
direct backend writes remain available when the application deliberately owns
schema/write coordination.

Because a managed Store is pinned to the schema version it opened, use the
Store returned by `evolve()` for every subsequent operation in that request. A
Store captured before the commit is not updated, and its next managed write is
rejected by this fence. See
[Store lifetime after a schema commit](/schema-management#store-lifetime-after-a-schema-commit)
for the `StoreRef` and cross-process cache patterns.

#### Managed-write latency and batching

A single managed write is intentionally a small read/write protocol, not one
blind `INSERT` or `UPDATE`. Its statement count includes the schema-version
fence, the per-graph fence for a declared check-then-write constraint, identity
coordination when a caller-supplied node id can fold across kinds, the
operation's existence/endpoint/constraint probes, and the row plus its claim
and sidecar writes. The exact count depends on the graph declaration and
backend capabilities.

Outside an explicit Store transaction, the schema fence is rechecked for every
managed write. Inside one `store.transaction(...)` callback, TypeGraph acquires
the fence on the pinned transaction target and leases that held fence to later
writes in the callback. Adapters must not introduce a broader cache: PostgreSQL
releases row locks acquired after a savepoint when the transaction rolls back
to that savepoint, and a backend-instance cache could therefore outlive the
database protection it claims. The per-graph write lock follows the same
transaction-scoped ownership rule.

Endpoint, duplicate-id, claim, and projection work is folded only through the
backend's semantic command port, never into a blind write. A command either
applies every requested dimension atomically or returns `unsupported` before
issuing SQL, after which the Store re-enters the portable validation path.
That fallback is available only when the backend can preserve the requested
atomicity; a root backend that cannot keep a row and its projection sidecars
together refuses the write with a typed transaction-required error.
Node creates still distinguish live duplicates from tombstones, and edge
writes still preserve endpoint and claim ordering. `getOrCreateByEndpoints`
uses an outside read only for its no-write found fast path; every create,
resurrection, or update makes its decision on the fenced transaction target.
An adopted PostgreSQL transaction can therefore return an existing match at
any isolation level. A convergence on a match key no database key backs
advances the graph's fence row behind the graph lock, so a repeatable-read or
serializable transaction whose snapshot predates another converging writer's
commit fails there with
`TransactionConflictError` (SQLSTATE `40001`) rather than converging on a
relation it can no longer see; retry the whole transaction. A custom backend
whose fence advances no fence row refuses the create leg at those levels with
`MATCH_KEY_CONVERGENCE_REQUIRES_FRESH_SNAPSHOT`.

Dynamic `matchOn` remains transaction-scoped because a call-level field list
has no database uniqueness object. For latency-sensitive paths, declare a
graph-local `matchIdentity` on the edge registration. TypeGraph stores its
canonical endpoint/property key on every edge row and both bundled dialects
enforce it with a unique database arbiter. PostgreSQL and SQLite then lower an
eligible root, single-item `getOrCreateByEndpoints` create/found decision,
endpoint validation, and schema fence to one conflict-arbitrated statement.
Eligibility requires a bundled root backend (including D1/neon-http), a
schema-managed generated-id node or `cardinality: "many"` edge, and no claims,
sidecars, history, or revision work. Derived wrappers, adopted transactions,
custom backends, and constrained edges remain on the interactive path.
On a Neon WebSocket connection this removes the dispatcher read plus `BEGIN`,
graph-lock, and `COMMIT` exchanges: the common eligible miss falls from roughly
five sequential requests to one. Constrained cardinalities and
history/revision stores retain a transaction and their required sidecar/fence
work, so they are not eligible for the one-request root path; declared
identities are still arbitrated by the durable key inside that transaction.
Undeclared dynamic matches retain the fenced portable path and fail closed when
a backend cannot provide it.

For ingestion, bundled PostgreSQL roots using a recognized session-capable
driver, Neon HTTP, Cloudflare D1, and libSQL roots have a narrower native path
for schema-managed `nodes.bulkInsert()` and `nodes.bulkCreate()`:
generated, caller-supplied, or mixed IDs can run as one schema-fenced atomic
program when there is no Operational Identity, history, or revision work. The
program composes fulltext/vector projections with its supported uniqueness and
disjointness claim envelope. Session-capable PostgreSQL pins the program to one transaction;
Neon HTTP, D1, and libSQL submit one transport batch. On PostgreSQL the
program's first claim statement locks the node row of every caller-supplied
ID (a tombstone it would resurrect) before it takes any claim, the order an
update takes the row and its claims in. `bulkCreate()` restores
rows to input order. Multiple claims, hierarchy-wide uniqueness scopes,
generated/caller ID mixtures, and claim-plus-projection work share the program;
compatibility probes preserve legacy claim-axis rows. Identity,
history/revision capture, or a member beyond the executor's claim-input budget
keep the existing transaction or fallback path. This is an internal
implementation detail, not a general Store batch surface.

The same bundled roots execute eligible node and edge `bulkDelete()` calls as
closed schema-fenced mutation programs. Edge collection identity and node
`restrict` behavior are rechecked by the write statement itself. Restricted
node programs release owner-side uniqueness and disjointness claims in the
same exchange. Nodes with search, identity, or capture sidecars, or with cascade
or disconnect behavior, retain the interactive path, as do derived/custom
backends and caller-owned transactions. On a portable backend, edge bulk
deletion still resolves all IDs in one batched read and applies them through a
set-based delete port when available, replacing the former per-ID loop.

Keep these guarantees distinct:

- An **interactive transaction** is the public `store.transaction(...)` API;
  it pins a session and groups the callback's Store writes. Internally,
  `runOptionallyInTransaction` reports this as
  `{ mode: "interactive-transaction" }`, or `{ mode: "sequential" }` when it
  cannot open one.
- A **static internal adapter batch** is a backend implementation detail, such
  as a D1 batch or a bind-budgeted multi-row insert. It is not a Store API and
  does not make arbitrary Store calls atomic.
- A **certified atomic SQL program** is a closed, ordered sequence submitted to
  a backend transport that has passed the framework conformance runner. The
  runner checks ordered result slots, exact parameter forwarding, empty-batch
  no-op behavior, and rollback of primary and sidecar writes after a later
  statement fails. This transport capability is separate from the semantic
  proof that makes a particular mutation eligible.
- An **authoritative one-statement command** is the semantic `commands` port;
  its statement returns the created/found decision it owns. Durable
  `matchIdentity` convergence can qualify for this root path because the
  schema-declared key has a database arbiter.

Operational Identity, claim/cardinality checks, undeclared dynamic
`matchOn`, and history/revision sidecars remain interactive-transaction
contracts. A durable edge match identity only authorizes its own canonical
edge create/found arbitration; it does not make those other responsibilities
transactionless.

For networked deployments, amortize the safe costs at the call boundary:

- Use `bulkCreate`, `bulkInsert`, `bulkUpsertById`, and the bulk get-or-create
  methods for batches. They batch endpoint and node validation and use one
  transaction and set-based writes where the backend supports them.
- Group several related writes in `store.transaction(async (tx) => ...)` to
  amortize transaction framing and per-transaction graph-lock acquisition.
  Always use the `tx` collections inside the callback. Calling the root Store
  there can open a second transaction or use the wrong connection.
- Keep schema-managed writes on a transactional backend. A non-transactional
  adapter cannot provide the schema or constraint fences and fails closed for
  those writes.

There is no supported option to disable these checks for a single write. If an
application has already established stronger invariants, it may use a direct
backend write under its own transaction and coordination policy, but that is
outside the Store's typed validation, claim, sidecar, history, and identity
contracts.

## Store Projection

### `StoreProjection<G, N, E>`

A type-level utility that projects a store's collection surface onto a subset of node and
edge keys. Use this to type reusable helpers that work with any store containing a shared
subgraph.

```typescript
import type { Node } from "@nicia-ai/typegraph";
import type { StoreProjection } from "@nicia-ai/typegraph/store";

type CoreStore = StoreProjection<typeof myGraph, "Document" | "Chunk", "hasChunk">;

async function ingestChunk(store: CoreStore, document: Node<typeof Document>, text: string) {
  const chunk = await store.nodes.Chunk.create({ text });
  await store.edges.hasChunk.create(document, chunk);
  return chunk;
}
```

Both `Store<G>` and `TransactionContext<G>` are structurally assignable to a
`StoreProjection` whose keys are a subset of `G`. Node constraint names are erased so the
projection works across graphs that register the same node types with different unique
constraints.

See [Shared Subgraph Helpers](./multiple-graphs#shared-subgraph-helpers) for a full
example with multiple graphs.

## Store API

The store provides typed node and edge collections via `store.nodes.*` and `store.edges.*`.

On creation, every method that accepts `validFrom` (`create`,
`createFromRecord`, `upsertById`, `upsertByIdFromRecord`, `bulkCreate`,
`bulkInsert`, `bulkUpsertById`, and their edge equivalents) distinguishes three
inputs:

| Input                   | Stored lower bound                                                       |
| ----------------------- | ------------------------------------------------------------------------ |
| Omitted                 | The operation's creation timestamp, except for the born-ended case below |
| Canonical UTC timestamp | That timestamp                                                           |
| `null`                  | No lower bound: an explicitly **open-left** window                       |

```typescript
const person = await store.nodes.Person.create({ name: "Alice" }, { validFrom: null });
// person.meta.validFrom === undefined
```

An open-left row is visible at every valid-time coordinate before its `validTo`,
or at every coordinate when there is no end. Returned metadata uses `undefined`
for an absent bound; pass `validFrom: row.meta.validFrom ?? null` to preserve that
state when creating a copy. Passing `undefined` requests the creation default.
`validTo` remains optional and open-ended until set.

On a live upsert, omission preserves the stored lower bound. An explicit `null`
restates an already open-left row and is refused if the live row has a timestamp,
just as a different timestamp is refused. `onImmutableLowerBound: "preserve"`
continues to make the stated bound creation/resurrection-only input.

The one exception is a row **born already ended**: a write that CREATES or
RESETS a row's window while stating a `validTo` at or before its own instant and
no `validFrom` stores **no lower bound** ("ended at T, start unknown") rather
than a start after its own end, and `meta.validFrom` reads back as `undefined`.
Such a row is visible at every `asOf` coordinate before its end and at none after
it. A `validTo` in the future is unaffected — it still stamps the creation
timestamp, so the row is invisible at instants before it existed.

One stated window reaches one stored shape. Every **node** write that resets the
window takes the exception: `create`, `bulkCreate` and `bulkInsert` on a fresh id
or on one naming a tombstone, and `upsertById` / `bulkUpsertById` resurrecting a
tombstoned node — all of them store no lower bound for a lone historical
`validTo`, and `meta.validFrom` reads back as `undefined` in every case. An
**edge** is different, and deliberately: an edge create never lands on a
tombstone (a taken id raises `Edge already exists`), and a tombstoned edge is
reachable again only through `bulkUpsertById` or `getOrCreateByEndpoints`, both
of which RETAIN the bound that row already carries and judge the stated `validTo`
against it — so a `validTo` before that bound is refused. Pass `validFrom`
alongside a historical `validTo` when an edge upsert may land on a tombstone.

Writes that accept a validity-end mutation have three explicit states: omit both
fields to preserve the stored end, pass `{ validTo }` to set or move it, or pass
`{ clearValidTo: true }` to remove it and reopen the window. `validTo` and
`clearValidTo` are mutually exclusive. Clearing is supported by node `update`,
`upsertById`, `upsertByIdFromRecord`, and `bulkUpsertById`, plus edge `update`,
`bulkUpsertById`, and both endpoint get-or-create forms.

A window may not have negative width. Stating both endpoints out of order, or
updating a row with a `validTo` that precedes its stored `validFrom`, raises a
`ValidationError` whose issue carries the code `INVERTED_VALIDITY_WINDOW` — such
a row stopped being true before it started, so no `asOf` coordinate could ever
observe it. Two related shapes are legal: a ZERO-width window
(`validTo === validFrom`), which is what a same-instant retraction produces; and
a create carrying only a historical `validTo`, which means "born already ended"
and is read back at any `asOf` coordinate before that end, or through the
`includeEnded` temporal mode.

### `materializeGraph(store, options?)`

Use this helper to load a small or medium graph into memory for analysis,
reporting, or snapshot tests.

```typescript
import { materializeGraph } from "@nicia-ai/typegraph";

const { nodes, edges } = await materializeGraph(store, {
  nodeKinds: ["Document", "Claim"],
  edgeKinds: ["cites"],
  maxRecords: 25_000,
});
```

Every declared node and edge kind has a readonly array. Each array carries
the collection row type, including branded node IDs and typed edge endpoints.
The arrays are ordered by ascending ID in Unicode code-point order. Each kind
filter is optional and independent. An empty filter reads no kinds on that
side, and excluded kinds have empty arrays. A selected edge can refer to a
node excluded by the node filter.

One read transaction pins the database snapshot. The graph's default
temporal mode applies, with one valid-time instant for all reads in
`current` mode. Backends that cannot provide a stable read transaction
reject with `UnsupportedBackendCapabilityError`.

The helper reads the properties produced by writes and decodes portable
stored timestamps where the Zod schema declares a date output, including
nested objects, arrays, and record values. Date-shaped strings declared as
strings stay text. Collection `find()` reads currently expose stored date
text. Materialization reads the stored output of any write-time transforms.

`maxRecords` is an optional nonnegative safe integer cap across selected
nodes and edges combined. Exceeding it rejects with a `ConfigurationError`
whose `details.code` is `MATERIALIZE_GRAPH_LIMIT_EXCEEDED`. The successful
result always contains the entire selection. For portable interchange or
incremental consumption, see [Graph interchange](../interchange/).

### Node Collections

Each node type has a collection with these methods:

#### Naming Guidelines

Method names follow what identifier is used to match an existing record:

| If you have...                                     | Read-only          | Get-or-create             |
| -------------------------------------------------- | ------------------ | ------------------------- |
| ID                                                 | `getById`          | `upsertById`              |
| Unique constraint name + props                     | `findByConstraint` | `getOrCreateByConstraint` |
| Declared index name + records (candidates)         | `bulkFindByIndex`  | —                         |
| Edge endpoints (`from`, `to`) + optional `matchOn` | `findByEndpoints`  | `getOrCreateByEndpoints`  |

#### `create(props, options?)`

Creates a new node.

```typescript
store.nodes.Person.create(
  props: { name: string; email?: string },
  options?: { id?: string; validFrom?: string | null; validTo?: string }
): Promise<Node<Person>>;
```

#### `getById(id)`

Retrieves a node by ID.

```typescript
store.nodes.Person.getById(id: NodeId<Person>): Promise<Node<Person> | undefined>;
```

When a persisted id crosses an untyped boundary, brand it before passing it to
read/update/delete APIs:

```typescript
const id = asNodeId<typeof Person>(row.personId);
const person = await store.nodes.Person.getById(id);
```

`create({ id })` and `upsertById` still accept plain strings because those are
write surfaces that mint or claim ids.

#### `getByIds(ids)`

Retrieves multiple nodes by ID, returning results in input order with `undefined`
for missing IDs. Costs one statement per bind-limit chunk where the backend
exposes a batch read; where it does not, it falls back to one lookup per distinct
id, issued concurrently.

```typescript
store.nodes.Person.getByIds(
  ids: readonly NodeId<Person>[],
  options?: QueryOptions
): Promise<readonly (Node<Person> | undefined)[]>;
```

When the backend supports batch lookups (`getNodes`), this executes
`SELECT ... WHERE id IN (...)` once per bind-limit chunk — a single statement for
id counts under the limit. Otherwise it falls back to one lookup per distinct id,
issued concurrently rather than sequentially.

```typescript
const [alice, bob, unknown] = await store.nodes.Person.getByIds([aliceId, bobId, asNodeId<typeof Person>("nonexistent")]);
// alice: Node<Person>
// bob: Node<Person>
// unknown: undefined
```

#### `update(id, props, options?)`

Updates node properties.

```typescript
store.nodes.Person.update(
  id: NodeId<Person>,
  props: Partial<{ name: string; email?: string }>,
  options?: { validTo?: string } | { clearValidTo: true },
): Promise<Node<Person>>;
```

**Concurrent writers.** An update reads the row, merges `props` over it, plans
its uniqueness claims from it and probes the keys it will take, and then
writes. Where the backend holds a transaction, that read is held to the
write: on PostgreSQL it locks the row (`FOR NO KEY UPDATE`) until the update
commits, so another session's update, soft delete or hard delete of the row
waits for it and then applies to the row this update wrote; SQLite admits one
writer at a time and the update's transaction takes that slot before it reads.
An update whose read waited on a row the other session deleted and created
again reads it once more, on a fresh statement, and applies to the recreated
row instead of reporting it missing.
The write is also predicated on the `version` and the stored `props` of the
row it read, as a backstop: it lands only on a row that still holds what its
decisions were derived from. On a backend without transactions (D1, Neon
HTTP) that predicate is the only fence, and the store runs no update there
whose decision depends on more than the row's props
([Node updates and concurrent writers](/backend-setup#node-updates-and-concurrent-writers)).
When the predicate does refuse a write, what happens next depends on what the
entry point promises. A hard delete and a create under the same id count as a
change too: the new row starts again at version 1, so the version alone could
not tell them apart; its props can. A row recreated with exactly the props
that were read is, for everything the merge decided, the row it read.

- `update()`, `upsertById()`, `upsertByIdFromRecord()` and `bulkUpsertById()`
  name the fields they change, so they re-read the row and apply those fields
  to it again, with claims planned from the row as it is now. The other
  session's write survives in every field the call does not name. Merge apply
  writes through `upsertByIdFromRecord()` and follows the same rule.
- `bulkReplaceById()` states the whole row, so it re-reads only to plan its
  claims from the row it replaces, and stores the row it was given. Where the
  backend runs it as one atomic submission with no read first, the submission
  gives back the node's previous claims again after its row write, so a claim
  the other session took is released along with the rest; on PostgreSQL it
  locks the node rows before it touches a claim, the order an update takes
  them in.
- A provenance reopen, and a `create()` landing on a tombstone, re-read the
  row and start again from it: a row another session brought back is left as
  it is (for `create()`, an already-exists error), and a row still deleted is
  revived from what it holds now.
- `importGraph()` with `onConflict: "update"` does not retry: the row is
  reported with `INTERCHANGE_NODE_UPDATE_TARGET_CHANGED` and keeps the other
  session's write (see [Interchange](/interchange)).

A call that retries does so once. If the row moves again before the second
write, the call fails with a `DatabaseOperationError` saying the row could not
be applied to a stable row, and nothing it planned for that row is written.
For a batch method that is one row of the batch: rows it wrote before that one
are kept or discarded by the [batch failure contract](#batch-methods-and-failures),
so a caller that catches the error inside `store.transaction()` and commits
keeps them. Before this predicate the second writer's full props were written
over the first writer's change, and its claims were planned for neither row:
the row could store a unique value no claim reserved, so a duplicate of it was
admitted.

A custom backend must declare `capabilities.nodeUpdatePrecondition`
(`"held-read"` or `"version-and-props"`) to take node updates; the store
refuses an update through one that does not with a `ConfigurationError`
(`NODE_UPDATE_PRECONDITION_UNSUPPORTED`) before the update writes anything.
`update()` and `bulkReplaceById()` refuse before any statement; every other
entry point (`upsertById()`, `bulkUpsertById()`, a `create()` that lands on a
tombstone, a provenance reopen, an import or merge row) refuses once the read
it makes to find the row finds one to update. An update of a kind with a
unique constraint additionally needs `"held-read"`: at `"version-and-props"`
it is refused before it writes (`NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ` on an
interactive backend, `CONSTRAINT_WRITE_FENCE_UNSUPPORTED` without
transactions). See [Backend authoring](/backend-authoring).

#### `compareAndSet(id, params)`

Applies a patch only while the current live row still has the supplied exact
property values. The id, expected values, and update execute as one set-based
mutation, so this closes the race left by a separate `getById()` followed by
`update()`.

```typescript
const reopened = await store.nodes.ChangeSet.compareAndSet(changeSetId, {
  expected: {
    tenantId,
    projectId,
    status: "adopted",
  },
  patch: { status: "proposed" },
});

const claimedUnassigned = await store.nodes.ChangeSet.compareAndSet(changeSetId, {
  expected: { assigneeId: compareAndSetAbsent },
  patch: { assigneeId },
});

if (!reopened) {
  // Missing row or stale/mismatched precondition; nothing was written.
}
```

Expected values are JSON scalars (`string`, `number`, `boolean`, or `null`) or a
`Date`, which matches the ISO text the store wrote for it.
Use the `compareAndSetAbsent` marker (imported from `@nicia-ai/typegraph/store`) to require that an optional
property is not stored. `undefined` is refused rather than treated as absence,
because it can disappear while an object is assembled or serialized; arrays and other
objects are refused so every backend uses the same exact scalar comparison.
Expected predicates are re-checked directly on the target row by the outer
`UPDATE`, so a concurrent writer cannot satisfy the guard and then change the
row before the patch lands.

On PostgreSQL, `false` can also mean that another transaction hard-deleted the
node and created it again under the same id while this call waited for it. The
node the call asked about is gone, whatever the new one holds; read again to
decide about the new one.

The complete after-image still goes through ordinary schema validation,
uniqueness, history/version bookkeeping, fulltext, and vector maintenance. This
makes `compareAndSet()` suitable for narrowly authorized exceptional recovery
without broadening a schema's normal transition map. It requires the same
transactional set-update backend support as `updateWhere()`.

#### `updateWhere(params)`

Updates a set of current, live nodes in one transactional operation and returns
the number of rows changed. A selector is mandatory: provide `candidates`,
`where`, one or more independent `exists` relationship predicates, or the
explicit `all: true` acknowledgement. `candidates` accepts a query created by
the same Store (or transaction) whose source resolves to exactly one concrete
node kind; its root node ids are intersected with any other selectors in the
same atomic write. `from(kind)` is polymorphic by default, so a candidate query
over a kind that has subclasses or `equivalentTo` kinds resolves to several
kinds and is refused with `ConfigurationError` (`details.code`
`SET_UPDATE_CANDIDATE_MULTIPLE_KINDS_UNSUPPORTED`); pass
`{ expansion: "exact" }` to `from()` to select only the named kind. A kind with
no subclasses or equivalents resolves to itself either way.
Candidate queries must contain concrete predicate values and select rows
directly. TypeGraph refuses `param()` references because `updateWhere()` has no
binding argument, and refuses `groupBy()` / `having()` because replacing an
aggregate projection with root node ids would change the query's grouping
semantics. Queries created by `withCheckedReads()` are also refused: embedding
one in a mutation would bypass the checked read's schema-version fence.

```typescript
const result = await store.nodes.Person.updateWhere({
  patch: { active: false },
  where: (person) => person.lastSeen.lt(cutoff),
  exists: [
    {
      edgeKind: "worksAt",
      direction: "out",
      relatedKind: "Company",
      whereRelated: (company) => company.field("status").string().eq("closed"),
    },
  ],
});
// { affectedCount: number }

const candidates = store
  .query()
  .from("Person", "person")
  .whereNode("person", (person) => person.age.gte(18))
  .select((context) => context.person.id);

await store.nodes.Person.updateWhere({
  candidates,
  patch: { active: true },
});
```

Each `exists` entry is evaluated independently and ANDed with the other
selectors. The patch is shallow: values replace top-level properties, explicit
`null` is preserved, and `undefined` removes an optional property. TypeGraph
validates every complete after-image and updates uniqueness, fulltext, vector,
history, and revision state in the same transaction. If any row or sidecar is
invalid, the whole update rolls back. This applies to `compareAndSet()` as
well. Validation uses the rows returned by the update statement. SQLite
`AFTER UPDATE` triggers run after the returned rows have been determined, so
avoid using them to rewrite fields the schema, claims or sidecars depend on.

Inside an existing transaction, the update owns a savepoint from its row
write through validation, sidecars and any revision advance it owes. Await
the update before issuing other work on the same native transaction, even
through a separate store binding. A refused update rolls back before its
error reaches the caller. Other successful work in that transaction can
still commit.

A transaction that cannot take a savepoint refuses the update before its
first statement with `SET_UPDATE_UNIT_UNAVAILABLE`. This includes a
Cloudflare Durable Object storage transaction. Call the update on the Store
outside that transaction so it can open its own rollback boundary.
The built-in update statements also refuse `SET_UPDATE_BIND_BUDGET_EXCEEDED`
when the candidate, patch and expectations exceed the executing port's
parameter budget. Reduce the statement's bound values before retrying.

The selectors are evaluated once, against the snapshot of the one statement
that also writes, and the write applies only to a row whose stored version is
still the one that snapshot selected. Under PostgreSQL `READ COMMITTED`, a row
that another transaction changes and commits after that snapshot (while this
update waits for its row lock) is skipped rather than patched on the strength
of its previous state, and `affectedCount` does not count it. The same holds
for a row deleted and re-created under the same id, even though the new row's
version starts again at the one the snapshot read: it is a different row, and
it is written only when it already matched the selectors in that snapshot.
Re-run `updateWhere()` to apply the patch to rows that still match.

The statement evaluates its candidate query once on every backend and reaches
the stored rows only through the selected keys, so its write phase never
rescans: it costs at most one scan of the nodes table plus constant work per
candidate, however stale PostgreSQL's planner statistics are. That matters
after a bulk load into a large shared table, which can leave PostgreSQL
believing the kind holds almost no rows. Whether PostgreSQL looks the keys up
or scans the table still follows those statistics, and in some states it scans
the whole table even for one candidate. Selecting the candidates is an ordinary
query too: under stale statistics, selecting one row by id can still read every
un-analyzed row of the kind, so a loop of single-row updates over a freshly
loaded kind slows as the kind grows until the table is analyzed (see
[stale statistics](/backend-setup#stale-statistics-on-a-large-shared-table-postgresql)).
Because the update is one statement, a backend's `updateNodeSet` called
directly on an autocommit connection is as atomic as one inside a transaction.

`updateWhere()` is current-state only and is intentionally unavailable on a
`StoreView`. Use `all: true` for an intentional whole-kind update:

```typescript
await store.nodes.Person.updateWhere({
  patch: { needsBackfill: false },
  all: true,
});
```

#### `delete(id, options?)`

Soft-deletes a node. A no-op for a node that is absent or already deleted.

```typescript
store.nodes.Person.delete(
  id: NodeId<Person>,
  options?: { expect: NodeDeletePlan },
): Promise<void>;
```

`expect` takes a plan from `planDelete(id)` and refuses the delete with
`NodeDeletePlanMismatchError`, before any write, when the plan the delete
computes for itself no longer matches it or the node is no longer live. Only a
composition whole's delete plans under a per-graph lock; see
[Previewing a delete](/ontology#previewing-a-delete) for what each isolation
level does with a write that commits concurrently.

#### `hardDelete(id)`

Removes a node's row, live or soft-deleted, with its uniqueness, fulltext and embedding rows, every
connected edge, and the Operational Identity assertions and closure rows that name it. The store
cannot undo it, but it does not remove every copy of the node: on a `history: true` store every
recorded version of the node and of its connected edges stays readable with `asOfRecorded(T)` at
an instant before the delete, the recorded identity assertions and transition log entries remain,
the revision journal keeps the node's kind and ID, and a branch forked earlier keeps its own copy.
See [Soft Delete vs Hard Delete](/core-concepts#soft-delete-vs-hard-delete) for the table per
store configuration, and [Deleting is not erasure](/limitations#deleting-is-not-erasure).
The operation requires interactive transactions to remove the row and its dependent data together.

```typescript
store.nodes.Person.hardDelete(id: NodeId<Person>): Promise<void>;
```

#### `find(filter?, temporal?)`

Finds nodes of this kind with optional filtering and pagination. The temporal
coordinate is a separate second argument (`temporalMode` / `asOf`), so the
filter object never mixes filtering with temporal scope.

```typescript
store.nodes.Person.find(
  filter?: {
    where?: (accessor) => Predicate;
    limit?: number;
    offset?: number;
  },
  temporal?: { temporalMode?: TemporalMode; asOf?: string },
): Promise<Node<Person>[]>;
```

The optional `where` predicate uses the same accessor API as `whereNode()` in the query builder:

```typescript
const activeUsers = await store.nodes.Person.find({
  where: (p) => p.status.eq("active"),
  limit: 50,
});

// Pass the temporal coordinate as the second argument.
const asOfLastYear = await store.nodes.Person.find({ where: (p) => p.status.eq("active") }, { temporalMode: "asOf", asOf: "2024-01-01T00:00:00.000Z" });
```

#### `count(temporal?)`

Counts nodes of this kind (excluding soft-deleted nodes). Accepts the same
optional temporal coordinate as `find`.

```typescript
store.nodes.Person.count(temporal?: {
  temporalMode?: TemporalMode;
  asOf?: string;
}): Promise<number>;
```

#### `createFromRecord(data, options?)`

Creates a node from untyped data, relying on runtime Zod validation. Use this for
dynamic dispatch (changesets, migrations, imports) where the data shape is determined
at runtime, not compile time. The return type is fully typed — only the input gate is relaxed.

```typescript
store.nodes.Person.createFromRecord(
  data: Record<string, unknown>,
  options?: { id?: string; validFrom?: string | null; validTo?: string }
): Promise<Node<Person>>;
```

```typescript
// Data arrives from an external source at runtime
const importedRow: Record<string, unknown> = JSON.parse(line);
const person = await store.nodes.Person.createFromRecord(importedRow);
// person is fully typed as Node<Person>
```

#### `upsertById(id, props, options?)`

Creates or updates a node by ID.

```typescript
store.nodes.Person.upsertById(
  id: string,
  props: { name: string; email?: string },
  options?: {
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "refuse" | "preserve";
  }
): Promise<Node<Person>>;
```

**Behavior:**

- Creates a new node if no node with the ID exists
- Updates the existing node if one exists
- Un-deletes soft-deleted nodes (clears `deletedAt`)

**Coalescing unchanged upserts.** When the store is created with
[`coalesceUnchangedUpserts: true`](#createstoregraph-backend-options), an upsert
whose validated props are value-identical to the existing **live** row performs
**no write at all** — no update, no recorded history row, no revision-anchor
advance, and no `update` operation hooks — and resolves with the existing node
(its original `validFrom` / `updatedAt` / `version`). Enable it for
at-least-once / replay materializers, where a byte-identical re-delivery would
otherwise rewrite every row and grow recorded history by one per delivery. A
write still happens (never coalesced) when the row is soft-deleted (an upsert
resurrects it), when an explicit `validFrom` / `validTo` MOVES the window the row
already holds, or when any prop differs after Zod normalization. Re-stating the
window a row already holds — including clearing an already-open end — coalesces
like any other unchanged value after backend capability validation, and a
`validFrom` naming a bound a live row does not hold is refused rather than
written (see
[Immutable validity lower bounds](/errors/#immutable_validity_lower_bound)) —
with this option on or off, because coalescing must not decide whether an
unappliable or malformed bound is reported. The default is off, because some
consumers want an audit row per re-delivery as proof the event was reprocessed.
In a receipt, a coalesced upsert still counts as one write intent
(`writes.total`) but captures nothing (`recorded` stays `undefined`) — the same
shape as a no-op delete.

**Create-only event time.** The default
`onImmutableLowerBound: "refuse"` treats `validFrom` as an assertion on every
branch. Event projectors that carry the source start on every revision can use
`"preserve"`: create and resurrection still validate and store `validFrom`,
while a live-row update preserves the bound already stored and applies the new
props and `validTo`. This is an explicit branch policy, not a silent drop, and
avoids catching `IMMUTABLE_VALIDITY_LOWER_BOUND` as normal control flow.

#### `upsertByIdFromRecord(id, data, options?)`

Upserts a node from untyped data, relying on runtime Zod validation. Same behavior
as `upsertById` but accepts `Record<string, unknown>` instead of the typed schema input.

```typescript
store.nodes.Person.upsertByIdFromRecord(
  id: string,
  data: Record<string, unknown>,
  options?: {
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "refuse" | "preserve";
  }
): Promise<Node<Person>>;
```

```typescript
// Pre-seeded ID with dynamic data from a changeset
const run = await store.nodes.Run.upsertByIdFromRecord(prepared.runId, { status: "running", ...dynamicConfig });
```

#### Batch methods and failures

The batch methods take a whole input in one call: on node collections `bulkCreate`, `bulkInsert`,
`bulkUpsertById`, `bulkReplaceById`, `bulkDelete`, `bulkHardDelete`, `bulkGetOrCreateByConstraint` and
`bulkReparent`; on edge collections `bulkCreate`, `bulkInsert`, `bulkUpsertById`, `bulkDelete`,
`bulkHardDelete` and `bulkGetOrCreateByEndpoints`.

Inside `store.transaction()` a batch method runs in the caller's transaction, and what a failure
leaves behind when the callback catches the error and the transaction commits depends on the method:

- **Node and edge `bulkHardDelete`** run their writes behind a savepoint. A failure among them rolls the
  savepoint back before the error reaches the callback, so the commit keeps none of the call's writes.
  The operation refuses before writing when the existing transaction cannot provide a savepoint.
- **Single-node and single-edge `hardDelete`** doom an existing transaction if the operation fails
  after it may have written. A TypeGraph-owned transaction then rejects and rolls back even if its
  callback catches the original failure. Roll back a native transaction you own after such a refusal.
- **Node `bulkCreate` and `bulkInsert`** take no routine savepoint. A positively classified
  later-row refusal can leave earlier complete row-only inserts in the transaction. If a row might
  have been left without its claim, projection, or other required follow-up, or an insert reply was
  lost, the callback gets the original failure and the transaction refuses commit with
  [`TransactionDoomedError`](/errors#transactiondoomederror). The same rule applies to a single
  node create. A transactionless backend refuses a portable multi-step create before writing.
  A manual SQL `ROLLBACK TO SAVEPOINT` can restore the driver connection while TypeGraph still
  considers the transaction doomed. Roll back the outer transaction and retry in a fresh one.
- **Other batch methods** generally take no savepoint. Earlier complete writes can stay in the
  transaction after a later refusal. See
  [Limitations](/limitations#a-bulk-refusal-caught-inside-storetransaction-can-keep-earlier-rows).
- **Node `bulkUpsertById` and `bulkReplaceById`** that both create and update judge their update half
  against the rows they hold before either half writes, and **node `bulkGetOrCreateByConstraint`** holds
  every row it updates or resurrects before its first leg writes. A refusal that still follows an earlier
  write of the batch (for example, because another session claims a key in between) reaches the
  caller as its original error. If the callback catches it, further TypeGraph calls reject with
  [`TransactionDoomedError`](/errors#transactiondoomederror). The transaction rolls back and rejects
  with that error, preserving the original failure as its cause.

A failed call counts 0 in [transaction receipts](#transaction-receipts). To discard
earlier rows from a batch that permits a partial result, let the error leave the
callback. Await a `bulkHardDelete` before starting other TypeGraph work on the same
transaction. TypeGraph refuses overlap with
[`TransactionCallRefusedError`](/errors#transactioncallrefusederror), using
`"savepoint-open"` for a call that enters while the unit is open and
`"siblings-in-flight"` for a unit started beside a running call.

#### `bulkCreate(items)`

Creates multiple nodes efficiently. Uses a single multi-row INSERT when the backend supports it.

```typescript
store.nodes.Person.bulkCreate(
  items: readonly {
    props: { name: string; email?: string };
    id?: string;
    validFrom?: string | null;
    validTo?: string;
  }[]
): Promise<Node<Person>[]>;
```

Use `bulkInsert` when you don't need the created nodes back:

```typescript
await store.nodes.Person.bulkInsert(batch);
```

#### `bulkInsert(items)`

Inserts multiple nodes without returning results. This is the dedicated fast path for bulk
ingestion — wrapped in a transaction when the backend supports it.

```typescript
store.nodes.Person.bulkInsert(
  items: readonly {
    props: { name: string; email?: string };
    id?: string;
    validFrom?: string | null;
    validTo?: string;
  }[]
): Promise<void>;
```

#### `bulkUpsertById(items)`

Creates or updates multiple nodes by ID.

```typescript
store.nodes.Person.bulkUpsertById(
  items: readonly {
    id: string;
    props: { name: string; email?: string };
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "refuse" | "preserve";
  }[]
): Promise<Node<Person>[]>;
```

With [`coalesceUnchangedUpserts: true`](#createstoregraph-backend-options) the
dirty-check is applied per item: value-identical items are skipped from the
write batch but still appear in the returned array (the existing node, in input
order). See [`upsertById`](#upsertbyidid-props-options).

#### `bulkReplaceById(items)`

Creates or completely replaces multiple node documents by distinct IDs:

```typescript
store.nodes.Person.bulkReplaceById(
  items: readonly {
    id: string;
    props: { name: string; email?: string };
  }[]
): Promise<Node<Person>[]>;
```

Unlike `bulkUpsertById`, replacement does not merge with stored properties.
An omitted optional field is removed. Missing IDs are created, live rows keep
their stored validity window, and tombstones are resurrected with a freshly
stamped validity window. The method deliberately accepts no temporal mutation
options: its complete postimage is knowable before dispatch, which lets eligible
serverless backends execute the call without a preimage read. Duplicate IDs are
refused rather than interpreted as an ordered script.

#### `bulkDelete(ids)`

Soft-deletes multiple nodes.

```typescript
store.nodes.Person.bulkDelete(
  ids: readonly NodeId<Person>[]
): Promise<void>;
```

On eligible bundled roots, a restricted node kind runs this call as one
schema-fenced atomic exchange, including owner-side uniqueness and disjointness
claim cleanup. Kinds that owe search, identity, or capture cleanup, or
cascade/disconnect work, use the transactional path instead.

#### `bulkHardDelete(ids)`

Hard-deletes multiple nodes. It removes and keeps exactly what `hardDelete()` does, so it is not an
erasure either: recorded history, the revision journal and earlier branches keep their copies (see
[`hardDelete(id)`](#harddeleteid)).

```typescript
store.nodes.Person.bulkHardDelete(
  ids: readonly NodeId<Person>[]
): Promise<void>;
```

The call leaves exactly the state that calling `hardDelete()` once per ID, in
the order the IDs first appear, inside one transaction leaves: each node is
removed with its uniqueness, fulltext and embedding rows and every connected
edge (live or soft-deleted, of any edge kind), each node's `onDelete` behavior
applies, a composition whole's parts are deleted with it, and its Operational
Identity assertions are detached. Absent IDs, IDs that exist only under another
node kind, and repeated IDs are ignored, and a history store captures each
removed row's last version without recording a delete row. Every node is judged
before the first row is removed, so the first refusal the per-ID loop would
reach (for example `RestrictedDeleteError` from an `onDelete: "restrict"` node
that still has an edge) refuses the whole call and deletes nothing.

Each node is judged against the graph the earlier IDs' deletes leave, exactly as
the loop judges it. When two nodes of the call are connected and both are
`restrict`, the error names whichever comes first in the input; a `cascade`
node earlier in the input removes the edge a later node would otherwise be
refused for.

A node whose delete cascades to no composition parts, and that no identity
assertion or identity class names, is removed set-wise: the call
reads the batch's rows, connected edges and identity participation with a fixed
number of statements per bind-budget chunk, and removes such nodes in runs with
another fixed number per chunk, so 10 and 1,000 of them cost the same
statements apart from extra chunks. A composition whole with parts and an
identity participant go through the same path as `hardDelete()` and cost what it
costs. A backend without the optional `hardDeleteNodesBatch` and
`findEdgesConnectedToNodes` ports gets one statement set per node instead.
Like the other batch methods, it fires no operation hooks.

On its own the call is one write transaction. Inside `store.transaction()` it
runs in the caller's transaction, and its writes sit behind a savepoint: if one
of them fails and the callback catches the error, the commit keeps none of the
call's writes (see [Batch methods and failures](#batch-methods-and-failures)).
TypeGraph refuses overlapping calls on the same transaction (see
[Overlapping calls in one transaction](#overlapping-calls-in-one-transaction)).
The call requires interactive transactions and refuses before writing when the
backend cannot open one. An existing transaction must also support savepoints.

Claim rows still held by a removed node's soft-deleted edges are left in place,
as `hardDelete()` leaves them.

#### `getOrCreateByConstraint(constraintName, props, options?)`

Looks up an existing node by a named uniqueness constraint. Returns the match if found, or creates a new node if not.

```typescript
store.nodes.Person.getOrCreateByConstraint(
  constraintName: string,
  props: { name: string; email?: string },
  options?: { ifExists?: "return" | "update" } // Default: "return"
): Promise<{
  node: Node<Person>;
  action: "created" | "found" | "updated" | "resurrected";
}>;
```

#### `bulkGetOrCreateByConstraint(constraintName, items, options?)`

Batch version of `getOrCreateByConstraint`. Returns results in input order.

```typescript
store.nodes.Person.bulkGetOrCreateByConstraint(
  constraintName: string,
  items: readonly {
    props: { name: string; email?: string };
    // Per item, as on bulkCreate: see partOf on get-or-create.
    partOf?: { whole; via?; props?; validFrom?; validTo? };
  }[],
  options?: { ifExists?: "return" | "update" }
): Promise<
  {
    node: Node<Person>;
    action: "created" | "found" | "updated" | "resurrected";
  }[]
>;
```

Items whose constraint matches an existing node are decided together before
the batch writes anything: every attachment verdict a stated `partOf` can
reach (counting the attachments of the rows the batch will create), and —
with `ifExists: "update"` or on a resurrection — the property update's
validation and unique-key probes, a restored row's disjointness and identity
checks. A refusal from a matched item therefore leaves nothing written,
including when you catch it on `tx` inside `store.transaction(...)`. Unmatched
items are created afterwards; see
[`partOf` on get-or-create is a postcondition](/ontology#partof-on-get-or-create-is-a-postcondition)
for what a new row can still refuse after the matched items wrote.

#### `findByConstraint(constraintName, props)`

Looks up a node by a named uniqueness constraint without creating.
Returns the matching node or `undefined`. Soft-deleted nodes are excluded.

```typescript
store.nodes.Person.findByConstraint(
  constraintName: string,
  props: { name: string; email?: string }
): Promise<Node<Person> | undefined>;
```

```typescript
const alice = await store.nodes.Person.findByConstraint("email", {
  email: "alice@example.com",
  name: "Alice",
});

if (alice) {
  console.log(alice.id, alice.name);
}
```

Throws `NodeConstraintNotFoundError` if the constraint name is not defined on the node type.

#### `bulkFindByConstraint(constraintName, items)`

Batch version of `findByConstraint`. Returns results in input order,
with `undefined` for non-matches. Deduplicates within-batch lookups automatically.

```typescript
store.nodes.Person.bulkFindByConstraint(
  constraintName: string,
  items: readonly { props: { name: string; email?: string } }[]
): Promise<(Node<Person> | undefined)[]>;
```

```typescript
const results = await store.nodes.Person.bulkFindByConstraint("email", [{ props: { email: "alice@example.com", name: "Alice" } }, { props: { email: "nobody@example.com", name: "Nobody" } }, { props: { email: "bob@example.com", name: "Bob" } }]);
// results[0]: Node<Person> (Alice)
// results[1]: undefined
// results[2]: Node<Person> (Bob)
```

#### `bulkFindByIndex(indexName, items, options?)`

Batched candidate retrieval against a **declared node index** (from
[`defineNodeIndex`](/performance/indexes)). For each input record, returns the
live nodes that share its declared index key. Unlike `bulkFindByConstraint`,
the index may be **non-unique**, so each input yields a (possibly empty) array
rather than a single optional node — this is candidate discovery (import
reconciliation, dedup candidates, joining records by a composite key), not a
uniqueness guarantee. For unique lookups prefer `bulkFindByConstraint`.

```typescript
store.nodes.Person.bulkFindByIndex(
  indexName: string,
  items: readonly { props: Partial<{ name: string; email?: string }> }[],
  options?: { limitPerInput?: number }
): Promise<readonly Node<Person>[][]>;
```

```typescript
// Index: defineNodeIndex(Person, { name: "by_tenant", fields: ["tenantId"] })
const candidates = await store.nodes.Person.bulkFindByIndex("by_tenant", [{ props: { tenantId: "t1" } }, { props: { tenantId: "t2" } }]);
// candidates[0]: Node<Person>[]  (everyone in t1)
// candidates[1]: Node<Person>[]  (everyone in t2)
```

Semantics: one bucket per input in input order (empty input → `[]`); live,
non-soft-deleted nodes only; buckets ordered by node id; only `index.fields`
are used (not `coveringFields` or `keySystemColumns`), with the index's
partial `where` applied to stored rows. A missing/`undefined` indexed field
matches stored `NULL`.

- `options.limitPerInput` caps each bucket (positive integer); unbounded by
  default. On backends without SQL window functions
  (`capabilities.windowFunctions: false`) the cap is applied in memory rather
  than via `ROW_NUMBER()` — same result.
- Throws `NodeIndexNotFoundError` for an unknown index, `ConfigurationError`
  for an index declared without `fields` (only `coveringFields` and/or
  `keySystemColumns` — nothing to probe by) or for a date-typed key field
  (which can't compare identically across SQLite and PostgreSQL), and
  `ValidationError` for a non-positive `limitPerInput` or a non-scalar probe
  value.

See [Index-backed lookup](/performance/indexes#batched-index-lookup-bulkfindbyindex)
for details.

### Edge Collections

Each edge type has a type-safe collection. The `from` and `to` parameters are
constrained to only accept node types declared in the edge registration.

#### `create(from, to, props)`

Creates an edge. TypeScript enforces valid endpoint types.

```typescript
// Given: worksAt: { type: worksAt, from: [Person], to: [Company] }

store.edges.worksAt.create(
  from: NodeRef<Person>,
  to: NodeRef<Company>,
  props: { role: string }
): Promise<Edge<worksAt>>;

// Preferred: Pass node objects directly
await store.edges.worksAt.create(alice, acme, { role: "Engineer" });

// Compile error - Company is not a valid 'from' type
await store.edges.worksAt.create(acme, alice, { role: "Engineer" });
```

#### Node References

Both forms are **exactly equivalent**—TypeGraph extracts `kind` and `id` from either:

```typescript
// Full node object (preferred - cleaner syntax)
await store.edges.worksAt.create(alice, acme, { role: "Engineer" });

// Explicit reference (useful when you only have IDs)
await store.edges.worksAt.create({ kind: "Person", id: aliceId }, { kind: "Company", id: acmeId }, { role: "Engineer" });
```

Use the explicit `{ kind, id }` form when you have IDs but not the full node objects (e.g., from a
previous query or external input).

#### `getById(id)`

Retrieves an edge by ID.

```typescript
store.edges.worksAt.getById(id: EdgeId<worksAt>): Promise<Edge<worksAt> | undefined>;
```

When a persisted id crosses an untyped boundary, brand it before passing it to
read/update/delete APIs:

```typescript
const id = asEdgeId<typeof worksAt>(row.edgeId);
const edge = await store.edges.worksAt.getById(id);
```

Edge write APIs that mint ids still accept plain strings.

#### `getByIds(ids)`

Retrieves multiple edges by ID, returning results in input order with `undefined`
for missing IDs. Costs one statement per bind-limit chunk where the backend
exposes a batch read (`getEdges`); where it does not, it falls back to one lookup
per distinct id, issued concurrently.

```typescript
store.edges.worksAt.getByIds(
  ids: readonly EdgeId<worksAt>[],
  options?: QueryOptions
): Promise<readonly (Edge<worksAt> | undefined)[]>;
```

```typescript
const [edge1, edge2] = await store.edges.worksAt.getByIds([id1, id2]);
```

#### `update(id, props, options?)`

Updates edge properties.

```typescript
store.edges.worksAt.update(
  id: EdgeId<worksAt>,
  props: Partial<{ role: string }>,
  options?: { validTo?: string } | { clearValidTo: true }
): Promise<Edge<worksAt>>;
```

#### `findFrom(from, options?)`

Finds edges from a node. Honors the same temporal model as `getById` / `find`:
with no `options`, the graph's default `temporalMode` applies (so under the
default `"current"` mode, edges outside their `validFrom` / `validTo` window are
excluded). Pass `temporalMode` / `asOf` to read the endpoint's edges at another
coordinate — e.g. `{ temporalMode: "includeEnded" }` for every non-deleted edge.

```typescript
store.edges.worksAt.findFrom(
  from: NodeRef<Person>,
  options?: { temporalMode?: TemporalMode; asOf?: string }
): Promise<Edge<worksAt>[]>;
```

#### `findTo(to, options?)`

Finds edges to a node. Temporal semantics mirror `findFrom`.

```typescript
store.edges.worksAt.findTo(
  to: NodeRef<Company>,
  options?: { temporalMode?: TemporalMode; asOf?: string }
): Promise<Edge<worksAt>[]>;
```

#### `bulkFindFrom(froms, options?)` / `bulkFindTo(tos, options?)`

Finds the edges of a **set** of endpoints in one read. This is `findFrom` /
`findTo` with the endpoint predicate widened from `from_id = ?` to
`from_id IN (...)` — the same index prefix seek, the same temporal model, the
same per-endpoint ordering — so a page of N nodes costs one statement per
endpoint kind and bind-budget chunk instead of N singleton statements.

Results are grouped per input: index `i` of the returned array holds the edges
of `froms[i]`, an endpoint with no edges gets an empty array, and repeated
inputs each get their own copy. Pass `limitPerInput` to bound each endpoint's
fan-out; it keeps the leading edges of that endpoint's `findFrom` order. Large
inputs are transparently split across statements to respect the backend's
bound-parameter budget.

Requires a backend that implements the `findEdgesByEndpointSet` operation —
both bundled Drizzle backends do. On a custom backend without it, these
methods throw a `ConfigurationError` instead of falling back to one
`findFrom` per input: a caller reaching for a bulk read is asking for a
set-oriented read, so quietly issuing N singleton statements would be the cost
surprise the method exists to remove. Loop over `findFrom` / `findTo` yourself
if that trade is fine.

```typescript
store.edges.worksAt.bulkFindFrom(
  froms: readonly NodeRef<Person>[],
  options?: { temporalMode?: TemporalMode; asOf?: string; limitPerInput?: number }
): Promise<readonly Edge<worksAt>[][]>;
```

```typescript
const people = await store.nodes.Person.find({ limit: 50 });
const jobsPerPerson = await store.edges.worksAt.bulkFindFrom(people);
// jobsPerPerson[i] holds the worksAt edges of people[i]
```

#### `store.bulkFindEdgesFrom(params, options?)`

Reads multiple edge kinds from heterogeneous source kinds through one set-oriented backend
operation. The result preserves source-group and ID order, includes an empty `edges` array for a
source with no matches, and preserves repeated source references as separate result entries.

The bundled SQLite and PostgreSQL backends issue one statement per bind-budget chunk, independent
of the number of licensed `(source kind, edge kind)` combinations. `limitPerInput` bounds each
source's fan-out. Temporal options have the same meaning as edge-collection reads, and
`StoreView.bulkFindEdgesFrom` supplies its pinned coordinate automatically.

```typescript
const results = await store.bulkFindEdgesFrom(
  {
    sources: [
      { kind: "Company", ids: companyIds },
      { kind: "Person", ids: personIds },
    ],
    edgeKinds: ["employs", "owns", "dependsOn"],
  },
  { limitPerInput: 20 },
);

for (const { source, edges } of results) {
  console.log(source.kind, source.id, edges.length);
}
```

The operation validates every dynamic kind against the Store's graph. It requires a backend that
implements `findEdgesByHeterogeneousEndpointSet`; a custom backend without that capability gets a
`ConfigurationError` instead of an implicit loop of singleton reads.

#### `store.bulkFindEdgesTo(params, options?)`

The reverse-direction mirror accepts `targets` and `edgeKinds`, returning `{ target, edges }`
buckets in input order. It shares the forward method's chunking, empty/repeated bucket behavior,
`limitPerInput`, capability checks, and temporal options. `StoreView.bulkFindEdgesTo` uses the
view's pinned coordinate.

```typescript
const inbound = await store.bulkFindEdgesTo({
  targets: [{ kind: "Document", ids: documentIds }],
  edgeKinds: ["owns", "references"],
});
```

For a single edge kind, `store.edges.references.bulkFindTo(targets)` already provides a
set-oriented reverse read. Neither API needs `store.batch()`.

#### `batchFindFrom(from, options?)` / `batchFindTo(to, options?)` / `batchFindByEndpoints(from, to, options?)`

Deferred variants of `findFrom`, `findTo`, and `findByEndpoints` for use with
[`store.batch()`](#batch-query-execution). These return a `BatchableQuery` instead of
executing immediately. `batchFindFrom` / `batchFindTo` accept the same temporal
`options` as `findFrom` / `findTo`.

Batching them does not merge the reads — each still costs its own statement, and they share a
connection only when the backend supports transactions. It is not a snapshot: PostgreSQL's default
read-committed isolation lets a later read observe a commit the earlier ones did not. To read edges
for many sources in one statement, traverse from them in a single query.

```typescript
store.edges.worksAt.batchFindFrom(
  from: NodeRef<Person>,
  options?: { temporalMode?: TemporalMode; asOf?: string }
): BatchableQuery<Edge<worksAt>>;
store.edges.worksAt.batchFindTo(
  to: NodeRef<Company>,
  options?: { temporalMode?: TemporalMode; asOf?: string }
): BatchableQuery<Edge<worksAt>>;
store.edges.worksAt.batchFindByEndpoints(
  from: NodeRef<Person>,
  to: NodeRef<Company>,
  options?: { matchOn?: readonly string[]; props?: Partial<{ role: string }> }
): BatchableQuery<Edge<worksAt>>;
```

```typescript
// Execute multiple edge lookups in sequence — one statement each
const [skills, employer] = await store.batch(store.edges.hasSkill.batchFindFrom(alice), store.edges.worksAt.batchFindFrom(alice));
```

`batchFindByEndpoints` returns a 0-or-1 element array (matching the at-most-one semantics of `findByEndpoints`).

#### `find(filter?, temporal?)`

Finds edges with endpoint filtering. The temporal coordinate is a separate
second argument, mirroring `store.nodes.<kind>.find`.

```typescript
store.edges.worksAt.find(
  filter?: {
    from?: NodeRef<Person>;
    to?: NodeRef<Company>;
    limit?: number;
    offset?: number;
  },
  temporal?: { temporalMode?: TemporalMode; asOf?: string },
): Promise<Edge<worksAt>[]>;
```

For edge property filters, use the query builder with `whereEdge(...)`.

#### `count(filter?, temporal?)`

Counts edges matching filters.

```typescript
store.edges.worksAt.count(
  filter?: {
    from?: NodeRef<Person>;
    to?: NodeRef<Company>;
  },
  temporal?: { temporalMode?: TemporalMode; asOf?: string },
): Promise<number>;
```

#### `delete(id)`

Soft-deletes an edge.

```typescript
store.edges.worksAt.delete(id: EdgeId<worksAt>): Promise<void>;
```

#### `hardDelete(id)`

Removes an edge's row. The store cannot undo it, but on a `history: true` store the edge's recorded
versions, with their properties, stay readable with `asOfRecorded(T)` at an instant before the
delete. Removing an edge that owes claim cleanup requires interactive transactions.

```typescript
store.edges.worksAt.hardDelete(id: EdgeId<worksAt>): Promise<void>;
```

#### `bulkCreate(items)`

Creates multiple edges efficiently. Uses a single multi-row INSERT when the backend supports it.

```typescript
store.edges.worksAt.bulkCreate(
  items: readonly {
    from: NodeRef<Person>;
    to: NodeRef<Company>;
    props?: { role: string };
    id?: string;
    validFrom?: string | null;
    validTo?: string;
  }[]
): Promise<Edge<worksAt>[]>;
```

Use `bulkInsert` for high-volume edge ingestion when you do not need returned payloads:

```typescript
await store.edges.worksAt.bulkInsert(edgeBatch);
```

#### `bulkInsert(items)`

Inserts multiple edges without returning results. This is the dedicated fast path for bulk
ingestion — wrapped in a transaction when the backend supports it.

```typescript
store.edges.worksAt.bulkInsert(
  items: readonly {
    from: NodeRef<Person>;
    to: NodeRef<Company>;
    props?: { role: string };
    id?: string;
    validFrom?: string | null;
    validTo?: string;
  }[]
): Promise<void>;
```

#### `bulkDelete(ids)`

Soft-deletes multiple edges.

```typescript
store.edges.worksAt.bulkDelete(
  ids: readonly EdgeId<worksAt>[]
): Promise<void>;
```

On eligible bundled roots, the whole call is one schema-fenced atomic exchange.
An ID belonging to another edge kind refuses the call and rolls back every
chunk. Portable backends batch both the authoritative lookup and soft delete
when their optional batch ports are available.

#### `bulkHardDelete(ids)`

Hard-deletes multiple edges. As with `hardDelete()`, a `history: true` store keeps their recorded
versions.

```typescript
store.edges.worksAt.bulkHardDelete(
  ids: readonly EdgeId<worksAt>[]
): Promise<void>;
```

The call leaves exactly the state that calling `hardDelete()` once per ID inside
one transaction leaves: live and soft-deleted edges are removed, absent and
repeated IDs are ignored, cardinality and composition claims are released, and a
history store captures each removed edge's last version without recording a
delete row. Every ID is resolved and judged before the first row is removed, so
an ID belonging to another edge kind (`ValidationError` with
`EDGE_IDENTITY_MISMATCH_CODE`), or a delete that would leave a live
`existence: "required"` part without its whole (`CompositionExistenceError`),
refuses the whole call and deletes nothing.

The call makes one batched lookup, then one delete per bind-budget chunk that
also asserts the collection's kind, so an ID re-pointed at another kind by a
concurrent writer is never removed, and claims are released only for the rows
the delete actually removed, so such a replacement keeps its own. A backend
without the optional `hardDeleteEdgesBatch` port issues one delete per edge
instead. The only per-edge statement on the batched path is the part read the
required-existence check makes, and only for a composition edge whose part kind
is `existence: "required"`. Like the other batch methods, it fires no
operation hooks.

On its own the call is one write transaction. Inside `store.transaction()` it
runs in the caller's transaction, and its deletes and claim releases sit behind
a savepoint: if one of them fails and the callback catches the error, the
commit keeps none of the call's writes (see
[Batch methods and failures](#batch-methods-and-failures)). TypeGraph refuses
overlapping calls on the same transaction (see
[Overlapping calls in one transaction](#overlapping-calls-in-one-transaction)).
A nonempty call on an existing transaction requires savepoint control. On a
transactionless backend, a call resolving to one unconstrained edge can use the
single-edge DELETE. Other nonempty calls refuse before writing.

#### `bulkUpsertById(items)`

Creates or updates multiple edges by ID.

```typescript
store.edges.worksAt.bulkUpsertById(
  items: readonly {
    id: string;
    from: NodeRef<Person>;
    to: NodeRef<Company>;
    props?: { role: string };
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
  }[]
): Promise<Edge<worksAt>[]>;
```

#### `getOrCreateByEndpoints(from, to, props, options?)`

Looks up an existing edge by endpoints (and optionally by property fields via `matchOn`).
Returns the match if found, or creates a new edge if not.

Declare the durable identity in the graph registration. An empty `fields`
array means directed endpoints only; otherwise the named top-level persisted
properties join the endpoint key.

```typescript
edges: {
  worksAt: {
    type: worksAt,
    from: [Person],
    to: [Company],
    matchIdentity: { name: "employment", fields: ["role"] },
  },
}
```

When this declaration exists, omitting `matchOn` uses its fields. A supplied
`matchOn` must name exactly the same field set or the call is refused; it can
never silently select a different identity. The identity fields are immutable
through ordinary updates, soft deletion retains the key for deterministic
resurrection, and hard deletion releases it. Direct creates and import paths
materialize the same key, so they cannot bypass endpoint convergence.
The complete indexed identity tuple is limited to 2,000 UTF-8 bytes on every
backend. Larger identities refuse with
`EDGE_MATCH_IDENTITY_KEY_TOO_LARGE` before writing, rather than succeeding on
SQLite and later exceeding PostgreSQL's btree tuple limit. Durable identities
must use compact JSON-scalar fields: strings, finite numbers, booleans,
literals, enums, and nullable/optional/readonly unions of those types. Schema
defaults, prefaults, and catch values are accepted when their wrapped output
type stays inside that grammar. Transforms, pipes, and codecs are refused
because their runtime result cannot be proven portable. `z.date()`, objects,
arrays, maps, and sets are refused for the same reason. Long scalar payloads refuse
per row during import, so one malformed edge does not roll back unrelated rows.
Adding, removing, or changing the declaration is a breaking schema change.
The first release refuses that migration while the edge kind holds rows; export
and hard-delete the rows, migrate, then import them to materialize the new key.
It never activates a declaration over legacy rows with `NULL` keys.

```typescript
store.edges.worksAt.getOrCreateByEndpoints(
  from: NodeRef<Person>,
  to: NodeRef<Company>,
  props: { role: string },
  options?: {
    matchOn?: readonly ("role")[]; // Default: []
    ifExists?: "return" | "update"; // Default: "return"
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "refuse" | "preserve"; // Default: "refuse"
  }
): Promise<{
  edge: Edge<worksAt>;
  action: "created" | "found" | "updated" | "resurrected";
}>;
```

`validFrom` applies when the operation creates or resurrects the edge. On an
`"updated"` live match, `onImmutableLowerBound: "preserve"` treats it as
create/resurrection-only input: the stored start remains unchanged while props
and `validTo` are applied. The default `"refuse"` policy instead refuses a
`validFrom` naming a different instant; restating the bound the edge already
holds is accepted. See
[Immutable validity lower bounds](/errors/#immutable_validity_lower_bound).
On a resurrection, naming `validFrom` asserts the COMPLETE window: an
accompanying `validTo` is applied, and an omitted one reopens the revived row
rather than keeping the tombstoned incarnation's end. `validTo` applies when
the edge is created, updated, or resurrected, and may not precede the row's
effective start — see
[Inverted validity windows](/errors/#inverted_validity_window). When `ifExists`
is omitted or `"return"`, a live match produces the `"found"` action and neither
temporal option changes the edge.
The bundled one-statement arbiter implements a contended/found result through
the database conflict target. PostgreSQL and SQLite consequently perform a
no-op physical update on this path: it can acquire a row lock and produce
write amplification even though the logical edge is unchanged. This is the
trade-off that keeps a cache-safe create/found verdict to one database request;
do not treat `getOrCreateByEndpoints` as a read primitive on a hot identity.
Inside a caller-owned PostgreSQL `repeatable_read` or `serializable`
transaction, contention can instead abort that whole transaction with SQLSTATE
`40001`. Retry the complete caller transaction; TypeGraph cannot safely replay
only a nested callback whose surrounding relational work it does not own.
At any isolation level, two transactions converging on durable identities in
opposite orders can deadlock on their incumbent row locks and PostgreSQL can
abort one with SQLSTATE `40P01`. Apply the same whole-transaction retry policy.
`clearValidTo` is the exception: a live match can apply it only under
`ifExists: "update"`. Supplying it with the default/`"return"` mode refuses with
`ConfigurationError` code `CLEAR_VALID_TO_REQUIRES_UPDATE` instead of silently
returning an ended edge. A create or tombstone resurrection can still apply the
clear request.

With `coalesceUnchangedUpserts: true`, an `ifExists: "update"` match whose
validated props and requested validity bounds already equal the live edge is a
no-op. It returns the existing edge with action `"found"`; action `"updated"`
therefore always means an UPDATE ran. The same rule applies per item to
`bulkGetOrCreateByEndpoints`. Confirming that no-op requires the endpoint
match-key convergence fence; a top-level backend without transactions refuses
it with `CONSTRAINT_WRITE_FENCE_UNSUPPORTED` rather than eliding the write from
an unfenced read.

#### `bulkGetOrCreateByEndpoints(items, options?)`

Batch version of `getOrCreateByEndpoints`. Returns results in input order.
The bundled backends read all candidate endpoint pairs with set-oriented
statements rather than one lookup per item. These are exact directed-pair
joins, so a high-fan-out source does not materialize all of its unrelated
outgoing edges for client-side filtering. For a schema-declared durable
`matchIdentity` with `cardinality: "many"`, the declaration's match fields,
default `ifExists: "return"`, and no temporal mutation, bundled roots use one
closed native atomic exchange. That program owns endpoint validation, durable
identity arbitration and ordered live results, so it does not perform an
outside probe or open a separate interactive transaction. Its authoritative
upsert establishes an all-live `"found"` result in the same exchange, but can
take incumbent-row locks and produce write amplification. An all-live
default-`"return"` batch outside that envelope is read-only and returns from one
set-oriented root read. Other outcomes retain the set-oriented read plus
transactional write path. Tombstoned winners
roll the native attempt back and refuse transactionless convergence with the
typed `CONSTRAINT_WRITE_FENCE_UNSUPPORTED` (`edgeMatchKeyConvergence`) error;
use a transaction-capable backend when resurrection must preserve schema-aware
partial updates.

```typescript
store.edges.worksAt.bulkGetOrCreateByEndpoints(
  items: readonly {
    from: NodeRef<Person>;
    to: NodeRef<Company>;
    props: { role: string };
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: "refuse" | "preserve";
  }[],
  options?: {
    matchOn?: readonly ("role")[];
    ifExists?: "return" | "update";
  }
): Promise<
  {
    edge: Edge<worksAt>;
    action: "created" | "found" | "updated" | "resurrected";
  }[]
>;
```

Temporal fields and `onImmutableLowerBound` belong to each item so identities
with different endpoints or `matchOn` values can carry independent validity
windows and lower-bound policies in one batch. Items with the same
endpoint-plus-`matchOn` identity are duplicates: the first item supplies the
write values and later items return that edge with the `"found"` action. To
represent multiple periods between the same endpoints, add a stable period or
source-event field to the edge schema and include it in `matchOn`. Their create,
update, and resurrection semantics otherwise match the single operation.

#### `findByEndpoints(from, to, options?, temporal?)`

Looks up an edge by its endpoints without creating. Returns the matching edge or
`undefined`. Honors the same temporal model as `findFrom` / `findTo`: with no
`temporal` argument the graph's default `temporalMode` applies (so under the
default `"current"` mode, edges outside their validity window are excluded). Pass
`temporalMode` / `asOf` to look up the edge as of another coordinate.

When `matchOn` is omitted, returns the first matching edge between the two endpoints.
When `matchOn` is provided, filters by the specified property fields.

```typescript
store.edges.knows.findByEndpoints(
  from: NodeRef<Person>,
  to: NodeRef<Person>,
  options?: {
    matchOn?: readonly ("relationship" | "since")[];
    props?: Partial<{ relationship: string; since: string }>;
  },
  temporal?: { temporalMode?: TemporalMode; asOf?: string },
): Promise<Edge<knows> | undefined>;
```

```typescript
// Find any edge between Alice and Bob
const edge = await store.edges.knows.findByEndpoints(alice, bob);

// Find the specific "colleague" edge between Alice and Bob
const colleague = await store.edges.knows.findByEndpoints(alice, bob, {
  matchOn: ["relationship"],
  props: { relationship: "colleague" },
});
```

### Transactions

#### `store.transaction(fn)`

Executes a callback within an atomic transaction. All operations succeed together or are
rolled back together. The transaction context (`tx`) provides the same `nodes.*` and `edges.*`
collection API as the store, plus transaction-bound `query()`, `neighbors()`, `countNeighbors()`,
`subgraph()`, and `batchOnce()` reads. Those reads see writes made earlier in the callback.

```typescript
await store.transaction(async (tx) => {
  const person = await tx.nodes.Person.create({ name: "Alice" });
  const company = await tx.nodes.Company.create({ name: "Acme" });
  await tx.edges.worksAt.create(person, company, { role: "Engineer" });
});
```

When `store.transaction()` resolves, the transaction committed. TypeGraph guarantees that a
transaction it opened never reports success after the database rolled it back, whatever caused
the rollback. On PostgreSQL, a statement that fails inside a transaction (a duplicate id, a
constraint violation, a read or a `tx.sql` statement the database refuses, a statement cancelled
by `statement_timeout`) aborts the whole transaction. That holds whether or not the callback
catches the error, and whether or not the client ever saw the failure: with a node-postgres
`query_timeout`, the driver gives up on a statement on the client while the server is still
running it, and the statement can then fail on the server with nobody listening. The database
answers the closing `COMMIT` of an aborted transaction with `ROLLBACK` instead of `COMMIT`.
TypeGraph reads that reply (node-postgres, neon-serverless, PGlite) and rejects with a
`TransactionRolledBackError` instead of resolving. postgres-js does not expose the reply; it
refuses to commit a transaction in which a statement failed and rolls back instead, which TypeGraph
reports as the same error. Work TypeGraph does after the callback returns (a history store's
capture flush, the revision clock) can meet the aborted transaction first; it is refused, and that
too is reported as a `TransactionRolledBackError`.

This costs nothing: a transaction sends exactly `BEGIN`, its own statements and `COMMIT`, and
TypeGraph reads the reply the driver already received. A `TransactionRolledBackError` means
nothing the callback wrote was saved. `cause` is the first error the database reported in the
transaction; when no failure ever reached the client, there is none (`details.causeObserved` is
`false`). `details.detectedBy` says how TypeGraph learned of the rollback: `"commit-reply"`,
`"refused-statement"` or `"driver"`. To carry on after an expected failure, run the failing
statement inside a savepoint (for example a nested `tx.sql.transaction(...)`) that rolls back past
it: the transaction is then healthy and commits. SQLite keeps a transaction usable after a failed
statement, so on SQLite the same callback commits what it wrote. A deferred constraint that fails
at `COMMIT` rejects with the constraint's own error, as before.

```typescript
try {
  await store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "Alice" });
    await tx.edges.knows.create(alice, bob, {}, { id: existingEdgeId }).catch(() => undefined);
  });
} catch (error) {
  // PostgreSQL: TransactionRolledBackError, cause = the duplicate-key error. Alice was not saved.
}
```

Transaction control through raw SQL is not supported inside a transaction TypeGraph opened: do
not send `COMMIT`, `COMMIT AND CHAIN`, `ROLLBACK` or `BEGIN` through `tx.sql`, through the native
handle of a `transactionWithNative` callback, or through any other port that forwards your SQL
text (`executeRaw`, `execute`, `executeStatement` on a transaction backend, `executeSchemaDdl` in
a schema write). Savepoints are fine. TypeGraph cannot fully detect a transaction ended or
replaced that way. As a defence for the known routes, on PostgreSQL reading `tx.sql` (or handing
out a schema write's `executeSchemaDdl`) changes how TypeGraph reports the transaction:

- **It commits only with proof.** Reading `tx.sql` first hands the driver a marker that lives
  exactly as long as the transaction (a transaction-local setting whose value TypeGraph generates
  for this attempt), ahead of anything sent through the handle, and TypeGraph checks it before its
  `COMMIT`. This costs one statement when `tx.sql` is first read, and none in `transactionWithNative()`
  on a node-postgres or Neon pool, where the `BEGIN`'s message sets the marker. On node-postgres and Neon's
  serverless driver the check travels in the `COMMIT`'s own message: the server runs the `COMMIT`
  only if the check passed, and nothing sent through the handle can run between the two. On
  postgres-js and PGlite the check is a statement of its own before `COMMIT`, and a statement your
  code sends without awaiting it can still run between them. On node-postgres and PGlite the marker
  waits for a statement still executing on the connection, and statements sent through the handle
  wait for the marker. When TypeGraph rolls back one of its own
  savepoints that the marker landed in, it sets the marker again.
- **Anything else is an unknown outcome, never retried.** When the marker is gone (a native
  `COMMIT`, `ROLLBACK` or `BEGIN` ended the transaction), TypeGraph does not send its `COMMIT`,
  which would otherwise close whatever the session is doing now. When a statement aborted the
  transaction, or a serialization failure or deadlock rejects the callback or the `COMMIT`, TypeGraph
  cannot prove that the transaction that failed is the one it opened: the callback could have committed it
  through the handle and begun another, and an aborted PostgreSQL transaction cannot be queried.
  Either way the transaction rejects with `TransactionOutcomeUnknownError`: `details.reason` is
  `"transaction-ended"` or `"native-handle-released"`, and `cause` is the failure (the conflict the
  callback threw, or the first error the database reported). Any other error the callback throws
  rejects `store.transaction()` unchanged, as before; it is never retried either. What the callback wrote may or may
  not have been saved, so the error is never retried, not even under `retry: { attempts }` and not
  even when its `cause` is a serialization failure or deadlock (see
  [Retrying by hand after reading `tx.sql`](#retrying-by-hand-after-reading-txsql)).

Resetting the marker setting (`RESET ALL`, for instance) is reported the same way. The marker is a
defence, not a proof: a callback that deliberately carries it into a transaction of its own (for
example by copying it into a session-level setting before a native `COMMIT AND CHAIN`) defeats it,
and that is outside what TypeGraph supports. On postgres-js,
a raw `ROLLBACK TO SAVEPOINT` through `tx.sql` recovers the session but not the driver, which rolls
back any transaction in which a statement failed outside its own savepoint scopes; that transaction
rejects with `TransactionOutcomeUnknownError`. Use `tx.sql.transaction(...)` for savepoints on
postgres-js. On SQLite, TypeGraph has only the result of its own `COMMIT` to go on: a `COMMIT`
after a native `COMMIT` or `ROLLBACK` fails with the driver's error, but a transaction the callback
opened in place of TypeGraph's is not detected.

Not every rejection means nothing was saved. The `onOperationEnd` and `onBulkOperationEnd` hooks
run after the `COMMIT` succeeded, so an error one of them throws rejects `store.transaction()`
with that error although every write of the transaction is saved. That rejection is not a
rollback. Keep those hooks from throwing, or treat an error that comes from your own hook as a
committed transaction.

#### Read-only transactions

`store.transaction(fn, { accessMode: "read_only" })` opens a transaction for reads only. Every
write its context offers is refused before it issues any statement, with an
`UnsupportedBackendCapabilityError` whose `details` carry `capability: "write transaction access"`,
`accessMode: "read_only"` and the `operation` refused (for example `tx.nodes.Person.hardDelete()`):
every node and edge collection write, every `tx.identity` write, `tx.writeNodeUpsertBatch()`,
`tx.nodes.<Kind>.planDelete()` (which takes the delete's lock), `tx.assertUnchangedSince()`,
`tx.requestRecordedRevision()` and `applyMergePlanInTransaction()`. The refusal comes from the
store on every backend, so the transaction stays usable: reads after it run, and the transaction
commits.

Re-adopting the same handle with `store.withTransaction(tx.sql)` or
`store.withRecordedTransaction(tx.sql, fn)` preserves read-only access. An adoption that must acquire
write fences, including history capture and schema evolution, is refused before its first statement.
Bundled transaction backends adopted or built over that handle apply the same access check to
mutation members and TypeGraph's write programs.

Caller-authored SQL goes directly to the database through `tx.sql` or a backend's raw SQL methods.
For a transaction the engine opened read-only, PostgreSQL refuses that SQL when it tries to write.
SQLite leaves such SQL to the caller because the Store enforces read-only access at its own
operation boundary.

#### Overlapping calls in one transaction

Some calls take a TypeGraph savepoint inside the transaction they write to, so that a failure among their
writes keeps none of them:

- node and edge `bulkHardDelete`
  (see [Batch methods and failures](#batch-methods-and-failures));
- `applyMergePlanInTransaction`, the adopted merge apply
  (see [Apply a plan with application writes](/graph-merge#apply-a-plan-with-application-writes)).

A savepoint's rollback undoes every statement issued on its transaction since the savepoint was taken,
whichever call issued it. A call that overlapped such a call could therefore complete, report success, and
still lose its write, its count in the transaction receipt and its recorded-history row when the
savepoint rolled back. TypeGraph refuses the overlap instead, with
[`TransactionCallRefusedError`](/errors#transactioncallrefusederror):

- a call started while another call's savepoint unit is open on the same transaction is refused before
  it issues any statement (`details.reason: "savepoint-open"`). This includes a write that a hook starts
  through a captured `tx` while an adopted merge apply runs;
- a `bulkHardDelete` or adopted merge apply started while other calls are still running on the same
  transaction is refused before its first statement (`details.reason: "siblings-in-flight"`);
- an adoption of the transaction (`withTransaction`, `withRecordedTransaction`, `withEvolvedTransaction`)
  started while another call's unit is open on it is refused before its callback runs
  (`details.reason: "adopted-under-savepoint"`). Everything the adoption wrote, its recorded history and
  the receipt it returned would otherwise be lost to the unit's rollback. TypeGraph issues no statement for
  a refused adoption; on better-sqlite3 the adapter's bind has read the connection's compile options, one
  read-only probe. What the adoption sends outside its callback (the isolation check, schema lock and
  capture flush, and the evolved schema fence, baseline check, preflight and commit) is a call of its own,
  admitted once before its first statement and running until its callback starts: a unit cannot open
  while it runs, so nothing before the callback refuses it, and a flush that would start inside another
  call's unit is refused, which rejects the adoption. The callback's writes are then live with no history
  recording them, so a refused flush over captured writes, like one that fails, dooms the native
  transaction ([`TransactionDoomedError`](/errors#transactiondoomederror)): roll it back.

Inside an existing transaction, `bulkHardDelete` requires savepoint control and refuses before writing
when the executing port cannot provide it. Run the call on a Store that can open and roll back its own
transaction. Outside a transaction, a transactionless backend can only bulk hard-delete one
unconstrained edge, using the single-edge operation.

A read is a call like any other, and the rule has no exemption for it. Every member a transaction
context offers, except `tx.sql` (below), is a call: collection reads (`getById`, `find`, `count`, …),
query terminals (`execute`, `first`, `count`, `paginate`, …), `describe()`, `validateStore()`,
`batchOnce()`, `neighbors()`, `subgraph()`, the identity facade's reads, `assertUnchangedSince()` and
the read members of `tx.backend`. A read the `read` builder of a `tx.batchOnce()` callback builds is one
too when it is executed on its own. So are `provenance.holding(tx)` and `provenance.assertHolds(tx, …)`,
from before the locks they take until their last support read, and a query's `executeOn(target)` (a
projection's, a relation's, a set operation's, an aggregate's and an edge batch read's included), a call
of the native transaction `target` runs on. A read started while another call's unit
is open is refused before its first statement, and a read is running from its call until its promise
settles, so a unit that tries to open beside it is refused. A read that runs several statements at once
stays running until every one of them has settled, even when one fails (or a backend member throws
instead of returning a rejected promise), and then rejects with that statement's own failure. Code a read
runs on its rows (a query's `select()` selector, a relation's `map()` mapper) runs inside the read's
call, so a unit it tries to open is refused. A refused read rejects its promise; no member that returns a
promise throws its refusal synchronously.

A stream is a call page by page: each page it fetches is its own call, running only while that page's
statement does. A unit may therefore open between two pages, and the stream's next page is then refused
while the unit is open; advance the stream once the unit's call has settled.

A write is running until everything it records has been recorded, its count in the transaction receipt
(and in every enclosing `tx.measure()` scope) included, so a unit's rollback never removes the count of
a row written before the unit opened.

The overlap is refused, not queued: a queued call would wait forever when the unit's own work awaits it.
The writes and reads an adopted merge apply composes run as part of that call and are not refused. Calls
awaited one after another are unaffected.

Await each of these calls before starting other work on the same transaction:

```typescript
// Refused: one of the two calls rejects with TransactionCallRefusedError.
await store.transaction(async (tx) => {
  await Promise.all([tx.nodes.Person.bulkHardDelete(staleIds), tx.nodes.Person.bulkCreate(newPeople)]);
});

// One call at a time.
await store.transaction(async (tx) => {
  await tx.nodes.Person.bulkHardDelete(staleIds);
  await tx.nodes.Person.bulkCreate(newPeople);
});
```

A Store whose backend is built over a live adapter transaction (`createPostgresTransactionBackend(tx)`,
or `createSqliteBackend(tx, { executionProfile: { transactionMode: "drizzle" } })` over a Drizzle SQLite
transaction such as libSQL's; without that profile a libSQL transaction handle is framed with `BEGIN`, which
fails inside the application's transaction) takes a savepoint on that transaction for every write and every
`store.transaction()`. Each such call is a unit of the application's transaction: a call on the same Store,
or on another backend over the same transaction handle, started while one is open is refused before it
issues any statement (`details.reason: "savepoint-open"`), a read included; so is a direct call to any
member of such a backend, DDL and `ensureExtension` among them. Every member there is a call until it
settles: beside a running member other than a read, any call is refused, and beside a running read, any
call other than a read is (`details.reason: "siblings-in-flight"`); reads may run side by side.
`executeStatement`, `executeRaw` and `executeTemporaryStatement` count as writes. A context another Store
adopted on the same transaction handle
(`withTransaction(tx)`) is refused while such a savepoint is open on it, an adoption with
`"adopted-under-savepoint"` (whichever backend the adopting Store is built on, such a backend included) and each
operation with `"savepoint-open"`. The check runs in both directions: a member of such a backend is
refused inside a savepoint unit of that context (`"savepoint-open"`) and, other than a read, beside its
running calls; a call or unit of the context is refused beside a running member (`"siblings-in-flight"`);
and a statement of a transaction backend returned by `adoptTransaction(tx)` is refused while such a
backend's savepoint is open on `tx`.
Await each call on such a Store before starting the next.

`tx.sql` is not covered. It hands out the native transaction handle, and TypeGraph cannot admit statements
it does not send: a statement you issue through `tx.sql` is neither refused while another call's unit is
open nor counted as running. An insert issued through `tx.sql` while a `bulkHardDelete` or adopted merge
apply on the same context holds its savepoint runs inside that savepoint, reports success, and is rolled
back with the unit. Await every call that takes a unit before issuing statements through `tx.sql`, and do
not issue them from a hook while such a call is running.

When a Store-owned transaction callback settles, TypeGraph closes the callback view to new calls
and waits for admitted reads and writes before committing or rolling back. Successful writes
finish their receipt accounting and history capture before the transaction ends. If the callback
rejects, its original error is kept. If it returns successfully and an admitted write subsequently
fails, the transaction rolls back with `TransactionDoomedError` and the write failure as its cause.
A failed read does not doom the transaction. Await each call to observe its individual result,
including after a sibling rejects. For example, use `Promise.allSettled`.
See [Limitations](/limitations#overlapping-calls-inside-one-transaction).

PostgreSQL savepoints inherit the outer transaction's isolation and access
mode. When opening a nested transaction, omit those options to inherit them
or request settings that match the pinned session. A mismatch raises
`ConfigurationError` with `details.code === "NESTED_TRANSACTION_OPTIONS_MISMATCH"`
before the callback runs. Set different requirements on the outer transaction.

When the driver reports that a retained native transaction handle has ended, the adapter refuses
adoption with `TransactionClosedError` before it sends SQL. This applies to the per-transaction
libSQL and PGlite handles whether TypeGraph or the application opened the transaction. The libSQL
adapter has no schema-write adoption entry point.

On node-postgres and postgres-js, pass a handle supplied by a TypeGraph transaction
callback. A handle from an application-opened Drizzle transaction or savepoint raises
`ConfigurationError` with `details.code === "UNWITNESSED_POSTGRES_TRANSACTION"`.

The rule holds across transaction contexts. The running calls and the open unit belong to the native
transaction, not to a context, so two contexts over one native transaction (a history Store's
`withRecordedTransaction` beside a plain Store's `withTransaction` on the same `sql` transaction, or
two adoptions of it) are checked against each other: a call through one context while the other holds a
unit open is refused, and a unit cannot open while the other context has a call running. TypeGraph joins
two contexts only when it can prove they run on one native transaction; where it cannot, see
[Limitations](/limitations#overlapping-calls-inside-one-transaction).

#### Return values

The callback's return value is forwarded to the caller:

```typescript
const personId = await store.transaction(async (tx) => {
  const person = await tx.nodes.Person.create({ name: "Alice" });
  return person.id;
});
// personId is available here
```

#### Transaction receipts

Use `store.transactionWithReceipt()` when a caller needs a write summary
without wrapping the transaction context itself. It runs the callback exactly
like `store.transaction()` and returns the result together with a receipt:

```typescript
const outcome = await store.transactionWithReceipt(async (tx) => {
  const alice = await tx.nodes.Person.create({ name: "Alice" });
  const bob = await tx.nodes.Person.create({ name: "Bob" });
  await tx.edges.knows.getOrCreateByEndpoints(alice, bob, {
    since: "2026",
  });
  return alice.id;
});

outcome.result; // Alice's id
outcome.receipt.writes; // { nodes: { Person: 2 }, edges: { knows: 1 }, clears: 0, total: 3, ... }
outcome.receipt.recorded; // RecordedInstant | undefined
```

Receipt counts are completed write intents at the collection surface, not rows
affected:

- Every successful completion of a write method on `tx.nodes.*` / `tx.edges.*`
  counts. The authoritative method list is `NodeWrites` / `EdgeWrites`.
- Bulk methods count by input length; an empty bulk call (`bulkCreate([])`)
  counts 0. The length is read once, when the call starts, and the call writes
  exactly the items it read then: an item appended to the array during the call
  is neither written nor counted.
- Single-row methods count 1 on resolve — including `delete` of an absent id and
  `getOrCreate*` that found an existing row. Consumers that need "did anything
  actually change" semantics apply their own per-operation policy.
- A method that rejects counts 0. For example, a row-only bulk create can
  insert complete rows before a later recoverable refusal. If the caller
  catches that refusal and commits, those rows persist and the rejected call
  contributes zero to the receipt. A failure that could leave a row without
  a required claim or projection instead requires rollback. See
  [Batch methods and failures](#batch-methods-and-failures).
- A node `delete` under `cascade` / `disconnect` removes connected edges through
  the backend, not the edge-collection surface; those removals do not appear in
  `edges`.
- Each completed `tx.clear()` counts 1 in `writes.clears` and in `total`,
  however many rows it deleted, so a transaction that only cleared the graph
  is not mistaken for a no-op. A clear through a `tx.measure()` scope counts
  in that scope and in every enclosing receipt.
- Rows-affected fidelity is intentionally out of scope for this first version; a
  future extension could ask backends to return row counts.

On an identity-enabled graph, `writes.identity` counts `tx.identity`'s writers
the same way: `sameAssertions`, `differentAssertions`, and `retractions`, plus
`total` (their sum — the count of ledger truth rows the transaction produced).
`writes.identity.transitions` sits beside `total`, not inside it: it is the
number of identity transition-log notes the transaction's flush wrote, an
annotation of the writes above rather than a fourth kind of write. It is
always `0` when identity is disabled, when the store was opened without
`history: true`, and on a `tx.measure()` scoped receipt — transitions are
counted at commit-flush time, once per transaction, never per scope.

```typescript
const outcome = await store.transactionWithReceipt(async (tx) => {
  await tx.identity.assertSame(alice, bob);
});
outcome.receipt.writes.identity;
// { sameAssertions: 1, differentAssertions: 0, retractions: 0, transitions: 1, total: 1 }
```

When the store was created with `{ history: true }` and the transaction flushed
captured writes or an explicit revision request, `receipt.recorded` is the
recorded commit instant allocated for this store's graph by this transaction. It
is `undefined` when history capture is off, the transaction is read-only, or no
captured writes or revision request were flushed. Writes
that bypass the transaction collection surface — direct backend writes, raw SQL,
and import helpers — are not counted. The node deletions and revivals TypeGraph
itself makes on the transaction outside the collections are counted, each as one
write of its node kind: a node that graph-merge apply deletes, including the
delete half of a recreation, through `applyMergePlan()` (in the receipt its
report carries) or `applyMergePlanInTransaction()` (in the caller's receipt),
and a fact that a [provenance retraction verb](/provenance) closes or reopens
on the transaction. `store.withRecordedTransaction()` — the
adopted-commit path for history stores — returns the same `TransactionOutcome`,
so the exactly-once cursor pattern gets a receipt too (see
[Recorded time](/queries/temporal/#raw-sql-under-history-capture)); only
`withTransaction`, whose commit belongs entirely to the caller with no flush
point, produces no receipt. On a Store backed by a non-transactional driver,
`transactionWithReceipt()` refuses before invoking the callback, so it cannot
produce a receipt. Ordinary Store writes remain available when the application
deliberately owns non-atomic coordination.

History transaction contexts also expose `tx.requestRecordedRevision()`. Call
it when the transaction must produce a replay anchor even if it changes no
nodes, edges, or identity assertions. Requests are idempotent: repeated calls,
or a request combined with ordinary graph writes, allocate one revision at the
terminal capture flush. The instant is not available inside the callback; read
it from the outer `receipt.recorded` after the callback completes. A thrown
callback rolls the request back with the transaction. Engine-native history
refuses this method because revision allocation belongs to the database engine,
and an `accessMode: "read_only"` transaction refuses it because allocation is a
write. Plain `store.transaction()` can request a revision, but returns no receipt;
callers that must persist the exact anchor produced by their own transaction use
`transactionWithReceipt()` or `withRecordedTransaction()`.

```typescript
const outcome = await store.transactionWithReceipt(async (tx) => {
  tx.requestRecordedRevision();
});
const checkpoint = outcome.receipt.recorded;
```

##### Scoped receipts: `tx.measure()`

The context handed to `transactionWithReceipt` and `withRecordedTransaction`
also exposes `tx.measure(fn)`. It runs `fn` with a **scoped context** — a second
view over the same transaction — and returns a `TransactionOutcome` whose receipt
counts exactly the writes made **through that scoped context**
(`scoped.nodes` / `scoped.edges`). This lets a framework attribute writes to user
code it invoked (for example, an event-log materializer measuring
`project(scoped, change)` to detect a change that wrote nothing) while its own
bookkeeping — written through the outer `tx` — stays out of that count:

```typescript
await store.transactionWithReceipt(async (tx) => {
  const projected = await tx.measure((scoped) => project(scoped, change));
  if (projected.receipt.writes.total === 0 && change.operation !== "delete") {
    throw new DroppedChangeError(change); // the projector dropped the change
  }
  await tx.nodes.Cursor.upsertById("s1", { offset: change.offset }); // outer tx — not in `projected`
});
```

Attribution is by **which context you write through**, not by timing. A write
through the scoped context counts in both the scope and the outer receipt (it
happened in the transaction); a write through the outer `tx` during the scope
counts only in the outer receipt. This makes overlapping and concurrent measures
safe by construction — two scopes racing under `Promise.all`, each writing
through its own scoped context, never cross-count. Nesting composes:
`scoped.measure(...)` opens a child scope that chains up through its ancestors.
A scoped receipt's `recorded` is **always `undefined`** — the recorded instant is
a per-transaction flush concern, unknowable mid-transaction. Plain
`store.transaction()` contexts have no `measure` (no receipt is being produced).
The scoped history context still exposes `requestRecordedRevision()`; its request
belongs to the outer transaction, so only the outer receipt contains the instant.

##### Cascaded parts in receipts and hooks

Deleting a [composition](/ontology#composition) whole cascades through its
live parts — see [Composition Cascade](/limitations#composition-cascade) for
what the cascade itself does and does not do. Both the delete's
`onOperationEnd` hook context (see [Observability Hooks](#observability-hooks))
and every transaction receipt that covers the delete carry the parts it
removed, as `cascadedParts`: one `{ kind, id, whole, viaEdgeKind }` entry per
part, naming the whole it was directly a part of and the composition edge kind
that bound it, taken from the same plan the cascade executed, in the order the
cascade deleted them — **leaf-first, then
deterministically by kind, then id**. Leaf-first is the part of that order with
meaning: a part is always named before the whole it belongs to. Two sibling
parts of one whole have no order between them to respect, so they are sorted
rather than left in the order the cascade's reads returned them — which is what
lets you compare `cascadedParts` for equality across runs and backends.

```typescript
import { createStore, defineEdge, defineGraph, defineNode, partOf } from "@nicia-ai/typegraph";
import { z } from "zod";

const Album = defineNode("Album", { schema: z.object({ title: z.string() }) });
const Track = defineNode("Track", { schema: z.object({ title: z.string() }) });
const trackOf = defineEdge("trackOf");

const graph = defineGraph({
  id: "music",
  nodes: { Album: { type: Album }, Track: { type: Track } },
  edges: {
    trackOf: { type: trackOf, from: [Track], to: [Album], cardinality: "one" },
  },
  ontology: [partOf(Track, Album, { via: trackOf })],
});

const store = createStore(graph, backend, {
  hooks: {
    onOperationStart: (ctx) => {
      // cascadedParts is never present here — the cascade has not been
      // planned when the operation begins.
      console.log("start", ctx.kind, ctx.cascadedParts);
    },
    onOperationEnd: (ctx) => {
      console.log("end", ctx.kind, ctx.cascadedParts);
    },
  },
});

const album = await store.nodes.Album.create({ title: "Origins" });
const trackOne = await store.nodes.Track.create({ title: "Intro" }, { partOf: { whole: album } });
const trackTwo = await store.nodes.Track.create({ title: "Outro" }, { partOf: { whole: album } });

const albumTwo = await store.nodes.Album.create({ title: "Reissue" });
const trackThree = await store.nodes.Track.create({ title: "Bonus" }, { partOf: { whole: albumTwo } });

const { receipt, result } = await store.transactionWithReceipt(async (tx) => {
  const scope = await tx.measure(async (scoped) => {
    // "end" fires exactly once, for the Album delete — the two cascaded
    // Track deletes are not separate operations.
    await scoped.nodes.Album.delete(album.id);
  });
  // Issued through the outer `tx`, outside the measured scope: this
  // cascade belongs only to the transaction's own receipt, not to `scope`.
  await tx.nodes.Album.delete(albumTwo.id);
  return scope;
});

result.receipt.cascadedParts;
// [
//   { kind: "Track", id: trackOne.id, whole: { kind: "Album", id: album.id }, viaEdgeKind: "trackOf" },
//   { kind: "Track", id: trackTwo.id, whole: { kind: "Album", id: album.id }, viaEdgeKind: "trackOf" },
// ]
result.receipt.writes.nodes;
// { Album: 1 } — the scope's own delete call. The two cascaded Track
// deletes never went through `scoped.nodes.Track.*`, so they are not write
// intents and are not folded into this count.

receipt.cascadedParts;
// every cascade the transaction ran, scoped and outer alike: each delete's own
// closure (leaf-first, then by kind and id), concatenated in the order the
// deletes ran:
// [
//   { kind: "Track", id: trackOne.id, whole: { kind: "Album", id: album.id }, viaEdgeKind: "trackOf" },
//   { kind: "Track", id: trackTwo.id, whole: { kind: "Album", id: album.id }, viaEdgeKind: "trackOf" },
//   { kind: "Track", id: trackThree.id, whole: { kind: "Album", id: albumTwo.id }, viaEdgeKind: "trackOf" },
// ]
receipt.writes.nodes; // { Album: 2 }
```

`onOperationStart` never carries `cascadedParts` — the cascade has not run
yet. `onOperationEnd` carries it on every node delete, present but empty when
the whole has no live parts. A `tx.measure()` scope's receipt sees a cascade
only for a delete issued **through that scoped context**; the same delete
issued through the outer `tx` while the scope is open counts in the
transaction's own receipt instead, following the same attribution rule as
`scope.receipt.writes` (see
[Scoped receipts: `tx.measure()`](#scoped-receipts-txmeasure)).

A cascaded part is never a write intent, in either place it is reported.
`receipt.writes.nodes` counts only the whole's own `delete` call, and the
hook context's `entity` / `kind` / `id` fields describe only that same call.
Cascaded parts are reported as refs beside those counters, never folded into
them.

To see what a delete will cascade through before running it, call
`nodes.<Kind>.planDelete(id)`; see
[Previewing a delete](/ontology#previewing-a-delete).

#### Rollback and error propagation

If the callback throws, the transaction is rolled back and the error re-throws to the
caller. No partial writes are persisted.

```typescript
try {
  await store.transaction(async (tx) => {
    await tx.nodes.Person.create({ name: "Alice" });
    throw new Error("something went wrong");
    // Alice is NOT persisted — the entire transaction is rolled back
  });
} catch (error) {
  // error.message === "something went wrong"
}
```

#### Retrying on conflict

PostgreSQL can abort a transaction with a serialization failure or deadlock
when two writers race — its own protocol response is to re-run the whole
transaction from the top. By default `store.transaction()` and
`store.transactionWithReceipt()` do this once: a conflict the backend reports
surfaces as `TransactionConflictError` (code `TRANSACTION_CONFLICT`, with the
driver error as `cause`) instead of the raw error, and `details.attempts` is
`1`.

A batch can also require a fresh transaction after a concurrent delete and
recreate. If the batch already locked a higher ID and a missed lower ID is
visible again, TypeGraph raises `TransactionConflictError` before taking the
lower lock. Let the error leave the callback so TypeGraph can retry a fresh
transaction within the configured budget. If you catch the error, further
TypeGraph calls on the same transaction fail with `TransactionDoomedError`.
If you began the native transaction, roll it back before retrying the batch.

Pass `retry: { attempts }` to have TypeGraph re-run the callback itself, up to
`attempts` times total, whenever a conflict is detected. A conflict the callback
catches still rolled the transaction back, so it is detected too: the attempt
rejects with `TransactionRolledBackError`, and is retried the same way when any
error the database reported during the attempt was a conflict (`details.conflict`
is `true`), whichever error is its `cause`. A transaction whose outcome is
unknown (`TransactionOutcomeUnknownError`) is never retried, and on PostgreSQL
that includes every transaction whose callback read `tx.sql` and then did not
commit (see below):

```typescript
import { TransactionConflictError } from "@nicia-ai/typegraph";

try {
  await store.transaction(
    async (tx) => {
      // Read inside the callback: a replayed attempt must see fresh balances.
      const from = await tx.nodes.Account.getById(fromId);
      const to = await tx.nodes.Account.getById(toId);
      if (from === undefined || to === undefined) throw new Error("missing account");
      await tx.nodes.Account.compareAndSet(fromId, {
        expected: { balance: from.balance },
        patch: { balance: from.balance - 10 },
      });
      await tx.nodes.Account.compareAndSet(toId, {
        expected: { balance: to.balance },
        patch: { balance: to.balance + 10 },
      });
    },
    { retry: { attempts: 3 } },
  );
} catch (error) {
  if (error instanceof TransactionConflictError) {
    // every attempt conflicted; error.details.attempts === 3
  }
}
```

##### Retrying by hand after reading `tx.sql`

On PostgreSQL, a transaction whose callback read `tx.sql` is never retried by
`retry: { attempts }`, even when it hits a serialization failure or deadlock.
Through the handle the callback could have committed TypeGraph's transaction
(`COMMIT`, `COMMIT AND CHAIN`) and begun another, and an aborted transaction
cannot be queried, so TypeGraph cannot tell a conflict that rolled back
everything from one that came after writes were already committed. Replaying the
callback could write them twice. Instead the transaction rejects on the first
attempt with `TransactionOutcomeUnknownError` (code
`TRANSACTION_OUTCOME_UNKNOWN`), `details.reason` `"native-handle-released"`, and
the conflict as its `cause`: the very error the callback threw, or, when the
callback caught it, the first error the database reported. A transaction whose
`tx.sql` was never read keeps retrying as before.

If your callback never ends the transaction through `tx.sql`, a conflict means
nothing was saved, and you can retry it yourself:

```typescript
import { TransactionOutcomeUnknownError } from "@nicia-ai/typegraph";

/** The SQLSTATE of the first database error in `error`'s cause chain. */
function sqlStateOf(error: unknown): string | undefined {
  for (let link: unknown = error; link instanceof Error; link = link.cause) {
    const code: unknown = Reflect.get(link, "code");
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return undefined;
}

async function transferWithRawSql(attempts: number): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await store.transaction(async (tx) => {
        await tx.sql.execute(sql`UPDATE ledger SET balance = balance - 10 WHERE id = ${fromId}`);
        await tx.nodes.Transfer.create({ amount: 10 });
      });
      return;
    } catch (error) {
      // Safe only because this callback never sends COMMIT, ROLLBACK or BEGIN through tx.sql.
      // 40001: serialization failure. 40P01: deadlock.
      const conflict = error instanceof TransactionOutcomeUnknownError && error.details.reason === "native-handle-released" && ["40001", "40P01"].includes(sqlStateOf(error.cause) ?? "");
      if (!conflict || attempt === attempts) throw error;
    }
  }
}
```

A retried callback re-runs unconditionally on conflict, so it must satisfy the
**replay contract**:

- **Await all of its own work** before returning or throwing. A retried
  callback that leaves a fire-and-forget effect in flight from a failed try
  could duplicate that effect, or let the caller observe it after the try that
  started it was rolled back.
- **Read and write only values created fresh on each call.** A failed attempt's
  transaction rolled back, so anything it left in a variable outside the
  callback — a counter, a buffer, an accumulated list — describes state no
  committed database agrees with. Reading it on the next attempt lets a rolled
  back try leak into the one that commits.
- **Perform no effect outside the transaction itself.** The whole callback
  re-runs on conflict, so a network call, a write to a different store, or any
  other side effect the transaction does not own runs again too.
- **Tolerate being invoked up to `attempts` times**, not exactly once.

Every hook fired by the callback's operations (`onOperationStart`,
`onBulkOperationStart`, `onQueryStart`, and a failing operation's own
`onError`) carries the 1-based attempt number that produced it, so a listener
can tell a replay apart from a new operation. A rolled-back attempt's
completed operations report neither `onOperationEnd` nor `onError` of their
own — only the attempt that actually commits (or the last one, once `attempts`
is exhausted) is reported, and `transactionWithReceipt`'s receipt reflects
only that same committed attempt's writes.

`retry` changes nothing about which backends `store.transaction()` accepts in
the first place: a backend without interactive transactions (see
[Backend support](#backend-support) below) already refuses the call before the
callback ever runs, `retry` present or not.

#### Nesting

Transactions do **not** nest. The transaction context intentionally omits the
`transaction()` method, so attempting to start a transaction inside another transaction is
a compile-time error. If you need to compose transactional operations, pass the `tx`
context through your call chain.

#### Backend support

Not all backends support atomic transactions. Cloudflare D1 and
`drizzle-orm/neon-http` cannot hold a multi-statement session and report
`capabilities.execution.interactiveTransactions: false`. A schema-managed Store fails closed before
writing on these backends because it cannot hold the schema fence. On a raw
Store, `store.transaction(fn)` refuses because no interactive transaction is
available. Eligible operations backed by a certified atomic SQL program remain
separate from this interactive capability. If you require atomicity or version
fencing, branch on the capability:

```typescript
if (store.capabilities.execution.interactiveTransactions) {
  await store.transaction(async (tx) => {
    /* atomic */
  });
} else {
  // Use individual operations or an eligible certified atomic operation.
}
```

See [Limitations](/limitations#backends-without-atomic-transactions) for
the full list of affected backends and edge-runtime alternatives.

### Clear

#### `store.clear()`

Hard-deletes the current graph's data: nodes, edges, recorded history, uniqueness entries,
embeddings, and schema versions. Contribution materialization markers are
preserved by default so a clear does not invalidate their attestations. Pass
`preserveContributionMaterializations: false` to remove those graph-local
markers during a full cutover purge. Resets collection caches so the store is
immediately reusable.

```typescript
store.clear(options?: { preserveContributionMaterializations?: boolean }): Promise<void>;
```

Wrapped in a transaction when the backend supports it. Does not delete or change another graph's data
in the same database. On PostgreSQL it does briefly block other graphs' writers; see
[Clearing on PostgreSQL blocks writers on every graph](#clearing-on-postgresql-blocks-writers-on-every-graph).

Every bundled backend can preserve the markers. A custom backend does so through its optional
`clearGraphPreservingContributionMaterializations` member. When that member is missing:

- `store.clear()` with the option omitted clears through the backend's `clearGraph`, so whether the
  markers survive is that backend's own `clearGraph` behavior.
- `store.clear({ preserveContributionMaterializations: true })` is refused with
  `UnsupportedBackendCapabilityError` before anything is deleted. Stating `true` asks for a
  guarantee, so call it this way when your code depends on the markers surviving.
- `store.clear({ preserveContributionMaterializations: false })` clears through `clearGraph` as on
  any backend.

To verify what remains afterward without reading TypeGraph's physical tables, use
[`inspectGraphStorage(store)`](/multiple-graphs#inspectgraphstoragestore).

```typescript
// Wipe all data and start fresh
await store.clear();

// Also remove this graph's contribution markers during a full cutover purge.
await store.clear({ preserveContributionMaterializations: false });

// Store is immediately reusable, now with raw/unversioned semantics.
const person = await store.nodes.Person.create({ name: "Alice" });
```

Because `clear()` deletes the committed schema rows, it also resets a formerly
managed Store to `introspect().schemaVersion === undefined`. Subsequent writes
are raw and unfenced. Reopen the graph through a managed factory before writing
when the schema-version guarantee is required.

#### Clearing a graph inside a transaction

`tx.clear(options?)` runs the same clear on the transaction's own session, so
a graph can be wiped and repopulated atomically. It takes the same
`preserveContributionMaterializations` option as `store.clear()`. If the
transaction rolls back, the clear rolls back with it: rows, vector rows,
recorded history and revision clock, and the schema version.

```typescript
await store.transaction(async (tx) => {
  await tx.clear();
  for (const person of snapshot) {
    await tx.nodes.Person.create(person);
  }
});
```

Writes later in the same transaction already run unversioned. A schema-managed
Store moves to the unversioned lifecycle (as after `store.clear()`) once
`store.transaction` or `store.transactionWithReceipt` commits. A rollback keeps
the prior schema version.

An adopted transaction (`store.withTransaction(externalTx)` or
`store.withRecordedTransaction(externalTx, fn)`) is committed by your code,
where TypeGraph cannot observe the outcome. Since the Store can't follow the
deleted schema version there, `tx.clear()` on an adopted transaction of a
schema-managed Store is refused with `ConfigurationError`
(`ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED`) before any statement runs, and the
adopted transaction stays usable. To clear a graph and write your own tables
atomically, use `store.transaction` and write the relational rows through
`tx.sql`:

```typescript
await store.transaction(async (tx) => {
  await tx.clear();
  await tx.nodes.Document.create(document);
  if (tx.sqlAvailability === "available") {
    await tx.sql.insert(importRuns).values(runRow); // your own table
  }
});
```

An unversioned Store (`createStore` / `createAdapterStore`) clears normally
inside an adopted transaction.

A receipt-enabled transaction counts each completed clear as one write intent
in `receipt.writes.clears` and in `writes.total`. See
[Transaction receipts](#transaction-receipts).

`tx.clear()` throws `TransactionClosedError` on a context used after its
callback returned, and `UnsupportedBackendCapabilityError` in a transaction
opened with `accessMode: "read_only"`. The other refusals are listed under
[Transactional clear codes](/errors#transactional-clear-codes).

#### Clearing on PostgreSQL blocks writers on every graph

Ordinary unversioned writes take no per-graph lock, so there is nothing
graph-scoped a clear could wait on to keep a concurrent writer's rows out of a
cleared graph. On bundled PostgreSQL backends (`writeFence.drain:
"table-lock"`), a clear therefore takes `LOCK TABLE ... IN EXCLUSIVE MODE
NOWAIT` on the content tables (`nodes`, `edges`, `uniques`, and `edge_claims`
when provisioned). Those tables hold every graph in the database, so the
locks are not limited to the graph being cleared:

- **Acquiring.** The clear cannot take the locks while any open transaction,
  on any graph, has written one of those tables, holds a `FOR UPDATE` or
  `FOR SHARE` row lock on one, or is running `VACUUM` or `ANALYZE` on one.
  `tx.clear()` then fails at once with a retryable `TransactionConflictError`.
  Retry it with `store.transaction(fn, { retry: { attempts } })`.
  `store.clear()` rolls its attempt back, waits for the conflicting
  transaction while holding no lock, and retries on its own, up to 16
  attempts, before throwing the same retryable error.
- **Holding.** Once taken, the locks last until the clearing transaction
  commits or rolls back. That includes everything a `store.transaction`
  callback does after `tx.clear()`, such as repopulating the graph. During
  that time, writers and locking readers of those tables on every graph wait.
  They are not refused, and only fail if their own `lock_timeout` or
  `statement_timeout` expires. Plain `SELECT` reads, such as ordinary graph
  queries, are not blocked.

Keep the work after `tx.clear()` short on a database shared by busy graphs,
or schedule clears when writers on other graphs are quiet.

### Batch Query Execution

#### `store.batchOnce(buildReads, options?)`

Executes zero or more independent reads. A nonempty input is exactly one SQL statement; an empty
input returns `[]` without issuing SQL. Each read is
embedded as a CTE, and one JSON envelope carries the independently typed result sets back in input
order. This is the batch surface for latency-bound page assembly: dozens of independent reads still
form one statement and one database round trip. Each query's explicit `.orderBy()` is preserved even
when its sort fields are not part of the public projection.

The callback may return a heterogeneous tuple, a singleton, or a readonly runtime array. This makes
dynamic multi-root subgraph retrieval direct. Prefer this form over awaiting `store.subgraph()` in a
loop when one request needs several independent bounded neighborhoods, especially against a remote
database:

```typescript
const subgraphs = await store.batchOnce((read) => roots.map((root) => read.subgraph(root, { edges: ["knows"], maxDepth: 2 })));
```

Repeated roots remain separate results. Missing roots produce their ordinary empty subgraph result.
The portable planning limit is 500 reads, matching SQLite's compound-select ceiling. The complete
statement must also fit the backend's declared bind-parameter limit; otherwise `batchOnce()` refuses
before execution. It never chunks. Result rows for every member are materialized in JSON envelopes,
so this API is intended for bounded reads and is not streaming. TypeGraph does not guess response
size or impose a response-byte cap; use explicit limits, projections, and subgraph bounds to control
it.

Each member keeps its own root and options. A tuple can therefore combine unrelated neighborhood
shapes in the same call:

```typescript
const [social, work] = await store.batchOnce((read) => [
  read.subgraph(person, {
    edges: ["knows"],
    maxDepth: 2,
    edgeWindows: { knows: { limit: 25 } },
  }),
  read.subgraph(person, {
    edges: ["worksAt"],
    maxDepth: 1,
    project: {
      nodes: { Company: ["name", "industry"] },
      edges: { worksAt: ["role"] },
    },
  }),
]);
```

Compatible subgraph reads use one origin-keyed recursive traversal by default, while returning
entity payloads per request. For compatible, overlapping, payload-heavy subgraphs, pass
`{ shareSubgraphs: true }` as the second `batchOnce()` argument to send each shared entity once
with request memberships:

```typescript
const details = await store.batchOnce((read) => roots.map((root) => read.subgraph(root, options)), { shareSubgraphs: true });
```

Default batches aggregate JSON per request, so compatible reads do not share one JSON value's size
limit. PostgreSQL allows at most 25 independent recursive plans in total: each emitted fluent
recursive stage counts separately, and each compatible subgraph group counts once after its roots
combine. Historical identity expansion (`includeIdentityMembers` with `asOf` or `recordedAsOf`)
adds one slot per emitted ledger reconstruction, even without a fluent recursive stage. Current
identity expansion adds no slots. Single-hop recursion lowered to a fixed traversal adds no slots.
Exceeding this budget throws `ConfigurationError` before SQL runs. Align subgraph options or split
reads into explicit `batchOnce()` calls. If a single composed read exceeds the budget, simplify it
or run it directly with `.execute()`, which does not impose this batch budget. The limit applies
with either value of `shareSubgraphs`; that option does not combine fluent queries.

Every request still receives independent result objects. Sharing adds membership and reconstruction
work, and measurements show it can increase encoded response size when roots do not overlap or the
projection is small. Keep the independent default unless the request shape benefits in a benchmark.

```typescript
const [people, neighbors] = await store.batchOnce((read) => [
  store
    .query()
    .from("Person", "p")
    .select((ctx) => ctx.p),
  read.neighbors(person, {
    edges: ["knows"],
    orderBy: { by: "node", field: "name", direction: "asc" },
    limit: 5,
  }),
]);
```

The same API is available on a transaction context. Both the fluent query and the callback's read
builder execute through the already-open transaction, so they see writes made earlier in the
callback while the combined batch remains exactly one statement:

```typescript
await store.transaction(async (tx) => {
  const alice = await tx.nodes.Person.create({ name: "Alice" });

  const [people, neighborCount] = await tx.batchOnce((read) => [
    tx
      .query()
      .from("Person", "p")
      .select((ctx) => ctx.p),
    read.countNeighbors(alice, { edges: ["knows"] }),
  ]);
});
```

`batchOnce()` has no sequential fallback. Every read must belong to the same graph and execution
target as the Store or transaction running the batch; cross-Store and cross-transaction rebinding is
refused before SQL. Its callback returns fluent relational queries, set
operations, and batch-scoped composable reads built through the callback's `read.neighbors()`,
`read.countNeighbors()`, and `read.subgraph()` methods. Prepared queries and edge collection
`batchFind*` values are excluded because they cannot be embedded without changing their execution
contract. Use `batch()` when those queued collection reads or sequential execution are the goal.

#### `store.batch(...queries)`

Runs several independent queries in sequence and returns a typed tuple of results preserving input
order — N query executions, never one round trip. Accepts two or more queries (from `.select()`,
`.project()`, `.aggregate()`, relations, set operations, or edge collection `batchFind*`
methods), each keeping its own projection, filtering, sorting, and pagination.

Each query runs through its `executeOn()` in the transaction `batch()` opens. `executeOn(target)`
runs every read terminal (select, projection, set operation, relation, aggregate, bound prepared
relation) on the backend or transaction backend it is given. It does not check that the target
belongs to the database the query was built on: passing a target of another database is the
caller's error and is not detected, and the query reads that database's rows.

**Cost.** At least one statement per query. Whole-node, whole-edge, and spread selections detected
during planning use a full fetch from the start. A selector branch that depends on actual row
values can still trigger a second statement: selective-field mapping falls back after its
statement has executed, then re-runs as a full fetch. That fallback clears the fast path for the
query instance, so reusing it avoids repeating the extra statement.

With `backend.capabilities.execution.interactiveTransactions` the queries share one transaction; how that reaches the
wire is the adapter's business. A SQL backend frames them with `begin`/`commit`, putting a networked
one at N+2 round trips **at best**, while Durable Objects use an ambient storage transaction with no
framing statements. Without transactions there is no framing. Connection reuse is a separate
question from transaction support: the no-transaction path passes the same backend object, so an
adapter may reuse one client there too (see [Limitations](/limitations)). The portable guarantee is
only that at most one query is in flight at a time.

**Not a snapshot by default.** PostgreSQL defaults to read-committed isolation, so a later query in
the batch can observe a commit the earlier ones did not. For one stable snapshot, call `tx.query()`
or the transaction's set-oriented reads inside
`store.transaction(fn, { isolationLevel: "repeatable_read" })`. `tx.batchOnce()` is already one
statement and preserves that physical shape inside the transaction. Transactions require a backend
with interactive transaction support; a history-enabled store on PostgreSQL additionally requires
`accessMode: "read_only"` for a read-only transaction.

**Will not fix an N+1.** Serializing N queries does not reduce their number. The alternatives are
set-oriented or chunked rather than fixed-cost: `.traverse()` compiles a whole chain to one
statement; [`store.subgraph()`](#subgraph-extraction) costs 2 statements on SQLite and 3 on
PostgreSQL however large the result; `getByIds()` issues one statement per bind-limit chunk,
falling back to one per distinct id where the backend exposes no batch read; `bulkFindByIndex()`
costs one probe plus that same chunked hydration.

**Versus `Promise.all`.** Workload- and adapter-dependent in both directions. `Promise.all`
overlaps its queries against a pool with idle capacity, but it does not necessarily hold N
connections, and against a single client or a saturated pool it queues. `batch()` keeps at most one
query in flight, so it pays the sum of their latencies — but it can still come out ahead where
connection acquisition dominates. Measure rather than assume.

```typescript
store.batch<R1, R2, ...Rn>(
  q1: BatchableQuery<R1>,
  q2: BatchableQuery<R2>,
  ...qn: BatchableQuery<Rn>,
): Promise<readonly [readonly R1[], readonly R2[], ...readonly Rn[]]>;
```

**Example:**

```typescript
const [people, companies] = await store.batch(
  store
    .query()
    .from("Person", "p")
    .whereNode("p", (p) => p.status.eq("active"))
    .select((ctx) => ({ id: ctx.p.id, name: ctx.p.name })),
  store
    .query()
    .from("Company", "c")
    .select((ctx) => ({ id: ctx.c.id, name: ctx.c.name }))
    .orderBy("c", "name", "asc")
    .limit(5),
);
// people:    readonly { id: string; name: string }[]
// companies: readonly { id: string; name: string }[]
```

**With traversals and mixed projections:**

```typescript
const [skills, artifacts, recentGoals] = await store.batch(
  store
    .query()
    .from("Agent", "a")
    .whereNode("a", (a) => a.id.eq(agentId))
    .traverse("has_skill", "e")
    .to("Skill", "s")
    .select((ctx) => ({ id: ctx.s.id, name: ctx.s.name })),
  store
    .query()
    .from("Agent", "a")
    .whereNode("a", (a) => a.id.eq(agentId))
    .traverse("references", "ref")
    .to("Artifact", "art")
    .select((ctx) => ({
      id: ctx.art.id,
      title: ctx.art.title,
      pin: ctx.ref.activeVersionId,
    })),
  store
    .query()
    .from("Agent", "a")
    .whereNode("a", (a) => a.id.eq(agentId))
    .traverse("has_goal", "e")
    .to("Goal", "g")
    .select((ctx) => ({ id: ctx.g.id, name: ctx.g.name }))
    .orderBy("g", "name", "asc")
    .limit(10),
);
```

**Set operations work too:**

```typescript
const [combined, separate] = await store.batch(
  store
    .query()
    .from("Person", "p")
    .whereNode("p", (p) => p.role.eq("admin"))
    .select((ctx) => ({ id: ctx.p.id, name: ctx.p.name }))
    .union(
      store
        .query()
        .from("Person", "p")
        .whereNode("p", (p) => p.role.eq("owner"))
        .select((ctx) => ({ id: ctx.p.id, name: ctx.p.name })),
    ),
  store
    .query()
    .from("Company", "c")
    .select((ctx) => ({ id: ctx.c.id, name: ctx.c.name })),
);
```

**Edge collection lookups:**

```typescript
// Edge batchFind* methods return BatchableQuery — mix freely with fluent queries
const [skills, employer, colleague] = await store.batch(store.edges.hasSkill.batchFindFrom(alice), store.edges.worksAt.batchFindFrom(alice), store.edges.knows.batchFindByEndpoints(alice, bob));
```

#### When to use batch() vs alternatives

| Pattern                                                  | Use                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Independent embeddable reads that must use one statement | `store.batchOnce()` / `tx.batchOnce()`                                                                 |
| Mixed fluent and queued collection queries               | `store.batch()`                                                                                        |
| Load entity with all relationships (uniform)             | `store.subgraph()`                                                                                     |
| Fixing an N+1 / reducing round trips                     | `.traverse()` or `store.batchOnce()` (one statement), `store.subgraph()` (2–3), `getByIds()` (chunked) |
| Single query                                             | `.execute()` directly                                                                                  |
| Writes interleaved with fluent or set-oriented reads     | `store.transaction()`                                                                                  |
| Same-shape queries merged into one result                | `.union()` / `.intersect()` / `.except()`                                                              |

:::note
`batch()` is read-only. For bulk writes, use `bulkCreate`, `bulkInsert`, or wrap
operations in a `store.transaction()`.
:::

### Neighbor Reads

`store.neighbors(source, options)` joins visible relationships to their adjacent nodes in one
statement. Ordering and limiting happen before hydration, so append-only relationship histories can
fetch only their newest target.

```typescript
const [latest] = await store.neighbors(document, {
  edges: ["hasVersion"],
  direction: "out",
  orderBy: { field: "createdAt", direction: "desc" },
  limit: 1,
});

console.log(latest?.edge, latest?.node);
```

Use `store.countNeighbors(source, options)` for the matching aggregate-only read. It counts visible
relationships through the selected edge kinds without hydrating edge or node objects.

Both methods accept `direction: "out" | "in" | "both"` and the Store's temporal read options.
`neighbors()` can order by edge `id`, `createdAt`, `updatedAt`, `validFrom`, or `validTo`, with a
positive integer `limit`. Null metadata sorts last on both dialects, and ties are resolved by edge
ID so a bounded read is deterministic.

:::note
These names are a known inconsistency. The query builder's `orderBy(alias, field)` names the same
metadata `meta.createdAt`, `meta.validFrom` and so on (see [Field Names](/queries/order#field-names)),
while `neighbors()` still takes the bare names. `neighbors()` will move to the `meta.` names in a
later release; until then, use the bare names here.
:::

Set `orderBy.by` to `"node"` to order by a schema-declared adjacent-node property instead. Omit it
or use `"edge"` for edge metadata. Inside `batchOnce()`, use the callback's `read.neighbors()` and
`read.countNeighbors()` methods to compose these shapes with other independent reads.

### Schema-Checked Read Scopes

`store.withCheckedReads(expectedVersion, fn)` binds one expected active schema version to every
fluent query created through the callback scope. Calling `.execute()` on those queries automatically
uses the same statement-level schema check as `.executeChecked(expectedVersion)`.

```typescript
const page = await store.withCheckedReads(schemaVersion, async (reads) => {
  const people = await reads
    .query()
    .from("Person", "p")
    .select((ctx) => ctx.p)
    .execute();
  const teams = await reads
    .query()
    .from("Team", "t")
    .select((ctx) => ctx.t)
    .execute();
  return { people, teams };
});
```

A mismatch throws `SchemaChangedError` from the read block, giving the caller one boundary at which
to reload the store/schema cache and retry the whole block.

The scope currently accepts ordinary `.execute()` fluent selects only. Prepared queries, aggregates,
set operations, pagination, streaming, and `batchOnce()` refuse with `ConfigurationError` rather
than silently running without the schema check.

### Subgraph Extraction

#### `store.subgraph(root, options)`

Extracts a typed subgraph by performing a BFS traversal from a root node, following
the specified edge kinds. Returns the reached nodes and edges with `(kind, id)` lookups for
immediate traversal.

`root` is a `{ kind, id }` node reference; a node returned by a collection read is one. Node rows
are keyed by `(kind, id)`, so two nodes of different kinds may share an id. The walk starts from
the node the reference names, steps along each edge only from the node whose kind and id the
edge's endpoint names, and returns every node it reaches, including both nodes of a same-id pair.
An unregistered kind throws `KindNotFoundError`; a root that is not visible at the read's temporal
coordinate yields an empty result. On a graph with `identity: { sameIdAcrossKinds: "fold" }`, the
walk follows edges, not identity classes: a folded peer is returned only when an edge reaches it,
and it is returned under its own kind.

```typescript
const sg = await store.subgraph({ kind: "Show", id: showId }, { edges: ["features"] });
```

`maxDepth` defaults to 10 and accepts integers from 0 through 1000. Zero returns only the root
(unless excluded). Values outside that range are rejected; they are never silently clamped.
`direction` accepts `"out"` or `"both"`, and `cyclePolicy` accepts `"prevent"` or `"allow"`.

Use `edgeWindows` to choose direction and cap an append-only edge kind per source at every traversal hop.
The ranking is applied inside the recursive traversal and again during edge hydration,
so omitted targets are not loaded and do not remain as orphan nodes.

```typescript
const detail = await store.subgraph(document, {
  edges: ["hasVersion", "hasSection"],
  maxDepth: 3,
  edgeWindows: {
    hasVersion: {
      direction: "in",
      limit: 1,
      orderBy: { field: "createdAt", direction: "desc" },
    },
  },
});
```

Each window accepts `direction: "out" | "in" | "both"`; when omitted it inherits the traversal's
global direction. Ranking is partitioned by the oriented source endpoint, so bidirectional windows
have an unambiguous top N for each endpoint.

Inside `batchOnce()`, the callback's batch-scoped `read.subgraph()` method accepts the same options,
except `composition`, and produces the same result as `store.subgraph()`, but compiles hydration and
traversal into one embeddable statement. A composition closure is a second walk read in its own
statement, so `read.subgraph()` refuses `composition` with `ConfigurationError`
(`SUBGRAPH_COMPOSITION_ONE_STATEMENT_UNSUPPORTED`) before the batch runs any statement. Both forms
share the same validation, traversal, projection plan, and result assembly; only their physical
execution strategy differs.

Under the hood the traversal is a `WITH RECURSIVE` CTE and all filtering and hydration happen in
the database. Direct `subgraph()` calls use a backend-tuned fixed cost: 2 statements on SQLite
(nodes and edges, each embedding the CTE) and 3 on PostgreSQL (the closure's (kind, id) pairs once,
then nodes and edges). Batch-scoped `read.subgraph()` uses 1 statement on both backends. Prefer direct
`store.subgraph()` unless the read must compose with other independent reads in `batchOnce()`;
PostgreSQL can execute the split hydration plan substantially faster for larger closures even
though it uses more round trips.

```typescript
store.subgraph<EK, NK>(
  root: GraphNodeReferenceInput<G>, // an exact reference, or a polymorphic row
  options: SubgraphOptions<G, EK, NK>,
): Promise<SubgraphResult<G, NK, EK>>;
```

**Options:**

| Option         | Type                   | Default                       | Description                                                                                                                                                                                                                              |
| -------------- | ---------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edges`        | `readonly EK[]`        | _(required)_                  | Edge kinds to follow during traversal                                                                                                                                                                                                    |
| `maxDepth`     | `number`               | `10`                          | Integer traversal depth from root for the `edges` walk, from 0 through `MAX_EXPLICIT_RECURSIVE_DEPTH` (1000); larger values are rejected. It does not bound the `composition` closure                                                    |
| `includeKinds` | `readonly NK[]`        | all kinds                     | Node kinds to include in the result. Other kinds are traversed through but omitted from output. Kinds are exact: a subclass or `equivalentTo` kind is included only when listed                                                          |
| `excludeRoot`  | `boolean`              | `false`                       | Exclude the root node from the result                                                                                                                                                                                                    |
| `direction`    | `"out" \| "both"`      | `"out"`                       | `"out"` follows edges in their defined direction; `"both"` treats edges as undirected                                                                                                                                                    |
| `cyclePolicy`  | `"prevent" \| "allow"` | `"prevent"`                   | Whether to detect and skip cycles during the `edges` walk. The `composition` closure needs no policy: it stops at the nodes it has already visited                                                                                       |
| `temporalMode` | `TemporalMode`         | `graph.defaults.temporalMode` | Filter applied to nodes, and to the edges of the `edges` walk — same semantics as `store.query()` and collection reads. Composition edges follow ownership at the read's instant instead — see [Composition export](#composition-export) |
| `asOf`         | `string` (ISO-8601)    | _(none)_                      | Snapshot timestamp, required when `temporalMode: "asOf"`                                                                                                                                                                                 |
| `project`      | `{ nodes?, edges? }`   | _(none)_                      | Per-kind field projection — see [Projection](#subgraph-projection) below                                                                                                                                                                 |
| `composition`  | `boolean \| { via? }`  | `false`                       | Close the root over its declared composition parts (`true`), or over one realizing edge (`{ via }`) — see [Composition export](#composition-export) below                                                                                |

**Result:**

```typescript
type SubgraphResult<G, NK, EK> = Readonly<{
  root: SubgraphNodeResult<G, NK> | undefined;
  nodes: readonly SubgraphNodeResult<G, NK>[];
  edges: readonly SubgraphEdgeResult<G, EK>[];
}>;
```

| Field   | Description                                                                                               |
| ------- | --------------------------------------------------------------------------------------------------------- |
| `root`  | The root node, or `undefined` if it was not found, `excludeRoot` is set, or `includeKinds` omits its kind |
| `nodes` | Every returned node once, ordered by kind then id (code points)                                           |
| `edges` | Every returned edge once, ordered by id (code points)                                                     |

The result is plain data, so it survives `structuredClone`, `postMessage`, React Server Component
props, and JSON serialization. For lookups, index it once with `indexSubgraph()`:

```typescript
import { indexSubgraph } from "@nicia-ai/typegraph/store";

const { node, outgoing, incoming } = indexSubgraph(sg);
```

| Lookup                     | Description                                                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node(key)`                | The returned node with that kind and id. A literal `kind` narrows the result type and must be a kind the result can hold; a `string` kind such as an edge's `toKind` returns any returned kind |
| `outgoing(key, edgeKind?)` | Returned edges whose source is that node, optionally of one edge kind, in id order                                                                                                             |
| `incoming(key, edgeKind?)` | Returned edges whose target is that node, optionally of one edge kind, in id order                                                                                                             |

Every lookup takes a `{ kind, id }` key: a node, a `GraphNodeReference`, or an edge's endpoint
(`{ kind: edge.toKind, id: edge.toId }`) all fit, so following an edge needs no cast. Per-kind
lookups are constant-time and return frozen arrays.

Edges are only included when **both** endpoints appear in the result set.
Nodes and edges are filtered by the resolved `temporalMode` — by default,
only currently valid rows participate. Duplicate nodes (reachable via
multiple paths) are deduplicated.

**Example:**

```typescript
import { indexSubgraph } from "@nicia-ai/typegraph/store";

const sg = await store.subgraph(run, {
  edges: ["has_task", "runs_agent", "uses_skill"],
  maxDepth: 4,
});
const { node, outgoing, incoming } = indexSubgraph(sg);

// Root node (the traversal starting point)
console.log(sg.root?.kind);

// Lookup by kind and id
const task = node({ kind: "Task", id: taskId });

// Outgoing edges of a kind from a node, and the nodes they reach
const taskEdges = outgoing(run, "has_task");
const tasks = taskEdges.map((edge) => node({ kind: edge.toKind, id: edge.toId }));

// Incoming edges of a kind pointing to a node
const parentEdges = incoming({ kind: "Task", id: taskId }, "has_task");

// Narrow by kind with a switch
for (const member of sg.nodes) {
  switch (member.kind) {
    case "Task": {
      console.log(member.title, member.status);
      break;
    }
    case "Agent": {
      console.log(member.model);
      break;
    }
  }
}
```

**Filtering to specific node kinds:**

```typescript
const tasksOnly = await store.subgraph(run, {
  edges: ["has_task", "depends_on"],
  includeKinds: ["Task"],
  excludeRoot: true,
});

// tasksOnly.nodes entries are typed as Node<typeof Task>
```

**Bidirectional traversal:**

```typescript
// Find all nodes connected to a skill, regardless of edge direction
const neighborhood = await store.subgraph(skill, {
  edges: ["uses_skill", "has_task"],
  direction: "both",
  maxDepth: 3,
});
```

#### Composition export

`composition: true` closes the root over its declared `partOf`/`hasPart`
parts — the whole-plus-parts export unit — in addition to whatever `edges`
already lists. It walks every composition edge kind transitively under the
root's kind (see [Composition](/ontology#composition) in the ontology
guide), regardless of orientation, so a mix of `part -> whole` and `whole ->
part` (`has_*`) edges in the same chain is exported in one call:

```typescript
const sg = await store.subgraph(episode, {
  edges: [],
  composition: true,
});

// sg.nodes includes the Episode and every Segment transitively part of it,
// reached through whichever composition edge kind realizes each level —
// no need to name segmentOf/episodeOf/... by hand.
```

The closure follows what the root **owns**, not what its edges' validity
windows show: the composition rows that bind a part to its whole — the same
membership the delete cascade counts. An ended
`population: "one"` edge still binds its part, because a `one` binding holds
for the row's whole life, and an ended `population: "oneActive"` edge, the
history a `reparent` leaves behind, binds nothing. Such an ended `"one"` edge
is returned in `edges` with its `validTo`. The read's temporal mode sets the
instant the closure is evaluated at, and still decides which nodes are
visible:

- A current read, and an `includeEnded` or `includeTombstones` read, closes
  over what the root owns now. Those two modes widen what the `edges` walk
  and node visibility admit, never what the root owns, so they do not
  re-attach a part through an ended `"oneActive"` edge or a deleted one.
- `store.asOf(t)` closes over what the root owned at `t`: an edge that
  existed at `t` and, for `"oneActive"`, had not yet ended. A `"one"` edge
  that ended before `t` still binds at `t`.
- A recorded read (`store.asOfRecorded(...)`) closes over the ownership its
  pinned revision recorded.

The membership rule decides which **edges** the closure follows; **nodes**
still follow the read's temporal filter at every hop. A part node the read
cannot see — its own validity window ended, or not yet started — is not
returned, and neither is anything reachable only through it, even though the
whole still owns them and a delete would remove them. The export is the
owned unit as the read sees it, not a delete preview: use
[`planDelete`](/ontology#previewing-a-delete) to see what a delete removes.

The `edges` list you name keeps the read's validity window. When a kind is in
both lists, an edge is returned if either admits it.

`composition: { via }` closes over one realizing edge instead of all of them:
pass the edge's type or its kind string. `via` follows the same rule as
[`parts({ via })`](/queries/recursive#composition-shortcuts-parts-and-wholes):
it must realize a pair at the root's kind itself. An edge that realizes a pair
only further down the tree is refused with `CompositionConfigurationError`
(`COMPOSITION_VIA_NOT_DECLARED`), and `details.declaredVia` lists the edges
that would work. `via` is the object form's only key: any other is refused
with `ValidationError` (issue path `composition.<key>`, code
`unrecognized_keys`) rather than read as `composition: true`, so a misspelled
`via` never widens the export to every realizing edge.

This is set-level, not per-root-kind-required: a root whose kind declares
no composition parts contributes nothing extra and the read still runs
normally. A graph that declares no composition relation at all cannot
honor the option meaningfully and throws `CompositionConfigurationError`
(`COMPOSITION_NO_PARTS_DECLARED`) rather than silently running as if
`composition` were absent.

`tx.subgraph()` honors `composition` the same way inside a transaction,
reading through the transaction's session. The batch-scoped
`read.subgraph()` inside `batchOnce()` refuses it (see
[Subgraph Extraction](#subgraph-extraction)).

The composition edge kinds a read adds are not part of the `edges` list the
call names, so `composition: true` widens the result's edge-kind type to the
graph's whole edge-kind union: every edge kind the read can return is
reachable through `edges` and the `indexSubgraph()` lookups, and no kind
outside the graph's own edges ever appears. A `{ via }` selection adds exactly
its one realizing edge kind. With `composition` absent or `false`, the kind
type is the `edges` list you named, exactly as before. (A `composition` whose value is
only known to be a `boolean` widens too — the conservative reading.) The
matching `project.edges` keys widen with it, so a `composition: true` call can
shrink the payload of the composition edges it receives; without
`composition: true`, projecting an edge kind outside `edges` stays a
compile-time error.

#### Subgraph Projection

By default, `subgraph()` returns fully hydrated nodes and edges. The `project` option lets you
specify which properties to keep per kind, reducing payload size and enabling SQL-level field
extraction via `json_extract()` / JSONB paths.

```typescript
const result = await store.subgraph(root, {
  edges: ["has_task", "uses_skill"],
  maxDepth: 2,
  project: {
    nodes: {
      Task: ["title", "meta"],
      Skill: ["name"],
    },
    edges: {
      uses_skill: ["priority"],
    },
  },
});
// Task  → { kind, id, title, meta }       — status omitted, compile-time error to access
// Skill → { kind, id, name }
// uses_skill → { id, kind, fromKind, fromId, toKind, toId, priority }
```

**Projection rules:**

- Projected nodes always retain `kind` and `id`; projected edges always retain structural fields
  (`id`, `kind`, `fromKind`, `fromId`, `toKind`, `toId`).
- Kinds omitted from `project` remain fully hydrated.
- Include `"meta"` in the field list for the full metadata object, or omit it entirely. No partial
  metadata selection — the struct is small enough that subsetting adds complexity without savings.
- Node projection keys must exist in `includeKinds` (or be any node kind when `includeKinds` is
  omitted). Edge projection keys must be in `edges`. Out-of-scope keys are a compile-time error.

**Type narrowing:**

Result types narrow per-kind based on the projection. Accessing an omitted field is a
compile-time error:

```typescript
for (const node of result.nodes) {
  if (node.kind === "Task") {
    console.log(node.title); // OK
    console.log(node.status); // TypeScript error — status was not projected
  }
}
```

#### `defineSubgraphProject()`

When storing a projection config in a variable, TypeScript widens field arrays to `string[]`,
defeating compile-time narrowing. Use `defineSubgraphProject()` to preserve literal types:

```typescript
import { defineSubgraphProject } from "@nicia-ai/typegraph/store";

const agentProjection = defineSubgraphProject(graph)({
  nodes: {
    Task: ["title", "status"],
    Skill: ["name"],
  },
  edges: {
    uses_skill: ["priority"],
  },
});

// Reuse across calls — types are preserved
const result = await store.subgraph(root, {
  edges: ["has_task", "uses_skill"],
  project: agentProjection,
});
```

#### Choosing a query strategy

TypeGraph offers several ways to load related data. The right choice depends on your access pattern:

| Pattern                                             | Best strategy                               | Why                                                                                                         |
| --------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Load entity with all relationships                  | `subgraph(maxDepth: 1)`                     | Fixed 2 SQLite / 3 PostgreSQL statements — recursive traversal cost does not grow with edge count           |
| Load entity with deep chain                         | `subgraph(maxDepth: N)`                     | Recursive CTE handles multi-hop without extra round trips per hop                                           |
| Filter/sort within a relationship                   | `.query().traverse()`                       | Fluent query supports WHERE/ORDER/LIMIT on target nodes, in one statement                                   |
| Several independent bounded reads in one round trip | `store.batchOnce()`                         | Embeds fluent queries, relations, neighbors, counts, or subgraphs in exactly one statement                  |
| Multiple independent queries with per-query control | `store.batch()`                             | Typed tuple results, at most one query in flight — still at least a statement per query, and not a snapshot |
| Check if an edge exists                             | `edges.X.findFrom()`                        | Lightweight — no node resolution needed; honors the graph's temporal mode by default                        |
| Traverse + resolve one edge type                    | `edges.X.findFrom()` + `nodes.X.getByIds()` | Two queries, simple and explicit; pass `temporalMode` / `asOf` when reading history                         |
| Shortest path, reachability, neighborhoods, degree  | `store.algorithms.*`                        | Set-based BFS frontier or a single `COUNT` — see [Graph Algorithms](/graph-algorithms)                      |

**Key insight:** `subgraph()` costs a fixed number of statements — 2 on SQLite (nodes, edges) and 3
on PostgreSQL (the closure's (kind, id) pairs, then nodes and edges) — regardless of how many edge types it traverses
or how much it returns. Parallel `findFrom` calls scale linearly instead: one per edge type, plus
additional queries for node resolution. The gap widens as relationship count grows.

For the common "load an entity and everything it touches" pattern (detail pages, config hydration,
template instantiation), use `subgraph()` with `maxDepth: 1`. When one request needs several
independent bounded reads, use [`store.batchOnce()`](#batch-query-execution) to keep them in one
statement. Use `store.batch()` when a member cannot be embedded or sequential transaction execution
is the intended contract; it still costs at least one statement per query. Reserve individual fluent
queries for one-off operations.

### Graph Algorithms

#### `store.algorithms`

Lazy-initialized facade exposing the graph algorithms —
`shortestPath`, `weightedShortestPath`, `widestPathScores`, `reachable`, `canReach`,
`neighbors`, `degree`, `labelPropagation`, `weaklyConnectedComponents`,
`stronglyConnectedComponents`, `findCycles`, `pageRank`, and `personalizedPageRank`.
See [Graph Algorithms](/graph-algorithms) for the full API.

```typescript
// Shortest path between two nodes
const path = await store.algorithms.shortestPath(alice, bob, {
  edges: ["knows"],
});

// Every reachable node with its discovery depth
const reachable = await store.algorithms.reachable(alice, {
  edges: ["knows"],
  maxHops: 5,
});

// Fast boolean reachability check
const connected = await store.algorithms.canReach(alice, bob, {
  edges: ["knows"],
});

// k-hop neighborhood (source excluded)
const twoHop = await store.algorithms.neighbors(alice, {
  edges: ["knows"],
  depth: 2,
});

// Count incident edges
const total = await store.algorithms.degree(alice, { edges: ["knows"] });
```

Every traversal algorithm accepts `edges`, `maxHops` (default 10),
`direction` (`"out" | "in" | "both"`, default `"out"`), and the
compatibility-only `cyclePolicy`, plus `temporalMode` / `asOf` for temporal
filtering — see [Temporal Behavior](/graph-algorithms#temporal-behavior).
Traversal calls expand a de-duplicated BFS frontier one level at a time;
`degree` compiles to a single `COUNT`. Node arguments accept either raw IDs or
any object with an `id` field — `Node`, `NodeRef`, and the lightweight records
returned by these algorithms all work.

### Query Builder

#### `store.query()`

Creates a query builder. See [Query Builder](/queries/overview) for full documentation.

```typescript
const results = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.startsWith("A"))
  .select((ctx) => ctx.p)
  .execute();
```

**Execution methods** (see [Execute](/queries/execute) for details):

| Method              | Returns                                                         | Description                                                              |
| ------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `execute()`         | `Promise<readonly T[]>`                                         | Run query, return all results                                            |
| `first()`           | `Promise<T \| undefined>`                                       | Return first result or undefined                                         |
| `count()`           | `Promise<number>`                                               | Count matching results                                                   |
| `exists()`          | `Promise<boolean>`                                              | Check if any results exist                                               |
| `paginate(options)` | `Promise<PaginatedResult<T>>`                                   | Cursor-based pagination                                                  |
| `page(options)`     | `CompiledOneStatementRead<PaginatedResult<T>>` with `execute()` | Cold cursor page; executes alone or in `batchOnce()`                     |
| `stream(options?)`  | `AsyncIterable<T>`                                              | Stream results in batches                                                |
| `prepare()`         | `PreparedQuery<T>`                                              | Validate query AST once for repeated execution with different parameters |

#### `store.batchOnce(buildReads, options?)` and `store.batch(...queries)`

Use `batchOnce()` to embed independent fluent and batch-scoped set-oriented reads in one statement. Use `batch()` for mixed
fluent and queued collection reads that may run sequentially. See
[Batch Query Execution](#batch-query-execution) for the exact contracts.

### Dynamic Collection Access

The typed `store.nodes.*` and `store.edges.*` accessors require the kind name at compile
time. When the kind is determined at runtime — iterating all kinds, resolving a node from
edge metadata, building admin UIs or snapshot tools — use `getNodeCollection` and
`getEdgeCollection` instead.

#### `store.getNodeCollection(kind)`

Returns the [`DynamicNodeCollection`](/types#dynamicnodecollection) for the given kind, or
`undefined` if the kind is not registered in this graph.

```typescript
import { getNodeKinds } from "@nicia-ai/typegraph/core";

// Count every node kind
const counts: Record<string, number> = {};
for (const kind of getNodeKinds(graph)) {
  const collection = store.getNodeCollection(kind);
  if (collection) {
    counts[kind] = await collection.count();
  }
}

// Resolve a node from edge metadata
const collection = store.getNodeCollection(edge.fromKind);
const node = await collection?.getById(edge.fromId);
```

#### `store.getNodeByRef(reference)`

Reads the node a `{ kind, id }` reference names through the same node collection
`getNodeCollectionOrThrow(kind)` returns. It returns `undefined` when no node with that
id exists under that kind, and rejects with `KindNotFoundError` when the kind is not
registered. The kind is matched exactly: a reference naming a supertype with a subclass
node's id resolves to `undefined`.

The result is typed by the reference. A reference whose `kind` is one of the graph's
node kinds resolves to that kind's node. A reference whose `kind` is `string`, such as
the endpoint of an edge whose declared kind has subclasses, resolves to the union of the
graph's node types plus the base `Node` of a kind added at runtime.

```typescript
const [employment] = await store.edges.employs.findFrom(acme);
// employment.toKind is string: the declared Person endpoint admits Employee rows.
if (employment.toKind === "Employee") {
  // Narrowing the reference first resolves straight to Node<typeof Employee>.
  const employee = await store.getNodeByRef({
    kind: employment.toKind,
    id: employment.toId,
  });
}
// Without narrowing: Node<typeof Person> | Node<typeof Employee> | ... | Node
const target = await store.getNodeByRef({
  kind: employment.toKind,
  id: employment.toId,
});
```

Transactions (`tx.getNodeByRef`) resolve through the transaction's own collections, and
views (`view.getNodeByRef`, including recorded-time views) read at their pinned coordinate.

#### `store.getEdgeCollection(kind)`

Returns the [`DynamicEdgeCollection`](/types#dynamicedgecollection) for the given kind, or
`undefined` if the kind is not registered in this graph.

```typescript
import { getEdgeKinds } from "@nicia-ai/typegraph/core";

// Snapshot all edges
for (const kind of getEdgeKinds(graph)) {
  const collection = store.getEdgeCollection(kind);
  if (collection) {
    const edges = await collection.find({ limit: 10_000 });
    snapshot.push(...edges);
  }
}
```

The returned collections expose the full API (`create`, `getById`, `find`, `count`,
`createFromRecord`, etc.) with widened generics — see
[`DynamicNodeCollection`](/types#dynamicnodecollection) and
[`DynamicEdgeCollection`](/types#dynamicedgecollection).

Both edge lookups are also available inside `transaction`, `withTransaction`,
and receipt-enabled transaction contexts. They resolve the transaction's own
collections; lookups inside `measure` contribute to that scope's receipt.
`getEdgeCollectionOrThrow` throws `KindNotFoundError` for an unknown kind and also
accepts a Store-issued runtime edge token, using the same token validation as the
Store. Known graph keys retain their edge property schema while endpoints are
validated at runtime.

For generic graph/kind helpers, use these lookups instead of casting
`tx.edges[kind]`; see [dynamic edge types and migration](/types#dynamicedgecollection).
Valid-time views expose `view.getEdgeCollection(kind)` for dynamic reads at their
pinned coordinate.

### Dynamic Props Schema Access

Returns the live `KindSchema` (`z.ZodObject<z.ZodRawShape> | z.ZodReadonly<z.ZodObject<z.ZodRawShape>>`)
the store uses internally to validate `.create()` / `.update()` props. Same accessor
for compile-time and graph-extension kinds. Useful for MCP tool wrappers that want
to validate inputs against the same schema as the store, and for producing richer
JSON Schema (refinements, formats, branded `searchable()` / `embedding()` types)
than `introspect().properties` exposes.

```typescript
// Known compile-time kinds preserve their declared schema type (including `.shape`
// on plain `z.object(...)` kinds). Dynamic `string` lookups return `KindSchema`:
store.getNodePropsSchema(kind: string): KindSchema | undefined;
store.getNodePropsSchemaOrThrow(kind: string): KindSchema;
store.getEdgePropsSchema(kind: string): KindSchema | undefined;
store.getEdgePropsSchemaOrThrow(kind: string): KindSchema;
```

`Object.hasOwn`-gated lookup matches `getNodeCollection` (no prototype-name leakage).
The `OrThrow` variants throw `KindNotFoundError` with `kindName`, `entity`, and host
`graphId` when the kind is not registered. Identity holds for compile-time kinds:
`store.getNodePropsSchema("Person") === Person.schema`.

When working with a dynamic `KindSchema` (or a `.readonly()` kind) and you need
object-specific properties like `.shape`, narrow the readonly wrapper first:

```typescript
import { z } from "zod";

const schema = store.getNodePropsSchemaOrThrow(kind);
const objectSchema = schema instanceof z.ZodReadonly ? schema.unwrap() : schema;
const fieldNames = Object.keys(objectSchema.shape);
```

```typescript
import { z } from "zod";

const schema = store.getNodePropsSchemaOrThrow("Paper");

// Validate tool input with the same schema the store uses.
const parsed = schema.parse(input);
await store.getNodeCollectionOrThrow("Paper").create(parsed);

// Produce JSON Schema for an MCP tool description.
const jsonSchema = z.toJSONSchema(schema);
```

**Props-only contract.** These accessors return only the props validator. Failed
`schema.parse()` throws `ZodError`; failed `collection.create()` wraps the same
underlying issues in `ValidationError`. Operation-level checks — uniqueness,
endpoint resolution (edges validate endpoints before props), temporal validity,
backend constraints — still run only through `collection.create` / `update`.

### Registry Access

#### `store.registry`

Access to the type registry for ontology lookups. The registry is an internal type;
use `store.registry` directly without importing its type.

See [Ontology](/ontology) for registry methods.

### Search (`store.search`)

Search operations are grouped under the `store.search` facade. The full
guide lives in [Fulltext Search](/fulltext-search); this section is the
signature reference.

```typescript
store.search.fulltext(nodeKind, options): Promise<readonly FulltextSearchHit<Node<K>>[]>;
store.search.hybrid(nodeKind, options): Promise<readonly HybridSearchHit<Node<K>>[]>;
store.search.rebuildFulltext(nodeKind?, options?): Promise<RebuildFulltextResult>;
```

#### `store.search.fulltext(nodeKind, options)`

Runs a ranked fulltext query against nodes of the given kind. Requires
at least one `searchable()` field on the node schema. `hit.node` is
narrowed to the typed node for `nodeKind` — no cast required — unless the
call states `expansion: "subclasses"` on a kind the ontology can affect, in
which case `hit.node` keeps the kind's properties but its `kind` and `NodeId`
brand widen, exactly as a `from()` alias over that kind does. The same holds
for `store.search.vector` and `store.search.hybrid`.

| Option            | Type                                          | Default        | Description                                                                                                                   |
| ----------------- | --------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `query`           | `string`                                      | — _(required)_ | Query string. Parsed according to `mode`.                                                                                     |
| `limit`           | `number`                                      | — _(required)_ | Max rows. Positive integer.                                                                                                   |
| `mode`            | `"websearch" \| "phrase" \| "plain" \| "raw"` | `"websearch"`  | Parser for `query`.                                                                                                           |
| `language`        | `string`                                      | per-row        | Language override (Postgres only; throws on FTS5).                                                                            |
| `minScore`        | `number`                                      | —              | Drop hits below this backend-native score.                                                                                    |
| `includeSnippets` | `boolean`                                     | `false`        | Return a `<mark>…</mark>` snippet per hit.                                                                                    |
| `expansion`       | `"exact" \| "subclasses"`                     | `"exact"`      | `"subclasses"` also searches `subClassOf` descendant and `equivalentTo` kinds and widens the hit's `kind` and `NodeId` brand. |

#### `store.search.hybrid(nodeKind, options)`

Runs a vector + fulltext hybrid query and fuses the two ranked lists
with Reciprocal Rank Fusion. Requires both `vectorSearch` and
`fulltextSearch` capabilities on the backend.

| Option                     | Type                                  | Default        | Description                                                                                        |
| -------------------------- | ------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------- |
| `limit`                    | `number`                              | — _(required)_ | Final fused result count.                                                                          |
| `vector.fieldPath`         | `string`                              | — _(required)_ | Embedding field on the node.                                                                       |
| `vector.queryEmbedding`    | `readonly number[]`                   | — _(required)_ | Query vector.                                                                                      |
| `vector.metric`            | `"cosine" \| "l2" \| "inner_product"` | `"cosine"`     | Distance metric.                                                                                   |
| `vector.k`                 | `number`                              | `4 × limit`    | Vector-side candidates to fuse.                                                                    |
| `vector.minScore`          | `number`                              | —              | Vector-side score floor.                                                                           |
| `fulltext.query`           | `string`                              | — _(required)_ | Fulltext query string.                                                                             |
| `fulltext.k`               | `number`                              | `4 × limit`    | Fulltext-side candidates to fuse.                                                                  |
| `fulltext.mode`            | `FulltextQueryMode`                   | `"websearch"`  | Parser mode.                                                                                       |
| `fulltext.language`        | `string`                              | per-row        | Language override.                                                                                 |
| `fulltext.minScore`        | `number`                              | —              | Fulltext-side score floor.                                                                         |
| `fulltext.includeSnippets` | `boolean`                             | `false`        | Return snippets per fulltext sub-hit.                                                              |
| `fusion.method`            | `"rrf"`                               | `"rrf"`        | Fusion method.                                                                                     |
| `fusion.k`                 | `number`                              | `60`           | RRF constant.                                                                                      |
| `expansion`                | `"exact" \| "subclasses"`             | `"exact"`      | Applies to both legs; `"subclasses"` widens the hit's `kind` and `NodeId` brand as for `fulltext`. |
| `fusion.weights.vector`    | `number`                              | `1`            | Bias toward the vector retriever.                                                                  |
| `fusion.weights.fulltext`  | `number`                              | `1`            | Bias toward the fulltext retriever.                                                                |

Each `HybridSearchHit` exposes `vector` and `fulltext` sub-results
(each with its own `rank` and `score`) for ranking debugging.

#### `store.search.rebuildFulltext(nodeKind?, options?)`

Rebuilds the fulltext index from existing node data. Use after a
schema change, a `DROP TABLE` / `TRUNCATE` of the fulltext table, or
bulk inserts that bypassed the store. Run during a maintenance
window for full consistency — concurrent hard-deletes between page
fetches can be missed by a single pass.

| Option                  | Type                  | Default   | Description                                            |
| ----------------------- | --------------------- | --------- | ------------------------------------------------------ |
| `nodeKind`              | `string \| undefined` | all kinds | Scope to a single kind.                                |
| `options.pageSize`      | `number`              | `500`     | Keyset page size. Positive integer.                    |
| `options.maxSkippedIds` | `number`              | `10_000`  | Cap on returned `skippedIds`. Raise for forensic runs. |

Returns `{ kinds, processed, upserted, cleared, skipped, skippedIds,
skippedTruncated }`.

See [Fulltext Search](/fulltext-search) for query modes, RRF tuning,
`FulltextStrategy` customization, and troubleshooting.

### Temporal Views (`store.asOf` and `store.view`)

A `StoreView` is a **read-only** lens that pins one temporal coordinate and
routes every supported read through it — the as-of database value, in the style
of Datomic `(d/as-of db t)` and SQL:2011 `FOR SYSTEM_TIME AS OF`. Use it when
several reads should share the same temporal coordinate; reach for the per-query
[`.temporal("asOf", T)`](/queries/temporal#point-in-time-queries-asof) when only
one query needs it.

```typescript
store.asOf(asOf: string): StoreView<G>;
store.view(coordinate: { mode: TemporalMode; asOf?: string }): StoreView<G>;
store.snapshot(): StoreView<G>;
```

- **`store.asOf(T)`** pins valid-time `asOf` mode at timestamp `T`.
- **`store.view({ mode, asOf })`** pins any public mode (`"current"`,
  `"asOf"`, `"includeEnded"`, `"includeTombstones"`). `asOf` is required for
  `"asOf"` mode.
- **`store.snapshot()`** pins the current instant, captured once at
  construction — sugar for `store.asOf(new Date().toISOString())`. Unlike
  `store.view({ mode: "current" })` (which tracks "now" live and may read
  different surfaces against slightly different clocks), a snapshot is a stable
  point-in-time value where every surface observes the same instant. Mirrors
  Datomic's `(d/db conn)`.

`asOf` must be a canonical UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`) in
the years 0001 to 9999 — a date-only, zoned-offset, or natural-language string,
or one in year 0000, is rejected with a `ValidationError`, because the temporal
filters compare it as text and PostgreSQL cannot cast year 0000.

```typescript
const past = store.asOf("2026-01-01T00:00:00.000Z");

const alice = await past.nodes.Person.getById(aliceId);
const jobs = await past.edges.worksAt.findFrom(alice);
const names = await past
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.eq("Alice"))
  .select((ctx) => ctx.p.name)
  .execute();
const reach = await past.reachable(aliceId, { edges: ["knows"] });
const sg = await past.subgraph({ kind: "Person", id: aliceId }, { edges: ["knows"] });
```

#### Surface

The view exposes the read surface of the `Store`, each pinned to its
coordinate:

| Surface                                                                                                                                                                                                                                                                                       | Behavior                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `view.nodes` / `view.edges`: `getById`, `getByIds`, `find`, `count`                                                                                                                                                                                                                           | pinned                                                                           |
| `view.edges`: `findFrom`, `findTo`, `bulkFindFrom`, `bulkFindTo`, `findByEndpoints`                                                                                                                                                                                                           | pinned                                                                           |
| `view.bulkFindEdgesFrom(params, options?)`                                                                                                                                                                                                                                                    | pinned                                                                           |
| `view.bulkFindEdgesTo(params, options?)`                                                                                                                                                                                                                                                      | pinned                                                                           |
| `view.query()`                                                                                                                                                                                                                                                                                | a pinned query builder with a **sealed** temporal axis — `.temporal(...)` throws |
| `view.subgraph(root, options)`                                                                                                                                                                                                                                                                | pinned                                                                           |
| `view.reachable` / `canReach` / `shortestPath` / `neighbors` / `degree`, and `view.algorithms.*` (also includes `weightedShortestPath`, `widestPathScores`, `labelPropagation`, `weaklyConnectedComponents`, `stronglyConnectedComponents`, `findCycles`, `pageRank`, `personalizedPageRank`) | pinned                                                                           |
| `view.nodes`: `findByConstraint` / `bulkFindByConstraint` / `bulkFindByIndex` / `planDelete`                                                                                                                                                                                                  | current-only reads: delegate on a `"current"` view; reject on any temporal pin   |
| `view.search` reads (`fulltext` / `vector` / `hybrid`)                                                                                                                                                                                                                                        | delegate to the live search on a `"current"` view; reject on any other pin       |
| `view.search.rebuildFulltext()`                                                                                                                                                                                                                                                               | rejected on every view (maintenance write)                                       |
| `view.mode` / `view.asOf`                                                                                                                                                                                                                                                                     | the pinned coordinate                                                            |

The algorithm and `subgraph` option objects are the same as on the live `Store`
**minus** `temporalMode` / `asOf`, which the pin supplies. Stating one anyway (possible from untyped code) is refused with
`ConfigurationError` `STORE_VIEW_SEALED_COORDINATE` on every view, `"current"` included; the
heterogeneous `bulkFindEdgesFrom` / `bulkFindEdgesTo` reads, the edge collections'
`bulkFindFrom` / `bulkFindTo`, and the collections' point reads (`getById`, `getByIds`,
`find`, `count`, `findFrom`, `findTo`, `findByEndpoints`) refuse the same way when a
coordinate is stated in the position the live collection takes its temporal options.

`view.query()` is a **capability-safe** pinned read context: the returned query
builder seeds the view's coordinate and seals the temporal axis, so calling
`.temporal(...)` on it (or on any builder derived from it) throws a
`ConfigurationError`. To read at a different coordinate, construct a different
view or use the live `store.query()`.

#### Read-only

A view is read-only by construction. Writes (`create` / `update` / `delete` /
`upsert*` / `bulk*` / `getOrCreate*`) and temporally-unscoped reads on a view
collection reject with a `ConfigurationError`, and the view exposes no
`transaction`. Perform writes on the live `Store`.

Constraint / index lookups (`findByConstraint`, `bulkFindByConstraint`,
`bulkFindByIndex`) read current state only — they have no temporal axis — so a
view **delegates** them on a `"current"` view and **rejects** them on any
temporal pin (rather than silently returning current data while every sibling
read is pinned). `search` is refused on a non-`"current"` view for the same
reason: the fulltext / vector index reflects current state only. (Edge
`findByEndpoints` _does_ have a temporal axis and is pinned like `findFrom`.)

See [Temporal queries](/queries/temporal#shared-coordinate-views-storeasof) for
worked examples.

#### Recorded time (`store.asOfRecorded`)

With a store created with `{ history: true }` or an explicit `recordedRead`
binding, `store.asOfRecorded(T)` returns a `RecordedStoreView` — a narrow
read-only lens that reconstructs the graph as the recorded relation represented
it at instant `T` (the system-time axis), composing with the valid-time
coordinate above for bitemporal graph reads.

```typescript
store.asOfRecorded(recordedAsOf: RecordedInstant): RecordedStoreView<G>;
// also: store.asOf(validT).asOfRecorded(recordedT)
//       store.view({ mode }).asOfRecorded(recordedT)
store.recordedNow(): Promise<RecordedInstant | undefined>;
asRecordedInstant(value: string): RecordedInstant; // re-brand a persisted anchor
recordedInstantRevision(value: RecordedInstant): number;
recordedInstantWallTime(value: RecordedInstant): string;
compareRecordedInstants(a: RecordedInstant, b: RecordedInstant): -1 | 0 | 1;
```

- **`store.asOfRecorded(T)`** is diagonal sugar — the recorded _and_ valid axes
  both at `T`. Chain from `store.asOf(validT)` / `store.view({ mode })` to pin
  the two axes independently.
- **`T` is a `RecordedInstant`**, a branded canonical string encoded as
  `r2:<graph origin>:<namespace digest>:<16-digit revision>:<canonical UTC timestamp>`. It comes from
  `store.recordedNow()` or from `asRecordedInstant(...)` after the exact anchor
  has round-tripped through untyped storage. A raw wall-clock string
  (`new Date().toISOString()`) is a compile error because it cannot distinguish
  multiple commits in one millisecond. The logical revision orders commits; the
  timestamp is a non-decreasing physical wall-time high-water mark. Use
  `recordedInstantRevision(T)`, `recordedInstantWallTime(T)`, and
  `compareRecordedInstants(a, b)` instead of splitting or comparing anchor
  strings manually. Comparisons are meaningful only within one graph. See
  [Logical revision and physical time](/queries/temporal#logical-revision-and-physical-time).
- **`store.recordedNow()`** returns the recorded high-water mark — the latest
  captured recorded instant. After guarding the `undefined` case,
  `store.asOfRecorded(checkpoint)` reconstructs everything committed so far. Use
  it as a deterministic anchor instead of the wall clock. Returns `undefined`
  before the first capture; throws if the store was not created with
  `{ history: true }`.
- **`recordedRead`** binds an externally populated recorded relation for reads
  only. It does not capture TypeGraph writes, advance TypeGraph's recorded clock,
  or make `store.recordedNow()` available. It must be created with
  `recordedRelation({ schema })` using a `createSqlSchema(...)` schema and
  cannot be combined with `history: true`.
- The view exposes only **reconstructing** reads: `nodes` / `edges` point reads
  (`getById` / `getByIds`) and bounded deterministic `scan()` pages, a sealed
  `query()`, `subgraph()`, and the graph algorithms (`reachable` / `canReach` /
  `shortestPath` / `degree`). Broad filtered collection reads, `search`, and
  fulltext / vector predicates reject — those indexes reflect current state
  only.
- Built-in capture covers TypeGraph collection writes. Out-of-band database
  writes and row-returning raw SQL paths are not captured into the recorded
  relations.

Adopt an external transaction under `history: true` with the callback form
`store.withRecordedTransaction(externalTx, async (tx) => ...)`, which flushes
capture before the caller commits. If the callback rejects, TypeGraph rethrows
the original error and marks the transaction doomed. Existing TypeGraph
transaction contexts refuse further calls with `TransactionDoomedError`.
A caller who owns the native transaction must roll it back. `store.withTransaction(...)` is a compile
error on a history store, and the typed history transaction context omits raw
`tx.sql`. Branch on `tx.sqlAvailability` (`"history"`) before accessing the SQL
handle. See
[Recorded time](/queries/temporal#recorded-time-bitemporal) for the full guide.

### Reusing a raw SQLite connection after a rejected adoption

A raw SQLite owner using better-sqlite3 or bun:sqlite must roll back if
an adopted callback rejects. If TypeGraph sees the connection in another
transaction without having observed an intervening boundary, a fresh adoption
still fails with `TransactionDoomedError`. Switching Drizzle wrappers does
not establish a new transaction.

To reuse that same physical connection, let TypeGraph open and finish a new
transaction after the raw rollback and before the next raw `BEGIN`. An empty
read-only callback is sufficient. The successful native `BEGIN` establishes
that the previous transaction ended. Use a Store backed by the same connection
as the Drizzle handle you intend to adopt.

```ts
// In the raw owner's error handler, while its transaction is still open.
sqlite.exec("ROLLBACK");
await store.transaction(async () => {}, { accessMode: "read_only" });

// A subsequent raw transaction can be adopted normally on the same connection.
sqlite.exec("BEGIN IMMEDIATE");
try {
  await store.withRecordedTransaction(db, async (tx) => {
    await tx.nodes.Document.create({ title: "Next document" });
  });
  sqlite.exec("COMMIT");
} catch (error) {
  if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
  throw error;
}
```

Here `sqlite` is the native SQLite connection and `db` is its Drizzle wrapper.
This recovery step is for raw connection-based adoption. A libSQL transaction
uses its own native handle.

## Observability Hooks

TypeGraph supports observability hooks for monitoring and logging store operations.
Query hooks describe SQL statements submitted by Store read APIs, not logical API calls or
backend-internal setup statements. Fluent queries, `batchOnce()`, `neighbors()`,
`countNeighbors()`, and `subgraph()` all use this observed execution path. A logical read that
submits more than one statement fires one start/end pair per statement: direct `subgraph()` emits
two pairs on SQLite and three on PostgreSQL, including at a recorded coordinate
(`store.asOfRecorded(...).subgraph()`), while `tx.subgraph()` and the same subgraph embedded in
`batchOnce()` emit one. A `subgraph()` with `composition` emits four on both backends (the `edges`
closure, the composition closure, then nodes and edges), inside a transaction too. A fluent
query that retries with a different projection likewise fires a pair for each statement it submits.

### `StoreHooks`

Configuration for observability callbacks:

```typescript
import type { BulkOperationHookContext, CompositionNodeRef, HookContext, QueryHookContext, OperationHookContext, StoreHooks } from "@nicia-ai/typegraph/store";
```

```typescript
type StoreHooks = Readonly<{
  onQueryStart?: (ctx: QueryHookContext) => void;
  onQueryEnd?: (ctx: QueryHookContext, result: { rowCount: number; durationMs: number }) => void;
  onOperationStart?: (ctx: OperationHookContext) => void;
  onBulkOperationStart?: (ctx: BulkOperationHookContext) => void;
  onOperationEnd?: (ctx: OperationHookContext, result: { durationMs: number; outcome: "written" | "unchanged" | "unknown" }) => void;
  onBulkOperationEnd?: (ctx: BulkOperationHookContext, result: { affectedCount: number; durationMs: number }) => void;
  onError?: (ctx: HookContext, error: Error) => void;
}>;

type HookContext = Readonly<{
  operationId: string;
  graphId: string;
  startedAt: Date;
  /** 1-based attempt inside a retried transaction; absent means 1. */
  attempt?: number;
}>;

type QueryHookContext = HookContext &
  Readonly<{
    sql: string;
    params: readonly unknown[];
  }>;

type BulkOperationHookContext = HookContext &
  Readonly<{
    operation: "compareAndSet" | "updateWhere";
    entity: "node";
    kind: string;
  }>;

type OperationHookContext = HookContext &
  Readonly<{
    operation: "create" | "update" | "delete";
    entity: "node" | "edge";
    kind: string;
    id: string;
    /**
     * The composition parts a whole's delete cascaded through, leaf-first, each
     * with the whole it was directly a part of and the edge kind that bound
     * it. Present (and possibly empty) on `onOperationEnd`
     * for a node delete; absent on `onOperationStart`, which fires before the
     * cascade is planned, and on every non-delete operation. See
     * [Cascaded parts in receipts and hooks](#cascaded-parts-in-receipts-and-hooks).
     */
    cascadedParts?: readonly CompositionCascadedPart[];
  }>;
```

> **Note:** Batch operations (`bulkCreate`, `bulkInsert`, `bulkUpsertById`, `bulkDelete`, `bulkHardDelete`,
> `bulkReparent`) skip per-item operation hooks for throughput, and the set-based bulk hooks (`onBulkOperationStart` /
> `onBulkOperationEnd`) do not stand in for them — those fire only for node `updateWhere` and `compareAndSet`, so a
> batch method emits no hook events at all, neither
> per-item nor bulk. Call the single-item method to observe each write. Query hooks still fire normally. For what a
> failed batch leaves behind inside a transaction, see [Batch methods and failures](#batch-methods-and-failures).

`onOperationEnd.result.outcome` is `"written"` when durable graph state
changed. It is `"unchanged"` when an authoritative write attempt completed
without a logical mutation—for example, when a one-statement durable edge
get-or-create found the incumbent. Expected convergence is therefore a
successful unchanged completion, never an `onError` event. This is the same
decision TypeGraph uses to suppress revision/history churn. It is `"unknown"`
when the backend command does not report an authoritative physical-write
verdict; TypeGraph never guesses from a successful return alone.

When TypeGraph rolls back a savepoint inside a transaction (for example, a refused in-transaction merge that the
caller catches), the operations the savepoint covered are reported through `onError` with the rollback cause rather
than as completed writes.

**Example:**

```typescript
import { createStore } from "@nicia-ai/typegraph";
import type { StoreHooks } from "@nicia-ai/typegraph/store";

const hooks: StoreHooks = {
  onQueryStart: (ctx) => {
    console.log(`[${ctx.operationId}] SQL: ${ctx.sql}`);
  },
  onQueryEnd: (ctx, result) => {
    console.log(`[${ctx.operationId}] ${result.rowCount} rows in ${result.durationMs}ms`);
  },
  onOperationStart: (ctx) => {
    console.log(`[${ctx.operationId}] ${ctx.operation} ${ctx.entity}:${ctx.kind}`);
  },
  onOperationEnd: (ctx, result) => {
    console.log(`[${ctx.operationId}] ${result.outcome} in ${result.durationMs}ms`);
  },
  onError: (ctx, error) => {
    console.error(`[${ctx.operationId}] Error:`, error.message);
  },
};

const store = createStore(graph, backend, { hooks });

// CRUD operations trigger operation hooks; observed Store read statements
// trigger query hooks.
await store.nodes.Person.create({ name: "Alice" });
await store
  .query()
  .from("Person", "p")
  .select((ctx) => ctx.p)
  .execute();
// Logs include:
// [op-abc123] create node:Person
// [op-abc123] Completed in 5ms
// [query-def456] SQL: WITH ... SELECT ...
// [query-def456] 1 rows in 2ms
```
