---
title: Limitations
description: Known constraints and backend-specific limitations
---

This page documents TypeGraph's known limitations and constraints.

## Backends Without Atomic Transactions

Some runtimes cannot hold a multi-statement database session and therefore
cannot offer atomic transactions:

- **Cloudflare D1** — the D1 binding has no interactive transaction
  primitive (`D1Database.batch(...)` is transactional but batch-only).
- **`drizzle-orm/neon-http`** — Neon's HTTP driver issues each statement as
  an independent request; there is no session to bind a transaction to.

Cloudflare **Durable Objects** SQLite is *not* in this list: a store backed
by `drizzle(ctx.storage)` is auto-detected as `transactionMode: "do-sqlite"`,
reports `capabilities.execution.interactiveTransactions: true`, and is fully atomic. An
`AdapterStore` created from that backend also exposes the adapter-only
`store.withTransaction` and `tx.sql` surfaces. See
[Backend Setup](/backend-setup#cloudflare-durable-objects-sqlite).

These backends report `capabilities.execution.interactiveTransactions: false`. Read-only
`store.batch(...)` still runs, but each query may use an independent connection
and observe a different database snapshot. (Whether the queries nonetheless
reuse one connection is up to the adapter — the no-transaction path hands each
query the same backend object.) Note this is a difference of degree, not of
kind: on PostgreSQL, `batch()`'s implicit transaction runs at the default
read-committed isolation, so queries there can also observe interleaved commits.

Write behavior depends on how the Store was constructed. A schema-managed Store
fuses its schema fence into a write's own statement when the write fuses, and
fails closed for writes that need the transaction-scoped schema or constraint
fence otherwise — see
[The guard every fused write shares](#the-guard-every-fused-write-shares)
below for which writes fuse and which refuse. A raw `createStore()` /
`createAdapterStore()` without a reconciled snapshot still has no interactive
transaction boundary. `store.transaction(fn)` refuses with a typed capability
error rather than pretending to provide rollback; direct backend writes remain
raw. Eligible operations that use a certified atomic SQL program can still be
available on these roots, but that transport guarantee is separate from the
interactive transaction capability.

These backends cannot honor the `isolationLevel` option on
`store.transaction(...)`; the method refuses before invoking its callback, so
the collection-read snapshot recipe documented elsewhere does not apply here.

```typescript
// On a raw D1 / neon-http Store, this refuses before the callback runs.
await store.transaction(async (tx) => {
  await tx.nodes.Person.create({ name: "Alice" });
});
```

**If you require atomicity or schema-version fencing, branch on the capability:**

```typescript
if (store.capabilities.execution.interactiveTransactions) {
  await store.transaction(async (tx) => {
    /* atomic */
  });
} else {
  // Use independent operations, or a supported certified atomic operation.
  const person = await store.nodes.Person.create({ name: "Alice" });
  const company = await store.nodes.Company.create({ name: "Acme" });
  await store.edges.worksAt.create(person, company, { role: "Engineer" });
}
```

If you need atomic writes from an edge runtime, use
`drizzle-orm/neon-serverless` (WebSocket-backed Pool) instead of
`drizzle-orm/neon-http`.

### Four kinds of write atomicity

TypeGraph distinguishes an interactive transaction, a static adapter batch, a
certified atomic SQL program, and an authoritative one-statement command. `store.transaction(...)` is the
interactive Store API: it pins a session and groups the callback's operations.
A static batch is adapter-internal (such as D1 `batch()` or a multi-row
insert); it is not a public Store transaction and cannot make arbitrary Store
calls atomic. A certified atomic SQL program is a closed ordered statement
sequence whose transport preserves result slots and parameters and rolls back
primary and sidecar writes when a later statement fails. An authoritative command is a single `commands.execute` write
whose database statement returns the decision it made. It can provide a safe
transactionless create/found path only when the backend has a durable arbiter.

Operational Identity, single-edge claim/cardinality enforcement, edge
acyclicity (`acyclic: true`), and any undeclared dynamic `matchOn`
convergence that may write still require an interactive transaction and
fail closed on a backend that cannot provide one. No fused write program
applies acyclicity — the axis has no database key that could back a claim
inside a fused statement — so an `acyclic: true` edge kind always declines
the fused single-row and bulk-create fast paths and takes the complete
portable probe-then-insert path instead, whatever else is eligible for it.
Outside the native durable-convergence envelope, an all-live
`ifExists: "return"` endpoint batch is read-only and can return from its
set-oriented root read without a transaction. Inside the native envelope, the
authoritative upsert program runs before the Store knows every identity is
live. It preserves the logical `"found"` result in one exchange, but may take
incumbent-row locks and produce write amplification. Eligible direct edge
batches on bundled roots are a separate exception: their closed native program
carries the claim sidecars inside one atomic exchange. A
declared edge `matchIdentity` persists
a canonical endpoint/property key and has a unique database arbiter; eligible
root `getOrCreateByEndpoints` calls can therefore use the authoritative
one-statement command. The durable identity does not make unrelated Store
operations, claims, or history/revision side effects transactionless.

### The guard every fused write shares

Every static batch and every certified atomic program asserts the active
schema version inside the very statement that writes, never as a preceding
check — the fused create's `WHERE … is_active` predicate, or the program's
leading `schema_fence` CTE. A stale version makes that statement match zero
rows, so the write commits nothing, and the store re-reads and reports
`StaleVersionError` instead of writing against a version that already moved
on. This is what lets a `"batch"`-tier backend (`capabilities.execution.unitOfWork === "batch"`
— Cloudflare D1's `batch()`, Neon HTTP's `transaction(queries)`, which fix
every statement before the first one runs and commit them together with no
session in between) run schema-managed creates, updates and deletes, and
bulk writes at all: the fence travels inside the one exchange it can hold,
instead of needing a session to hold it separately. A singleton node update,
`upsertById`, or delete fuses the same way as a create, through a one-entry
certified atomic program, whenever its kind carries no declared unique
constraint — except a node delete, which fuses even when the kind DOES
carry one, because the atomic delete program releases that claim in the
same statement. A singleton edge update or delete fuses the same way
(`EdgeCollection` has no `upsertById`).

A write that needs more than that one guarded statement — because it must
read a value it wrote earlier in the same write, hold an interactive
callback open across round trips, maintain Operational Identity's closure,
hold history's per-graph lock across a whole write cascade, or hold one
transaction across a schema commit's compare-and-swap — refuses on a
`"batch"`-tier backend with `BATCH_WRITE_UNSUPPORTED`, naming which of those
it needed:

| `reason` | What it needs |
| --- | --- |
| `interactive-callback` | Hold an interactive callback transaction open across several round trips (`store.transaction(fn)`). |
| `constraint-needs-probe` | Read a value it wrote earlier in the same write before deciding what to write next (a declared constraint's probe-then-write). |
| `identity` | Read and write Operational Identity's closure across several round trips inside one held transaction. |
| `history` | Hold the per-graph write lock and clock open across a whole write cascade (`history: true` / `revisionTracking: true`). |
| `schema-commit` | Hold one transaction across its compare-and-swap read and its activating write (`commitSchemaVersion` / `setActiveVersion`). |

A write that simply cannot fuse — an ineligible write kind, a singleton
create/update/`upsertById` on a kind with a declared unique constraint, a
tombstone-resurrection write a supplied id falls through to, or a derived
backend — refuses with `SCHEMA_WRITE_FENCE_UNSUPPORTED` instead and carries
no `batchRefusal` reason: that gate has no proven need to name, only its own
plain limitation.

See [`BATCH_WRITE_UNSUPPORTED`](/errors#batch_write_unsupported) for where
each reason surfaces in an error's `details`.

## libsql Single-Connection Transactions

For local `@libsql/client` connections (`file:` paths and `file::memory:`),
`createLibsqlBackend` frames transactions with raw `BEGIN IMMEDIATE`/`COMMIT`
statements on the client's single stable connection. It deliberately avoids
`client.transaction()`, which hands the client's connection to the transaction
and lazily opens a new one afterwards — for an in-memory database that new
connection is a fresh, empty database
([tursodatabase/libsql-client-ts#229](https://github.com/tursodatabase/libsql-client-ts/issues/229)).
In-memory databases therefore work for all operations, including transactions.
Remote Turso connections (`libsql://`, `http(s)://`) run each transaction on
its own stream via the driver.

The trade-off of a single connection: a store-level operation awaited from
**inside** a `store.transaction` callback (on the root store, rather than the
`tx` context) can never run — the open transaction occupies the backend's
serialized execution slot until it completes — so the backend rejects it with
a `ConfigurationError` instead of deadlocking.

```typescript
// ✅ In-memory works, including transactions
const client = createClient({ url: "file::memory:" });

// ❌ Root-store access inside a transaction callback throws
await store.transaction(async (tx) => {
  await store.nodes.Person.find(); // ConfigurationError — use tx.nodes
  await tx.nodes.Person.find(); // ✅ transaction-scoped access
});
```

## Recursive Traversal Depth

Variable-length traversals use two depth caps and an explicit cycle policy:

1. Unbounded traversals (no `maxHops` option) are capped at 10 hops. The one
   exception is composition navigation: `parts()` / `wholes()` without
   `maxHops` apply no hop ceiling and return the complete closure.
2. Explicit `maxHops` values are validated up to 1000 hops (`maxHops: >1000` throws).
3. Cycle prevention is on by default. To skip cycle checks for speed, opt into
   `cyclePolicy: "allow"` (which may revisit nodes across hops).

This prevents runaway queries while still supporting deep, intentionally bounded traversals.

```typescript
// Implicitly limited to 10 hops
store
  .query()
  .from("Person", "p")
  .traverse("reportsTo", "e")
  .recursive()
  .to("Person", "manager");

// Explicit limits up to 1000 are honored
store
  .query()
  .from("Person", "p")
  .traverse("reportsTo", "e")
  .recursive({ maxHops: 200 }) // honored
  .to("Person", "manager");

// Explicit limits above 1000 throw
store
  .query()
  .from("Person", "p")
  .traverse("reportsTo", "e")
  .recursive({ maxHops: 2000 }) // throws
  .to("Person", "manager");
```

The unbounded-traversal limit is defined as `MAX_RECURSIVE_DEPTH`:

```typescript
import { MAX_RECURSIVE_DEPTH } from "@nicia-ai/typegraph/query";
// MAX_RECURSIVE_DEPTH = 10
```

### Recursive traversals cannot be paginated

`paginate()`, `page()` and `stream()` refuse a query with a recursive traversal (`recursive()`,
`parts()` or `wholes()`) with a `ConfigurationError` (`details.code` is
`RECURSIVE_PAGINATION_UNSUPPORTED`), because a keyset cursor cannot position itself inside the rows
one start node fans out into. Use `execute()` with an explicit `limit()` or `maxHops`, or page the
start nodes in a non-recursive query and run the walk for each page. See
[Recursive traversals are not paginated](/queries/execute#recursive-traversals-are-not-paginated).
`parts()` and `wholes()` with `maxHops: 1` and neither `depth` nor `path` are not recursive: they
compile to a fixed one-hop step, so they page and stream. See
[Paging direct parts](/queries/recursive#paging-direct-parts).

### Recursive traversals refuse fulltext and vector predicates

A `$fulltext.matches()` or `.similarTo()` predicate on an alias a recursive traversal walks from or
to is refused with `UnsupportedPredicateError` (`details.reason` is `"recursive_traversal"`) when the
query is compiled: these predicates select a ranked top-k set and order rows by relevance, which a
recursive statement cannot apply. A one-hop traversal (`minHops` and `maxHops` both 1, with no `depth`, `path` or
`stopExpansion()`) that is the query's only traversal compiles to a fixed step and applies them. A
fixed traversal chained with a recursive one applies them on its own aliases as a top-k filter only:
the completed rows follow `orderBy()` alone, not relevance, and `.fuseWith()` is refused. See
[Recursive traversal limitations](/queries/recursive#limitations).

## Composition Cascade

Deleting a [composition](/ontology#composition) whole cascades leaf-first
through its live parts closure, each part going through its own node-delete
pipeline in the same transaction. Several behaviors are easy to assume and
are not what happens:

- **Resurrecting a soft-deleted whole restores the whole alone.** Ownership
  of its parts ended when the cascade ran; the parts stay deleted. There is
  no opt-in to cascade a resurrection back onto them. To make a delete
  undoable, capture the parts it removes first; see
  [Undoing a cascading delete](/ontology#undoing-a-cascading-delete).
- **Ending a validity window is not a cascade.** Two different windows can
  end, and neither deletes anything:
  - Ending a `oneActive` composition **edge**'s window detaches the part and
    leaves the part node untouched — it is not deleted, and a later reattach
    of the SAME part to a different whole is a reparent, not a resurrection.
    Its windows still may not overlap another of the part's composition
    edges ([One whole at every instant](/ontology#one-whole-at-every-instant)).
  - Ending a **whole node**'s own window (`update(id, {}, { validTo })`) is
    accepted even when the whole has required parts, and leaves its parts
    and their composition edges as they are. Navigation then follows the
    read filter for nodes: a current `wholes()` from such a part returns
    nothing (the part is live and its edge open, but its whole is not
    current), and `parts()` does not start from the ended whole. Read at an
    `asOf` inside the whole's window to see the unit, or delete the whole to
    remove its parts.
- **A belief-status close DOES close the whole's required parts, and it is
  not this cascade that does it.** A [provenance](/provenance) retraction
  that closes a whole's currency closes its required parts in the same
  transition because support treats a required part as dependent on its
  whole, not because a delete cascade ran: no edge is touched, an optional
  part is left believed, and reopening the whole reopens the parts that are
  otherwise supported. Each closed part fires its own `delete` operation hook,
  rather than folding into one event for the whole the way this cascade does.
  See [Composition and retraction](/provenance#composition-and-retraction).
- **The cascade emits one operation-hook event, for the whole.** Each
  cascaded part delete runs through its own node-delete pipeline but is not
  itself a caller-issued operation, so `onOperationEnd` fires exactly once —
  for the whole's delete, not once per part. It does not leave you guessing
  which parts went: that hook's context carries `cascadedParts` (one
  `{ kind, id, whole, viaEdgeKind }` entry per part, naming the whole it was
  directly a part of and the edge kind that bound it, taken from the plan the
  cascade executed, leaf-first and then ordered deterministically by kind,
  then id, within one level of the closure, so the list is the same on every
  run and every backend), and a `store.transactionWithReceipt` receipt
  carries the same entries for every cascade in the transaction. `onOperationStart` never carries them — the
  cascade has not been planned when the operation begins.
- **A PostgreSQL `REPEATABLE READ` or `SERIALIZABLE` whole delete can fail
  with a serialization failure.** The parts closure is read under the
  per-graph write fence with no claim row behind it, so the session must see
  a part attached while it waited. A snapshot taken before that attach
  cannot, so the delete and the attach both advance the graph's row in
  `typegraph_fences` and such a session fails on it (SQLSTATE `40001`) before
  the closure is read, whatever isolation level the attaching writer ran at. A collection delete
  TypeGraph opened the transaction for is replayed and then sees the part;
  inside your own transaction it surfaces as `TransactionConflictError`, and
  the whole transaction is yours to re-run. A custom backend whose fence is an advisory
  lock with no fences relation cannot detect the stale snapshot and refuses
  the delete at those levels with `ConfigurationError`
  (`COMPOSITION_CASCADE_REQUIRES_FRESH_SNAPSHOT`).
- **A property update racing a delete cannot strand a unique key.** An
  ordinary node update takes no per-graph lock. On PostgreSQL the delete, direct
  or cascaded, locks each node it deletes before it reads the node's connected
  edges, so the update waits for the delete and then finds the node gone. The
  delete releases the unique keys of the props the row holds once it is
  tombstoned, so a key an update moved the node to is released with it.
- **A whole's delete can deadlock with an edge write on PostgreSQL.** The
  cascade locks the whole, then its parts one kind at a time, so an edge write
  that already holds one of those nodes and waits on another can deadlock with
  it. See
  [Deadlocks between deletes and edge writes](#deadlocks-between-deletes-and-edge-writes-postgresql).
- **`subgraph({ composition: true })` follows the edges the cascade
  follows, but is not a delete preview.**
  [`store.subgraph(root, { edges: [], composition: true })`](/ontology#choosing-a-containment-tier),
  `parts()` and `wholes()` admit each composition EDGE by its pair's
  population, exactly as the cascade does, not by the row's validity window:
  an ended `population: "one"` row still binds its part, because a `one`
  binding holds for the row's whole life, and an ended `population:
  "oneActive"` row, the history a `reparent` leaves behind, does not.
  `includeEnded` / `includeTombstones` do not widen that, and a pinned read
  (`asOf`, `asOfRecorded`) follows the edges that bound at its instant. NODES
  still follow the read's temporal filter at every hop, while the cascade
  deletes every live part however its window stands: a part node whose own
  validity window has ended (or not yet started) is not returned, and
  neither is anything reachable only through it, although the delete removes
  them. A read also takes no lock, so a write between the read and the
  delete can change the answer. To know what a delete will do, and to delete
  only if that still holds, use
  [`planDelete`](/ontology#previewing-a-delete).

The closure walk is bounded by its **visited set**, not a fixed depth: a kind
may declare a reflexive composition pair (a `Section` that is `partOf`
another `Section`, for example), so a kind-level depth bound cannot cap
instance depth. The same holds for the `subgraph({ composition: true })`
export above: its composition closure has no hop ceiling and never returns a
truncated unit — a part chain of any length comes back whole, and an engine
that cuts the closure statement short refuses with a `ConfigurationError`
(`COMPOSITION_UNIT_INDETERMINATE`) instead of returning the prefix it reached.
The write path refuses an INSTANCE-level cycle (the
composition union's acyclicity fence), so one only survives in rows written
before the pair was declared, by trusted import, or by direct SQL; deleting
any node in such a cycle throws `CompositionCycleError` (see
[Errors](/errors#compositioncycleerror)) rather than looping. Break the cycle
by hand (delete or reassign one of the composition edges that closes it)
before the affected nodes can be deleted.

## Composition Existence (`existence: "required"`)

- **`existence: "required"` is judged on the current state, not at every
  valid-time coordinate.** The guarantee that a required part has a whole is
  checked when a write happens. A required part whose node `validFrom`
  precedes its composition edge's `validFrom` shows no whole at an `asOf`
  instant between the two. "At most one whole" on a `oneActive` pair is
  different: it is enforced at every valid-time instant.
- **Type-level narrowing of `partOf`'s whole kind is conservative.** On
  `store.nodes.<Kind>`, `partOf.whole` is limited to references of the whole
  kinds the ontology declares for that part kind (including a polymorphic
  query row of one of them), but only when that can be proven from
  the ontology's declared tuple. A graph that also declares a `subClassOf`,
  `equivalentTo` or `sameAs` relation, or whose ontology was built in a
  variable annotated `readonly OntologyRelation[]`, accepts any node kind of
  the graph at compile time. `via` is not narrowed from the ontology at all:
  it takes any edge type or kind string. A composition pair added at runtime
  through `store.evolve()` is invisible to the type; reach it through
  `store.getNodeCollection(kind)`. The runtime check (`CompositionConfigurationError`,
  `COMPOSITION_WHOLE_NOT_DECLARED` / `COMPOSITION_VIA_NOT_DECLARED`) is
  authoritative in every case.
- **Trusted import refuses every declared composition pair, required or
  optional** (`composition_unsupported`), not just required ones: it writes rows
  without the store's validation, so it cannot honor either the one-whole claim
  or the existence guarantee. There is no separate
  `composition_existence_unsupported` reason — a graph with ANY `partOf`/
  `hasPart` pair cannot use trusted import at all.
- **Fused/read-free programs decline a required-existence kind or a stated
  `partOf`.** The three node-create fused resolvers
  (`resolveAtomicNodeBatchExecutor`, `resolveAtomicNodeReplacementBatchProgram`,
  `resolveAtomicNodeResolvedMutationSetExecutor`) and the fused edge-delete-batch
  resolver (`resolveAtomicEdgeDeleteBatchExecutor`, for a required-existence
  composition edge kind) all return `undefined` in that case, so a
  required-existence bulk create or delete always takes the portable path —
  slower, never silently incomplete.
- **No backfill tool.** Changing an existing pair's `existence` in place is a
  schema-tightening commit like any other: it is refused for a dirty graph (a
  live required part with no live whole) and ships no repair step.
  `store.verifyConstraintFences()` reports the same finding on an already-live
  graph but does not fix it.

## Write Fence Row

On PostgreSQL, a write that makes a decision only the per-graph write fence
protects also advances one row per graph in `typegraph_fences`, behind the
fence's advisory lock. Those writes are:

- a write into an `acyclic: true` edge kind or a composition (`partOf` /
  `hasPart`) relation, including the attach a part's create performs;
- a delete of a composition whole;
- a match-key convergence: `getOrCreateByEndpoints`,
  `bulkGetOrCreateByEndpoints` or a coalescing upsert on a match key no
  database key backs (a declared `matchIdentity` is backed by one).

The row is what lets those decisions hold between a `REPEATABLE READ` or
`SERIALIZABLE` session and a `READ COMMITTED` one (see
[Acyclicity](/core-concepts#acyclicity)). Every other holder of the fence
takes the lock alone: a history-capturing or revision-tracking write, a
cardinality, uniqueness or disjointness write, `store.clear()`. A graph that
declares no acyclic or composition relation and never converges on a match key
never writes the row and issues no statement for it.

Consequences of the row being a real write:

- **A role that performs those writes needs `INSERT` and `UPDATE` on
  `typegraph_fences`.** A role that only reads, or only performs the other
  writes, does not.
- **Reads write nothing.** A read that takes the fence to keep a
  multi-statement view from tearing, such as a provenance capability's
  `holding()`, or its `holding(tx)` in a transaction opened read-only, takes
  the advisory lock alone, so it runs under a `SELECT`-only role. In a
  read-write transaction `holding(tx)` also takes the schema-version fence,
  which a `SELECT`-only role cannot.
- **A long-lived snapshot slows those deciding writes.** The row is updated
  once per deciding transaction (once per deciding write in a transaction you
  adopted with `withTransaction`, or in a `store.transaction` whose
  `tx.sqlAvailability` is `"available"`: raw SQL can roll back to a savepoint
  and undo both the lock and the row advance, so each fenced write there takes
  the fence again), and PostgreSQL cannot remove the dead
  versions an open snapshot might still need. While any transaction holding
  an older snapshot stays open (a long analytics query, `pg_dump`, an
  idle-in-transaction session, or TypeGraph's own repeatable-read export, fork
  and storage-inventory reads for as long as they run), each row update has
  more dead versions to step over, and it runs while holding the graph's
  advisory lock, so the cost is serialized into the throughput of every write
  that waits on that lock. Measured with one client on PostgreSQL 18, issuing
  the fence statement alone in its own transaction: 0.11 ms for the lock-only
  form and 0.17 ms for the form that advances the row, with every update a
  heap-only update and the table at 64 kB. With one `REPEATABLE READ`
  transaction left open, the row-advancing form took 0.24 ms after 20,000
  deciding transactions, 0.37 ms after 40,000, 0.50 ms after 60,000 and
  0.63 ms after 80,000, still rising linearly, and the one-row table had grown
  to 6 MB; the lock-only form stayed at 0.11 ms throughout. The growth stops
  when the old snapshot closes and autovacuum (or a manual
  `VACUUM typegraph_fences`) removes the dead versions. Watch `n_dead_tup` for
  `typegraph_fences` in `pg_stat_user_tables` and the oldest `backend_xmin` in
  `pg_stat_activity`; run dumps and long reports against a replica, and set
  `idle_in_transaction_session_timeout`.
- **A mixed deployment is as strong as its weakest decider.** The row detects
  a stale snapshot only against writers that advance it. A custom backend
  whose fence is an advisory lock with no fences relation advances nothing, so
  it supports those decisions at `READ COMMITTED` only, and a
  snapshot-isolation session on a bundled backend writing the same graph is
  not protected from its writes.

SQLite takes no fence row: its single writer slot is the fence.

## Connection Management

Managed Store factories own their local SQLite or PGlite connection, and their
`store.close()` method releases it. The local backend factories
`createLocalSqliteBackend` and `createLocalPgliteBackend` likewise expose an
owned backend whose `close()` releases its resources.

Bring-your-own adapter factories leave connection ownership with you. For
`createSqliteBackend`, `createPostgresBackend`, and `createLibsqlBackend`, you
are responsible for:

1. **Creating and configuring** the database connection
2. **Implementing connection pooling** for production use
3. **Closing connections** when done

```typescript
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createSqliteBackend, generateSqliteMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

// You manage the connection
const sqlite = new Database("app.db");
sqlite.exec(generateSqliteMigrationSQL());
const db = drizzle(sqlite);

const backend = createSqliteBackend(db);
const store = createStore(graph, backend);

// You close the connection
sqlite.close();
```

For production deployments, use connection pooling:

```typescript
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20, // Maximum connections
});

const db = drizzle(pool);
const backend = createPostgresBackend(db);
```

In the bring-your-own example above, `store.close()` leaves the supplied driver
open. Close that driver or pool through its own API.

## Predicate Serialization

A unique constraint's `where` clause is limited to a null check on a declared
field (`isNull()` or `isNotNull()`). Schema serialization stores it as that
field and operator, and `deserializeWherePredicate` reconstructs it. A callback
that does not return such a predicate throws a `ConfigurationError` when the
schema is serialized.

```typescript
unique({
  name: "email_unique_when_active",
  fields: ["email"],
  where: (props) => props.status.isNotNull(),
});

// serializes as:
// { "where": "{\"field\":\"status\",\"op\":\"isNotNull\"}" }
```

Conditions that are not a single null check on a field cannot be expressed in
a unique constraint. Enforce them with application-level validation.

## Vector Search Backend Requirements

Vector and hybrid search work across all primary backends via a pluggable
`VectorStrategy`. Each backend advertises its capabilities through
`backend.capabilities.vector` (`{ supported, metrics, indexTypes, maxDimensions }`):

| Backend | Requirement | Metrics |
|---------|-------------|---------|
| PostgreSQL | pgvector extension (HNSW / IVFFlat) | cosine, l2, inner_product |
| SQLite | sqlite-vec extension (`vec0` KNN) | cosine, l2 |
| libSQL / Turso | built-in native engine (DiskANN); nothing to load | cosine, l2 |
| D1 | Not supported | — |

Note that `inner_product` is PostgreSQL-only — sqlite-vec and libSQL support
cosine and l2 only.

Using vector predicates on unsupported backends throws `UnsupportedPredicateError`:

```typescript
try {
  await store
    .query()
    .from("Document", "d")
    .whereNode("d", (d) => d.embedding.similarTo(queryVector, 10))
    .select((ctx) => ctx.d)
    .execute();
} catch (error) {
  if (error instanceof UnsupportedPredicateError) {
    // Vector search not available on this backend
  }
}
```

## Query Builder Type Inference

Complex query chains may occasionally require explicit type annotations when TypeScript cannot
infer the full type. This is rare but can occur with deeply nested selects or unions.

```typescript
// If type inference fails, add explicit type
const results = await store
  .query()
  .from("Person", "p")
  .select((ctx) => ({
    name: ctx.p.name as string,  // Explicit annotation
  }))
  .execute();
```

## Bulk Operation Limits

Bulk operations (`bulkCreate`, `bulkInsert`, `bulkUpsertById`, `bulkDelete`) have practical limits based on your database:

| Database | Recommended Batch Size |
|----------|----------------------|
| SQLite | 500-1000 items |
| PostgreSQL | 1000-5000 items |

For larger datasets, batch your operations:

```typescript
const BATCH_SIZE = 1000;

for (let i = 0; i < items.length; i += BATCH_SIZE) {
  const batch = items.slice(i, i + BATCH_SIZE);
  await store.nodes.Person.bulkCreate(batch);
}
```

### Native node bulk eligibility

Bundled PostgreSQL roots using a recognized session-capable driver, Neon HTTP,
Cloudflare D1, and libSQL roots can use one schema-fenced native atomic program
for schema-managed `nodes.bulkInsert()` and `nodes.bulkCreate()` calls when the
node has no Operational Identity, history, or revision work. The program can
compose fulltext/vector projections with the complete supported uniqueness and
disjointness claim set for every member. Session-capable
PostgreSQL executes that program on one pinned
transaction; Neon HTTP, D1, and libSQL submit one transport batch. Advertised
same-kind or hierarchy-wide uniqueness claims, disjointness claims, and mixed
families are acquired in canonical order; compatibility reads preserve rows
written under legacy claim axes. Claim-free members may participate alongside
claimed members. IDs may be generated, caller-supplied, or mixed, and
`bulkCreate()` returns rows in input order. This is an internal optimization,
not a general Store batch API. Identity-enabled nodes, history/revision
tracking, a member beyond the executor's declared claim-input budget, missing
schema-fence support, and other unsupported shapes fail closed to the existing
transaction or fallback behavior.

The transport inventory for the supported libSQL root records one client
`batch` submission and zero client `execute` calls for both generated-ID
claim-free batches, multiple-claim batches, cross-scope claims, and
claim-plus-projection batches. This is a measured submission count, not a
wall-clock RTT benchmark;
fallback paths are intentionally not assigned a latency claim.
On D1, claim work is chunked inside the same submission rather than imposing a
batch-wide ceiling. Each member has 87 claim-input binds after its row and
fence: a canonical claim costs six, each legacy hierarchy-wide uniqueness
probe costs nine, and each legacy disjointness probe costs six. Custom
executors should call the exported `atomicNodeClaimInputCost()` owner rather
than reproduce this formula. A member beyond that bound retains the portable
behavior.

Direct `edges.bulkInsert()` and `edges.bulkCreate()` calls on those same roots
use one schema-fenced native program when history and revision capture are
disabled. Declared durable match identities and `one`, `unique`, or
`oneActive` cardinality are maintained inside that exchange; any endpoint,
identity, or cardinality refusal rolls the whole call back. Transaction-scoped
stores, derived backends, custom backends without the corresponding exact-root
semantic registration, and dynamic get-or-create convergence retain the
interactive path.

Direct edge `bulkDelete()` calls use the same exact-root exchange and refuse a
foreign-kind ID atomically. Restricted node `bulkDelete()` also releases every
unique or disjoint claim owned by rows it tombstones in the same program, while
enforcing live connected edges in SQL. Identity, projection, history,
revision, cascade, and disconnect shapes retain their transaction path. `bulkUpsertById()`
remains a resolved mutation set because it must read and schema-validate a
database preimage before its writes are known. Bundled serverless roots can
submit an eligible distinct-ID, live-row resolved set as one native exchange
after that read. Bundled session-capable PostgreSQL can bind the same program
to the exact collection-opened, caller-supplied, or adopted transaction; this
is a bounded statement sequence on the pinned session, not one network
exchange. Update-only sets use a guarded update; sets containing both
fresh creates and updates include a terminal database assertion that rolls the
whole exchange back when any guarded postimage is absent. Repeated IDs,
resurrections, temporal changes, claims, edge sidecars (including durable edge
match identity), history/revision capture, ordinary derived backends, and
unregistered sessions use the interactive path. On D1's 100-parameter budget,
each native statement carries at most 17 node mutations or 6 edge mutations.
Larger eligible sets are chunked inside the same atomic transport submission;
each chunk has its own terminal postimage assertion, so one refusal rolls every
sibling chunk back rather than weakening the set contract. A D1 submission is
bounded to 512 node members or 187 edge members; larger sets fail closed to the
portable path instead of building an unbounded request. Other backends derive
their statement width from their declared bind budget and retain an absolute
512-member submission ceiling. The
operation returns an explicit `unsupported` verdict before issuing program SQL;
the Store never infers fallback safety from a missing result. Once a session
program starts, a savepoint preserves the surrounding transaction for typed
refusal diagnosis.

Node `bulkReplaceById()` avoids that structural preimage read by accepting only
complete replacement documents and distinct IDs. On an eligible bundled root,
the complete call—including claim ownership changes and fulltext/vector
sidecars—uses one atomic transport submission. Live rows retain their stored
validity windows; tombstones receive a freshly stamped window. Operational
Identity and history/revision capture use the portable path. Custom backends
must register and semantically certify the independent `replaceNodes` family;
transport registration or another node family is not evidence for replacement.

Eligible singleton `update()` and `delete()` calls reuse those same registered
families. Plain or projected node updates, unconstrained non-durable-identity edge updates,
all direct edge deletes, and plain restricted node deletes remain two-exchange
operations—one authoritative read/gate and one atomic mutation—because
TypeGraph must validate merged update properties and must preserve the rule
that a missing delete fires no operation hooks. This removes explicit
transaction transport from the eligible shape; it does not turn claims, edge
sidecars, temporal, captured, derived-backend, or caller-transaction writes into
autocommit operations.

That singleton update path uses optimistic convergence: the mutation asserts
the row preimage it read and retries a moved preimage up to four times. Under
sustained same-row contention it can throw `DatabaseOperationError` where an
interactive transaction would have waited to serialize the writers. This
applies to eligible `update()` calls and the live-row leg of `upsertById()` on
registered exact-root atomic transports. Caller transactions and other
ineligible shapes continue to use the serialized transaction path. Applications
using an atomic root should retry the operation when sustained contention can
move the row throughout all four attempts.

### One `bulkUpsertById` batch cannot hand a constrained value between rows

`bulkUpsertById` applies items in order for the purpose of deciding each row's
final props, but it groups the writes: every create in the batch runs before
every update. A batch where one item **releases** a constrained value and a later
item **claims** it therefore fails, where the same operations applied one at a
time succeed.

- Nodes: releasing and re-claiming a `unique` constraint value in one batch
  throws `UniquenessError` — the claiming create is checked while the releasing
  row still reserves the value.
- Edges: ending the lone `oneActive` edge from a source while creating its
  replacement throws `CardinalityError`, for the same reason.

Bulk semantics are set-like, not scripted — a batch states the rows you want,
not an order to reach them in — so this is a stated limitation rather than a
pending fix. It always surfaces as a typed error, never as a dropped write.
Split the handoff across two batches (release, then claim), or apply the
conflicting items one at a time — as sequential `upsertById` calls for nodes,
and as `update` then `create` for edges, which have no single-item upsert. See
[Data Sync](/data-sync#one-batch-cannot-hand-a-unique-value-from-one-row-to-another)
for the worked example.

### A bulk refusal caught inside `store.transaction` can keep earlier rows

A bulk method called on the store runs in its own transaction, so a refused
batch rolls back entirely. The same method called on `tx` runs on the
caller's transaction and has no savepoint of its own, so it reaches every
verdict its items can raise by reading before its first write instead:
`bulkUpsertById` and `bulkReplaceById` judge the update half (merged
properties, the validity window, unique keys, a restore's disjointness,
composition and identity verdicts, an edge resurrection's or reopen's
cardinality and composition claims) together with the creates they write
first, and `bulkGetOrCreateByConstraint` and `bulkGetOrCreateByEndpoints`
judge their matched items together with the rows they create. A row's own
identity fold is read before its write on every node path that inserts a
caller-chosen id or brings a tombstone back: `create`, `bulkCreate` and
`bulkInsert`, `upsertById` and `getOrCreateByConstraint` on a tombstone,
their bulk forms, and a fact `unRetract` reopens. Each item is judged
against the state the batch's earlier items leave, so a later item may take
a key or an allowance an earlier one gives up and is refused one an earlier
one takes. A refusal the callback catches therefore
leaves none of the batch written.

What can still follow a write of the same batch:

- **A concurrent writer the fence does not exclude.** A node kind whose
  unique keys are enforced by the key itself takes no per-graph write fence,
  so another transaction can claim a key, or remove a row, between the
  batch's reads and its writes. That surfaces as the same typed error
  (`UniquenessError`, `NodeNotFoundError`, `CardinalityError`) from the
  write. Inside `store.transaction(...)` the get-or-create methods do not
  re-run a batch that has already written on your transaction, so the
  refusal reaches you rather than being applied twice; called on the store,
  where the refusal rolled the batch back, they re-run it once and converge
  on the winner's row.
  When such a writer moves a row's stored window, the batch converges as a
  single update does and prepares its remaining items again, after its
  earlier items wrote, so a refusal reached there follows those writes.
- **An identity fold that depends on another restored row of the same
  batch.** A restored row's fold is judged against the identity state as
  stored, so a contradiction that only appears once another row of the batch
  has been restored is raised when the batch reaches that row: before the
  row itself is written, after the rows ahead of it.

Let the refusal propagate so the transaction rolls back, or rethrow after
handling it. See
[Catching a bulk refusal inside a transaction](/performance/overview#catching-a-bulk-refusal-inside-a-transaction).

## Overlapping Calls Inside One Transaction

Node and edge `bulkHardDelete`, `importGraph` writing into a transaction other calls also use, and
`applyMergePlanInTransaction` run their writes behind a TypeGraph savepoint. A savepoint's rollback undoes
every statement issued on its transaction since the savepoint was taken, not only the statements of the
call that took it. Inside `store.transaction()`, a call started without awaiting one of these calls (for
example under `Promise.all`) can have its completed, successfully reported writes undone when the
savepoint-guarded call fails, the callback catches the failure, and the transaction commits. The same
rollback can drop that call's recorded-history row and its count in the transaction receipt while its
write commits.

Await those calls before starting other work on the same transaction. TypeGraph does not detect or refuse
the overlap. See
[Overlapping calls in one transaction](/schemas-stores#overlapping-calls-in-one-transaction) and
issue #909 in the TypeGraph repository.

## Graph Analytics Limits

TypeGraph ships focused algorithms on `store.algorithms.*` — shortest path
(weighted and unweighted), reachability, k-hop neighborhoods, degree, exact
weakly connected components, deterministic label propagation, and
global/personalized PageRank. See
[Graph Algorithms](/graph-algorithms) for the full API.

The following heavier analytics are **not** provided:

- Modularity-optimizing community detection such as Leiden or Louvain
- Centrality measures beyond degree (betweenness, closeness, eigenvector)
- Strongly connected components
- Topological sort
- Graph partitioning

For these use cases, export your data via `.query().traverse()` or
`store.subgraph()` and use a specialized library such as
[graphology](https://graphology.github.io/) in memory, or move to a
dedicated graph database.

## Uniqueness Claims Keyed in Another Form

A unique value's claim is keyed from the value the row stores and released by
its owner (see [Uniqueness Constraints](/core-concepts#how-a-unique-value-is-claimed-and-released)).
Some claims can still hold the same value under a different key, so neither
collides with the other:

- **Claims written before keys came from validated props.** An import under
  `onUnknownProperty: "allow"` or a provenance revival on an earlier release
  could key a date claim from its unquoted ISO text, where a create keys the
  JSON-quoted text of the `Date`. A create of the same date is admitted beside
  such a claim, an update that leaves the key where it was leaves the claim as
  it is, and `getOrCreateByConstraint()` does not resurrect a soft-deleted
  holder whose released claim has the other form. Re-key these claims as
  described in [Re-keying claims after an upgrade](#re-keying-claims-after-an-upgrade).
- **Object claims written in another key order before this release.** A
  `.default()` or `.catch()` object whose literal states its keys in another
  order than its schema was claimed in the literal's order and is now claimed
  in the schema's. A create of the same value is admitted beside such a
  claim until the holder's next write that moves the value or releases its
  claims (an update to another value, a soft delete, a retraction). Where the
  object can hold another value, move the holder's value off and back with two
  updates to re-key it at once. Where the object holds only fixed literals, so
  the default is the only value the field can take, no update moves the key:
  restating the field leaves the old claim alone. Re-key it by soft-deleting
  the holder and reviving it with `upsertById` under the same id in one
  transaction; the revival claims the value as a create does, and refuses with
  `UniquenessError`, rolling the delete back, while a duplicate admitted since
  the upgrade holds it. The revival resets the row's validity window like any
  resurrection. A holder with live edges cannot be repaired this way with its
  edges as they are (`onDelete: "restrict"` refuses the delete, `"cascade"`
  deletes the edges and `"disconnect"` soft-deletes them, and the revival
  does not restore them); for a holder whose edges must stay, the one stale
  claim stays until the row is deleted.
  `store.repairUniquenessClaims()` does not re-key these claims: it lists
  every object-valued unique key as unaudited (see below).
- **Dates under a union whose branches disagree.** A date under
  `z.union([z.date(), z.string()])` is read from a stored row as its ISO text,
  while a create keys the `Date`. Such a value imported under
  `onUnknownProperty: "allow"`, or revived by a provenance reopen, holds a
  text-keyed claim a create of the same date does not collide with. Releases
  are unaffected.
- **Values imported verbatim.** An import under `onUnknownProperty: "allow"`
  keys a node's claims and an edge's match identity from the document's text,
  a node's in the canonical rendering a create keys. A value whose schema parse otherwise differs from that text, such as
  an identity field the schema lower-cases, does not collide with a create of
  the same value.
- **Values whose validated key order follows their input.** A `z.record()`
  value, or the extra keys of a `z.looseObject()`, keys in the order its keys
  were stated, so two writers stating them in different orders hold two
  claims. On PostgreSQL an export and import is such a pair, because `jsonb`
  returns an object's keys in its own order. Declare unique constraints over
  `z.object()` values, whose validated keys follow the schema, or over
  scalars.

### Re-keying claims after an upgrade

The upgrade procedure is offline: no writer runs from its first step to its
last.

1. Stop every writer of the graph.
2. Through a Store from `createStoreWithSchema()`, run
   `store.auditConstraintFences()`.
3. Confirm first that its `declaration.status` is `active` (or
   `unpersisted`, on a graph with no persisted schema). On `mismatch` the
   audit judged nothing: `violations`, `unaudited` and every list of the
   dry run below are empty and would read as clean. Use a Store from
   `createStoreWithSchema()`, or call `refreshSchema()`, and start again.
   Then examine `violations`, and `unaudited`: every constraint listed
   there was not judged at all, so an empty `violations` says nothing
   about it.
4. Run a dry repair, `store.repairUniquenessClaims()`, and examine its
   `duplicates`, `blocked` (each with its `reason`), `unowned`,
   `attestationRequired` and `releasedClaimsTakenOver`. Each entry of the
   last is a soft-deleted node's released claim the apply replaces with a
   live holder's claim, after which `getOrCreateByConstraint()` no longer
   resurrects that node.
5. Resolve or accept each entry: hard-delete one holder of each duplicate,
   decide each blocked and unowned claim, accept or prevent each released
   claim taken over, check each unaudited constraint by hand (the manual
   re-keying is described
   [above](#uniqueness-claims-keyed-in-another-form)),
   and for each constraint in `attestationRequired` either establish that
   this Store's declaration wrote its data and pass it in
   `attestDeclarationWrote`, or leave it blocked.
6. Apply: `store.repairUniquenessClaims({ dryRun: false, … })`.
7. Run `store.auditConstraintFences()` again and confirm that what remains
   is what step 5 accepted.
8. Only then start the writers.

`verifyConstraintFences()` returns only `violations`. An empty list there
does not cover a constraint the audit left unaudited, nor a mismatched
declaration that judged nothing, so do not read it as "clean" during an
upgrade; read `auditConstraintFences()` instead.

These shapes are always unaudited, so no step above judges them (the full
list is [below](#what-the-audit-does-not-judge)):

- a kind whose object schema carries any check (`.refine()`,
  `.superRefine()`, `.check()`, `.overwrite()`);
- a field with a `.default()` at any depth;
- a field carrying, at any depth or on any wrapper, a check not proven to
  return the value it was handed: `.refine()`, `.superRefine()`,
  `.check(fn)`, and every overwrite (`.trim()`, `.toLowerCase()`,
  `.normalize()`, `.overwrite()`), the URL format included;
- an object-valued key.

`store.verifyConstraintFences()` derives each holder's key again from the row
it stores and compares it with the claims the holder holds. It reports three
things for every unique constraint whose keys it can judge (see below):

- `nodeUniquenessClaimStale`: a live claim that fences no value its holder
  stores: a soft-deleted holder's live claim, a claim whose `where` no
  longer holds, or a claim whose key no rendering of its live holder's value
  explains (`target` is the stored row, `expectedKey` the derived key, or
  `undefined` when the owner is soft-deleted, its row is gone, or its
  `where` no longer holds). A claim holding the holder's value in the form
  an earlier release derived from the stored row (a date's unquoted ISO text)
  is not stale: it fences that value.
- `nodeUniquenessClaimMissing`: a live holder with no live claim of the key it
  derives, or, with `released: true`, a soft-deleted holder whose released
  claim holds its value only in that older form, so
  `getOrCreateByConstraint()` cannot find it, and no other claim answers that
  lookup for the value.
- `nodeUniqueness`: two or more live nodes that store the same value under
  one constraint, whatever claims they hold. Two holders count when a create
  of one would have been refused by the other, which includes one constraint
  name declared at two scopes over one hierarchy. That pair does not need a
  lost claim to arise: where a subclass declares the name at
  `kindWithSubClasses` scope and its base class at `kind` scope, and the
  hierarchy's claim axis is another kind (a third subclass whose name sorts
  first), the base class's create probes only its own kind, so creating the
  subclass holder first admits a base holder of the same value, while the
  reverse order is refused.

`store.repairUniquenessClaims()` repairs the first two where it can prove
which holder and which stored value each claim represents. It is a dry run by
default and returns the plan; `{ dryRun: false }` applies it, performing
exactly the writes the dry run reports for the same state:

```typescript
const plan = await store.repairUniquenessClaims();
if (plan.declaration.status === "mismatch") {
  // This Store is not bound to the persisted schema: use a Store from
  // createStoreWithSchema(), or call refreshSchema() first.
}
for (const duplicate of plan.duplicates) {
  // Two live nodes store one value. Decide which keeps it, for example by
  // hard-deleting the other, then run the repair again.
  console.warn(duplicate.target.constraintName, duplicate.owners);
}
for (const needed of plan.attestationRequired) {
  // Nothing persisted ties this constraint's data to this Store's
  // declaration (needed.reason). Its findings are blocked as
  // "declarationUnattested" unless you state the declaration wrote it.
  console.warn(needed.kind, needed.constraintName, needed.reason);
}
const applied = await store.repairUniquenessClaims({
  dryRun: false,
  // Only constraints whose data you know this Store's declaration wrote.
  attestDeclarationWrote: [{ kind: "Event", constraintName: "Event_at" }],
});
// applied.attestedByOperator: constraints written on your statement alone
// applied.repaired: the claims written
// applied.blocked: findings left unchanged, each with its reason
// applied.unowned: live claims whose holder row is gone, left in place
// applied.unaudited: constraints whose keys the audit does not judge
// applied.releasedClaimsTakenOver: released claims a repaired claim replaced
```

`store.auditConstraintFences()` runs the same audit as
`verifyConstraintFences()` and returns `{ violations, declaration,
unaudited }`, so an empty report can be told apart from an audit that judged
nothing: `declaration.status: "mismatch"` means no claim-key family was
judged, and `unaudited` names every constraint whose claim keys were not.

The repair writes only claim rows, one row at a time, and never releases a
live holder's claim:

- A live holder takes the claim of its derived key, so a create of its value
  is refused again. An older-form claim it holds stays; its next key change
  or delete gives it back with the rest.
- A soft-deleted holder's live claim of its own value is released, and the
  released row keeps the holder findable for resurrection.
- A soft-deleted holder whose released claim holds its value in the older
  form takes a released claim of its derived key, so
  `getOrCreateByConstraint()` resurrects it with its original id. A released
  claim of another value is no evidence: a holder that once held `old` and
  now stores `x` is not given `x`.
- A live holder's claim can replace another node's released claim at its
  key: a live holder of the value takes precedence over a soft-deleted one.
  Each such replacement is listed in `releasedClaimsTakenOver`, naming the
  node that `getOrCreateByConstraint()` resurrected by that claim and no
  longer does.

Node ids, edges, history, revisions and validity windows are untouched, so a
holder with live edges keeps them. Every finding the repair does not write is
listed in `blocked` with a `reason`:

- `duplicate`: two live nodes store the value under the constraint at that
  axis. Choosing which node keeps the value is yours; resolve it (for example
  by hard-deleting one holder) and run the repair again.
- `occupied`: the owed key is held by a live claim the repair cannot prove
  fences nothing, such as a claim whose holder row is gone.
- `unproven`: the repair cannot tie the claim to its holder's stored value
  (a live claim of a value the holder no longer stores), or cannot tell which
  of several soft-deleted holders a get-or-create would have resurrected. A
  live holder that holds such an unexplained live claim, and no live claim
  representing its stored value, is not given its derived key either: the claim is evidence that another
  declaration of the constraint keyed the value (another collation, another
  reading of the field, a default the row does not store), so the derived
  key is not proven to be the one that fences it. A holder that also holds a
  claim representing its stored value (its older-form key, for one) is given
  its derived key, and the unexplained claim beside it is reported as a
  leftover. A soft-deleted holder is not given a
  released claim where another node's released claim already holds its key,
  because which of the two created the value first is not in the rows. A
  live holder's claim of an old value is cleared by moving the holder's value
  onto it and back with two updates, which give claims back by owner.
- `unstorable`: the owed key is not well-formed text (it holds a lone UTF-16
  surrogate). The claim column stores such a key with U+FFFD in its place,
  so a written claim would never match the key derived again, and every run
  would report it repaired.
- `declarationUnattested`: the finding is otherwise repairable, but nothing
  persisted establishes that this Store's declaration of the constraint is
  the one that wrote its data, and the call did not state that it is (see
  [below](#a-field-the-persisted-schema-does-not-describe)). That is so for
  every constraint of a kind whose persisted schema does not describe its
  fields, which any one field JSON Schema cannot express causes, whatever
  type the constraint's own fields have. The constraint is listed in
  `attestationRequired` with its reason.

Some claims are reported and not repaired:

- **Claims whose holder row is gone** are listed in `unowned` and left live: no
  lock excludes a create that reuses the id while the repair runs, and a
  release would drop that create's claim.
<a id="what-the-audit-does-not-judge"></a>

- **Constraints the audit cannot judge** are listed in `unaudited`, and
  `verifyConstraintFences()` reports nothing for them. The audit judges a
  field only when every value it holds is proven to key a created value and
  its stored row identically on every backend: a string, a finite number, a
  boolean, a date, `null`, or an array of such values, through
  `.optional()`, `.nullable()`, `.readonly()`, `.nonoptional()`,
  `.prefault()`, and unions of these except a date beside a string. It
  judges a constraint only when every field it reads passes, the field its
  `where` clause tests included (that field decides whether a claim is owed
  at all), when no schema node it walks carries a check that is not proven
  to return the value it was handed, and when the kind's object schema
  carries no such check. The checks proven not to rewrite, each because Zod's
  check function only reads the value and records an issue, are the bounds
  (`.min()`, `.max()`, `.gt()`, `.lt()`, `.positive()`, `.multipleOf()`),
  the number and bigint formats (`.int()`, `z.int32()`), length and size
  (`.length()`, `.min()` / `.max()` on a string or array), MIME type,
  `z.describe()` / `z.meta()`, and every built-in string format except
  `z.url()` (`.email()`, `.uuid()`, `.regex()`, `.startsWith()`,
  `.lowercase()`, …, which test the string they are handed, a primitive no
  check can change). Unaudited are:
  - a `.default()` at any depth, whether it states a value or calls a
    factory. Zod holds both behind one getter that calls the factory, so
    the two cannot be told apart without running user code, and one call of
    a factory says nothing about another: a nullable number's factory can
    return `Infinity` at a create (keyed as such, stored by JSON as `null`)
    and `0` when the audit runs. The audit's judgement reads no default.
    The hash cannot be computed without evaluating defaults, because the
    serialized schema records each default's value. A Store from
    `createStoreWithSchema()` checks its declaration against the persisted
    schema by that hash; construction hashes the graph under another cache
    slot, so the first audit or repair of a graph object in a process runs
    each default factory once more for every kind declaring it, and later
    audits of the same graph object run none. A raw `createStore()` over a
    graph with no persisted schema hashes nothing. A `.prefault()` parses its
    value through the inner schema and is judged;
  - every constraint of a kind whose object schema carries an `.overwrite()`,
    a `.refine()`, a `.superRefine()` or a `.check()`: each can rewrite the
    parsed values (an overwrite returns new ones, a refinement is handed the
    parsed object and can mutate it, and a super-refinement or check can
    replace its context's `value`), so a nullable number can become
    `Infinity`, which a create reads as set and JSON stores as `null`. No
    refinement is treated as harmless, a no-op one included. `.describe()`,
    `.meta()`, `.strict()`, `.loose()` and `.catchall()` add no check
    and stay judged, and a `.transform()` or `z.preprocess()` on the object
    is refused by `defineNode`;
  - a field whose schema, or any wrapper, union branch or array element of
    it, carries a check not proven above: a `.refine()`, `.superRefine()` or
    `.check(fn)` (each is handed the value and can mutate it or replace it
    through its context's `value`: a nullable number's `.check()` turning
    `0` into `Infinity` makes a create read a `where` gate as set while JSON
    stores `null`), every overwrite (`.trim()`, `.toLowerCase()`,
    `.normalize()`, `.overwrite()`, whatever type it returns), a `z.url()`
    (its check replaces the text with its trimmed or normalized form), a
    `z.stringFormat()` of a format name Zod does not build, and a
    `z.property()` check;
  - every object (its key follows the declared order of its fields, which
    the persisted schema hash does not record, so two Stores sharing one
    schema can key one object two ways);
  - `z.union([z.date(), z.string()])`, a `z.lazy()`, a pipe, a `.catch()`,
    a `z.record()`, tuple, intersection, map or set, and a `.transform()`.

  These include the gaps listed above, which this procedure does not cover.
- **Every constraint is unaudited on a backend that declares no
  `tableNames`**, because the claim relation is read by the name the backend
  declares and such a backend may store claims in another layout.
<a id="a-field-the-persisted-schema-does-not-describe"></a>

- **A constraint the persisted schema does not tie to one declaration is
  repaired only on the operator's statement.** The statement is required
  per kind, not per field: it is triggered when the kind's persisted schema
  does not describe its fields, which any one undescribable field on the
  kind causes. A kind with any field JSON Schema cannot express (a
  `z.date()`, a `z.bigint()`, a `z.custom()`, a `.transform()`) persists as
  one placeholder, so its schema hash records none of its fields' types
  (`reason: "persistedSchemaUndescribed"`), and every constraint of the
  kind the audit judges needs the statement, including one over a
  `z.string()` field beside an optional `z.date()`. A graph with no
  persisted schema records no field at all (`reason: "noPersistedSchema"`).
  Two Stores can then share one active schema over one graph while one
  declares a unique field `z.string()` and the other `z.date()`. Where a
  live claim contradicts this Store's declaration (a date's quoted key under
  a string declaration) the holder is blocked as `unproven`, as above. The
  reverse cannot be seen: a string declaration's claim of ISO text is
  byte-identical to the unquoted claim an earlier release took for a date,
  and the stored rows are identical too. So every finding of such a
  constraint is blocked as `declarationUnattested`, and the constraint is
  listed in `attestationRequired`, unless the call names it in
  `attestDeclarationWrote`: the operator's statement that this Store's
  declaration wrote the constraint's data. With the statement the repair
  writes as for any other constraint and lists it in `attestedByOperator`,
  because those claims rest on the statement, not on proof. A false
  statement is the operator's: an applying run through the `z.date()`
  Store over data the `z.string()` Store wrote gives each live string holder
  of ISO text a second live claim, the text wrapped in literal quote
  characters, and each soft-deleted one a released claim of the same form,
  and the string Store's create of that quoted text (for example
  `"2024-03-04T05:06:07.000Z"` with its quote characters) is then refused
  with `UniquenessError`, although it is admitted without the repair. A
  statement naming a constraint the graph does not declare is refused with
  `ConfigurationError` (`UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNKNOWN`), and
  one naming a constraint that needs none (the persisted schema describes
  its kind, the audit does not judge it, or the Store is not bound to the
  persisted schema) with `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_UNNEEDED`,
  and a value that is not an array of `{ kind, constraintName }` string
  pairs with `UNIQUENESS_CLAIM_REPAIR_ATTESTATION_MALFORMED`, each before
  anything is read or written.
<a id="a-check-the-persisted-schema-does-not-record"></a>

- **A check the persisted schema does not record is a known gap that this
  repair does not guarantee against.** It needs two declarations of one
  kind. Where the kind's persisted schema does describe its fields, the
  hash records each field's type and not its checks, so a declaration
  without a rewriting check and one with it share one schema hash
  (`z.string()` and `z.string().overwrite(…)`, or `z.number().nullable()`
  and the same number with a `.check()` that rewrites its value). A Store
  of the declaration without the check is bound `active`, its audit judges
  the constraint, and its repair asks for no statement, although the data
  was written under the check. Verified on the number case: where the
  writer's `.check()` turns a `where` gate of `0` into `Infinity`, its
  create owes no claim and JSON stores `null`; the Store without the check
  reads the gate as `null`, repairs the claim the writer did not owe, and
  the writer's next create of that value is refused with `UniquenessError`.
  Run the repair only from the declaration that wrote the data: there the
  rewriting check leaves the constraint unaudited, and nothing is written.
- **Nothing is judged through a Store not bound to the persisted schema.**
  The repair plans from the persisted active schema's declarations. A raw
  `createStore()` over a graph with a persisted schema, a Store a later
  schema version left behind, or one whose declarations hash differently
  reports `declaration: { status: "mismatch" }`, and an applying run through
  it is refused with `ConfigurationError`
  (`UNIQUENESS_CLAIM_REPAIR_DECLARATION_MISMATCH`) before it writes. A
  Store whose `.default()` factory returns a different value between calls
  reads as `mismatch` too, even straight from `createStoreWithSchema()`: the
  schema hash records each default's value, so the audit's hash of the same
  graph differs from the one persisted. A graph
  with no persisted schema reports `unpersisted` and is judged by the
  Store's own declarations, which it repairs only on the operator's
  statement (above).

Follow the procedure [at the top of this section](#re-keying-claims-after-an-upgrade)
to establish uniqueness before writes resume: the repair is meant to run with
every writer stopped.

The repair assumes no concurrent writers, and its result says so
(`assumedNoConcurrentWriters: true`). Where writers do run, an applying run
is one transaction: it takes the graph's write fence
and the schema fence of the version it planned from, row-locks every node its
writes depend on, and audits again before writing. A state a concurrent write
changed in between refuses the run with `ConfigurationError`
(`UNIQUENESS_CLAIM_REPAIR_CONCURRENT_WRITE`). Each claim it takes is fenced by
the claim relation's key, as a create's is, so a concurrent create of the
value is refused by the repaired claim or, when it took the key first, refuses
the run with `UniquenessError`. Either refusal writes nothing. Three windows
remain while writers run:

- A concurrent transaction that creates and soft-deletes a node of the value
  can have its released claim taken over by the repair, so a later
  `getOrCreateByConstraint()` resurrects the repaired holder rather than that
  node. This needs a writer whose transaction runs alongside the repair's
  instead of waiting for it, and commits after the repair's audits read the
  key as free. It cannot happen on SQLite or PGlite, where the
  repair's transaction excludes every other writer, nor where every writer
  of the graph captures history or tracks revisions, since each such write
  takes the graph's write fence the repair holds. It is open on a
  PostgreSQL server where any writer of the graph does neither: a node
  whose unique constraints are all fenced by the claim relation's key takes
  no graph-wide lock.
- Where one constraint name is declared at two scopes, a create of the
  wider-scoped kind that read the value as free before the repair committed
  writes its claim at its own axis while the repair writes the narrower
  holder's at another, so the claim relation's key does not make them
  collide, and both commit. This is open on a PostgreSQL server under the
  same condition as the takeover above.
- On a graph with no persisted schema, a first schema committed in the
  instant between the repair's last schema read and its commit is not seen.
  This is open on a PostgreSQL server, whose schema commit serializes on its
  own lock.

Stop the writers to close all three. A backend with
no transactions refuses an applying run with `ConfigurationError`
(`CONSTRAINT_WRITE_FENCE_UNSUPPORTED`); its dry run and the audit still work.

The audit and the repair read every node row of each judged kind, live and
soft-deleted, in pages, and hold every claim key and derived key in memory.
They read the claim relation through `execute` against the backend's
`tableNames`, as the acyclicity audit reads edges.

The schema-tightening preflight does not use this audit: it reads claim
contention only, so a merge of two uniqueness scopes commits when two holders
of one value hold claims keyed in two forms. Run the repair, and resolve the
duplicates it reports, before such a schema change.

## Provenance Writes Are Not Checked Against Premise State

Ordinary node and edge writes know nothing about the roles a
[provenance](/provenance) capability maps onto your graph, so they do not check
a derived fact against its premises. A write can derive a fact from a source
that is already retracted, or from a live fact that is unsupported, and it
commits as a live row. `holding()` excludes it and a later `retract` that names
its source closes it, but plain reads return it until then.

For a commit-time guarantee, call `provenance.assertHolds(tx, facts)` inside the
write transaction, after the writes. It refuses the commit with
`FactNotHoldingError` when a named fact is not believed. See
[Guarding a derivation at commit time](/provenance#guarding-a-derivation-at-commit-time).

- `assertHolds` needs a read-write transaction and refuses a read-only one
  with `UnsupportedBackendCapabilityError`. In a read-only transaction use
  `provenance.holding(tx)`, which is a read.
- The guarantee covers only transactions that call `assertHolds`.
- It checks the current state. A run that read its premises earlier is not
  protected from a premise that was retracted and then restored, or edited in
  place.

## Single Database Deployment

TypeGraph is designed for single-database deployments. It does not support:

- Distributed storage across multiple databases
- Sharding
- Cross-database queries
- Replication coordination

For distributed graph workloads, consider a dedicated graph database.

## Concurrent Endpoint Deletes Above READ COMMITTED (PostgreSQL)

An edge write and a concurrent delete of one of its endpoints are paired with
row locks on PostgreSQL, so at the default READ COMMITTED isolation a live edge
can never be left naming a deleted node: whichever write runs second waits for
the first and then either refuses (`EndpointNotFoundError`,
`RestrictedDeleteError`) or removes the edge by the node's `onDelete` behavior.
See
[Edge endpoints and concurrent node deletes](/backend-setup#edge-endpoints-and-concurrent-node-deletes)
for the full matrix.

One ordering is not closed. A node delete that runs inside
`store.transaction(fn, { isolationLevel: "repeatable_read" })` or
`"serializable"`, whose transaction snapshot was taken before a concurrent edge
write to that node committed, waits for that edge write and then commits without
seeing the edge. The edge stays live on the deleted node. PostgreSQL raises no
serialization failure because the edge write locked the node row without
updating it.

**The safe choices:**

- Delete nodes at READ COMMITTED (the default), or
- Run both the delete and the edge writers at SERIALIZABLE
  (`isolationLevel: "serializable"`). PostgreSQL then aborts the delete with a
  serialization failure, surfaced as `TransactionConflictError` and retryable
  with `store.transaction(fn, { isolationLevel: "serializable", retry: { attempts } })`.

The locks cover a read and the write that depends on it only inside one
transaction or one certified atomic program. On a backend without interactive
transactions (`drizzle-orm/neon-http`), a raw `createStore()` runs a delete
that cannot use the atomic program — a `cascade` / `disconnect` delete, for
instance — as independent statements, so its lock is released before its edge
read; a schema-managed store refuses that delete instead (see
[The guard every fused write shares](#the-guard-every-fused-write-shares)).
SQLite needs no locks: writers take the single writer slot before their first
read.

## Deadlocks Between Deletes and Edge Writes (PostgreSQL)

The row locks that pair node deletes with edge writes (see
[Edge endpoints and concurrent node deletes](/backend-setup#edge-endpoints-and-concurrent-node-deletes))
make the two wait for each other, and two writers that wait for each other can
deadlock. Both sides take their locks in `(kind, id)` code-point order, so a
single-edge write and a `bulkDelete` of one kind that covers both of its
endpoints queue behind each other rather than deadlock. These shapes can still
deadlock:

- **A delete that is several statements.** A transaction deletes both
  endpoints of an edge being created concurrently, one endpoint at a time, in
  the other order.
- **A composition whole's delete.** The cascade locks the whole first, then its
  parts one kind at a time, while an edge write between the whole and one of
  its parts, or between two of its parts, locks the same nodes in `(kind, id)`
  order. The parts it locks are every part its closure walk reaches, including
  ones already deleted, since it reads each part's liveness through that lock.
- **An edge write that locks many endpoints.** A transaction that creates
  several edges, or one closed batch edge program, locks endpoints row by row
  in its own order.
- **`store.clear()`.** It deletes the graph's nodes while an edge write holds
  one endpoint and waits on the other.

PostgreSQL detects the cycle and aborts one of the two transactions; the other
commits, and no edge is left on a deleted node either way. The aborted one is
safe to re-run:

- Inside `store.transaction()` the abort surfaces as `TransactionConflictError`
  (`TRANSACTION_CONFLICT`, with the driver's `40P01` error as `cause`). Pass
  `store.transaction(fn, { retry: { attempts } })` to have TypeGraph re-run the
  callback, or re-run it yourself.
- A direct store call such as `store.nodes.Folder.bulkDelete(ids)` surfaces the
  driver's deadlock error (SQLSTATE `40P01`) unchanged, as it does any other
  conflict. Wrap the call in `store.transaction(..., { retry })` to get the
  typed error and the retry.

To make a deadlock less likely, keep transactions that delete nodes and
transactions that write many edges short, and delete a set of nodes with one
`bulkDelete` per kind rather than one statement per node. SQLite cannot
deadlock this way: its writers take the single writer slot before their first
read.

## Temporal Query Limitations

Temporal queries (`asOf`, `includeEnded`) work correctly but have some constraints:

- `asOf` and `includeEnded` filter the one stored row of each node and edge by its validity window.
  An update rewrites that row in place, so neither returns an earlier version or earlier property
  values; earlier versions are readable only through recorded time (`history: true`, below)
- Point-in-time queries cannot be combined with streaming (`.stream()`)
- `validFrom` defaults to the record's own creation timestamp when omitted, so `asOf` queries
  work out of the box; an end boundary still requires an explicit `validTo` — an open `validTo`
  means "still valid". A record written with a `validTo` at or before its own creation instant
  is "born already ended" and stores no lower bound instead, so it reads back at every `asOf`
  before that end
- Rows an **older library version** stored with a backwards window
  (`valid_from > valid_to`) are readable at no coordinate, and upgrading does not rewrite
  them. Making them observable is an explicit operator action: run
  `repairInvertedValidityWindows({ relations: "live-and-recorded", mode: "apply" })` while
  writers are stopped, then re-baseline any outstanding merge branches. See
  [Repairing inverted validity windows](/schema-management#repairing-inverted-validity-windows)
- Clock skew between application servers can affect temporal accuracy

### Recorded / system time (`history: true`)

Recorded-time capture (`createStore(graph, backend, { history: true })`) and
`store.asOfRecorded(T)` add a second temporal axis with these constraints. Use
`createAdapterStore(..., { history: true })` instead when the application must
adopt a caller-owned transaction:

- **Opt-in, no backfill.** Capture only sees changes committed after it is
  enabled; an entity that already exists is first recorded the next time it is
  written. Enable it on a fresh graph for complete history.
- **TypeGraph-write capture.** Built-in capture records TypeGraph collection
  writes only. Out-of-band database writes and row-returning raw SQL paths are
  not captured into the recorded relations.
- **Reconstructing reads only.** A recorded view exposes point reads
  (`getById` / `getByIds`), bounded deterministic `scan()` pages, `query()`,
  `subgraph()`, and the graph algorithms. Broad filtered collection reads
  (`find` / `count` / `findFrom`), `search`, and fulltext / vector predicates are
  refused — those indexes reflect current state and cannot answer a
  recorded-time query.
- **Transactional backend required.** Capture needs a backend with atomic
  transactions and statement execution — the built-in SQLite / PostgreSQL
  backends qualify. A custom backend must implement `executeStatement` (optional
  on the `GraphBackend` interface, but required once `history: true` is set) or
  enabling capture throws a `ConfigurationError` at write time. On an
  `AdapterHistoryStore`, raw `tx.sql` is disabled under `history: true`; adopt
  external transactions with `store.withRecordedTransaction(...)` instead of
  `store.withTransaction(...)` (which is a compile error on a history store).
- **No partial rollback of TypeGraph writes inside `withRecordedTransaction`.**
  Your own handle can open a savepoint inside the callback, for example a
  nested Drizzle `transaction()` around your own tables. Do not roll one back
  over TypeGraph writes: TypeGraph does not see that rollback, so the history
  it records and the per-graph write fence it took still count the writes the
  rollback undid. The result is not only wrong history: a concurrent
  `REPEATABLE READ` or `SERIALIZABLE` writer is then no longer stopped by the
  fence, and the two transactions can both commit a constraint violation, such
  as a cycle in an `acyclic` relation. Let the error propagate and roll back the
  whole transaction instead.
- **Reconstruction cost.** Recorded reads rebuild from the history relations and
  are slower than live reads, most noticeably for full-graph subgraph /
  algorithm reconstructions on PostgreSQL.
- **PostgreSQL capture requires `READ COMMITTED`.** Every captured commit
  advances a single recorded-clock row for the graph. TypeGraph refuses
  PostgreSQL `REPEATABLE READ` / `SERIALIZABLE` history-capture transactions
  because snapshot isolation cannot safely allocate that per-graph recorded
  clock inside the captured transaction. Omit the transaction isolation option,
  or set it to `read_committed`.
- **Recorded anchors are per graph.** Each captured transaction advances a
  fixed-width logical revision and pairs it with a non-decreasing physical
  wall-time high-water mark. TypeGraph does not provide a cross-graph recorded
  anchor. See
  [Logical revision and physical time](/queries/temporal#logical-revision-and-physical-time).
- **The preview schema needs an offline migration.** Timestamp-only anchors and
  PostgreSQL recorded relations using `timestamptz` predate numeric recorded
  revisions and the `r1:<revision>:<timestamp>` API encoding. Run
  `migrateLegacyRecordedTime()` while writers are stopped, then use
  `migrateRecordedAnchor()` for checkpoints held outside TypeGraph. See
  [Migrating preview recorded time](/schema-management#migrating-preview-recorded-time).

## Deleting Is Not Erasure

`delete()`, `hardDelete()` and `bulkHardDelete()` remove a node from current reads, search and
uniqueness lookups. None of them removes every copy of the node's data, and TypeGraph has no
erasure operation yet ([#922](https://github.com/nicia-ai/typegraph/issues/922) tracks one). This
is what a caller who needs to remove a node's data can and cannot do today:

- **Hard delete on a store without `history: true`.** `hardDelete()` removes the node's row, its
  incident edges, and its uniqueness, fulltext and embedding rows, and the Operational Identity
  assertions and closure rows that name it. No row of the graph keeps the node's property values
  afterwards. With `revisionTracking: true` the revision journal keeps the node's kind and ID, but
  no property values. On PostgreSQL the journal is kept by database triggers once it is installed,
  so it can hold the ID for a store that does not track revisions.
- **Hard delete on a `history: true` store.** Every recorded version of the node and of its
  incident edges stays in the recorded relations with its properties, and `asOfRecorded(T)` at an
  instant before the delete still returns them. The recorded identity assertions and the identity
  transition log entries that name the node also remain. `pruneRecordedInstants()` does not remove
  recorded versions. `pruneIdentityTransitions()` removes the transition log entries but not the
  recorded versions. There is no operation that removes one node's recorded versions.
  `store.clear()` removes every row of the graph, recorded history included.
- **Soft delete.** `delete()` keeps the node's row, its properties and its unique-key row, and ends
  its identity assertions without removing them; `store.view({ mode: "includeTombstones" })` still
  returns the node. It removes the fulltext and embedding rows.
- **Branches and working copies.** A branch or working copy forked before the delete holds its own
  copy of the node, and deleting the node on the base store does not change it.
- **Copies outside the store.** Values the application has read, exports, archives and backups are
  outside the store, and no store operation reaches them. A transaction receipt holds write counts,
  not property values.

TypeGraph does not decide what a regulation requires; this section only describes what each
operation leaves behind.

## Schema Migration Constraints

Automatic migrations (`createStoreWithSchema`) only handle additive changes:

| Change Type | Auto-Migrated |
|-------------|---------------|
| Add new node type | Yes |
| Add new edge type | Yes |
| Add optional property | Yes |
| Add required property | No |
| Remove property | No |
| Rename type | No |
| Change property type | No |

Breaking changes throw `MigrationError` and require manual migration.
