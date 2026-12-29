---
title: Troubleshooting
description: Solutions to common issues and frequently asked questions
---

This guide covers common issues and their solutions when working with TypeGraph.

## Installation Issues

### npm reports ERESOLVE for postgres

npm can select postgres-js 4 through Drizzle's optional peer even for a SQLite
project. TypeGraph supports postgres-js 3.4 and later 3.x releases. In a new
npm project, run the following command at the application root and retry the install.

```bash
npm pkg set 'overrides.drizzle-orm.postgres=^3.4.0'
```

This entry constrains Drizzle's optional peer without installing a PostgreSQL
driver. In an existing project, merge it with any existing Drizzle overrides in
the root `package.json`. If your application uses postgres-js directly, also
install `postgres@^3.4.0`. Applications using `pg` can keep that driver.

### "Cannot find module '@nicia-ai/typegraph'"

**Cause:** Package not installed or using wrong package name.

**Solution:**

```bash
npm pkg set 'overrides.drizzle-orm.postgres=^3.4.0'
npm install @nicia-ai/typegraph zod drizzle-orm
```

### "better-sqlite3 compilation failed"

**Cause:** Native module compilation requires build tools.

**Solutions:**

**macOS:**

```bash
xcode-select --install
```

**Ubuntu/Debian:**

```bash
sudo apt-get install build-essential python3
```

**Windows:**

```bash
npm install --global windows-build-tools
```

**Alternative:** Use `sql.js` for pure JavaScript SQLite (no compilation needed).

### Missing optional `drizzle-orm` peer

**Cause:** The managed SQLite or PGlite Store entrypoint was called without the optional
`drizzle-orm` peer installed.

**Solution:** Install the peer in the application that uses the managed entrypoint:

```bash
npm install drizzle-orm
```

The root package and other portable entrypoints do not require Drizzle. Explicit
`@nicia-ai/typegraph/adapters/drizzle/...` entrypoints load Drizzle when the module is evaluated,
so a missing peer there appears as the runtime's raw module-resolution error instead of
`MISSING_PEER_DEPENDENCY`. See [Managed Store Entrypoints](/backend-setup#managed-store-entrypoints).

### Missing `drizzle-orm/better-sqlite3` or `better-sqlite3`

Both `@nicia-ai/typegraph/sqlite/local` and
`@nicia-ai/typegraph/adapters/drizzle/sqlite/local` need the Drizzle package
and the native SQLite addon at runtime. Install both in the application:

```bash
npm install drizzle-orm better-sqlite3
```

`drizzle-orm/better-sqlite3` is an import path within `drizzle-orm`. The
managed Store loads these packages when you call `createLocalSqliteStore()`.
The explicit adapter loads them when you import it. If the packages resolve
but the native binding does not load, check whether your package manager
blocked the `better-sqlite3` dependency build.

## Schema Definition Errors

### "Node schema contains reserved property names"

**Cause:** TypeGraph flattens each schema's properties onto the returned
node or edge. Top-level `id`, `kind`, and `meta` belong to TypeGraph.
Edges also reserve `fromKind`, `fromId`, `toKind`, and `toId`. An
incompatible `kind` literal can cause TypeScript to infer the returned
node as `never` if the schema collision goes unchecked.

**Solution:** Rename your properties:

```typescript
// Bad - 'id' is reserved
const User = defineNode("User", {
  schema: z.object({
    id: z.string(), // Error!
    name: z.string(),
  }),
});

// Good - use a different name
const User = defineNode("User", {
  schema: z.object({
    externalId: z.string(),
    name: z.string(),
  }),
});
```

Use the reserved names inside a nested object if they describe your own data.
`defineNode()` and `defineEdge()` throw a `ConfigurationError` at declaration
time, even when TypeScript accepts the schema. To set TypeGraph's structural
`id`, pass it in the create options.

### `ConfigurationError`: edge registration outside the edge type's endpoints

**Cause:** The edge type declares `from`/`to` itself, and the graph registration names a kind outside them. A
registration can only narrow the edge type's built-in endpoints, never widen them.

**Solution:** Register only kinds the edge type already allows, or declare the endpoints in one place:

```typescript
// Option 1: On the edge type (reusable across graphs)
const worksAt = defineEdge("worksAt", {
  from: [Person],
  to: [Company],
});

const graph = defineGraph({
  id: "work",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: { type: worksAt }, // No from/to here
  },
});

// Option 2: On the graph (flexible per-graph)
const worksAt = defineEdge("worksAt");

const graph = defineGraph({
  id: "work",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: { type: worksAt, from: [Person], to: [Company] },
  },
});
```

### `ConfigurationError`: `EDGE_ENDPOINT_KIND_NOT_REGISTERED`

**Cause:** An edge's `from` or `to` names a node kind that is not registered in the graph's `nodes`. `details.code`
is `EDGE_ENDPOINT_KIND_NOT_REGISTERED`, with `edge`, `endpoint`, `kind` and `availableKinds`.

**Solution:** Register the kind in `nodes`, or remove it from the edge's `from` / `to`.

## Runtime Errors

### ValidationError: "Invalid input"

**Cause:** Data doesn't match the Zod schema.

**Solution:** Check the error details for specific issues:

```typescript
try {
  await store.nodes.Person.create({ name: "" });
} catch (error) {
  if (error instanceof ValidationError) {
    console.log(error.details.issues); // Zod issues array
  }
}
```

### NodeNotFoundError

**Cause:** Attempting to read/update/delete a non-existent node.

**Solution:** Check if the node exists first or handle the error:

```typescript
const node = await store.nodes.Person.getById(someId);
if (!node) {
  // Handle missing node
}

// Or use error handling
try {
  await store.nodes.Person.update(someId, { name: "New" });
} catch (error) {
  if (error instanceof NodeNotFoundError) {
    console.log(`Node ${error.details.id} not found`);
  }
}
```

### RestrictedDeleteError

**Cause:** Attempting to delete a node that has edges, with `onDelete: "restrict"` (the default).

**Solution:** Either delete the edges first or use a different delete behavior:

```typescript
// Option 1: Delete edges first. Include ended-but-not-deleted edges if you
// are cleaning up historical validity windows too.
const edges = await store.edges.worksAt.findFrom(person, {
  temporalMode: "includeEnded",
});
for (const edge of edges) {
  await store.edges.worksAt.delete(edge.id);
}
await store.nodes.Person.delete(person.id);

// Option 2: Use cascade delete in schema
const graph = defineGraph({
  nodes: {
    Person: { type: Person, onDelete: "cascade" },
  },
});
```

### DisjointError

**Cause:** Creating a node with an ID that's already used by a disjoint type.

**Solution:** Ensure IDs are unique across disjoint types or don't use explicit IDs:

```typescript
// If Person and Organization are disjoint:
// Bad - same ID for different types
await store.nodes.Person.create({ name: "Alice" }, { id: "entity-1" });
await store.nodes.Organization.create({ name: "Acme" }, { id: "entity-1" }); // Error!

// Good - let TypeGraph generate unique IDs
await store.nodes.Person.create({ name: "Alice" });
await store.nodes.Organization.create({ name: "Acme" });
```

## Query Issues

### "Alias 'x' is already in use"

**Cause:** Using the same alias twice in a query.

**Solution:** Use unique aliases:

```typescript
// Bad
store.query().from("Person", "p").traverse("knows", "e").to("Person", "p"); // Error! 'p' already used

// Good
store.query().from("Person", "p1").traverse("knows", "e").to("Person", "p2");
```

### Empty results when expecting data

**Causes and solutions:**

1. **Type mismatch:** Ensure you're querying the correct node type

   ```typescript
   // Check the node type name matches exactly
   .from("Person", "p") // Must match defineNode("Person", ...)
   ```

2. **`expansion: "exact"` narrowed the query:** Querying a superclass
   returns its subtype rows by default. If you (or
   `queryDefaults.expansion` on the store) explicitly narrowed with
   `expansion: "exact"`, only exact-kind rows come back:

   ```typescript
   // Returns Content rows AND every subClassOf(*, Content) row by default
   .from("Content", "c")
   // Narrows back to exact-kind Content rows only
   .from("Content", "c", { expansion: "exact" })
   ```

3. **Strict predicate:** Check your filters aren't too restrictive

   ```typescript
   // Debug by removing filters temporarily
   const all = await store
     .query()
     .from("Person", "p")
     .select((c) => c.p)
     .execute();
   console.log(all.length); // How many total?
   ```

### Slow queries

**Solutions:**

1. **Use the query profiler:**

   ```typescript
   import { QueryProfiler } from "@nicia-ai/typegraph/profiler";

   const profiler = new QueryProfiler();
   profiler.attachToStore(store);

   // Run your queries...

   const report = profiler.getReport();
   console.log(report.recommendations);
   ```

2. **Add indexes** based on profiler recommendations:

   ```typescript
   import { defineNodeIndex } from "@nicia-ai/typegraph/indexes";

   const nameIndex = defineNodeIndex(Person, { fields: ["name"] });
   ```

3. **Limit results:**

   ```typescript
   .limit(100)
   // Or use pagination
   .paginate({ first: 20 })
   ```

## Database Connection Issues

### "Database is locked" (SQLite)

**Cause:** Multiple processes accessing the same SQLite file without WAL mode.

**Solution:** Enable WAL mode:

```typescript
const sqlite = new Database("myapp.db");
sqlite.pragma("journal_mode = WAL");
```

### Connection pool exhausted (PostgreSQL)

**Cause:** Too many concurrent connections.

**Solution:** Configure pool limits:

```typescript
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20, // Adjust based on your needs
  idleTimeoutMillis: 30000,
});
```

### "relation 'typegraph_nodes' does not exist"

**Cause:** Migration not run.

**Solution:** Run the migration SQL:

```typescript
// PostgreSQL
import { generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
await pool.query(generatePostgresMigrationSQL());

// SQLite
import { generateSqliteMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
sqlite.exec(generateSqliteMigrationSQL());
```

### "permission denied" / cannot create relation on boot

**Cause:** `createStoreWithSchema()` is a privileged entry point. Its warm
base-schema check is one marker read with no base-adoption DDL, but bootstrap,
pending base adoption, graph migrations, contribution preparation, or system
index materialization can issue DDL. A DML-only role cannot safely own it.

**Solution:** Run schema/DDL changes as a privileged one-time migration
step, then attach at runtime with the zero-DDL
`createVerifiedStore()` (or `createStore()`) under the least-privilege
role. See
[Database roles & least privilege](/backend-setup#database-roles--least-privilege).

### `BaseSchemaMigrationError` from a zero-DDL runtime path

**Cause:** `createVerifiedStore`, `assertSchemaCurrent`, or graph-template
registration/instantiation found a missing, stale, or newer deployment-wide
base-schema marker. These paths deliberately do not repair physical storage.

**Solution:** For a missing or stale marker, run
`createStoreWithSchema(graph, adminBackend)` once under a DDL-capable role, or
apply the published external base-schema migration and stamp its marker last.
For a newer marker, deploy a TypeGraph release that supports that version.
The error details include `installedVersion`, `requiredVersion`, and `reason`.

### `MigrationError` from `createVerifiedStore` / `assertSchemaCurrent`

**Cause:** The runtime is using a code graph whose schema is ahead of
the database. The least-privilege runtime cannot migrate — by design,
it fails fast so requests don't run against a stale schema.

**Solution:** Run `createStoreWithSchema(graph, adminBackend)` under
the privileged role before promoting the new runtime build (apply any
generated migration SQL first if you manage DDL externally), then
restart the runtime. The thrown `MigrationError.message` includes the
diff summary and migration actions to apply.

### `ConfigurationError`: "no schema has been initialized"

**Cause:** A verifying attach (`createVerifiedStore` /
`assertSchemaCurrent`) ran before any privileged
`createStoreWithSchema()` boot — the database has no `schema_versions`
row (or no typegraph tables at all). The runtime deliberately refuses
to bootstrap under a least-privilege role. **Note:** running only the
generated migration SQL is not sufficient — it creates the tables but
does not write the schema row or contribution markers.

**Solution:** Run `createStoreWithSchema(graph, adminBackend)` once
under the privileged role. If you manage DDL externally with
drizzle-kit / `generatePostgresMigrationSQL()` /
`generateSqliteMigrationSQL()`, apply that first, then still run
`createStoreWithSchema()` to commit the schema row and contribution
markers. See
[Database roles & least privilege](/backend-setup#database-roles--least-privilege).

### `StoreNotInitializedError` on the first operation

**Cause:** The store was created with `createStore()` (a zero-I/O attach
that never materializes runtime storage) against a database that no
`createStoreWithSchema()` boot has initialized — commonly the runtime
started before the privileged migration step ran, or the wrong role/
database is configured. This covers fulltext operations and **embedding
writes**: a `store.nodes.*.create({ embedding })` (or embedding
update/delete) against an un-provisioned per-`(kind, field)` table throws
here rather than lazily issuing `CREATE TABLE` on the hot path. Vector
*reads* — `store.search.vector`, `store.search.hybrid`, and a
query-builder `.similarTo()` predicate — compile straight to SQL against
the per-field table, so they surface the engine's own missing-relation
error instead (`no such table: tg_vec_…` on SQLite, `relation … does not
exist` on Postgres) — same cause, same solution.
`createVerifiedStore()` catches every one of these cases at boot rather
than at the first hot-path operation.

A **`stale`** variant of this error on a vector field means something
different: the storage exists but was provisioned at a different shape —
typically the field's declared dimension changed after the table was
created. Boot deliberately leaves such a slot untouched (with a console
warning); run `store.reembedVectorField(kind, fieldPath)` to recreate the
storage at the new shape and re-embed.

**`ContributionUnavailableError`** with `state: "physical-storage-missing"`
means the physical fulltext table disappeared after initialization. Gated
fulltext operations preserve the driver error as `cause`, and transactional
backends roll back failed searchable writes. Query-builder fulltext predicates
compile directly to SQL and can still surface the engine's missing-relation
error. Run `store.rebuildContribution("fulltext")` to recreate the table and
repopulate it from the graph's nodes. A verified attach checks markers rather
than the physical catalog; use `probeContributions()` when startup must detect
out-of-band table loss.

**Solution:** Run `createStoreWithSchema(graph, adminBackend)` once
under the privileged role before the runtime attaches (it writes the
contribution markers that `createStore` / `createVerifiedStore` only
check), and prefer `createVerifiedStore()` over bare `createStore()` so
drift fails fast. See
[Database roles & least privilege](/backend-setup#database-roles--least-privilege).

A plain `createStore()` performs no reads and therefore cannot check the
base-schema marker at attach. If an edge write reaches legacy storage without
the match-identity columns, it throws `ConfigurationError` with
`details.code === "EDGE_MATCH_IDENTITY_STORAGE_UNAVAILABLE"` instead of leaking
the database driver's missing-column error. The remedy is the same privileged
base-schema adoption.

### `SCHEMA_WRITE_FENCE_UNSUPPORTED` on the first managed write

**Cause:** The Store carries committed schema metadata (for example, it came
from `createStoreWithSchema`, `createVerifiedStore`, an adapter equivalent, or a
cached `{ reconciled }` snapshot), but its backend cannot run transactions or
does not implement the schema-write fence. Common examples are Cloudflare D1,
`drizzle-orm/neon-http`, and incomplete custom backends. The attach can still
succeed for reads; writes fail closed rather than racing a schema change.

**Solution:** Use a transactional backend (`neon-serverless`, regular
PostgreSQL, SQLite with transactions, or Durable Objects SQLite). If raw,
unfenced writes are an explicit application decision, construct the Store with
`createStore()` / `createAdapterStore()` without `{ reconciled }` and quiesce
writers yourself around schema changes.

### A convergence or claim write refuses on a non-transactional backend

This is expected when the operation needs an interactive transaction. Static
adapter batches are not a public transaction, and a sequence of independent
requests cannot safely implement Operational Identity, claim/cardinality
checks, or undeclared dynamic `matchOn` convergence. Use a backend with
`capabilities.execution.interactiveTransactions === true` and call `store.transaction(...)` for
those operations.

A declared edge `matchIdentity` is the exception for the eligible root
`getOrCreateByEndpoints` path: its persisted canonical key is backed by a
database unique arbiter, so the authoritative one-statement command can
return `created` or `found` without an interactive transaction. This exception
does not cover claims, history/revision sidecars, or other writes in the same
application workflow.

### The store opens clean but a fulltext or vector read fails

**Cause:** The durable physical contribution marker still says `initialized`
while the table it names is gone — a partial restore, a
hand-run `DROP`, or a schema-scoped restore that missed the
strategy-owned tables. Nothing on the open path probes the catalog:
boot and the runtime asserts short-circuit on a per-instance signature
cache and then on durable marker rows alone, which keeps the hot path free
of catalog round trips. The cost is that this database opens
completely clean and fails at the first read or write that depends on the affected slot.

For deployment-scoped storage such as the shared fulltext table, readiness is
the conjunction of that physical marker and a graph-local activation marker.
Vector tables remain graph-scoped and use one graph-local physical marker.

**Diagnosis:** `store.verifyContributions()` reports detected drift or a
recorded failed attempt among contributions currently expected by the active
graph and backend strategies. Each entry carries `owner`, `logicalName`,
`physicalName`, a `state`, and — for vector slots — `kind` and
`fieldPath`. When the marker recorded an error against its last
attempt, `lastError` carries it: `state` tells you which repair to run,
`lastError` tells you why it broke, which is often a different
question. The call is read-only — one existence query per contribution
table, no DDL and no writes — so it is safe on a live store under a
least-privilege role. It is deliberately **not** a boot step; call it
from a health check or an operator script.

**Solution:** Run `repairContributions()` on a Store backed by the privileged
DDL-capable connection:

```typescript
const result = await adminStore.repairContributions();

for (const entry of result.results) {
  if (entry.status === "failed") {
    console.error(entry.diagnostic, entry.error);
  }
  if (entry.status === "requires-rebuild") {
    console.warn("manual rebuild required", entry.diagnostic);
  }
}
```

The method performs its own fresh audit and resolves contribution declarations
from the committed graph and the active backend strategies. It never accepts a
diagnostic, physical table name, or DDL from the caller. A Store opened before
another writer evolved the graph catches up before enumerating vector slots
instead of repairing from its stale in-memory graph snapshot.

| `state` | Result | Data behavior |
| --- | --- | --- |
| `missing-marker` | `repaired` or `failed` | Runs idempotent DDL and re-stamps the marker; existing rows are preserved |
| `failed-materialization` | `repaired` or `failed` | Retries the current idempotent contribution DDL |
| `orphaned-marker` | `requires-rebuild` | The table and its data are already gone |
| `stale` | `requires-rebuild` | The stored physical shape does not match the current declaration |

`remaining` is a fresh post-repair diagnostic pass. An empty `remaining` array
means no current declaration remains unhealthy after the pass. Once it is
empty, a second call is idempotent and returns no results.

For a vector `requires-rebuild` entry, use
`reembedVectorField(kind, fieldPath, { embed })`. It drops and recreates the
slot, so pass an `embed` callback or the field comes back with zero embeddings.
For a fulltext `requires-rebuild` entry, use
`rebuildContribution("fulltext")` — the third rung of the ladder, described
below. Do not hand-edit the marker or run backend-owned DDL directly.

`repairContributions()` intentionally does not use the public diagnostic as an
instruction list and does not force marker writes. A warm backend re-reads the
marker, and the normal signature guard still refuses to bless stale storage.

**An empty result does not mean everything was checked.** The diagnostic
enumerates only current declarations. It ignores retired marker rows and treats
an expected contribution with neither marker nor table as never attempted, so
`[]` is not proof of initialization. A backend that cannot probe its own catalog
throws `ConfigurationError` rather than reporting a clean bill of health, but
vector slots on a backend without vector support are skipped silently and
correctly — that backend never materialized them, so reporting them would be a
false positive on every store it opens. For a readiness check, first attach with
`createVerifiedStore()` to establish schema and marker initialization, then run
this diagnostic. Also assert `backend.capabilities.vector?.supported` when
embedding storage is required rather than treating an empty array as proof that
it is intact.

### Contribution health: probe, repair, rebuild

The three contribution maintenance operations form one escalation ladder.
Each rung does strictly more, and costs strictly more, than the one below
it. Start at the top of this table and stop as soon as the projection is
`ready`.

| Rung | Call | Writes | Use when |
| --- | --- | --- | --- |
| 1. Probe | `store.probeContributions()` | Nothing | You want to know whether search is coherent right now. Safe on a read path, on a replica, and under a least-privilege role |
| 2. Repair | `store.repairContributions()` | Marker rows and idempotent `CREATE ... IF NOT EXISTS` | The probe reports `degraded` and `verifyContributions()` says `missing-marker` or `failed-materialization` — storage is intact and only the bookkeeping is wrong |
| 3. Rebuild | `store.rebuildContribution("fulltext")` | **Deletes and refills this graph's rows**; drops and recreates the shared storage only when no other graph has rows in it | `verifyContributions()` says `stale` or `orphaned-marker`, which repair reports as `requires-rebuild` |

**Rung 1 — the read-only probe.** One entry per search projection the
graph declares, so a caller can decide whether to issue a query without
running a write operation first:

```typescript
const health = await store.probeContributions();

for (const entry of health.entries) {
  if (entry.state !== "ready") {
    console.warn(`${entry.contribution} search is ${entry.state}`, entry.detail);
  }
}
```

`entries` is empty when there is nothing to assess — a graph with no
`searchable()` or `embedding()` fields, or a backend with no contribution
machinery. It is never empty because a check was skipped: a backend that
provisions contributions but cannot probe its catalog throws
`ConfigurationError`, and declares the gap as
`capabilities.contributions.probe === false`. Route on `state`; `detail`
is a human-readable summary and not a stable format, so call
`verifyContributions()` for the structured per-table findings behind it.

`graphRevision` stamps the durable revision the assessment was taken at,
placing the probe in the graph's committed history. It is graph-global
like the clock it reads: an advance between two probes means something
committed in between, not that a particular caller's write landed. It is
absent unless the Store is revision-tracked (`revisionTracking: true` or
`history: true`) and a tracked write has already anchored the clock. A
store with no revision clock has no revision to stamp, and substituting a
wall-clock timestamp or the schema version would be a weaker guarantee
wearing the name of a stronger one — the schema version in particular does
not advance on data writes, so it could not order anything.

`state: "building"` is reserved. No shipped path publishes it; the
destructive rebuild is atomic, so a concurrent probe observes the state
before or after it and never a partial one. Treat it as "not `ready`".

**Rung 3 — the destructive rebuild.** A `stale` fulltext contribution
means the table exists at the shape a *previous* `createDdl` produced. The
ordinary ensure path cannot fix it: its `CREATE ... IF NOT EXISTS` no-ops
against the existing table, and re-stamping the marker there would leave
it blessing storage whose shape is wrong — precisely what the drift guard
exists to prevent. Only a drop makes the recreate meaningful, so the drop
is its own named operation rather than a flag on the ensure path:

```typescript
const result = await adminStore.rebuildContribution("fulltext");
// { rebuilt: ["typegraph_node_fulltext"], processed, repopulated, skipped }
```

**Opening a Store to run it.** A `stale` contribution makes
`createStoreWithSchema()` refuse: its boot step materializes runtime
contributions, and the drift guard will not run the current DDL against a
table provisioned at another shape. That refusal is deliberate and
persistent — it repeats on every restart until the shape is fixed, and it
leaves the `stale` verdict intact rather than downgrading it to a state
whose repair would bless the wrong shape. Reach the rebuild from a Store
opened without that boot step, which `createStore()` and
`createVerifiedStore()` are (they run no DDL by contract):

```typescript
const adminStore = createStore(graph, backend);
await adminStore.probeContributions(); // degraded, detail names `stale`
await adminStore.rebuildContribution("fulltext");
// createStoreWithSchema() now opens normally again.
```

**The rebuild is scoped to the graph you call it on.** The fulltext
projection is one physical table holding every graph's rows keyed by
`graph_id`, so the default teardown is the same
`DELETE ... WHERE graph_id` that `clear()` issues — this graph's index
content and nothing else — followed by a refill from this graph's node rows
and the marker stamp, all in one transaction under the same per-graph fence
as a schema commit. That transaction takes **no lock that blocks another
graph's writers**: the delete touches only rows this graph owns. The current
`createDdl`, which puts back a missing index, runs just before it, one
statement at a time. On PostgreSQL its `CREATE INDEX IF NOT EXISTS` waits for
the table's open write transactions and blocks new writes until it finishes,
which is brief when the index exists. An interrupted rebuild rolls back to
the state it started from rather than leaving storage attested but empty.

It escalates to dropping and recreating that shared table only when the
table holds no other graph's rows — the case where the drop takes nothing
with it. That escalation is the one repair for storage provisioned at a
shape the current DDL no longer produces, and because the DDL it issues is
database-global it runs under a database-scoped advisory lock
(`typegraph:contribution-ddl`; a no-op on SQLite, whose fence already holds
the single writer slot) rather than only the per-graph fence.

**When the shared table is in use by another graph, a `stale` rebuild
refuses.** Only recreating the storage repairs a `stale` shape, so if that
storage still holds rows belonging to other graphs the call throws
`ContributionRebuildUnsupportedError` with
`reason: "shared-storage-in-use"` rather than destroying content it cannot
reconstruct — those rows are derived from other graphs' nodes through their
own schemas — or re-stamping this graph's marker over a physical shape
nothing verified. `details.otherGraphIds` names the graphs that are in the
way. The sanctioned repair is a maintenance window with every graph on that
database offline: drop the table out of band, then run
`store.rebuildContribution("fulltext")` once per graph, each run recreating
the table from the current DDL and refilling that graph's own rows.

What the *recreate* path costs, and why it is still the right trade: the
transaction is held for the whole refill, and on PostgreSQL the rebuild
takes `LOCK TABLE ... IN ACCESS EXCLUSIVE MODE` on the shared table and
keeps it until commit. It takes that lock **before** deciding to drop, not
merely as a side effect of the `DROP TABLE` — the verdict "no other graph
has rows here, so dropping this destroys nothing" is only as good as the
exclusion it was computed under. Ordinary fulltext writes take no advisory
lock, so the contribution DDL lock excludes other *rebuilds* and nothing
else: a neighbouring graph's `INSERT` could commit between an unlocked
probe and the drop, and be destroyed by a rebuild that had already decided
it was alone. The sequence is therefore probe → `ACCESS EXCLUSIVE` →
re-probe, and only the re-probe's verdict authorizes a drop.

The bundled PostgreSQL backends take that lock with `NOWAIT`. The rebuild
holds this graph's schema row by then, and a create holds the fulltext table
while it waits for that row, so waiting for the table could deadlock. When
another session has the table in use, the rebuild rolls back, waits for that
session with no lock held, and starts again with a fresh probe. After 16
attempts it throws a retryable `TransactionConflictError`. On a backend built
over a transaction you own, it throws at the first refusal, because only you
can end that transaction.

A verdict that flips under the lock loses the drop and keeps the lock
(PostgreSQL holds locks until commit), which is the rare and safe direction
to be wrong in. The cheap unlocked probe ahead of it exists only to keep the graph-scoped
path off the relation lock, and can only err toward keeping the table.

The window blocks more than searches — every write to a kind with
`searchable()` fields maintains the same table, so those block too, for
every graph on the database. On SQLite the rebuild holds the write lock for
the same span, so concurrent writers wait out their busy timeout and then
fail. Run it in a maintenance window on a large graph.

When the storage *shape* is fine and only the content is stale — a field
gained `searchable()` after data was written, or a `language` changed —
`store.search.rebuildFulltext()` is the incremental, resumable pass that
transacts per page instead.

Nothing is permanently lost for the graph you rebuild: its searchable text
is derived from node properties TypeGraph already stores. Other graphs on
the same database are not in reach either — their rows are kept by the
graph-scoped delete, and the drop that would take them never runs (a
`stale` shape that could only be repaired by that drop refuses instead).
Nodes whose stored `props` cannot be read as an object are counted in
`skipped` and are absent from the rebuilt index;
`store.search.rebuildFulltext()` reports their ids individually.

**Vector contributions cannot be rebuilt, and the call refuses rather
than trying.** `rebuildContribution("vector")` always throws
`ContributionRebuildUnsupportedError` with
`reason: "vector-source-unavailable"`. TypeGraph stores the vectors
callers supply and never the inputs that produced them, so the embeddings
exist only in the storage a rebuild would drop — dropping anyway would
destroy them and hand back storage that looks healthy and returns
nothing. `reembedVectorField(kind, fieldPath, { embed })` is the
sanctioned destructive path for vector storage precisely because it takes
the callback that can regenerate what the drop discards.

The same typed error covers two wiring gaps, and both refuse before
anything is dropped: `reason: "no-drop-ddl"` when the active fulltext
strategy declares no `dropDdl` on its contribution, and
`reason: "no-schema-fence"` when the backend exposes no
`schemaWriteTransaction` to make the sequence atomic (the HTTP-only
PostgreSQL drivers, and SQLite with transactions disabled). Both are
declared ahead of time as `capabilities.contributions.rebuild === false`.

## Semantic Search Issues

### "Extension not found" / "vector type not available"

**Cause:** Vector extension not installed. Only applies to PostgreSQL
(pgvector) and SQLite (sqlite-vec). libSQL / Turso has a built-in
native vector engine — there is nothing to load and it is wired
automatically by `createLibsqlBackend`.

**PostgreSQL:**

```sql
CREATE EXTENSION IF NOT EXISTS vector;
```

**SQLite:**

```typescript
import * as sqliteVec from "sqlite-vec";
sqliteVec.load(sqlite); // Must be called before creating backend
```

### "Dimension mismatch"

**Cause:** Query embedding has different dimension than stored embeddings.

**Solution:** Use consistent embedding dimensions:

```typescript
// Schema defines 1536 dimensions
const Document = defineNode("Document", {
  schema: z.object({
    embedding: embedding(1536),
  }),
});

// Query embedding must also be 1536
const queryEmbedding = await generateEmbedding(text);
console.log(queryEmbedding.length); // Should be 1536
```

### "Inner product not supported" (SQLite / libSQL)

**Cause:** `inner_product` is PostgreSQL-only. Neither sqlite-vec nor
libSQL support the inner product metric (cosine and l2 only). Check
`backend.capabilities.vector.metrics` for the active backend.

**Solution:** Use cosine or L2:

```typescript
// Instead of:
d.embedding.similarTo(query, 10, { metric: "inner_product" });

// Use:
d.embedding.similarTo(query, 10, { metric: "cosine" });
```

## TypeScript Issues

### "Property 'x' does not exist on type"

**Cause:** Accessing a property not defined in your schema.

**Solution:** Ensure the property is in your Zod schema:

```typescript
const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    email: z.string().optional(),
  }),
});

// Now both properties are available with correct types
const person = await store.nodes.Person.getById(id);
person?.name; // string
person?.email; // string | undefined
```

### Type inference not working in select

**Cause:** Complex generic inference limitations.

**Solution:** Use explicit typing or simplify:

```typescript
// If inference fails, be explicit
.select((ctx) => ({
  name: ctx.p.name as string,
  company: ctx.c.name as string,
}))
```

### TS1479 importing TypeGraph from a CommonJS file

**Cause:** The file compiles to CommonJS and `tsconfig.json` sets `module` (or
`moduleResolution`) to `node16`. That setting models Node 16, where a CommonJS
file cannot `require` an ES module, so TypeScript rejects the import. TypeGraph
requires Node 22 or later, where it can.

**Solution:** Use `nodenext`, which matches the runtimes TypeGraph supports:

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext"
  }
}
```

ES module consumers and `moduleResolution: "bundler"` are unaffected.

## Package Issues

### "Cannot access this Store's runtime port"

The full message is `TypeError: Cannot access this Store's runtime port. The
Store may come from an incompatible TypeGraph version.` `importGraph` and
`importGraphStream` report it as a `ConfigurationError` ("Interchange import
received an unrecognized ingestion target") with that `TypeError` as its
`cause`.

**Cause:** Two versions of TypeGraph are loaded in one process, usually because
a dependency pins its own `@nicia-ai/typegraph`, and a Store built by one is
handed to a function from the other. Functions reach a Store through an
internal runtime port whose version is part of its key. Copies of one release,
such as its ES module and CommonJS builds, share the port. Copies whose port
versions differ do not, so the function refuses the Store before it runs any
statement. A release on port version 2 and a release before it refuse each
other's Stores. What two copies of one release share, and what they refuse,
is described in the next section.

**Solution:** Resolve every package to one TypeGraph version. Find the second
copy with `npm ls @nicia-ai/typegraph` or `pnpm why @nicia-ai/typegraph`. Then
align the version ranges, or deduplicate with `overrides` (npm),
`pnpm.overrides` or `resolutions` (Yarn).

### Two copies of one release in one process

Two copies of the same release can be loaded in one process: its ES module and
CommonJS builds of one installation, or two installed copies of one version.
A Store built by one copy can be handed to functions from the other.

**What works across copies:**

- Plain Store operations: collections, queries, transactions and the identity
  API work whichever copy's functions call them.
- Export: `exportGraph` and `exportGraphStream` on another copy's Store are
  performed by the copy that built the Store. That copy opens the snapshot
  transaction and holds the connection's stream lease; the calling copy
  receives the chunks. The result is the same as the Store's own copy's.
- Ingestion: `importGraph`, `importGraphStream`, `trustedImportGraph` and
  `trustedImportGraphStream` on another copy's Store are performed by the copy
  that built the Store, in full: its write transactions, the savepoints an
  import opens for a node update that states `validTo`, a composition move or
  an acyclic edge, the capture session of a history Store, and the stream
  lease. Every Store kind therefore imports exactly as it does from its own
  copy, including the refusals that copy raises (a trusted import into a
  history Store, for example). Seeding a working copy from another copy's
  Store takes the same path.
- The stream lease on a serialized connection (one SQLite or PGlite
  connection, or a single-connection pool), and the record of which
  connection a backend runs on, are one registry each for the whole process.
  When each copy builds a Store over the same driver client, through its own
  backend or one the other copy built, a snapshot export one copy holds on
  that connection refuses the other copy's streaming import on it with the
  same
  `INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT` `ConfigurationError` one
  copy raises, before the import opens a chunk transaction.

**What is refused:**

- Durable Store operations: `operateStore` from one copy on a Store another
  copy built returns `DurableOperationUnsupportedError`
  (`GRAPH_MERGE_OPERATION_UNSUPPORTED`, `details.state:
  "store-from-another-copy"`) before any statement, and the mutation does not
  run. The operation's evidence row is written by a pre-commit hook the Store
  runs only when its own copy attached it, so the other copy cannot commit
  the mutation together with its evidence, and a replay could apply it twice.
  Run durable operations with the copy that built the Store.

Errors raised by an export or import that the Store's own copy performed are
that copy's error classes. Match them by `code` rather than with
`instanceof` against the calling copy's classes.

**Upgrade note:** before this release, an import from another copy into a
history Store refused a node update that states `validTo`, a composition move
under `onConflict: "update"` and an acyclic edge with
`RECORDED_CAPTURE_RAW_SQL_DISABLED`, and `importGraphStream` kept the chunks it
had committed before the refused one. A snapshot export streamed into another
copy's `importGraphStream` over one serialized connection waited indefinitely,
and two copies that each owned a Store on one connection reached the driver
with a nested `BEGIN`. These now import as from the Store's own copy, or are
refused with the typed stream-lease error before any chunk transaction.
Another copy's `operateStore` committed the mutation without its evidence; it
is now refused.

## Still Having Issues?

1. **Check the [Limitations](/limitations)** page for known constraints
2. **Review [Architecture](/architecture)** to understand how TypeGraph works
3. **Search [GitHub Issues](https://github.com/nicia-ai/typegraph/issues)** for similar problems
4. **Open a new issue** with a minimal reproduction case
