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
| DoltLite (experimental) | built-in vec1, exact search only: `indexType: "none"` | cosine, l2 |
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
disabled. History stores on PostgreSQL have
[one-statement writes of their own](/performance/overview#history-stores-on-postgresql)
for single edges and for nodes. Declared durable match identities and `one`, `unique`, or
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

That singleton update path asserts the row preimage it read. A backend with
transactions that misses once runs the update again in a transaction, which
locks the row and waits for the writers before it. A transactionless backend
retries a moved preimage up to four times. Under sustained same-row contention
it can then throw `DatabaseOperationError`, and the application should retry the
operation. This applies to eligible `update()` calls and the live-row leg of
`upsertById()`. Caller transactions and other ineligible shapes always use the
serialized transaction path.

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

A batch that runs in a Store-owned transaction rolls back if it fails.
Inside a caller's existing transaction, node and edge `bulkHardDelete`
use a savepoint and roll back the call's writes before returning a failure.
They refuse before writing if the executing transaction lacks savepoint
control. A failure in a single `hardDelete` after a possible write dooms
the transaction. A TypeGraph-owned transaction then rolls back even if
its callback caught the error. Roll back a native transaction you own.

A row-only bulk operation that documents partial completion can leave
earlier successful rows in its caller's transaction. Other bulk methods
without a savepoint reach their read-based refusals before dispatch where
the method can determine them. For example,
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
  `bulkUpsertById`, `bulkReplaceById` and `bulkGetOrCreateByConstraint` are
  the exception: a refusal that follows an earlier write of the same batch
  (the create half's, or an earlier leg's) reaches the callback as the
  original error. If the callback catches it, further TypeGraph calls reject
  with [`TransactionDoomedError`](/errors#transactiondoomederror) and
  `store.transaction(...)` rolls back and rejects with that error, preserving
  the original failure as its cause. Before their first write they hold the
  rows they update (on PostgreSQL), so
  another writer cannot change one of them in between.
- **An identity fold that depends on another restored row of the same
  batch.** A restored row's fold is judged against the identity state as
  stored, so a contradiction that only appears once another row of the batch
  has been restored is raised when the batch reaches that row: before the
  row itself is written, after the rows ahead of it.

A node create can leave an earlier complete row-only insert in the transaction
when the engine confirms that a later insert statement was refused and the
transaction remains usable. A possible incomplete row or a lost insert reply
instead refuses commit, so a row cannot persist without its required claim or
projection.

Let the refusal propagate so the transaction rolls back, or rethrow after
handling it. See
[Catching a bulk refusal inside a transaction](/performance/overview#catching-a-bulk-refusal-inside-a-transaction).

## Overlapping Calls Inside One Transaction

Node and edge `bulkHardDelete` and `applyMergePlanInTransaction` run their writes behind a TypeGraph
savepoint. A savepoint's rollback undoes every statement issued on its transaction since the savepoint was
taken, not only the statements of the call that took it. TypeGraph refuses a call or an adoption that
would overlap such a unit with `TransactionCallRefusedError`, across every transaction context it can
prove runs on the same native transaction (see
[Overlapping calls in one transaction](/schemas-stores#overlapping-calls-in-one-transaction)).

A transaction you begin yourself on better-sqlite3 (`BEGIN` on the connection, then adopting a Drizzle
handle of it) is identified by its connection: adoptions are checked as one transaction whether they are
handed the same Drizzle object or two Drizzle wrappers of that connection. Two connections to one
database file run two transactions and are not joined.

On node-postgres, postgres-js and Neon's serverless driver, adoption requires a native handle from a TypeGraph transaction
callback. A new Drizzle wrapper for an application-opened transaction or savepoint does not identify
its lifetime. Adoption raises `ConfigurationError` with `details.code === "UNWITNESSED_POSTGRES_TRANSACTION"`.
Use `store.transaction` for graph and application writes, or `backend.transactionWithNative`
when a recorded or evolved Store needs a native handle.

Sequence application SQL on `tx.sql` with graph operations. A raw statement issued while a graph call
holds a savepoint runs inside that savepoint and rolls back if the graph call rolls back.

A Store-owned transaction waits for admitted reads and writes to finish after its callback settles.
The callback view refuses fresh calls with `TransactionClosedError`. Keep awaiting every call the
callback starts, including after a sibling rejects, to observe each result. `Promise.allSettled`
waits for all of them.

A Store over a backend built on a live adapter transaction (`createPostgresTransactionBackend(tx)`)
takes a savepoint on that transaction for each write, and refuses a TypeGraph call that would overlap one,
any member of the backend included
(see [Overlapping calls in one transaction](/schemas-stores#overlapping-calls-in-one-transaction)). The
application's own statements on `tx` are not TypeGraph calls and are not refused. One issued while a
TypeGraph call's savepoint is open runs inside it: if that call fails, its savepoint rolls back and takes
the application's statement with it, although the statement itself succeeded. Run application statements
between TypeGraph calls, not beside them. A backend built over a TypeGraph savepoint's own handle (code
running inside the call that opened it) is the call's own work and is not refused. The refusal relies on
the driver proving which native transaction the handle runs in: TypeGraph-witnessed PostgreSQL transactions and live libSQL
transaction handles supply that evidence. On a Drizzle-framed SQLite transaction handle whose driver offers no such proof
(`sqlite-proxy`, for example), backends built over the same handle object are checked against each
other, but a backend over a different handle object of the same transaction, and a Store context adopted on
the handle, are not; await each call on a Store built over one. A transaction TypeGraph opens on such a
backend is a savepoint, which takes no transaction settings: an `isolationLevel` or `accessMode` passed
to it is not applied, and the savepoint runs at the application's transaction's settings.

The bindings of one handle are checked against each other in both directions: such a backend's members
and savepoints, a Store context adopted on `tx`, and a transaction backend you adopt yourself with
`backend.adoptTransaction(tx)`. Two overlaps are still not refused, because TypeGraph cannot tell which
running call a statement or a savepoint belongs to. A statement of a transaction backend you adopted
yourself, issued while a savepoint unit of a Store context on `tx` is open (a `bulkHardDelete`, say), runs
inside that unit, like a statement through `tx.sql`. And a savepoint a transaction backend opens itself on
its handle (a schema commit through an adopted backend) is not checked against a member of such a backend
already running there. Await every call on one binding before starting a call on another.

## Graph Analytics Limits

TypeGraph ships focused algorithms on `store.algorithms.*` — shortest path
(weighted and unweighted), widest path scores, reachability, k-hop
neighborhoods, degree, exact weakly and strongly connected components, bounded
elementary cycle enumeration, deterministic label propagation, and
global/personalized PageRank. See
[Graph Algorithms](/graph-algorithms) for the full API.

The following heavier analytics are **not** provided:

- Modularity-optimizing community detection such as Leiden or Louvain
- Centrality measures beyond degree (betweenness, closeness, eigenvector)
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
  such a claim. An update that leaves the key where it was leaves the claim as
  it is, even when it restates the field. To re-key it, move the holder's
  value off and back with two updates: the update back claims the value as a
  create does, and refuses with `UniquenessError` when a duplicate was already
  admitted; resolve the duplicate (for example by hard-deleting one of the two
  nodes) and update the holder again. Until then,
  `getOrCreateByConstraint()` does not resurrect a soft-deleted holder whose
  released claim has the other form, and creates a new node instead.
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
endpoints queue behind each other rather than deadlock. Writes that change or
remove several stored edges, including the deletes of the nodes they connect,
lock those edges in id order for the same reason. These shapes can still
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
- **A delete of more nodes than one statement can name.** `bulkHardDelete` of
  tens of thousands of nodes removes their edges in several statements, each in
  id order, so an edge of the first can come after one of the second.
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
  A requested level is refused before the transaction opens. When the level
  comes from a server, database or role default instead, TypeGraph learns it
  from the statement that takes the graph's write lock: `store.transaction()`
  refuses at its first write and rolls back, a callback that writes nothing
  succeeds, and `withRecordedTransaction()` refuses before its callback runs.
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
uniqueness lookups. None of them removes every copy of the node's data. On a `history: true` store,
[`store.erase(references)`](/schemas-stores#storeerasereferences) also removes the recorded versions and journal
entries of the nodes you name. It erases this store's graph and nothing else. This is what each
operation leaves:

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
  recorded versions. `store.erase(references)` removes all of these, also of a node that was
  hard-deleted before, and `store.clear()` removes every row of the graph, recorded history included.
- **Erase.** `store.erase(references)` leaves no row in the graph's live, uniqueness, fulltext, embedding,
  identity, recorded and journal tables that holds a named node, an edge it was an endpoint of or an
  identity assertion it took part in, apart from the exceptions in
  [what an erasure does not reach](/schemas-stores#what-an-erasure-does-not-reach).
  [Erasing Data](/erasing-data) is a runbook for the copies it leaves.
  It refuses a store without `history: true` and an engine that keeps recorded time itself.
- **Soft delete.** `delete()` keeps the node's row, its properties and its unique-key row, and ends
  its identity assertions without removing them; `store.view({ mode: "includeTombstones" })` still
  returns the node. It removes the fulltext and embedding rows.
- **Branches and working copies.** A branch or working copy forked before the delete holds its own
  copy of the node, and neither deleting nor erasing the node on the base store changes it.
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

### Installing the first schema over raw writes is offline

A raw Store (`createStore()` or `createAdapterStore()` without `{ reconciled }`) takes no
schema-version fence. Its writes can race the first schema installation. The first schema
also starts without a prior version to compare for uniqueness changes. If a raw Store wrote
`BOB` under a `"binary"` constraint and the first schema declares it `"caseInsensitive"`,
the managed Store can accept `bob` because the existing claim keeps its original key.

1. Stop all raw writers for the graph and let in-flight writes finish.
2. Install the first schema using the same uniqueness fields, scope, collation, and predicate as
   the raw writers. Make changes in a later schema commit, where the
   [empty-kind gate](/schema-evolution#unique-constraints-need-an-empty-kind) checks existing rows.
3. Resume writes through managed Stores.
