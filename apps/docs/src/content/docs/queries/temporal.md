---
title: Temporal
description: Time-based queries with temporal()
---

TypeGraph tracks temporal validity for all nodes and edges. Use temporal queries to view the graph
at a point in time, audit changes, or access historical data.

## Temporal Modes

The `temporal()` method controls which rows are returned, by their validity window
(`validFrom` / `validTo`) and soft-delete state:

| Mode | Description |
|------|-------------|
| `"current"` | Rows valid now and not soft-deleted (default behavior) |
| `"asOf"` | Rows valid at a specific timestamp and not soft-deleted |
| `"includeEnded"` | Every row that is not soft-deleted, whatever its validity window |
| `"includeTombstones"` | Every row, including soft-deleted ones |

Each mode filters the one stored row of each node and edge. An update rewrites that row in place and
raises `meta.version`; it does not keep the earlier version as a row, so no mode returns an earlier
version of an id or its earlier property values. To read earlier versions, enable
[recorded time](#recorded-time-bitemporal) with `history: true` and read at a recorded instant.

## Current State (Default)

By default, queries return only currently valid, non-deleted data:

```typescript
// Returns only current, non-deleted nodes
const currentPeople = await store
  .query()
  .from("Person", "p")
  .select((ctx) => ctx.p)
  .execute();
```

This is equivalent to:

```typescript
.temporal("current")
```

## Point-in-Time Queries (asOf)

Query the graph as it existed at a specific moment:

```typescript
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const pastState = await store
  .query()
  .from("Article", "a")
  .temporal("asOf", yesterday)
  .whereNode("a", (a) => a.id.eq(articleId))
  .select((ctx) => ctx.a)
  .execute();
```

This returns the nodes and edges whose validity window contains the timestamp and that are not
soft-deleted. It filters on the window; it does not reconstruct earlier property values. A row updated
since that instant is returned with its current properties, and a soft-deleted row is not returned at
any instant. To see what a row looked like before an update or a delete, read it at a
[recorded instant](#reading-at-a-recorded-instant) on a `history: true` store.

### Use Cases for asOf

- **Effective dating**: Find which contracts, prices, or memberships were in effect at an instant
- **Compliance**: Generate point-in-time reports over validity windows
- **Traversals at an instant**: Follow only the edges that were valid then (see
  [Temporal Traversals](#temporal-traversals))

```typescript
// Which subscriptions were in effect at the end of last quarter?
const inEffect = await store
  .query()
  .from("Subscription", "s")
  .temporal("asOf", "2024-03-31T23:59:59.999Z")
  .select((ctx) => ctx.s)
  .execute();
```

## Shared-Coordinate Views (store.asOf)

`.temporal("asOf", T)` pins a single query. When several reads should share one
temporal coordinate, pin it once with `store.asOf(T)` and reuse the returned
**read-only view** — TypeGraph's as-of database value, in the style of Datomic
`(d/as-of db t)` and SQL:2011 `FOR SYSTEM_TIME AS OF`.

```typescript
const past = store.asOf("2024-01-01T00:00:00.000Z");

// Every read on `past` observes the graph as it was valid at that instant.
const alice = await past.nodes.Person.getById(aliceId);
const jobs = await past.edges.worksAt.findFrom(alice);
const peers = await past.reachable(aliceId, { edges: ["knows"] });
const team = await past.subgraph({ kind: "Person", id: aliceId }, { edges: ["reportsTo"] });

const names = await past
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.department.eq("Engineering"))
  .select((ctx) => ctx.p.name)
  .execute();
```

The view pins the `nodes` / `edges` collections (`getById`, `getByIds`, `find`,
`count`, `findFrom`, `findTo`), `query()`, `subgraph()`, and the graph
algorithms (`reachable`, `canReach`, `shortestPath`, `neighbors`, `degree`).

For the other modes, use `store.view({ mode, asOf })`:

```typescript
// A view over every row, including soft-deleted ones.
const audit = store.view({ mode: "includeTombstones" });
const everyDocument = await audit.nodes.Document.find();
```

A view is **read-only**: writes stay on the live `store`, and a view collection
rejects `create` / `update` / `delete` with a `ConfigurationError`. `search` is
refused on a non-`"current"` view (the fulltext / vector index reflects current
state only). A view's coordinate is sealed: a view read that states its own
`temporalMode`, `asOf` or `recordedAsOf` (reachable only from untyped code)
rejects with `ConfigurationError` `STORE_VIEW_SEALED_COORDINATE`. Read at
another coordinate through the live store or a second `store.view(...)`. `asOf`
must be a canonical UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`) in the years 0001 to 9999.

See the [`store.asOf` / `store.view`
reference](/schemas-stores#temporal-views-storeasof-and-storeview) for the full
surface.

## Recorded Time (Bitemporal)

The modes above query **valid time** — *when a fact was true in the world*
(`validFrom` / `validTo`). Recorded time (also called **system time**) is the
second axis — *when a fact was recorded by TypeGraph*. With the built-in
captured relation, TypeGraph can run **bitemporal graph reads** for
TypeGraph-managed writes: you can ask "what did TypeGraph reconstruct as true,
as of a captured commit instant?" — including seeing values that were later
corrected.

Recorded-time capture is **opt-in** per store, because it writes a history row
for every committed TypeGraph collection change:

```typescript
const store = createStore(graph, backend, { history: true });
```

With `history: true`, every committed TypeGraph node/edge write is captured into
recorded-time relations (`typegraph_recorded_nodes` /
`typegraph_recorded_edges`) stamped with a per-graph monotonic commit instant.
Enable it on a **fresh graph**: there is no backfill, so an entity that already
exists is first recorded the next time it is written through TypeGraph. Capture
requires a transactional backend with statement execution (the built-in SQLite /
PostgreSQL backends).

Advanced hosts can bind an already-populated recorded relation for reads without
using TypeGraph's writer wrapper:

```typescript
import { createSqlSchema, recordedRelation } from "@nicia-ai/typegraph/query";

const recordedRead = recordedRelation({
  schema: createSqlSchema({
    recordedNodes: "audit_nodes",
    recordedEdges: "audit_edges",
  }),
});

const store = createStore(graph, backend, { recordedRead });
```

That option only supplies the read source for `asOfRecorded(T)` reconstruction.
It does not capture writes, advance TypeGraph's recorded clock, or make
`store.recordedNow()` available. If TypeGraph should own capture, use
`history: true`. `recordedRead` must be created by `recordedRelation({ schema })`
with a `createSqlSchema(...)` schema; the store validates those factory
descriptors at runtime and rejects combining them with `history: true`.

### Reading at a recorded instant

`store.asOfRecorded(T)` reconstructs the graph as TypeGraph recorded it at
instant `T`. `T` is a `RecordedInstant`: a branded, versioned string containing
both a per-graph logical revision and a physical wall-time high-water mark. It
originates from `store.recordedNow()` (below), or from
`asRecordedInstant(...)` when an anchor previously returned by TypeGraph has
round-tripped through untyped storage:

```typescript
import {
  asRecordedInstant,
  recordedInstantWallTime,
} from "@nicia-ai/typegraph/core";

const recorded = store.asOfRecorded(
  asRecordedInstant(savedCheckpointString),
);

const doc = await recorded.nodes.Document.getById(docId);
const cited = await recorded.edges.cites.getByIds(citationIds);
const reachable = await recorded.reachable(docId, { edges: ["cites"] });
```

Recorded collections also expose `scan()` for complete snapshot reconstruction.
Each call returns at most 1,000 entities in canonical `id` order; use the opaque
`nextCursor` to continue without retaining a separate identity inventory:

```typescript
const first = await recorded.nodes.Document.scan({ limit: 500 });
const second =
  first.nextCursor === undefined ?
    undefined
  : await recorded.nodes.Document.scan({
      limit: 500,
      after: first.nextCursor,
    });

const citations = await recorded.edges.cites.scan({ limit: 500 });
```

Scan cursors are forward-only and bound to the graph, entity kind, and both
temporal coordinates. Passing a cursor to another collection or recorded-time
view throws a `ValidationError` instead of silently skipping data. Iterate each
declared node and edge kind to reconstruct a complete historical graph snapshot.

For resumable one-hop adjacency, use `recorded.adjacency(root, options)`:

```typescript
let after: string | undefined;
do {
  const page = await recorded.adjacency(
    { kind: "Document", id: docId },
    { direction: "out", edgeKinds: ["cites"], candidateLimit: 100, ...(after === undefined ? {} : { after }) },
  );
  for (const { edge, neighbor } of page.data) {
    console.log(edge.id, neighbor.kind, neighbor.id);
  }
  after = page.nextCursor;
} while (after !== undefined);
```

Each entry contains an incident edge and the opposite kind-qualified node reference. Parallel edges remain
separate. A self-loop appears once with `direction: "both"` (the default). Ordering is outgoing before
incoming, then edge kind, recorded revision, edge id, and historical row id ascending. Existing `neighbors()`
continues to return its materialized, deduplicated k-hop result.

`candidateLimit` bounds **historical candidates examined** from the selected edge kinds, including superseded
versions and deleted edges; it defaults to 100 and accepts integers from 1 through 1,000. A page can be empty and
still have `nextCursor`: always follow the cursor until it is absent. An empty `edgeKinds` filter returns an empty
page without a continuation. Each page checks the root's visible version once; an invisible root returns an empty
page without a continuation. Each page issues at most one indexed edge-window query per selected kind per
direction, returning at most `candidateLimit + 1` candidates in total, plus constant-size origin checks. The
recorded anchor already identifies the durable origin. Each candidate performs at most one indexed
neighbor-version probe, limited
to one row. Visibility is checked after
those bounds at the pinned valid and recorded coordinates. Growth in excluded kinds or unrelated endpoints does not
increase that row or statement budget. Index seeks still have the database's normal index lookup cost.

Adjacency cursors bind the durable graph origin, root kind/id, normalized edge-kind filter, direction, valid-time
mode/instant, and recorded anchor through a SHA-256 scope digest. Changing these dimensions or reusing a cursor
after `clear()` refuses the retired recorded anchor; changing `candidateLimit` is allowed. A retired or foreign
origin raises `GraphAllocationMismatchError` with `code: "GRAPH_ALLOCATION_OWNER_MISMATCH"`, including an origin
change during a page. Within one graph origin, the candidate range ends at the recorded anchor, so later live
writes cannot change the visible answer, page boundaries, or the remaining number of pages. `clear()` retires
anchors, preconstructed views, and cursors, including views that have not issued a page yet.

This API currently requires TypeGraph-managed capture (`history: true`) on SQLite or PostgreSQL. Engine-native and
externally populated recorded sources refuse with `details.code: "RECORDED_ADJACENCY_UNSUPPORTED_SOURCE"`, because
their cursor-origin and indexed candidate contracts are not declared. Base-schema version 6 installs the two
endpoint paging indexes on fresh and adopted databases. Adoption builds them inline even with `systemIndexes:
"skip"`; that option only defers lazy index materialization. For large PostgreSQL histories, prebuild the indexes
concurrently before upgrading. See [version 6 upgrade
guidance](/backend-setup#base-schema-version-6-recorded-adjacency-indexes).

A raw wall-clock string — `store.asOfRecorded(new Date().toISOString())` — does
**not** type-check, by design. Wall time does not identify which commit to read
when several commits share a millisecond. The anchor's logical revision provides
that order; its ISO component records a non-decreasing physical wall-time
high-water mark. To pin "as things stand right now" deterministically, use
`store.recordedNow()` (the recorded high-water mark), then guard the `undefined`
case before passing it to `store.asOfRecorded()`.

```typescript
await store.nodes.Document.update(docId, { title: "Revised" });
const checkpoint = await store.recordedNow(); // a stable anchor for this state
if (checkpoint === undefined) throw new Error("expected a recorded checkpoint");
console.log(recordedInstantWallTime(checkpoint)); // canonical UTC wall time
// ...later, however much the graph has changed:
const asOfCheckpoint = store.asOfRecorded(checkpoint);
```

`recordedNow()` is **graph-global**, not scoped to any one caller or write. It is
the single high-water mark for the whole graph, advanced by *every* committed
capture from *any* writer. So a change in `recordedNow()` across two reads means
"something committed to this graph in between" — **not** "the write I just made
landed." Do not use a `recordedNow()` advance as a per-writer "did my write
succeed?" signal: under any concurrent writer to the same graph it both misses
dropped writes (another writer moved the clock) and misfires on no-op writes. To
confirm a specific write committed, observe the write itself (e.g. its return
value, or run it inside `store.transaction(...)` and act on success), not the
global clock.

#### Logical revision and physical time

### Resolve a wall-clock instant

```typescript
const anchor = await store.resolveRecordedInstant("2026-06-01T12:00:00.000Z");
if (anchor !== undefined) {
  const pinned = store.asOfRecorded(anchor);
  // Compose point reads, scans, and adjacency pages against this same cut.
}
```

This is one indexed lookup of retained **allocation timestamps**, sampled inside
the transaction. It does not establish the later instant at which COMMIT became
visible to other connections. Equal timestamps select the highest revision;
backward clock changes retain the existing non-decreasing timestamp. A future
request returns the latest retained cut. `undefined` means no retained allocation
at or before the request, including an empty graph or a request before the first known allocation.
Unlogged history is a coverage gap: the resolver throws `RECORDED_LOOKUP_HISTORY_NOT_LOGGED` instead
of claiming that the graph was empty.
The SQL lookup observes one database snapshot; a later commit does not change its
returned anchor, and a subsequent graph reset makes that anchor refuse reads.

Base-schema version 7 installs the log and time index. Coverage begins with
captured transactions after installation; earlier allocations are not guessed
from entity rows or timestamps. The log is retained until `clear()` unless explicitly pruned as described below.
Direct editing of TypeGraph history storage is unsupported. A backend
without `recordedAnchorLookup`, a store without TypeGraph capture, and an
engine-native history refuse with `UnsupportedBackendCapabilityError`.

### Retain and prune allocation metadata

Long-running captured graphs accumulate allocation-log rows. Use a canonical UTC
ISO timestamp and a bounded batch size to retire old wall-clock lookup coverage:

```typescript
const before = "2026-06-01T00:00:00.000Z";
let progress;
do {
  progress = await store.pruneRecordedInstants(before, { limit: 1000 });
  console.log(progress.deletedCount, progress.retainedBoundary);
} while (progress.hasMore);
```

Each call deletes at most `limit` rows in one transaction (default 1,000;
maximum 10,000). It keeps the highest revision allocated at or before `before`
and every later allocation. Equal timestamps select the highest revision,
using exactly the same candidate selection as `resolveRecordedInstant`.
The result reports the actual deleted count, the owned `RecordedInstant` at
the retained boundary, and whether physical cleanup has more work.

The first successful batch atomically persists a coverage watermark and retires
all wall-clock lookup coverage below that boundary, even if some old rows remain
for later batches. `hasMore` describes pending physical cleanup, not continued
lookup availability. A retention job can resume with the same cutoff after an
interruption; older cutoffs cannot move the watermark backward and can finish
previously retired cleanup. Pruning before the first allocation does nothing
when no coverage was previously retired. A future cutoff keeps the latest allocation.

The watermark preserves the first allocation time when known, so a request before
that time returns `undefined`; requests within explicitly retired coverage raise
`RECORDED_LOOKUP_HISTORY_PRUNED`. Naturally gapped logs are valid and do not imply
pruning. If logging began after revision one, earlier unlogged times still raise
`RECORDED_LOOKUP_HISTORY_NOT_LOGGED`, while explicitly retired logged times raise
`RECORDED_LOOKUP_HISTORY_PRUNED`.

Each batch uses the same graph write fence as captured writers and owner rotation.
Serialization conflicts retry the complete bounded transaction. Concurrent
writers keep their newer revisions, and competing prunes advance coverage
monotonically. Resuming a drain at the same boundary skips the watermark rewrite.
Each independent batch still checks schema compatibility. Lookup reads the watermark
and candidate in one database snapshot.
The existing time and revision indexes serve candidate selection and bounded deletion
on SQLite and PostgreSQL, including custom table namespaces.

Pruning removes allocation metadata only. It does not remove recorded node or edge versions, and
neither does `pruneIdentityTransitions`, which removes transition log entries. A hard delete closes
an entity's last recorded interval and keeps every earlier version, so `asOfRecorded(T)` at an
instant before a `hardDelete()` still returns the deleted node, its properties and its edges.
[`store.erase(references)`](/schemas-stores#storeerasereferences) removes the recorded versions of the nodes you
name, of their edges and of their identity assertions; see [Deleting is not erasure](/limitations#deleting-is-not-erasure).

Among recorded-time APIs, only `pruneRecordedInstants` requires base-schema version 9.
As with every base-schema bump, verified-schema loading, graph-template entry points,
and working-copy cloning require adoption to the current version. Version 9 adds the nullable
`anchor_retention` column to the recorded clock. Pruning checks the installation
marker through the backend lifecycle assertion and raises `BaseSchemaMigrationError`
with the actual installed version if adoption is required.
`resolveRecordedInstant` remains usable on pre-v9 allocations: it reads the clock
row, candidate, and optional watermark in one statement, without checking the marker.
PostgreSQL executes this schema-sensitive projection unnamed so a warm connection
can read before and after column adoption without a stale prepared result type.
An absent watermark means no recorded pruning on that storage. This supports
synchronous local SQLite upgrades. A previously allocated durable PostgreSQL working copy
is adopted when it is reopened: the reopen brings its missing base-schema steps
to the current version in place before any read or write, so it never reaches a lookup unadopted.
For an existing versioned local SQLite file, run `await backend.adoptBaseSchema()`
or `createStoreWithSchema()` with DDL privileges before pruning; synchronous opening
preserves its marker. The managed libSQL factory is asynchronous and adopts on open.
Adoption preserves existing rows and does not infer earlier pruning. Upgrade all
applications sharing the database before enabling a retention job, so every reader
honors the persisted watermark.

Pruning affects only wall-clock-to-anchor lookup metadata. It does not rotate
the allocation owner, advance the graph clock, remove captured node or edge
history, or invalidate saved `RecordedInstant` strings. Save exact anchors
before pruning when checkpoints, cursors, branch bases, or downstream consumers
must revisit old states. TypeGraph does not register or pin those consumers:
coordinate allocation-log retention with backups, replication, external history
retention, and any independent entity-history cleanup. A saved anchor needs its
underlying entity history as well as its original owner and recording namespace.
Pruning does not manage durable operation outcome evidence or schedule itself.
It requires TypeGraph capture and `recordedAnchorLookup`, plus the additional
`recordedAnchorPruning` capability and `assertBaseSchemaCurrent`.
Like `resolveRecordedInstant`, it refuses live-only and engine-native stores.

### Recorded history that was erased

[`store.erase(references)`](/schemas-stores#storeerasereferences) removes recorded rows, and the rows that stay
do not show it. The graph's erasure floor does:
`store.recordedErasureFloor()` returns the instant of the last commit that removed recorded history,
or `undefined` when none did. A recorded read before that instant returns what is left and raises no
error, so check the floor when a missing entity matters. Reads at the instant or after it are
complete. `store.recordedNow()` returns an anchor at the floor or after it. See
[Base-schema version 10](/backend-setup/#base-schema-version-10-the-erasure-floor) for what refuses
an earlier anchor.

### Anchor ownership and checkpoint upgrades

A TypeGraph `r2:` anchor carries its durable origin and a separate digest of the recording namespace. A
physical copy into a different recording-table namespace receives distinct anchors even when it preserves the
revision-origin row. A backup restored with the same origin and table namespace retains its anchors;
independently diverging copies must use distinct namespaces or origins. Persist the exact string, use
`recordedInstantOwner(anchor)` when you need its complete allocation owner, and compare anchors
with `compareRecordedInstants`, which refuses different origins. Engine `e1:`
anchors keep their existing ownership contract.

Legacy `r1:` strings still parse, but reads refuse them with
`RECORDED_ANCHOR_UNBOUND`. `migrateRecordedAnchor({ backend, graphId, anchor,
origin })` requires independently retained evidence that the old checkpoint
belongs to that origin and checks that it is still current. Never attach the
current origin to an arbitrary old checkpoint. If ownership cannot be proven,
discard that checkpoint and resynchronize. See the [offline preview migration](/schema-management#migrating-preview-recorded-time).

The canonical encoding is
`r2:<durable graph origin>:<namespace digest>:<16-digit revision>:<canonical UTC timestamp>`. Revisions are strict and
monotonic within one graph. The physical component is sampled from the
application clock and clamped to the previous anchor only when that clock moves
backward. It may repeat, but never decreases. TypeGraph does not add one
millisecond per commit, so throughput cannot push recorded wall time beyond the
greatest wall time the graph has actually observed. After a backward clock
correction, the component remains at its prior high-water mark until wall time
catches up.

This non-decreasing physical component preserves cumulative diagonal replay for
default validity timestamps: a later recorded anchor cannot pin valid time
before an earlier commit's default `valid_from`.

The fixed-width revision prefix makes anchors lexicographically sortable within
a graph and gives each captured transaction a distinct addressable state. Use
`compareRecordedInstants(a, b)` rather than manually comparing strings, and
only compare anchors from the same graph. Recorded relations store the revision
as an integer, so their open interval ceiling is independent of the `r2` API
encoding and PostgreSQL range scans do not depend on text collation. Recorded
clocks remain per graph, and TypeGraph does not provide one cross-graph recorded
anchor.

Batch related writes in `store.transaction(...)`: one transaction allocates one
recorded instant. For event logs, align transactions with durable replay or
checkpoint boundaries, and cap transaction size separately so an initial sync
does not hold a write lock or capture buffer without bound.

Direct `store.asOfRecorded(T)` is **diagonal** bitemporal sugar: it uses the
anchor's logical revision for the recorded-time axis and its physical wall-time
component for the valid-time axis. To pin the two axes independently — *what was
valid at one instant, as TypeGraph captured it at another* — chain from a
valid-time view:

```typescript
// The state valid on Jan 1, as TypeGraph recorded it on Jun 1
// (e.g. after a correction was entered later).
const corrected = store
  .asOf("2024-01-01T00:00:00.000Z")
  .asOfRecorded(
    asRecordedInstant(savedCheckpointString),
  );

const asKnownThen = await corrected.nodes.Invoice.getById(invoiceId);
```

Use `recordedInstantRevision(T)` for diagnostics and
`recordedInstantWallTime(T)` for display or logging. Do not split the versioned
anchor string manually.

`store.view({ mode }).asOfRecorded(T)` composes recorded time with any
valid-time mode — e.g. `includeTombstones` to reconstruct soft-deleted rows at a
recorded instant.

### The recorded view surface

A `RecordedStoreView` is a **narrow, reconstructing** read lens. It exposes only
reads that can be faithfully rebuilt from the recorded relations:

- **Point reads** — `nodes.<Kind>.getById` / `getByIds`, and the edge equivalents
- **`query()`** — a sealed query builder over the recorded relations
- **`subgraph()`** and the graph algorithms — `reachable`, `canReach`,
  `shortestPath`, `degree`

Broad collection reads (`find` / `count` / `findFrom` / …), `search`, and
fulltext / vector predicates are **refused** with a `ConfigurationError` /
`UnsupportedPredicateError`: the fulltext and vector indexes reflect *current*
state only, so they cannot answer a recorded-time question. `T` must use the
canonical versioned RecordedInstant encoding; a plain ISO timestamp is rejected.

:::caution[Preview-schema migration]
Timestamp-only anchors and recorded tables created by the initial preview need
an explicit offline migration. Run `migrateLegacyRecordedTime({ backend })`
before opening the upgraded store, then translate externally persisted
checkpoints with `migrateRecordedAnchor({ backend, graphId, anchor })`. See
[Migrating preview recorded time](/schema-management#migrating-preview-recorded-time).
:::

### Engine-native recorded time

Everything above describes **TypeGraph-owned** recorded time: `history: true`
captures into TypeGraph's own recorded relations and clock. A backend can
instead track recorded time itself — declare `EngineProvisioning.recordedTime`
on it — and `history: true` then reads and writes through the engine's own
temporal storage; TypeGraph's capture relations, clock, and write-fence-gated
clock allocation are never engaged.

Which ownership a store reads under is **derived**, never an option you set:
it is `"engine-native"` exactly when the backend declares `recordedTime`,
`"typegraph-relations"` otherwise. Neither bundled SQLite nor PostgreSQL
profile declares it, so every example on this page runs under
`"typegraph-relations"` as shown; see [Supplying
`recordedTime`](/backend-authoring#supplying-recordedtime) for what a
third-party engine implements to opt in.

Under engine-native ownership:

- `store.recordedNow()`, `store.revisionNow()`, and `TransactionReceipt.recorded`
  all come from the engine's own revision instead of TypeGraph's clock — one
  call per transaction, not per graph. `TransactionReceipt.recorded` is
  stamped only when a graph node/edge/identity write inside the transaction
  actually changed a row — a delete of a missing id, an
  `insertNodeIfAbsent` that found the row, and a coalesced no-op upsert all
  leave it `undefined`, matching a read-only transaction. A transaction whose
  only effect is a raw `tx.sql` statement also leaves it `undefined` even
  though the engine's revision advances underneath it; use a graph collection
  write when you need `receipt.recorded` to reflect the change. To observe
  those writes, a receipted engine-native transaction routes every write
  through an observing wrapper, so `transactionWithReceipt` does not use
  session-scoped atomic batching where a plain `transaction` on the same
  store would.
- `RecordedInstant` anchors use the engine form
  `e1:<opaque engine revision>:<ISO instant>` rather than
  `r2:<origin>:<namespace digest>:<16-digit revision>:<ISO instant>`. The revision is an opaque,
  engine-assigned token, never parsed as a number, so ordering two `e1:`
  anchors (`compareRecordedInstants`) falls back to the timestamp component
  only — two engine revisions minted within the same millisecond compare
  equal even though they are distinct commits, unlike a TypeGraph anchor's strict
  per-commit counter. `recordedInstantWallTime(instant)` works for either
  form; `recordedInstantRevision(instant)` throws for an `e1:` anchor, since
  there is no TypeGraph numeric revision to return.
- `store.asOfRecorded(instant)` requires an instant minted under the SAME
  store's own ownership form. An engine-native store refuses an `r2:`
  instant, and a TypeGraph-owned store refuses an `e1:` instant, both with a
  `ConfigurationError` (`RECORDED_INSTANT_OWNERSHIP_MISMATCH`) — an anchor
  from one ownership form is never valid against the other, even against a
  different store over the same data.
- No recorded relation is read or written. (A profile built on the bundled
  schema factories still creates the recorded tables as part of its base DDL
  — they just stay empty.) `recordedRead: recordedRelation({ schema })`
  (above) and `migrateLegacyRecordedTime` are both refused: neither has a
  TypeGraph-owned recorded relation to bind or migrate.
- `revisionTracking: true` is refused whether or not `history: true` is also
  requested — there is no TypeGraph clock for it to advance; the engine's
  own revision is the only tracking engine-native has, and it is available
  only under `history: true`.
- `RecordedStoreView.adjacency()` is refused with `RECORDED_ADJACENCY_UNSUPPORTED_SOURCE`: engine-native sources do
  not declare the required origin and bounded candidate indexes.
- Reconstructing identity at a recorded coordinate — `store.identityAtCoordinate`
  at a past instant, and any query that reaches the historical identity
  traversal — is refused: identity history reads TypeGraph's own recorded
  relations directly, which an engine-native backend does not populate. Read
  identity at the current coordinate instead, or use a TypeGraph-owned store
  for historical identity reconstruction.

Everything else on this page — `asOfRecorded`'s diagonal composition with
`asOf`, the recorded view surface's read shape, `includeTombstones`
composition — behaves the same under either ownership form; only the anchor
grammar, the write mechanics, and the refusals above differ. See [Lineage and
pruned diffs](/graph-merge#lineage-and-pruned-diffs) for how graph-merge
derives a change delta under engine-native ownership — from the engine's own
`lineage`, never from recorded relations, since none exist to derive one
from.

### Writing with history enabled

Capture flushes at transaction commit, so writes must go through the store's
typed collections — use `store.transaction(...)` as usual:

```typescript
await store.transaction(async (tx) => {
  await tx.nodes.Document.create({ title: "Draft" });
});
```

#### Raw SQL under history capture

The portable `HistoryStore` exposes neither raw SQL nor caller-owned
transaction adoption. If the store was deliberately created through
`createAdapterStore(..., { history: true })`, raw `tx.sql` is still disabled
(it would bypass capture), and `store.withTransaction(externalTx)` is replaced
by the callback form
`store.withRecordedTransaction(externalTx, async (tx) => { ... })`, which gives
capture a flush point before your transaction commits. Out-of-band database
writes and row-returning raw SQL paths are not audited by the built-in capture
wrapper; use TypeGraph collection writes when the recorded relation is the
source of truth.

The adapter history store's `.backend` is a runtime and type-level
`HistoryStoreBackend` projection. Capture-wrapped graph reads and writes remain
available. `executeRaw`, `executeStatement`, `executeDdl`, `trustedImport`,
`clearGraph`, and nested `transaction` are absent because each can mutate live
rows without a corresponding capture flush. The full guarded backend remains
internal to TypeGraph's query and transaction implementation.

`store.withTransaction` on a history-enabled store is a **compile error** (the
`externalTx` argument is rejected with a message naming
`withRecordedTransaction`); the runtime guard still throws `ConfigurationError`
if suppressed. Inside an `AdapterHistoryStore.transaction(...)`, the typed
context omits `tx.sql`, and `tx.sqlAvailability` reports `"history"` (or
`"revisionTracking"`) so portable code can branch without touching the runtime
guard. Suppressed JavaScript or TypeScript access still throws — see the
`tx.sqlAvailability` guidance in
[Cross-Store Transactions](/recipes/).
Both guards carry a branchable `details.code`; see
[Recorded-capture guard codes](/errors/#recorded-capture-guard-codes).

To write your own relational tables atomically with graph writes on a history
store, open a transaction on the adapter backend used to create the Store,
pass its native transaction handle to `withRecordedTransaction` and write your
tables through **that** handle (not `tx.sql`):

```typescript
await backend.transactionWithNative(async (_target, pgTx) => {
  const { receipt } = await store.withRecordedTransaction(pgTx, async (tx) => {
    await tx.nodes.Document.update(documentId, props); // graph write
  });
  await pgTx.insert(streamCursors).values(cursorRow);   // your own table
}); // one COMMIT / ROLLBACK across both layers
```

`withRecordedTransaction` returns a
[`TransactionOutcome<T>`](/schemas-stores/#transaction-receipts): destructure
`{ result, receipt }`. `receipt.writes` counts the graph writes (drop
detection) and `receipt.recorded` is this transaction's recorded commit instant
— the per-transaction replay anchor. When the callback runs user code that also
bookkeeps, scope a sub-receipt with `tx.measure((scoped) => ...)`: writes through
the `scoped` context are attributed to the sub-receipt, while the surrounding
bookkeeping written through `tx` is not.

This is separate from `recordedRead`: a store created with a `recordedRead`
binding can reconstruct from a relation populated by another system, but
TypeGraph is not responsible for making that relation complete or atomic with
live writes.

#### Write cost: batch under `history: true`

Each **un-batched** write under `history: true` becomes its own transaction —
it allocates a recorded commit instant under a per-graph clock lock and flushes
one history row at commit. So a tight loop of single `create`/`update`/`delete`
calls pays that fixed cost once per call. Wrapping the same writes in one
`store.transaction(...)` allocates **one** recorded instant for the whole batch
and amortizes the overhead to roughly nothing.

Measured per-op latency, identical workload with capture off vs on (history
off → on; N = 400; reproduce with
`pnpm --filter @nicia-ai/typegraph-benchmarks bench:recorded-write`):

| Workload                       | SQLite | PostgreSQL |
| ------------------------------ | -----: | ---------: |
| create — un-batched (per op)   |  ~2.5× |      ~5.5× |
| create — **batched in one txn** |  ~1.5× |      ~1.0× |
| update — un-batched (per op)   |  ~2.8× |      ~6× |
| soft delete — un-batched       |  ~1.7× |      ~1.9× |

The takeaway: capture is opt-in and cheap when you batch. Under `history: true`,
prefer `store.transaction(...)` for bulk writes; a loop of individual
collection writes is the one pattern that pays the per-write multiple. (Stores
created without `history: true` are unaffected — graph writes never touch the
capture path.) Batching also reduces recorded-clock consumption: one captured
transaction advances the per-graph clock once, even when it contains many
writes. See [Logical revision and physical time](#logical-revision-and-physical-time)
for the anchor format.

> **Performance.** Recorded reads reconstruct from the history relations rather
> than the live tables, so they are slower than current-state reads — most
> noticeably for full-graph `subgraph` / algorithm reconstructions on
> PostgreSQL. Reach for `asOfRecorded` for audit and point-in-time
> reconstruction, not hot-path reads.

## Including Ended Rows (includeEnded)

`includeEnded` drops the validity-window filter and keeps the soft-delete filter: it returns current
rows, rows whose `validTo` has passed, and rows whose `validFrom` is still in the future, but no
soft-deleted rows. It still returns one row per id, the row as last written, so it finds facts whose
window has ended rather than a version history:

```typescript
// Every subscription whose validity window ended before now
const ended = await store
  .query()
  .from("Subscription", "s")
  .temporal("includeEnded")
  .whereNode("s", (s) => s.$meta.validTo.lt(new Date()))
  .orderBy("s", "meta.validTo", "desc")
  .select((ctx) => ({
    id: ctx.s.id,
    validFrom: ctx.s.meta.validFrom,
    validTo: ctx.s.meta.validTo,
  }))
  .execute();
```

### Version History

The earlier versions of a row exist only in recorded time. On a store created with `history: true`,
every committed write is recorded, and a read at a recorded instant returns the row as it stood then.
Pin the instant with a checkpoint from `recordedNow()` taken after the write, or resolve one from a
wall-clock time with [`resolveRecordedInstant()`](#resolve-a-wall-clock-instant):

```typescript
async function getDocumentAt(docId: NodeId<typeof Document>, wallClock: string) {
  const anchor = await store.resolveRecordedInstant(wallClock);
  // undefined: nothing was recorded at or before that time.
  if (anchor === undefined) return undefined;
  return store.asOfRecorded(anchor).nodes.Document.getById(docId);
}
```

Each recorded read is taken at one anchor, so to compare versions read the same id at each anchor you
kept (see [Version Comparison](#version-comparison)). For a change log that also records who made each
change and why, write it yourself as in the [Audit Trail example](/examples/audit-trail).

## Including Soft-Deleted Data (includeTombstones)

Include records that have been soft-deleted:

```typescript
const allIncludingDeleted = await store
  .query()
  .from("User", "u")
  .temporal("includeTombstones")
  .select((ctx) => ({
    id: ctx.u.id,
    name: ctx.u.name,
    deletedAt: ctx.u.meta.deletedAt,  // Will have a value for deleted records
  }))
  .execute();
```

### Filtering Deleted Records

```typescript
// Find only deleted records
const deletedUsers = await store
  .query()
  .from("User", "u")
  .temporal("includeTombstones")
  .whereNode("u", (u) => u.$meta.deletedAt.isNotNull())
  .select((ctx) => ({
    id: ctx.u.id,
    name: ctx.u.name,
    deletedAt: ctx.u.meta.deletedAt,
  }))
  .execute();
```

A metadata predicate narrows the rows the temporal mode admits. Under the default `"current"`
mode deleted rows are already excluded, so the same predicate matches nothing; query
`includeTombstones` to reach them. See [Metadata](/queries/filter#metadata) for every `$meta`
field.

## Temporal Metadata Fields

When querying with temporal context, these fields are available under `meta`
(`ctx.a.meta.validFrom`):

| Field | Type | Description |
|-------|------|-------------|
| `validFrom` | `string \| undefined` | When the row's validity window starts (`undefined` on an **open-left** row — see below) |
| `validTo` | `string \| undefined` | When the row's validity window ends (undefined if it has no end; an update does not set it) |
| `createdAt` | `string` | When the node was first created |
| `updatedAt` | `string` | When the row was last written |
| `deletedAt` | `string \| undefined` | Soft-delete timestamp (undefined if not deleted) |
| `version` | `number` | Optimistic concurrency version number (nodes only) |

### Open-left rows (`validFrom` is `undefined`)

A row may have **no lower bound at all**, which means "valid since forever, as
far as this store knows". `asOf` and `current` treat such a row as valid at
every instant strictly before its `validTo`, or every instant if it has no end.
These writes produce one:

- a Store create or resurrecting upsert stating `validFrom: null`;
- an interchange record stating `validFrom: null` — a source row confirmed to
  have no lower bound, round-tripped rather than re-stamped;
- a **born-already-ended** write: one that CREATES a row, or RESETS its window,
  while stating a `validTo` at or before its own instant and no `validFrom`. The
  row's start is unknown rather than after its end, so no bound is stored and the
  row reads back at every `asOf` before that end. A `validTo` in the *future* is
  unaffected — it still stamps the write instant, so the row stays invisible at
  instants before it existed. Every **node** path that resets the window
  qualifies, and reaches the same stored shape: a create on a fresh id, a create
  on a tombstoned one, and a resurrecting `upsertById` / `bulkUpsertById`. An
  **edge** never does: an edge create cannot land on a tombstone (a taken id
  raises `Edge already exists`), and the two paths that resurrect one —
  `bulkUpsertById` and `getOrCreateByEndpoints` — RETAIN the bound the row
  carries and judge the stated `validTo` against it.

#### Rows written by older versions

Before that rule existed, a born-already-ended write stored the write instant as
`valid_from`, leaving a window that runs backwards — a row readable at **no**
coordinate at all. Upgrading does not rewrite such rows; they keep their window
and stay invisible until an operator repairs them explicitly with
`repairInvertedValidityWindows`, which normalizes them to the open-left shape
above. Prefer `relations: "live-and-recorded"`: repairing only the live axis
leaves the recorded twin inverted, so `asOfRecorded` reads keep returning the
invisible shape. See
[Repairing inverted validity windows](/schema-management#repairing-inverted-validity-windows)
for the operator checklist — run it with writers stopped, and re-baseline merge
branches afterwards.

```typescript
.select((ctx) => ({
  ...ctx.a,                     // All node properties
  validFrom: ctx.a.meta.validFrom,
  validTo: ctx.a.meta.validTo,
  createdAt: ctx.a.meta.createdAt,
  updatedAt: ctx.a.meta.updatedAt,
  deletedAt: ctx.a.meta.deletedAt,
  version: ctx.a.meta.version,
}))
```

## Temporal Traversals

Temporal modes apply to traversals as well:

```typescript
// See who worked at a company last year
const lastYear = new Date("2023-01-01").toISOString();

const pastEmployees = await store
  .query()
  .from("Company", "c")
  .temporal("asOf", lastYear)
  .whereNode("c", (c) => c.name.eq("Acme Corp"))
  .traverse("worksAt", "e", { direction: "in" })
  .to("Person", "p")
  .select((ctx) => ({
    name: ctx.p.name,
    role: ctx.e.role,
  }))
  .execute();
```

`store.subgraph()` and `store.algorithms.*` accept the same `temporalMode`
and `asOf` options, defaulting to `graph.defaults.temporalMode`. See
[Temporal Behavior](/graph-algorithms#temporal-behavior) for the algorithm
surface and [`store.subgraph()` options](/schemas-stores#storesubgraphroot-options)
for subgraph.

## Real-World Examples

### Version Comparison

Compare two versions of a document. An update rewrites the node's one stored row and raises
`meta.version`; it does not keep the previous version as a row, so no temporal mode returns two
versions of one id. Read the earlier version from [recorded time](#recorded-time-bitemporal)
instead: with `history: true`, keep a `recordedNow()` checkpoint after each revision you may want
to compare, then read the document at both checkpoints.

```typescript
import { type RecordedInstant } from "@nicia-ai/typegraph/core";

// After each revision worth comparing:
//   await store.nodes.Document.update(docId, { title: "Revised" });
//   const revised = await store.recordedNow();
async function compareVersions(
  docId: NodeId<typeof Document>,
  before: RecordedInstant,
  after: RecordedInstant,
) {
  const [version1, version2] = await Promise.all([
    store.asOfRecorded(before).nodes.Document.getById(docId),
    store.asOfRecorded(after).nodes.Document.getById(docId),
  ]);

  return { version1, version2 };
}
```

Each result is the document as TypeGraph recorded it at that checkpoint, including its
`meta.version`, or `undefined` when it did not exist (or was deleted) there.

### Compliance Reporting

Generate a report as of a specific date:

```typescript
async function generateQuarterlyReport(quarterEnd: string) {
  const activeContracts = await store
    .query()
    .from("Contract", "c")
    .temporal("asOf", quarterEnd)
    .whereNode("c", (c) => c.status.eq("active"))
    .traverse("belongsTo", "e")
    .to("Customer", "cust")
    .select((ctx) => ({
      contractId: ctx.c.id,
      value: ctx.c.value,
      customer: ctx.cust.name,
    }))
    .execute();

  return {
    asOf: quarterEnd,
    totalContracts: activeContracts.length,
    totalValue: activeContracts.reduce((sum, c) => sum + c.value, 0),
    contracts: activeContracts,
  };
}
```

### Undo/Recovery

Find the value a document had before an update. The live row holds only the current value, so take a
checkpoint before the update on a `history: true` store and read the document there:

```typescript
// Before an update you may need to undo:
//   const beforeUpdate = await store.recordedNow();
//   await store.nodes.Document.update(docId, { title: "Revised" });
async function getPreviousVersion(
  docId: NodeId<typeof Document>,
  beforeUpdate: RecordedInstant,
) {
  const [current, previous] = await Promise.all([
    store.nodes.Document.getById(docId),
    store.asOfRecorded(beforeUpdate).nodes.Document.getById(docId),
  ]);

  return { current, previous };
}
```

## Next Steps

- [Filter](/queries/filter) - Filtering with predicates
- [Traverse](/queries/traverse) - Graph traversals
- [Execute](/queries/execute) - Running queries
- [Bitemporal Time Travel](/examples/bitemporal-time-travel) - Valid time plus
  recorded time in one runnable example
- [Agent Decision Replay](/examples/agent-decision-replay) - Reconstruct the
  exact graph an agent saw
- [Breach Forensics](/examples/breach-forensics) - Traverse a reconstructed
  access graph at the breach instant

### Allocation ownership and physical forks

`await store.allocationOwner()` captures `{ origin, namespace }` even before a
tracked graph has its first recorded instant. Use the complete owner when
binding requests or checkpoints; comparing the raw origin component is insufficient.
A restored backup keeps its owner and can resume its existing checkpoints.
A copy intended to diverge independently must rotate before publication or writes:

```typescript
const inheritedOwner = await fork.allocationOwner();
const forkOwner = await fork.rotateAllocationOwner(inheritedOwner);
```

Rotation uses the native schema and graph fences and compares the expected owner
inside the transaction. It preserves live rows, captured history, and the clock,
while retiring old anchors and merge fences in the copy.
The allocation log is rebound to the fork's new owner. Table-name namespace
hashes distinguish managed prefixed allocations, but cannot detect Neon branches,
template clones, or file copies with unchanged names. Their provisioning lifecycle
must call this explicit rotation API. `forkedWorkingCopyStrategy()` and
physical copies allocated by `branchDurable()` verify the copied base and rotate
automatically before returning a writable fork. Rotation
is not required when restoring a backup as the continuation of its original allocation.

External recorded relations can supply an owner reader with
`recordedRelation({ schema, owner: async (session) => externalOwner(session) })`.
Use it when the relations have no TypeGraph revision-origin metadata; the reader
must report the source's actual allocation owner and observe retirement. Transactional
algorithms pass the actual session to this reader. External TypeGraph-style reads
require bound instants too. Legacy `r1:` checkpoints need migration using independently
retained origin evidence; fetching today's nonce does not prove a legacy checkpoint's
origin. Migration rejects coordinates beyond the current clock and checks already-bound
instants rather than silently passing them through as verified.

Construct external checkpoints with `recordedInstant({ revision, wallTime, owner })`,
which validates the public owner-bound token format. The owner reader attests the
source allocation; the factory itself does not establish that the source exists.
`recordedReadOwner()` uses that same external reader; a missing owner produces
`ConfigurationError` with `details.code: "EXTERNAL_RECORDED_OWNER_REQUIRED"`.
Historical reads with an absent or different source owner instead raise
`GraphAllocationMismatchError` (`GRAPH_ALLOCATION_OWNER_MISMATCH`); missing physical
relations raise `ConfigurationError` (`RECORDED_RELATIONS_MISSING`).
`allocationOwner()` always identifies native writes and merge fences.
A store with external reads and revision tracking has both owners. Rotation
changes only its native allocation; external retirement remains the provider's responsibility.
