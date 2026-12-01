---
title: Execute
description: Running queries with execute(), paginate(), and stream()
---

Execute operations run your query and retrieve results. Use `execute()` for simple queries,
`paginate()` for cursor-based pagination, and `stream()` for processing large datasets.

## execute()

Run the query and return all results:

```typescript
const results = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.status.eq("active"))
  .select((ctx) => ctx.p)
  .execute();

// results: readonly Person[]
```

### Return Type

Returns a readonly array of the selected type:

```typescript
// TypeScript infers the shape from your selection
const results = await store
  .query()
  .from("Person", "p")
  .select((ctx) => ({
    name: ctx.p.name,
    email: ctx.p.email,
  }))
  .execute();

// results: readonly { name: string; email: string | undefined }[]
```

## executeChecked(expectedSchemaVersion)

Check a cached reconciled schema while reading data in one SQL statement:

```typescript
const rows = await store.query()
  .from("Person", "person")
  .select((ctx) => ctx.person)
  .executeChecked(store.reconciledSchema.version);
```

The active schema version and data come from the same statement snapshot. A mismatch throws
`SchemaChangedError` with `details.graphId`, `details.expected`, and `details.actual` before
calling the selector, even when the data query matches no rows. `undefined` means no active
schema; it is distinct from version zero. On mismatch, reload the reconciled schema, rebuild
the query against the reopened store, and retry. Retry in a new transaction if the old one
holds a repeatable-read snapshot.

This is an explicit alternative to a standalone `getCommittedSchemaVersion` probe on the first
relational query. It checks that statement only; subsequent request reads can observe later
commits. It neither locks the schema nor replaces write fences, and does not alter store-open
or application cache policies.

Checked reads fetch full rows and support relational traversals, ordering, offsets, and limits.
Recursive and relevance-ranked queries are refused with `ConfigurationError`; use a separate
probe for those. Named parameters must be bound as ordinary values before building the query.
Bundled SQLite and PostgreSQL backends provide the required `tableNames.schemaVersions` binding.
A custom backend without it is refused before executing SQL. A custom binding must name a
relation with the standard `graph_id`, `version`, and `is_active` columns and one active row
per graph, consistent with `getActiveSchema`.

## first()

Get the first selected result or `undefined`. An existing `limit(0)` remains empty;
`offset()` is preserved. Add `orderBy()` when the choice of first row must be deterministic.
Only the returned row is passed to the selector:

```typescript
const alice = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.email.eq("alice@example.com"))
  .select((ctx) => ctx.p)
  .first();

if (alice) {
  console.log(alice.name);
}
```

## count()

Count matching SQL rows without fetching their data or running a `select()` callback.
`count()` and `exists()` are available before and after `select()`. They preserve
`groupBy()`, `having()`, `limit()`, and `offset()`: a grouped query counts groups,
and `limit(0).count()` returns zero. Traversals count match rows, so multiple
relationships can count the same node more than once. Bind named parameters as
concrete values before using these terminals:

```typescript
const activeCount = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.status.eq("active"))
  .count();

// activeCount: number
```

## exists()

Check if any results exist:

```typescript
const hasActiveUsers = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.status.eq("active"))
  .exists();

// hasActiveUsers: boolean
```

## Cursor Pagination

Use `first`/`after` for forward pages or `last`/`before` for backward pages.
Page sizes must be positive safe integers. Do not combine directions or add
query-level `limit()`/`offset()` to a paginated or streamed query; those bounds
are refused rather than silently discarded. Use `limit()`/`offset()` with
`execute()` for offset pagination.

For large datasets, cursor-based pagination is more efficient than `limit`/`offset`. It uses keyset
pagination which doesn't degrade as you go deeper.

### paginate()

Nullable sort values follow the same ordering across page boundaries as in `execute()`:
ascending order places missing values last, and descending order places them first. Forward and
backward cursors retain rows in both the missing-value and non-missing-value groups. Sort fields
do not have to appear in the selected result; pagination retains them internally for its cursors.

```typescript
const firstPage = await store
  .query()
  .from("Person", "p")
  .select((ctx) => ({
    id: ctx.p.id,
    name: ctx.p.name,
  }))
  .orderBy("p", "name", "asc") // ORDER BY required
  .paginate({ first: 20 });
```

### Pagination Result Shape

```typescript
{
  data: readonly T[],           // The actual results
  hasNextPage: boolean,         // More results available forward
  hasPrevPage: boolean,         // More results available backward
  nextCursor: string | undefined,  // Opaque cursor for next page
  prevCursor: string | undefined,  // Opaque cursor for previous page
}
```

### Forward Pagination

Use `first` and `after` to paginate forward:

```typescript
// Get first page
const page1 = await query.paginate({ first: 20 });

// Get next page using the cursor
if (page1.hasNextPage && page1.nextCursor) {
  const page2 = await query.paginate({
    first: 20,
    after: page1.nextCursor,
  });
}
```

### Backward Pagination

Use `last` and `before` to paginate backward:

```typescript
// Get last page
const lastPage = await query.paginate({ last: 20 });

// Get previous page
if (lastPage.hasPrevPage && lastPage.prevCursor) {
  const prevPage = await query.paginate({
    last: 20,
    before: lastPage.prevCursor,
  });
}
```

### Batch cursor pages with `page()`

`paginate()` executes immediately. Use `page()` to build the same cursor-bounded read without
executing it, so the page can compose with other independent reads in one `batchOnce()` statement:

```typescript
const people = store
  .query()
  .from("Person", "person")
  .orderBy("person", "name")
  .select((fields) => fields.person);

const [page, companies] = await store.batchOnce(() => [
  people.page({ first: 20, after: cursor }),
  store
    .query()
    .from("Company", "company")
    .orderBy("company", "name")
    .select((fields) => fields.company),
]);
```

The returned page has the same `PaginatedResult` shape as `paginate()`. A page read also has an
`execute()` method for independent execution. As with every `batchOnce()` member, all reads must
belong to the same graph and execution target, and the combined statement must fit the backend's
bind-parameter budget.

A batched page issues the cursors `paginate()` issues. Its rows travel through the database's
JSON, which on libSQL renders a double with 15 significant digits, so each sort key also carries
its exact binary text whenever the value the database returns is a double, whatever type the
property declares (`z.number()`, a union with a string, or unknown).

### Pagination Parameters

| Parameter | Type     | Description                                  |
| --------- | -------- | -------------------------------------------- |
| `first`   | `number` | Number of results from the start             |
| `after`   | `string` | Cursor to start after (forward pagination)   |
| `last`    | `number` | Number of results from the end               |
| `before`  | `string` | Cursor to start before (backward pagination) |

On SQLite, a cursor cannot carry a sort key that is an integer past `Number.MAX_SAFE_INTEGER`
(and within a 64-bit integer). SQLite reads an integral JSON number as a 64-bit integer, so
`10 ** 17 + 16`, which JavaScript writes as `100000000000000020`, sorts as that integer, which no
JavaScript number equals. A cursor carrying the double would read that row again going forward and
skip it going backward. Instead, the page that would issue such a cursor is refused with a
`ConfigurationError` whose `details.code` is `CURSOR_KEY_UNREPRESENTABLE`, and a cursor carrying
such a key is refused with a `ValidationError`. A page that returns no cursor positioned at such a
row (a first page holding every row, or a last forward page ending on one) is returned as usual.
Store such integers as strings, or page by a key that holds none. PostgreSQL compares a number
property as the `numeric` its JSON holds, and a cursor binds its number as the shortest decimal
text that reads back as it, so these keys page exactly there.

A full-text, vector or hybrid query also checks each number key against the exact value the
database holds before issuing a cursor for it. A number another writer stored that no JavaScript
number is, such as `9223372036854775807`, which JavaScript reads as `2 ** 63`, would compare as
another value and repeat or skip the rows tied on it. The page that would issue such a cursor is
refused with `CURSOR_KEY_UNREPRESENTABLE` on every dialect. A query without a search does not make
this check yet.

### Pagination with Traversals

Pagination works with graph traversals. Each matched row is one page entry, and the order may name
the traversed alias:

```typescript
const employeesPage = await store
  .query()
  .from("Company", "c")
  .whereNode("c", (c) => c.name.eq("Acme Corp"))
  .traverse("worksAt", "e", { direction: "in" })
  .to("Person", "p")
  .select((ctx) => ({
    id: ctx.p.id,
    name: ctx.p.name,
    role: ctx.e.role,
  }))
  .orderBy("p", "name", "asc")
  .paginate({ first: 50 });
```

### Paging a full-text, vector or hybrid query

A query with `$fulltext.matches()`, `similarTo()` or both is ordered by relevance whether or not it
has an `orderBy()`: the full-text rank (highest first), the vector distance (smallest first) or the
fused hybrid score (highest first), then the `orderBy()` terms, then for a hybrid query the matched
node's id in byte order, then the row's identity (the start node's `id`, its `kind` too when the
alias spans several kinds, and each traversal's edge `id`). That order is total, so `execute()`
returns rows tied on relevance in it, and `paginate()`, `page()` and `stream()` read exactly the
rows `execute()` returns, each once, in that order, forward and backward. `orderBy()` is optional
on these queries.

```typescript
const results = store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches("climate", 100))
  .select((ctx) => ({ id: ctx.d.id, title: ctx.d.title }));

const first = await results.paginate({ first: 20 });
const second = await results.paginate({ first: 20, after: first.nextCursor });
```

The cursor carries the boundary row's relevance values as the database rendered them, with its
`orderBy()` values and its identity, and the next page compares against them exactly, so rows
with equal or nearly equal scores are not skipped or repeated at a page boundary. On PostgreSQL a
full-text rank is sorted in the type its strategy computes it in, the order its top-`k` cut took,
so a custom strategy's `numeric` or `bigint` rank keeps distinctions a double would round away; a
float rank is carried as the text of its `double precision` value and any other rank as the text
of its exact `numeric`, and the cursor compares a float rank as its double and any other rank as
its `numeric`, which orders it exactly as its own type does. A rank whose type is a domain is
classified by the type the domain is over, so a domain over `double precision` pages as a float
rank. A custom rank outside the double range
cannot be carried, and issuing a cursor positioned at one is refused with
`SEARCH_CURSOR_KEY_UNAVAILABLE`. A distance is carried as
the text of its `double precision` value, and a fused hybrid score as the text of the `numeric` it
is computed in: a double cannot hold every score that valid `fuseWith()` options produce (weights
near `Number.MAX_VALUE` exceed it), and the statement sorts and compares each key in that same
type. On SQLite a custom full-text strategy's INTEGER rank is carried as its own text and compared
as that INTEGER, so ranks 2^53 and 2^53 + 1 stay apart; every other key is a REAL carried as its exact
binary text, an integer significand and a power of two computed with exact REAL arithmetic,
because SQLite promises no decimal rendering of a REAL that reads back as the same double. An
infinity (an L2 distance or fused score past the largest double) is carried as `Inf` or `-Inf`,
which the next page compares as that infinity. A relevance value that is NULL sorts after
every value, as the least relevant, and the cursor carries it as NULL. PostgreSQL's float text is exact at its default
`extra_float_digits` of 1 or above; in a session that lowers it, issuing a search cursor is refused
with a `ConfigurationError` whose `details.code` is `SEARCH_CURSOR_KEY_UNAVAILABLE`. A search whose
rows are groups (`groupByNode()`) cannot be paged and is refused with
`GROUPED_SEARCH_PAGINATION_UNSUPPORTED`.

The cursor filters the completed match rows after the search has ranked its candidates and taken
its top `k`, so every page ranks the same candidates `execute()` ranks and no page reaches past the
top `k`. Every top-`k` cut breaks ties by node kind, then node id (an id is unique only within its
kind, so a search whose alias spans several kinds can tie two nodes with one id), both in byte
order whatever the database's collation, as `store.search` breaks them, inside the engine's own
search where the engine takes an order (pgvector, every exact scan), so a cut inside a tie keeps
the same rows on every execution, on every backend and through both APIs.

A page whose rows do not advance past the cursor it was asked with (its last row forward, or its
first row backward, is the row the cursor positions, whichever direction the cursor was issued
for) is refused with a `CompilerInvariantError`
instead of being returned, so following cursors can never repeat a page forever and `stream()`
always ends. A correct keyset never produces such a page; the refusal reports the defect.

An approximate `similarTo(..., { approximate: true })` pages the candidates its own `execute()`
returns, including a short result where the backend's filtered approximate search can under-fill
(`backend.capabilities.vector.filteredApproximateSearch.guaranteesFullPage` is `false`). That
needs a search that returns the same candidates on every run, which
`backend.capabilities.vector.repeatableApproximateSearch` declares: the backend's own
declaration, which a backend may set over its strategy's (a `capabilities.vector` override), is the
one every paged statement and every search nested in it is checked against. sqlite-vec is always
repeatable (its KNN takes tied neighbors in its storage order rather than by node id). pgvector is
repeatable for an unchanged plan (`holds: "for-unchanged-plan"`): the planner can switch between
the index scan and an exact scan, and `hnsw.ef_search`, `ivfflat.probes` and the other index
search settings change which candidates an index scan reads. Read every page of an approximate
pgvector walk with the same vector indexes, planner statistics, planner and index search settings
and `efSearch` (`holdConstant` lists them); a walk that changes one between pages can skip or
repeat rows, and nothing detects it.
libSQL's DiskANN is not: `vector_top_k` starts each search from a randomly chosen node, so two
`execute()` calls of one approximate search can return different neighbors, and `paginate()`,
`page()` and `stream()` refuse it with an `UnsupportedBackendCapabilityError` whose
`details.capability` is `vector.repeatableApproximateSearch`. Drop `approximate` to page the exact
search there. A vector strategy whose engine form is exact (`searchIsExact`) never retrieves
approximately, so paging its search is never refused for repeatability.

**Writes between pages.** Each page runs the search again. Without writes between pages the walk is
exact. A write that changes which rows match, or how relevant they are, gives a weaker guarantee
than keyset pagination of a query without a search. A vector distance and a PostgreSQL
`ts_rank_cd` rank depend only on their own row, so a row that stays unchanged keeps its place as it
would in ordinary keyset paging, except that a write can move rows into or out of the top `k`.
SQLite's BM25 rank depends on statistics of the whole index, and a hybrid score on each row's rank
among the candidates, so a write anywhere in the searched rows can move unchanged rows across a
page boundary: such a row can be skipped or read twice. Restart from the first page when a walk
must reflect one state of the data.

A query in the default `current` mode also reads each page at the time that page runs, so a row
whose `validFrom` or `validTo` falls between two pages enters or leaves the candidates exactly as
a write would, with no write at all. Read the walk at one instant with `.temporal("asOf", instant)`
when rows carry validity windows that can open or close during it.

**Refused cursors.** A search's cursor records the search it was issued for, as the graph and
backend resolve it: the graph, each predicate's query text or embedding, `k`, minimum score and
approximate retrieval, the strategy that ranks it, each searched kind's metric (the one requested,
else the one its embedding slot declares), the slot's dimensions and index type, the language a
full-text query is parsed in, and the hybrid fusion constants with their defaults applied. A
hybrid score fuses each match's rank among the candidates of each leg, so a hybrid search's cursor
also records what decides those candidates for each alias a leg searches: the query's start and the
traversals that lead to that alias, the filters on each of their aliases, the temporal mode and a recorded-time read. A
hybrid cursor resumed under another candidate filter is refused. A full-text rank and a vector
distance do not depend on which other rows are candidates, so a full-text or vector search's
cursor, like a cursor of a query without a search, does not record its filters and reads the rows
after its own position under another filter. A
strategy is identified by its `name`, so a custom strategy that changes how it ranks should change
its `name` too, or its old cursors are accepted.
`paginate()` and `page()` refuse a cursor issued for another search, over another graph or under
another resolved configuration, for a query without a search, or by another backend dialect, a
search query's cursor issued by a release before relevance keys
were part of the cursor, and a cursor whose relevance value is not one the backend renders or is
outside the range its key type holds, with a `ValidationError` whose issue `code` is
`SEARCH_CURSOR_MISMATCH`. Start again without a cursor. The search is recorded as a 128-bit
digest. A query without a search issues the same cursors as before.

On every query, a cursor value that is not a value of its field (a string for a numeric field, an
object for a string field), or that the field's predicate operand contract refuses (anything but a
32-bit integer for `meta.version`, anything but a canonical UTC instant for a timestamp such as
`meta.createdAt` or a date property), is refused with a `ValidationError` before the query reaches
the database. Every form a terminal has issued is a value: a Boolean key accepts `true`/`false` and
the `0`/`1` that SQLite's and libSQL's `store.batchOnce()` issue it as, and a timestamp key accepts
the text with the session's UTC offset (`2024-01-01T19:04:05.678-08:00`, or an offset with
seconds such as `+00:09:21`, which a zone's local mean time gives a date before the zone adopted
standard time) that PostgreSQL's `store.batchOnce()` issues it as, or the rendering a PostgreSQL
driver returns, compared as the instant it names. The year is the instant's in UTC, not the text's: a
session zone east of UTC renders the last hours of 9999 in year 10000
(`10000-01-01T10:00:00+14:00` in `Pacific/Kiritimati`), and one west of it renders the first hours of
year 1 as `0001 BC`, and both are accepted. On PostgreSQL, whose text
cannot hold a NUL character, a cursor whose text holds one (in an `orderBy()` value, an id or a
hybrid search's node-id tiebreak) is refused the same way; SQLite's text can hold one, so it pages
there. A cursor whose text holds a lone UTF-16 surrogate, which no database stores or returns, is
refused on every dialect.

**A property of unknown type.** A property whose type is neither a string, a number, a Boolean nor a
date (a `z.union([z.string(), z.number()])`, say) is ordered by the value a comparison reads: its text
on PostgreSQL, and its JSON value (numbers before text) on SQLite. Every page of a query ordered by
one sorts its rows as `execute()` does, whichever fields the query selects. A search's cursor carries
the key as the statement sorts it. A query without a search keeps the cursor it always issued, which
holds the row's JSON value, so on PostgreSQL a number whose JSON form is not its text (`1e21`, whose
text is `1000000000000000000000`) resumes from the JSON form and can skip a row whose text sorts
between the two.

### Recursive traversals are not paginated

`paginate()`, `page()` and `stream()` refuse a query with a recursive traversal (`recursive()`,
`parts()` or `wholes()`) with a `ConfigurationError` whose `details.code` is
`RECURSIVE_PAGINATION_UNSUPPORTED`. The refusal is the same on every backend and happens before
any statement runs, including for `recursive({ maxHops: 1 })`. `parts()` and `wholes()` with
`maxHops: 1` and neither `depth` nor `path` are the exception: they compile to a fixed one-hop step,
not a recursive one, so they page and stream like `traverse()`. See
[Paging direct parts](/queries/recursive#paging-direct-parts).

A recursive traversal fans one start node out into rows that have no single edge to extend the
start node's keys with, so a cursor can only name the start node. The next page would resume after
that node and lose the rows of it not yet returned. Paging one start node at a time does not avoid
this, because a single start node's rows are exactly the ones that straddle a page boundary.

To read a recursive walk in bounded pieces, either:

- Read it with `execute()` and a bound you choose: `.limit(n)` on the query, or
  `recursive({ maxHops })` to bound the walk itself.
- Page the start nodes in a query without the recursive traversal, then run the recursive walk for
  each page of start nodes:

```typescript
const startNodes = store
  .query()
  .from("Person", "p")
  .orderBy("p", "name", "asc")
  .select((ctx) => ctx.p.id);

let after: string | undefined;
do {
  const page = await startNodes.paginate({
    first: 50,
    ...(after === undefined ? {} : { after }),
  });
  const reachable = await store
    .query()
    .from("Person", "p")
    .whereNode("p", (p) => p.id.in(page.data))
    .traverse("knows", "e")
    .recursive({ maxHops: 3 })
    .to("Person", "friend")
    .select((ctx) => ({ from: ctx.p.id, friend: ctx.friend.name }))
    .execute();
  // handle `reachable`
  after = page.nextCursor;
} while (after !== undefined);
```

## Streaming

For very large datasets, use streaming to process results without loading everything into memory.

### stream()

```typescript
const stream = store
  .query()
  .from("Event", "e")
  .select((ctx) => ctx.e)
  .orderBy("e", "meta.createdAt", "desc") // ORDER BY required
  .stream({ batchSize: 1000 });

// Process results as they arrive
for await (const event of stream) {
  console.log(event.title);
  await processEvent(event);
}
```

### Batch Size

The `batchSize` option controls how many records are fetched per database query:

```typescript
// Smaller batches: Lower memory usage, more database queries
.stream({ batchSize: 100 })

// Larger batches: Higher memory usage, fewer database queries
.stream({ batchSize: 5000 })

// Default is 1000
.stream()
```

### Streaming with Processing

```typescript
async function exportAllUsers(): Promise<void> {
  const stream = store
    .query()
    .from("User", "u")
    .whereNode("u", (u) => u.status.eq("active"))
    .select((ctx) => ({
      id: ctx.u.id,
      email: ctx.u.email,
      name: ctx.u.name,
    }))
    .orderBy("u", "id", "asc")
    .stream({ batchSize: 500 });

  let count = 0;
  for await (const user of stream) {
    await exportToExternalSystem(user);
    count++;
    if (count % 1000 === 0) {
      console.log(`Exported ${count} users...`);
    }
  }
  console.log(`Export complete: ${count} users`);
}
```

## Batch Execution

When independent reads must share one database round trip, use `store.batchOnce()`.
It embeds each read as a CTE and returns the independently typed results in input order. Fluent
queries preserve explicit ordering even when the sort field is not selected. The callback's scoped
builder creates batch-scoped composable graph reads without adding parallel `*Query` methods to the
executing Store API:

```typescript
const [people, neighbors, neighborhood] = await store.batchOnce((read) => [
  store.query().from("Person", "p").select((ctx) => ctx.p),
  read.neighbors(person, { edges: ["knows"], limit: 5 }),
  read.subgraph(person, { edges: ["knows"], maxDepth: 2 }),
]);
```

The callback can also return `roots.map(...)`, a singleton, or an empty array. A nonempty batch is
one statement with no sequential fallback; an empty batch executes no SQL. At most 500 reads may be
planned, and the combined statement must fit the backend's bind-parameter budget. Every response is
materialized as JSON rather than streamed, so bound each member's result explicitly. Response size
is data-dependent; TypeGraph neither estimates it nor imposes a response-byte cap before execution.

For several independent subgraphs, use the runtime-array form to collapse their database round
trips into one statement:

```typescript
const subgraphs = await store.batchOnce((read) =>
  roots.map((root) =>
    read.subgraph(root, {
      edges: ["knows"],
      maxDepth: 2,
      project: { nodes: { Person: ["name"] } },
    }),
  ),
);
```

When compatible subgraphs have substantially overlapping neighborhoods and project meaningful payloads,
opt into deduplicated entity payloads:

```typescript
const subgraphs = await store.batchOnce(
  (read) =>
    roots.map((root) =>
      read.subgraph(root, {
        edges: ["knows"],
        maxDepth: 2,
        project: { nodes: { Person: ["name", "profile"] } },
      }),
    ),
  { shareSubgraphs: true },
);
```

The option groups only compatible subgraph reads and hydrates a shared entity once while preserving
an independent result object for every request. The default remains independent subgraph plans in
the same one statement. Sharing adds membership and reconstruction overhead, so enable it for
measured overlap and payload shapes rather than assuming it is universally faster. See
[shared subgraph examples](/performance/overview#choosing-shared-subgraphs) for overlapping
biographies, disjoint neighborhoods, and identity-only results with different tradeoffs.

Tuple members may use different roots, edge sets, depths, windows, and projections when a page
needs heterogeneous neighborhoods:

```typescript
const [social, employment] = await store.batchOnce((read) => [
  read.subgraph(person, {
    edges: ["knows"],
    maxDepth: 2,
    edgeWindows: { knows: { limit: 20 } },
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

The one-statement guarantee reduces round trips, which is often valuable for remote databases.
Compatible subgraph reads use one origin-keyed recursive traversal in either payload mode,
keeping planner overhead bounded as the root count grows. By default each request carries its own
entity payloads. The explicit `shareSubgraphs` option sends overlapping entities once with request
memberships. Incompatible options still require separate plans.
The default mode aggregates JSON separately for each request, preserving the per-request JSON
value size limit. Shared payloads aggregate each compatible group into one JSON value.

On PostgreSQL, a batch may contain at most 25 independent recursive plans in total. Each emitted
fluent `.traverse(...).recursive()` stage consumes one slot, including stages inside chained
traversals, set operations, projections, and relations. Each compatible subgraph group consumes
one slot after its roots are combined. Historical identity expansion (`includeIdentityMembers`
with `asOf` or `recordedAsOf`) also consumes one slot per emitted ledger reconstruction, even in
an otherwise nonrecursive traversal. A recursive stage with historical identity expansion
therefore consumes two slots. Current identity expansion uses the maintained closure and consumes
no extra slots. Reads without emitted recursion, including single-hop recursion lowered to a
fixed traversal, consume no slots.

A batch over this budget throws `ConfigurationError` before issuing SQL. The error details report
`recursivePlans`, `subgraphPlans`, `queryPlans`, and `maxRecursivePlans`. `queryPlans` counts
recursive plans emitted by relational reads, including historical identity reconstruction. Use
matching subgraph options or split reads into explicit `batchOnce()` calls. If one composed read
alone exceeds the budget, simplify it or run it directly with `.execute()`; splitting the batch
cannot reduce that read's count. Standalone `.execute()` does not impose this batch budget.
`shareSubgraphs: true` does not combine incompatible subgraphs or fluent recursive queries. This
planner budget is PostgreSQL-specific; the portable 500-read cap and each backend's bind budget
still apply. `batchOnce()` never silently chunks a batch or executes it sequentially.

Use `store.batch()` when the batch includes queued edge collection `batchFind*` reads or when
sequential execution is the intended connection profile.

`batch()` does not batch round trips. The portable guarantee is that at most one query is in flight
at a time — at least one statement each, and two for a query whose selective-field mapping falls
back after its statement has already run. On a SQL backend with transactions it frames them with
`begin`/`commit`, putting a networked one at N+2 round trips **at best**; Durable Objects use an
ambient storage transaction with no framing, and without transactions there is no framing at all.
Connection reuse is the adapter's business either way.

Whole-node, whole-edge, and spread selections detected during planning use a full fetch from
the start. A selector branch that depends on actual row values can still trigger the fallback.

It will not merge arbitrary promises or collection calls. Use fluent queries or the callback's
`read.neighbors()`, `read.countNeighbors()`, and `read.subgraph()` methods when independent result
shapes must share its one statement. Other alternatives are a `.traverse()` chain,
`store.neighbors()` or `store.countNeighbors()` (one statement each), `store.subgraph()` (2
statements on SQLite, 3 on PostgreSQL), or `getByIds()` /
`bulkFindByIndex()`, which are chunked rather than fixed-cost.
Direct `store.subgraph()` and batch-scoped `read.subgraph()` share validation, traversal,
projection, and result semantics. The call context selects the physical execution contract: the
direct read uses backend-tuned hydration, while the batch-scoped read is embedded into the batch's
single statement.

It is also **not** a snapshot: PostgreSQL defaults to read-committed isolation, so a later query can
observe a commit the earlier ones did not. When several reads need one stable snapshot, run
`tx.query()`, `tx.neighbors()`, `tx.countNeighbors()`, `tx.subgraph()`, or `tx.batchOnce()` inside
`store.transaction(fn, { isolationLevel: "repeatable_read" })`. These reads are bound to the open
transaction and see its earlier uncommitted writes. Transactions require a backend with interactive
transaction support; a history-enabled store on PostgreSQL additionally requires
`accessMode: "read_only"` for a read-only transaction.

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

Each query preserves its own projection, filtering, sorting, and pagination. Results are returned
as a typed tuple matching the input order.

Edge collection `batchFind*` methods also return `BatchableQuery` and can be mixed freely with
fluent queries — each still costs its own statement:

```typescript
const [skills, employer] = await store.batch(
  store.edges.hasSkill.batchFindFrom(alice),
  store.edges.worksAt.batchFindFrom(alice),
);
```

**vs `Promise.all`**: workload- and adapter-dependent in both directions. `Promise.all` overlaps its
queries against a pool with idle capacity, but it does not necessarily hold N connections, and
against a single client or a saturated pool it queues. `batch()` keeps at most one query in flight,
so it pays the sum of their latencies — but it can still come out ahead where connection
acquisition dominates. Measure rather than assume.
**vs `transaction()`**: `batch()` may open an internal transaction only to serialize its statements.
Use `transaction()` when reads must share an explicit isolation level or see writes made earlier in
the callback. Its context supports fluent and set-oriented reads; `tx.batchOnce()` still emits
exactly one statement.

See [Batch Query Execution](/schemas-stores#batch-query-execution) for full API reference.

## Prepared Queries

Prepared queries let you build and structurally validate a query's AST once — so a malformed query
fails fast, before the first `.execute()` — and execute it many times with different parameter
values.

### `param(name)`

Use `param()` to declare a named placeholder inside any predicate position:

```typescript
import { param } from "@nicia-ai/typegraph";
```

### `prepare()`

Call `.prepare()` on an executable query to build and validate the AST once. Returns a
`PreparedQuery<R>` that can be executed with different bindings. The statement is compiled once into
a cached template and reused by every `.execute()` call — see
[Prepared query SQL compilation](#prepared-query-sql-compilation) below for how that stays fresh.

```typescript
const findByName = store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.eq(param("name")))
  .select((ctx) => ctx.p)
  .prepare();

// Execute with different bindings
const alices = await findByName.execute({ name: "Alice" });
const bobs = await findByName.execute({ name: "Bob" });
```

### Parameterized Bounds

Parameters work anywhere a scalar value is accepted:

```typescript
const findByAge = store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.age.between(param("minAge"), param("maxAge")))
  .select((ctx) => ctx.p)
  .prepare();

const youngAdults = await findByAge.execute({ minAge: 18, maxAge: 25 });
const seniors = await findByAge.execute({ minAge: 65, maxAge: 120 });
```

`prepared.execute(bindings)` validates bindings strictly: all declared parameters must be
provided, and unknown binding keys are rejected.

### Supported Positions

`param()` works with any scalar predicate:

| Predicate                   | Example                                   |
| --------------------------- | ----------------------------------------- |
| `eq` / `neq`                | `p.name.eq(param("name"))`                |
| `gt` / `gte` / `lt` / `lte` | `p.age.gt(param("minAge"))`               |
| `between`                   | `p.age.between(param("lo"), param("hi"))` |
| `contains`                  | `p.name.contains(param("substr"))`        |
| `startsWith` / `endsWith`   | `p.name.startsWith(param("prefix"))`      |
| `like` / `ilike`            | `p.email.like(param("pattern"))`          |

`in()` and `notIn()` take a list-valued parameter — the **whole** list, not individual elements:

```typescript
const byIds = store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.id.in(param("ids")))
  .select((ctx) => ctx.p)
  .prepare();

await byIds.execute({ ids: ["a", "b", "c"] });
await byIds.execute({ ids: ["d"] });
```

The list is bound as a single parameter that the database unpacks, so the compiled SQL text does
not depend on the list's length: one statement serves every arity, and a list of ten thousand ids
still costs one bound parameter rather than blowing past the engine's bind limit. An empty list is
valid — `in([])` matches nothing, `notIn([])` matches everything.

Every element must be the field's type, and numbers must be finite. A mixed list — `[1, "a"]` bound
against a number field — is rejected with a `ConfigurationError` before it reaches the database, on
every backend, as is `NaN` or `Infinity`. This matches the literal form, which already refuses a
mixed list, and it is what keeps the two backends in step: left unchecked, PostgreSQL would fail
casting while SQLite silently matched nothing.

:::caution
A `param()` sitting among the **elements** of a literal list — `p.name.in(["Alice", param("other")])` —
is rejected with an `UnsupportedPredicateError`. Bind the whole list instead.
:::

### Prepared Query SQL Compilation

`.prepare()` builds and validates the AST once. On a backend that can compile and run raw SQL text
(both the SQLite and PostgreSQL backends can), the statement is then compiled **once** into a cached
template and reused by every `.execute()` call.

The subtlety a cache like that has to survive is freshness: a "current" (live) read filters on
temporal validity as of the instant it runs, so caching a compiled statement that had a concrete
"now" baked into it would freeze that instant for the prepared query's entire lifetime — hiding
every row created after `.prepare()` from every subsequent call. The template therefore reserves the
read instant as a **placeholder** rather than a value, and each `.execute()` fills it with a fresh
instant alongside the call's own bindings. Nothing about the statement's text depends on either.

Two cases fall back to substituting parameters into the AST and compiling through the standard path
on every call — same results and the same freshness guarantee, without the cached-template fast
path:

- `executeRaw` is unavailable (a custom or async backend).
- The statement's execution semantics ride on the compiled SQL object rather than its text, which no
  amount of `executeRaw` support changes. **Approximate vector search**
  (`similarTo(..., { approximate: true })`) carries the engine's iterative-scan wrapper, and
  `store.subgraph()` on PostgreSQL forces a custom plan for its (kind, id)-array fetches. Flattening either
  to cacheable text would drop the behavior it depends on, so both are excluded deliberately.

## Query Debugging

### toAst()

Get the query AST for inspection:

```typescript
const builder = store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.status.eq("active"))
  .select((ctx) => ctx.p);

const ast = builder.toAst();
console.log(JSON.stringify(ast, null, 2));
```

### compile()

Use `toSQL()` to render SQL for the Store's configured dialect without
executing it:

```typescript
const compiled = builder.toSQL();
console.log("SQL:", compiled.sql);
console.log("Parameters:", compiled.params);
```

For adapter and tooling authors, `builder.compile()` returns TypeGraph's
database-independent `CompiledSelectSql` fragment. It can be passed to a
`GraphBackend` or rendered explicitly with `renderSqlite()` or
`renderPostgres()`. It is intentionally not a Drizzle `SQL` object.

Useful for:

- Debugging query behavior
- Understanding performance characteristics
- Building custom query executors

## Ordering Requirements

Both `paginate()` and `stream()` require an `orderBy()` clause, except on a full-text, vector or
hybrid query, which is ordered by relevance (see
[Paging a full-text, vector or hybrid query](#paging-a-full-text-vector-or-hybrid-query)):

```typescript
// Required for pagination
.orderBy("p", "name", "asc")
.paginate({ first: 20 });

// Required for streaming
.orderBy("e", "meta.createdAt", "desc")
.stream();
```

### Stable Ordering

Cursor pagination and streaming automatically append the keys that identify one result row, so a
sort that ties never skips or repeats a row at a page boundary. For the start node that is
`id ASC`, or `kind ASC` and `id ASC` for a multi-kind source. Each traversal then adds the `id` of
the edge it matched: one start node that fans out into several rows, two parallel edges
between the same pair of nodes, and several rows that reach one intermediate node of a multi-hop
traversal, page as distinct rows. Existing caller-specified identity ordering
is preserved, and order keys may read any alias in the query: the start node, a traversed node, or
an edge. Offset pagination needs an explicit total ordering.

A cursor encodes the full key list, so a cursor saved from a traversal query before these edge keys
were appended is refused; restart that pagination from the first page.

For deterministic offset pagination of one kind, include `id` in your ordering:

```typescript
.orderBy("p", "name", "asc")
.orderBy("p", "id", "asc")    // Ensures stable ordering
```

## Real-World Examples

### Paginated API Endpoint

```typescript
async function listUsers(cursor?: string, limit = 20) {
  const query = store
    .query()
    .from("User", "u")
    .whereNode("u", (u) => u.status.eq("active"))
    .select((ctx) => ({
      id: ctx.u.id,
      name: ctx.u.name,
      email: ctx.u.email,
    }))
    .orderBy("u", "meta.createdAt", "desc")
    .orderBy("u", "id", "desc");

  const result = cursor
    ? await query.paginate({ first: limit, after: cursor })
    : await query.paginate({ first: limit });

  return {
    users: result.data,
    nextCursor: result.nextCursor,
    hasMore: result.hasNextPage,
  };
}
```

### Batch Processing

```typescript
async function processAllOrders() {
  const stream = store
    .query()
    .from("Order", "o")
    .whereNode("o", (o) => o.status.eq("pending"))
    .select((ctx) => ctx.o)
    .orderBy("o", "meta.createdAt", "asc")
    .stream({ batchSize: 100 });

  for await (const order of stream) {
    try {
      await fulfillOrder(order);
      await store.nodes.Order.update(order.id, { status: "fulfilled" });
    } catch (error) {
      console.error(`Failed to process order ${order.id}:`, error);
    }
  }
}
```

### Infinite Scroll

```typescript
function useInfiniteUsers() {
  const [users, setUsers] = useState<User[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [hasMore, setHasMore] = useState(true);

  async function loadMore() {
    const result = await store
      .query()
      .from("User", "u")
      .select((ctx) => ctx.u)
      .orderBy("u", "name", "asc")
      .paginate({
        first: 20,
        ...(cursor === undefined ? {} : { after: cursor }),
      });

    setUsers((prev) => [...prev, ...result.data]);
    setCursor(result.nextCursor);
    setHasMore(result.hasNextPage);
  }

  return { users, loadMore, hasMore };
}
```

## Next Steps

- [Order](/queries/order) - Ordering and limiting results
- [Shape](/queries/shape) - Output transformation
- [Overview](/queries/overview) - Query categories reference
