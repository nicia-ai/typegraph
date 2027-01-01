---
title: Indexes
description: Define and create indexes for TypeGraph queries
---

TypeGraph stores node and edge properties in a JSON `props` column. When you filter or order by
JSON properties at scale, you typically need **expression indexes** on those JSON paths.

TypeGraph includes built-in indexes for common access patterns (lookups by ID, edge traversals,
temporal filtering), but application-specific indexes are up to you.

The `@nicia-ai/typegraph/indexes` entrypoint provides:

- **Type-safe index definitions** for node and edge schemas
- **Dialect-specific DDL generation** for PostgreSQL and SQLite
- **Drizzle schema integration** so drizzle-kit can generate migrations
- **Profiler integration** so recommendations account for indexes you already have

## Quick Start (Drizzle / drizzle-kit)

Define your indexes once and pass them into the Drizzle schema factories:

```ts
import { defineEdge, defineNode } from "@nicia-ai/typegraph";
import { createPostgresTables } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { andWhere, defineEdgeIndex, defineNodeIndex } from "@nicia-ai/typegraph/indexes";
import { z } from "zod";

const Person = defineNode("Person", {
  schema: z.object({
    email: z.string().email(),
    name: z.string(),
    createdAt: z.date(),
    isActive: z.boolean().optional(),
  }),
});

const worksAt = defineEdge("worksAt", {
  schema: z.object({
    role: z.string(),
  }),
});

export const personEmail = defineNodeIndex(Person, {
  fields: ["email"],
  unique: true,
  coveringFields: ["name"],
  where: (w) => andWhere(w.deletedAt.isNull(), w.isActive.eq(true)),
});

export const worksAtRoleOut = defineEdgeIndex(worksAt, {
  fields: ["role"],
  direction: "out",
  where: (w) => w.deletedAt.isNull(),
});

// drizzle-kit will include these indexes in generated migrations
export const typegraphTables = createPostgresTables(
  {},
  {
    indexes: [personEmail, worksAtRoleOut],
  },
);
```

For SQLite, use `createSqliteTables`:

```ts
import { createSqliteTables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

export const typegraphTables = createSqliteTables(
  {},
  {
    indexes: [personEmail, worksAtRoleOut],
  },
);
```

## Node Indexes

`defineNodeIndex(nodeType, config)` creates an index definition for node properties and TypeGraph
system columns.

**Key options:**

- `keys`: ordered node B-tree keys with an explicit direction. Property and system-column keys can
  be interleaved to match a complete query order. This node-only option is mutually exclusive with
  `fields` and `keySystemColumns`, and does not define a `bulkFindByIndex` lookup key.
- `fields`: JSON property paths used for filtering/ordering (B-tree expression keys). Optional if
  `keys`, `coveringFields`, or `keySystemColumns` supply the key instead.
- `coveringFields`: additional properties frequently selected with the same filters. These become
  additional index keys to enable index-only reads when combined with smart select.
- `keySystemColumns`: system columns (e.g. `"id"`) to include in the key, after the `scope` prefix
  and before `fields`. See [Keying on system columns](#keying-on-system-columns-keysystemcolumns).
  Rejects `"id"` combined with `unique: true` — every node's `id` is already unique per row, so a
  unique index keyed on `id` plus other columns can never enforce a meaningful constraint across
  those other columns.
- `unique`: create a unique index.
- `scope`: prefixes index keys with TypeGraph system columns (default is `"graphAndKind"`).
- `where`: partial index predicate (portable DSL, compiled per dialect).

:::note[Covering fields vs PostgreSQL INCLUDE]
TypeGraph properties live inside `props`, so indexes are built on expressions. PostgreSQL `INCLUDE`
does not support expressions, so `coveringFields` are implemented as additional index keys rather
than an `INCLUDE (...)` clause.

Because `coveringFields` become index keys, they:

- Increase index size (more key data)
- Affect index ordering (can help `ORDER BY`, but changes sort/range behavior)
- Must be maintained on writes like any other key

:::

Field ordering emits the database's native `NULLS FIRST` / `NULLS LAST` suffix. This keeps the
primary sort expression aligned with a matching B-tree expression index. PostgreSQL and SQLite
still choose plans from their statistics and the full query shape, so confirm important queries
with `EXPLAIN`; an applicable index does not guarantee that every data distribution will use it.

### Directed node keys

Use `keys` when the direction and interleaving of the B-tree keys must match a query's complete
ordering. Scope columns remain first, keys retain declaration order, and `coveringFields` remain
last:

```ts
const newestPerson = defineNodeIndex(Person, {
  keys: [
    { field: "createdAt", direction: "desc" },
    { system: "id", direction: "asc" },
  ],
  coveringFields: ["name"],
});

const page = await store
  .query()
  .from("Person", "person")
  .select((fields) => ({ name: fields.person.name }))
  .orderBy("person", "createdAt", "desc")
  .orderBy("person", "id", "asc")
  .paginate({ first: 50 });
```

The resulting key order is `(graph_id, kind, createdAt DESC, id ASC, name)`. In the first version,
`keys` is supported for node B-tree indexes only and refuses
`unique: true`. It intentionally does not participate in `bulkFindByIndex`: that operation probes
the equality lookup fields declared through `fields`, while `keys` describes physical ordering.
Use a separate legacy `fields` index when the same graph also needs keyed candidate lookup.

### Nested JSON Paths

For top-level properties, use the field name:

```ts
defineNodeIndex(Person, { fields: ["email"] });
```

For nested properties inside `props`, use a JSON pointer:

```ts
defineNodeIndex(Person, { fields: ["/metadata/priority"] });
```

You can also pass pointer segments:

```ts
defineNodeIndex(Person, { fields: [["metadata", "priority"] as const] });
```

### Index Scope

Index `scope` controls which TypeGraph system columns are prefixed ahead of your JSON keys:

- `"graphAndKind"` (default): prefixes with `(graph_id, kind)` to match most TypeGraph queries.
- `"graph"`: prefixes with `graph_id` only (rare; useful for cross-kind queries within a graph).
- `"none"`: no system prefix (rare; usually only correct for global queries).

On PostgreSQL, an index that reads a date property covers only the kind it is declared on, whatever
its `scope`. See [Limitations](#limitations).

### Keying on system columns (`keySystemColumns`)

`fields` and `coveringFields` only ever reference your schema's own properties, and `scope` only
ever prefixes `graph_id`/`kind` — neither can put a system column like `id` into the index **key**.

Some query shapes need that. A reverse traversal — `.traverse("hasCreator", { direction: "in"
}).to("Post", "post")` — compiles a join on the target node's own `id` (`n.id = e.from_id`). If you
also filter, sort, or select a prop on that same node (say `creationDate`), a covering index needs
`id` in its key to match that join — `graph_id`/`kind` and `creationDate` alone aren't enough,
because the index can't be chosen for an `id`-equality join it doesn't cover.

```ts
const postRecent = defineNodeIndex(Post, {
  keySystemColumns: ["id"],
  coveringFields: ["creationDate"],
});
// -> CREATE INDEX ... ON typegraph_nodes (graph_id, kind, id, (props #>> ARRAY['creationDate']))
```

**Validation:**

- Node indexes only. Rejects edge-only system columns (`fromKind` / `fromId` / `toKind` / `toId`).
- Rejects a column already implied by `scope` (e.g. `graph_id` when `scope: "graphAndKind"`).
- Not supported with `method: "gin" | "trigram"` (same restriction as `coveringFields`).

## Edge Indexes

`defineEdgeIndex(edgeType, config)` works the same way as node indexes, with one extra option:

- `direction`: `"out" | "in" | "none"` (default `"none"`). When set, the index keys are prefixed
  with the join key used by traversal queries (`from_id` for `"out"`, `to_id` for `"in"`).

This makes it easy to create indexes that match `.traverse()` patterns.

**When to use `direction`:**

- `"out"`: optimize outbound traversals that join on `from_id` (start node → edges).
- `"in"`: optimize inbound traversals that join on `to_id` (end node → edges).
- `"none"`: for edge queries not anchored by a traversal join key (less common).

## Number and boolean indexes on PostgreSQL

All kinds share one table, and PostgreSQL reads a number or boolean property by converting its stored
text, which fails on other text. An index that reads such a property, as a key, as a covering field or
in its `where`, therefore converts only values that are stored with that type:

```sql
CREATE INDEX idx_product_price ON typegraph_nodes (graph_id, kind, (
  CASE WHEN jsonb_typeof(props #> ARRAY['price']) = 'number'
       THEN (props #>> ARRAY['price'])::numeric END
));
```

Another kind can store text in a property of the same name, and the index still covers every kind, so
it also serves queries on a supertype. Queries read each property that a declared number or boolean
index reads through the same expression. An index or a query you write by hand needs exactly this
expression too.

PostgreSQL spends more time on this expression than on a bare conversion. You notice it only where a
query tests very many rows: counting 47,500 nodes by an equality that most of them match took 34 ms
instead of 23 ms. Looking up rows through the index is as fast as before.

### Rebuilding number and boolean indexes on PostgreSQL

:::caution
After you upgrade from 0.77 or earlier, **queries do not use your existing number and boolean indexes
until you rebuild them**. On 100,000 nodes, an equality query went from under 1 ms to about 40 ms.
:::

Releases up to 0.77 built these indexes from a bare conversion, which also made a write fail with
`invalid input syntax for type numeric` (or `boolean`) when another kind stored text in a property of
the same name. Results stay correct before the rebuild, but the queries are slow and those writes keep
failing. Nothing is dropped or rebuilt automatically: `store.materializeIndexes()` reports each such
index as `failed`, with an error that names the index and the steps. Opening a store does not check
them. `evolve(..., { eager: {} })` builds indexes too, so it throws `EagerMaterializationError` after
its schema commit while an outdated index remains. Indexes that read only strings or dates, and all
indexes on SQLite, are not affected.

Find the indexes:

```sql
SELECT indexname, indexdef FROM pg_indexes
WHERE tablename IN ('typegraph_nodes', 'typegraph_edges')
  AND (indexdef LIKE '%::numeric%' OR indexdef LIKE '%::boolean%')
  AND indexdef NOT LIKE '%jsonb_typeof%';
```

To rebuild without a slow period, build the new index before the new version serves traffic. For each
index:

1. Rename the old one. The running release keeps using it, because PostgreSQL matches an index by its
   expression and not by its name:

   ```sql
   ALTER INDEX "idx_product_price" RENAME TO "idx_product_price_old";
   ```

2. Call `store.materializeIndexes()` from the new version, for example in a deployment step. It builds
   every declared index that is missing, without blocking writes.
3. Deploy the new version everywhere, then drop the old index, outside a transaction. Until you do, it
   keeps refusing text from other kinds:

   ```sql
   DROP INDEX CONCURRENTLY "idx_product_price_old";
   ```

If a slow period is acceptable, deploy first, run `DROP INDEX CONCURRENTLY "idx_product_price"`, then
call `store.materializeIndexes()`.

If you manage the schema with drizzle-kit, generate a migration, which should replace these indexes
with the new expression. Check it before you run it: a plain `CREATE INDEX` blocks writes to the table
while it builds.

## Long text in B-tree indexes on PostgreSQL

All node kinds share one table, and all edge kinds share another. A B-tree index on a text property
therefore covers the rows of **every** kind, not only the kind that declares it. PostgreSQL limits how
long an indexed value can be, so an index on `Tag.body` also refuses a long `Article.body`:

```ts
const tagBody = defineNodeIndex(Tag, { fields: ["body"] });

// Article declares no index, but this throws IndexRowTooLargeError:
await store.nodes.Article.create({ body: longText });
```

PostgreSQL compresses a long value before it checks the limit, so the length that fails depends on the
text. In local measurements, ordinary English prose was accepted at 4,000 characters and refused from
about 5,000, and random text was refused from about 2,700. Very repetitive text was accepted at 60,000.
Treat these as rough sizes, not as limits to rely on.

The same applies to edge indexes and to `coveringFields`. Number, boolean and date keys are always short.
SQLite has no such limit.

### If the long text belongs to another kind

Limit the index to the kind that declares it:

```ts
const tagBody = defineNodeIndex(Tag, {
  fields: ["body"],
  where: (w) => w.kind.eq("Tag"),
});
```

With this index, a 40,000-character `Article.body` was accepted, and an equality query on `Tag` still
used the index. The limit is not the default because it has costs:

- A query on a supertype that expands to several kinds cannot use the index. It returns the same rows,
  but it needs another way to find them.
- PostgreSQL does not use the statistics it collects for a partial index, so its row estimates for the
  indexed property can be worse, and so can the plans of larger queries.
- A `unique` index with `scope: "graph"` or `"none"` compares only the rows of its own kind.

Leave an index unlimited if no other kind stores long text under the same property name.

### If the long text belongs to the declaring kind

No B-tree index can hold the value, so limiting the index does not help. Replace it with one that fits
your queries:

- [Full-text search](/fulltext-search) with `searchable()`, to search for words.
- [`method: "trigram"`](#trigram-indexes-substring-and-case-insensitive-matching--postgresql-only), for
  substring matches. It accepted a text of a million characters. It does not serve equality or `orderBy()`.
- For equality, store a hash of the text in a short property and index that.

### Changing an index that already exists

Adding `where` does not change the generated name of the index, and TypeGraph never drops an index by
itself. Until you drop the old index, writes keep failing and `store.materializeIndexes()` reports it as
`failed` with "already materialized with a different signature". To replace it:

1. Add `where` to the declaration and deploy it.
2. Drop the old index, outside a transaction. Queries that used it are slow until step 3 is done:

   ```sql
   DROP INDEX CONCURRENTLY "idx_tg_node_tag_body_…";
   ```

3. Call `store.materializeIndexes()`. It builds the limited index without blocking writes.

To avoid the slow period, give the limited index an explicit `name`. `materializeIndexes()` then builds it
beside the old one, and you drop the old one afterwards.

If rows with long text exist before you first build an unlimited index, `materializeIndexes()` reports it
as `failed` with the same `IndexRowTooLargeError`. No index is in use then, so add `where` and call it
again. There is nothing to drop.

### What the error tells you

[`IndexRowTooLargeError`](/errors#indexrowtoolargeerror) names the index, the kind that declares it, the
property, and what to change. For values over about 8 kB, PostgreSQL does not say which index refused
them. The error then lists the declared indexes that may have.

## Partial Indexes (WHERE)

Use `where` to create partial indexes with a small, typed predicate DSL.

System columns are available (e.g. `deletedAt`, `createdAt`, `fromId`), as well as your schema
properties (e.g. `email`, `role`).

```ts
import { andWhere, defineNodeIndex } from "@nicia-ai/typegraph/indexes";

const activeEmail = defineNodeIndex(Person, {
  fields: ["email"],
  where: (w) => andWhere(w.deletedAt.isNull(), w.isActive.eq(true)),
});
```

## Covering Indexes

To maximize the benefit of [smart select optimization](/performance/overview#smart-select),
create indexes that include both the filter columns and selected columns. This enables index-only
scans where the database satisfies the entire query from the index.

```ts
// Index covers email filter AND name selection
const personEmailWithName = defineNodeIndex(Person, {
  fields: ["email"],
  coveringFields: ["name"],
  where: (w) => w.deletedAt.isNull(),
});
```

**Generated PostgreSQL:**

```sql
CREATE INDEX idx_person_email_name ON typegraph_nodes
  (graph_id, kind, ((props #>> ARRAY['email'])), ((props #>> ARRAY['name'])))
  WHERE deleted_at IS NULL;
```

**Generated SQLite:**

```sql
CREATE INDEX idx_person_email_name ON typegraph_nodes
  (graph_id, kind, json_extract(props, '$.email'), json_extract(props, '$.name'))
  WHERE deleted_at IS NULL;
```

:::caution[PostgreSQL: JSONB expression indexes don't get a true Index Only Scan]
A covering index like the one above lets PostgreSQL avoid a full **table scan**, but not
necessarily a **heap fetch** per matching row. PostgreSQL's `Index Only Scan` optimization — skip
the heap entirely when the index already has everything the query needs — does not extend to
JSONB extraction expressions (`props #>> ARRAY[...]`), only to real stored columns. Even a
correctly-shaped `coveringFields` index shows as a plain `Index Scan` in `EXPLAIN`, not
`Index Only Scan`, and PostgreSQL still visits the heap row for every match.

This matters most for high-fan-in ranked reads — e.g. "each of N friends' most recent post, top 10
overall" — where a query visits many candidate rows and discards most of them after sorting. If
`EXPLAIN (ANALYZE, BUFFERS)` shows most of a query's cost coming from a repeated `Index Scan` with
high `Buffers: shared hit` relative to the rows actually returned, this is likely why — confirmed
against a real workload at real scale, not a theoretical concern.

TypeGraph doesn't currently offer a built-in way to materialize a hot prop as a real column (this
is an active area of investigation). Until then, if this is a genuine hot-path bottleneck on
PostgreSQL, the workaround is maintaining your own
[stored generated column](https://www.postgresql.org/docs/current/ddl-generated-columns.html)
alongside `props` with a plain index over it — a real column does get `Index Only Scan`, confirmed
via `EXPLAIN (ANALYZE, BUFFERS)` showing `Heap Fetches: 0` (run `VACUUM ANALYZE`, not just
`ANALYZE`, after backfilling — the visibility map needs to be current before PostgreSQL will prove
it immediately).

We haven't specifically verified whether SQLite's JSON-extraction covering indexes have the same
limitation for this query shape.
:::

## Batched Index Lookup (`bulkFindByIndex`)

`store.nodes.<Kind>.bulkFindByIndex(indexName, items, options?)` takes many in-memory records and
returns the live nodes that share each record's declared **index key** — batched candidate retrieval
for import reconciliation, dedup-candidate discovery, and joining incoming records against the graph
by a declared composite key.

```ts
const candidates = await store.nodes.Person.bulkFindByIndex("person_active_name", [
  { props: { isActive: true, name: "Ana" } },
  { props: { name: "Bo" } }, // missing isActive → matches stored null
]);
// readonly Node<Person>[][] — one bucket per input, ordered by node id
```

Semantics:

- **One bucket per input**, in input order; empty input returns `[]`. The index may be non-unique, so
  each bucket is a (possibly empty) array — this is candidate retrieval, not a uniqueness guarantee.
  For unique lookups prefer `bulkFindByConstraint` (backed by the uniqueness side-table).
- TypeGraph computes the lookup key from **`index.fields` only** (JSON-pointer extraction, reusing the
  index's own extraction expressions). `keys`, `coveringFields`, and `keySystemColumns` are not part
  of the probe key. An index declared without `fields` has nothing to probe by and throws
  `ConfigurationError`.
- The index's partial `where` is applied in SQL to **stored** rows only; probes carry index-field
  values, nothing else. Only the indexed fields are validated — full records are not required.
- A missing/`undefined` indexed field matches stored `NULL` (null-safe equality). Live,
  non-soft-deleted nodes only.
- `options.limitPerInput` caps each bucket (ordered by node id); unbounded by default — no silent
  truncation. A non-positive value throws `ValidationError`. An unknown index name throws
  `NodeIndexNotFoundError`. A non-scalar probe value throws `ValidationError`. On backends that
  support SQL window functions the cap is applied in-database (`ROW_NUMBER()`); on backends without
  them (`capabilities.windowFunctions: false`) it degrades to an in-memory cap after fetching the
  matching ids — same result, but it transfers all matching ids for low-selectivity keys.
- **Key field types:** string, number, boolean and date keys are supported. A date key takes what a
  date predicate takes: a `Date`, or its canonical UTC text, in the years 0001 to 9999. Any other
  value throws `ValidationError`.

The lookup is correct whether or not the physical index has been materialized; materialize it (see
below) for the query planner to actually use it. Null-safe predicates may be less reliably
index-accelerated than plain equality.

## Choosing the Right Index Type

TypeGraph's `defineNodeIndex` / `defineEdgeIndex` generate **B-tree expression indexes** — the right
choice for scalar equality, range, and ordering queries. But JSON properties can also hold arrays
and objects, which need different index strategies.

| Data shape                             | Query pattern                                  | Index type               | TypeGraph utility?                   |
| -------------------------------------- | ---------------------------------------------- | ------------------------ | ------------------------------------ |
| Scalar (`string`, `number`, `boolean`) | `eq()`, `gt()`, `in()`, `orderBy()`            | B-tree expression        | Yes — `defineNodeIndex`              |
| Array of scalars                       | `contains()`, `containsAll()`, `containsAny()` | GIN (PostgreSQL)         | No — use raw SQL                     |
| Nested object                          | `hasKey()`, `pathEquals()`, `pathContains()`   | GIN or B-tree expression | Partially — B-tree on specific paths |

### B-tree expression indexes (scalar properties)

Best for equality, range, sorting, and prefix matching on individual JSON fields. This is what
`defineNodeIndex` and `defineEdgeIndex` generate.

```ts
// Good for: .whereNode("p", (p) => p.email.eq("..."))
defineNodeIndex(Person, { fields: ["email"] });

// Good for: .orderBy("p", "createdScore", "desc")
defineNodeIndex(Person, { fields: ["createdScore"] });
```

### GIN indexes (array containment — PostgreSQL only)

TypeGraph compiles array predicates to PostgreSQL's JSONB containment operator over the field's
extraction expression — `(props #> ARRAY['tags']) @> $1`. Declare a containment index with
`method: "gin"` and TypeGraph emits the matching **expression GIN** (`jsonb_path_ops`):

```typescript
const personTags = defineNodeIndex(Person, {
  fields: ["tags"],
  method: "gin",
});
// materialized via store.materializeIndexes():
// CREATE INDEX ... USING GIN (("props" #> ARRAY['tags']) jsonb_path_ops);
```

The index accelerates all containment predicates on that field:

```typescript
// contains: does the tags array include "typescript"?
.whereNode("p", (p) => p.tags.contains("typescript"))

// containsAll: does it include BOTH "typescript" AND "graphql"?
.whereNode("p", (p) => p.tags.containsAll(["typescript", "graphql"]))

// containsAny: does it include "typescript" OR "graphql"?
.whereNode("p", (p) => p.tags.containsAny(["typescript", "graphql"]))
```

:::caution[Whole-column `GIN (props)` does not work]
PostgreSQL matches expression indexes structurally. A whole-column
`CREATE INDEX ... USING GIN (props)` serves `props @> …` — **not** the
per-field `(props #> ARRAY['tags']) @> …` expressions TypeGraph compiles,
so such an index is never used. Declare `method: "gin"` per field (or
hand-write the same expression form) instead.
:::

:::note[SQLite]
SQLite has no GIN equivalent; `materializeIndexes()` reports gin/trigram
declarations as `skipped` there. Array containment on SQLite uses
`json_each()` scans, which can't be indexed.
:::

### Trigram indexes (substring and case-insensitive matching — PostgreSQL only)

`contains` / `startsWith` / `endsWith` / `ilike` on string fields compile to
`ILIKE` on PostgreSQL, which a B-tree can never serve for infix patterns.
Declare `method: "trigram"` and TypeGraph emits an expression GIN with
`gin_trgm_ops` (installing the `pg_trgm` extension on first
materialization):

```typescript
const personName = defineNodeIndex(Person, {
  fields: ["name"],
  method: "trigram",
});
// CREATE INDEX ... USING GIN (("props" #>> ARRAY['name']) gin_trgm_ops);

.whereNode("p", (p) => p.name.contains("smith"))   // served by the index
.whereNode("p", (p) => p.name.ilike("%SMITH%"))    // also served
```

On SQLite these declarations are `skipped` — SQLite's substring-search
story is [FTS5 fulltext](/fulltext-search) via `searchable()` fields.

GIN-family methods take exactly one field and don't support `unique`,
`coveringFields`, or `where`; the query's `graph_id` / `kind` filters apply
as residual conditions over the index's candidate rows.

### Combining B-tree and GIN

For kinds where you filter on both scalar fields (equality, range) and array or substring
predicates, declare both index types:

```typescript
const personEmail = defineNodeIndex(Person, { fields: ["email"] });
const personTags = defineNodeIndex(Person, { fields: ["tags"], method: "gin" });
```

PostgreSQL's query planner can use both indexes together via a BitmapAnd scan when a query filters
on both a scalar field and an array field.

## Generating SQL (No drizzle-kit)

If you manage migrations yourself, generate DDL snippets:

```ts
import { generateIndexDDL } from "@nicia-ai/typegraph/indexes";

const sql = generateIndexDDL(personEmail, "postgres");
// → CREATE INDEX ...;
```

## Verifying Index Usage

Use `EXPLAIN ANALYZE` to verify your indexes are being used:

```sql
-- PostgreSQL
EXPLAIN ANALYZE SELECT props #>> ARRAY['email'], props #>> ARRAY['name']
FROM typegraph_nodes
WHERE graph_id = 'my_graph'
  AND kind = 'Person'
  AND deleted_at IS NULL
  AND (props #>> ARRAY['email']) = 'alice@example.com';

-- SQLite
EXPLAIN QUERY PLAN SELECT json_extract(props, '$.email'), json_extract(props, '$.name')
FROM typegraph_nodes
WHERE graph_id = 'my_graph'
  AND kind = 'Person'
  AND deleted_at IS NULL
  AND json_extract(props, '$.email') = 'alice@example.com';
```

Look for "Index Scan" or "Index Only Scan" (PostgreSQL) or "USING INDEX" (SQLite) in the output.

## Profiler Integration

Pass your existing indexes to the [Query Profiler](/performance/profiler) so recommendations
focus on what you *don't* have:

```ts
import { QueryProfiler } from "@nicia-ai/typegraph/profiler";
import { toDeclaredIndexes } from "@nicia-ai/typegraph/indexes";

const profiler = new QueryProfiler({
  declaredIndexes: toDeclaredIndexes([personEmail, worksAtRoleOut]),
});
```

## Limitations

- The default `defineNodeIndex` / `defineEdgeIndex` method generates B-tree expression indexes for
  **scalar** properties (`string`, `number`, `boolean`, `Date`). Array containment and substring
  matching are served by [`method: "gin"`](#gin-indexes-array-containment--postgresql-only) and
  [`method: "trigram"`](#trigram-indexes-substring-and-case-insensitive-matching--postgresql-only)
  declarations.
- **Date properties on PostgreSQL.** An index on a `z.date()` property serves equality, range,
  membership and order queries on both backends. A few things are specific to PostgreSQL:
  - The index covers only the kind it is declared on (`WHERE "kind" = '…'`). A query on a supertype
    that expands to several kinds returns the same rows but does not use the index, and a `unique`
    index compares only rows of its own kind, whatever its `scope`.
  - A stored date must state its UTC offset. Every date the store writes does, and so does text such as
    `2024-01-01T01:00:00+01:00` left by a release before 0.76, which is read as the instant it names.
    Text without an offset (`2024-01-01`, `2024-01-01T00:00:00`) names a different instant in every
    session time zone. If the kind holds such a row, including a soft-deleted one,
    `materializeIndexes()` reports the index as `failed`, and a query that reads the row fails with a
    database error containing `an indexed date needs an explicit UTC offset`. This applies to every
    query on a date property at that path as soon as the graph declares the index, built or not. Repair
    the row by [writing a `Date` to the property](/queries/predicates#stored-date-values).
  - The expression costs more to compute than the plain cast. Until the index is built, and for queries
    that match most of a kind, a scan that reads the property takes two to three times as long. Build
    the index when you declare it.
  - Once the index is built, PostgreSQL also refuses a write of such text to a row of that kind by
    something other than the store, and by another graph that shares the tables and uses the same kind
    name.
  - A custom backend whose engine cannot build such an index declares
    `capabilities.dateIndexExpressions: false`. `store.materializeIndexes()` (and eager
    `store.evolve()`, before its schema commit) and `prepareNamespaceForkTarget()` against it then
    throw `UnsupportedBackendCapabilityError` (`details` names the `kind`, `indexName`, `field` and
    `position`) before any DDL runs.
- A hand-built relational index declaration must pair every entry of `fields` with one of
  `fieldValueTypes`, and every entry of `coveringFields` with one of `coveringFieldValueTypes`. A
  declaration whose lengths differ is refused with a `ConfigurationError` (`details.code`
  `INDEX_FIELD_VALUE_TYPES_MISMATCH`). `defineNodeIndex` and `defineEdgeIndex` always pair them.
- GIN-family methods are PostgreSQL-only; `materializeIndexes()` reports them as `skipped` on
  SQLite, which has no equivalent for JSON containment acceleration (substring search on SQLite is
  served by FTS5 fulltext).
- Embedding fields live in per-`(graphId, kind, field)` vector tables (`tg_vec_*`) and are indexed
  through `store.materializeIndexes()` (pgvector builds an HNSW / IVFFlat ANN index; sqlite-vec and
  libSQL report `skipped`/build their own). See [Semantic Search](/semantic-search).

## System Indexes

TypeGraph ships a set of **system indexes** on its own relations (nodes, edges, and the recorded
history tables) — the traversal, listing, temporal-validity, and bare-id access paths every
compiled query relies on. They are declared once (`SYSTEM_INDEX_DECLARATIONS`, exported for
inspection), and both dialects' schemas derive from that single list. A declaration can be scoped
to one dialect; today the only such indexes are PostgreSQL's
[live listing indexes](#live-listing-indexes-on-postgresql).

The `acyclic: true` reachability probe is one of the paths these
system indexes cover: its recursive term seeks `(graph_id, from_kind,
from_id, kind)`, filters `deleted_at IS NULL`, and projects `to_kind,
to_id` — every one of those columns is in `typegraph_edges_from_idx`, in
that leading order, so the walk is a covering index scan on SQLite and an
index-only scan on PostgreSQL once the visibility map is warm. No
additional index is needed to declare an edge `acyclic: true`.

`store.edges[kind].bulkCreate()` runs one combined probe across every row in
the call, treating them all as simultaneous origins against the
newly-inserted set — the only way to catch a cycle formed entirely *within*
one batch (`a → b` and `b → a` in the same call). When the batch is itself a
long path (importing or seeding a 10,000-edge chain in one `bulkCreate`),
each origin's walk traverses the rest of that path, so cost grows with the
square of the batch size rather than linearly. Building a long chain-shaped
run of an acyclic edge kind incrementally — one `create()` per edge, or many
small `bulkCreate()` batches — avoids this and is also how `importGraph` /
`importGraphStream` behave: they check an `acyclic: true` edge kind one row
at a time regardless of `batchSize`, for the same reason (see
[Interchange](/interchange#an-edge-that-would-close-a-cycle)).

You normally never manage them: fresh databases get them at bootstrap, and
`createStoreWithSchema()` brings an already-initialized database up to the running library
version's set on boot (with `CREATE INDEX CONCURRENTLY` on PostgreSQL). Deployments that boot
without `createStoreWithSchema` can run `store.materializeSystemIndexes()` once after a library
upgrade; it shares `materializeIndexes()`'s status tracking, drift signatures, and concurrent-build
claim protocol, and settles with no DDL when everything already exists.

### Live listing indexes on PostgreSQL

On PostgreSQL, TypeGraph keeps a partial index on each of the nodes and edges tables:

```sql
CREATE INDEX "typegraph_nodes_live_created_idx" ON "typegraph_nodes"
  ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
CREATE INDEX "typegraph_edges_live_created_idx" ON "typegraph_edges"
  ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
```

They serve reads of a kind's live rows in creation order: `store.nodes[kind].find()` and
`store.edges[kind].find()`, which order by `created_at DESC, id DESC`, the query builder's
`orderBy(alias, "meta.createdAt")`, and `paginate()`. PostgreSQL does not treat
`deleted_at IS NULL` as an equality for ordering, so `kind_created_idx` cannot return those rows
in order, and every page sorted the kind's whole live set. With the partial index, the first page
reads 50 rows in index order.

Measured on PostgreSQL 18, with a 2M-row kind in a table of 3.6M live and 0.4M soft-deleted rows:

| read | without | with |
| --- | --- | --- |
| `nodes.find`, first page | 285 ms | 0.31 ms |
| `nodes.find`, `offset: 10000` | 521 ms | 4.8 ms |
| `edges.find`, first page | 263 ms | 0.30 ms |
| query builder `paginate()`, first page | 236 ms | 0.97 ms |

The costs, measured the same way:

- **Size:** 233 MB for that table's 3.6M live rows, about 65 MB per million live rows, on each of
  the two tables. The index ends in `id`, so PostgreSQL cannot deduplicate its keys.
- **Writes:** a single `INSERT ... SELECT` of 20,000 nodes is 43% slower. Store-API writes
  (`create`, `update`, soft and hard `delete`, `bulkCreate` in batches of 500) stayed within run-to-run
  noise, about ±15%.

SQLite does not get these indexes. SQLite treats `deleted_at IS NULL` as an equality, so
`kind_created_idx` already returns live rows in order there, and a second ordering index changed
unrelated SQLite plans for the worse.

#### Upgrading an existing PostgreSQL database

Existing databases gain the two indexes the next time `createStoreWithSchema()` opens them, built
with `CREATE INDEX CONCURRENTLY`, so reads and writes continue during the build. **The open waits for
the builds to finish** before it resolves. On a database with 4M nodes and 4M edges the first open
took 6 seconds, against 0.02 seconds for a normal open, and the build time grows with table size, at
roughly 0.75 seconds per million rows per table. When several instances boot at once, they share the
work: each waits for the index another instance is building, none of them fails, and all of them
resolve when the builds finish. If a build is interrupted, PostgreSQL leaves an `INVALID` index
behind; the next open drops it and builds it again.

For a large database, build the indexes before you deploy the new version, so no application boot
waits on them. Run each statement on its own, outside a transaction (`CONCURRENTLY` cannot run inside
one):

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_nodes_live_created_idx"
  ON "typegraph_nodes" ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_edges_live_created_idx"
  ON "typegraph_edges" ("graph_id", "kind", "created_at", "id") WHERE "deleted_at" IS NULL;
```

The first open of the new version then finds both indexes and issues no DDL. With custom table names,
the index is named `<table>_live_created_idx`, shortened with a hash suffix when that exceeds
PostgreSQL's 63-character limit. Generate the exact statements rather than writing them by hand:

```typescript
import {
  generateSystemIndexDDL,
  SYSTEM_INDEX_DECLARATIONS,
} from "@nicia-ai/typegraph/indexes";

for (const declaration of SYSTEM_INDEX_DECLARATIONS) {
  if (declaration.suffix !== "live_created_idx") continue;
  const table = declaration.table === "nodes" ? "my_nodes" : "my_edges";
  console.log(
    generateSystemIndexDDL(declaration, table, {
      concurrent: true,
      dialect: "postgres",
    }),
  );
}
```

Alternatively, open with `createStoreWithSchema(graph, backend, { systemIndexes: "skip" })` (or
`schemaManagement: { systemIndexes: "skip" }` on the managed store factories) and run
`store.materializeSystemIndexes()` from a separate maintenance job.

If you manage the schema with drizzle-kit, the next `drizzle-kit generate` emits the two indexes as
plain `CREATE INDEX` statements. On PostgreSQL a plain build blocks writes to the table for as long as
it runs, which takes seconds on a large table. Edit the generated migration to
`CREATE INDEX CONCURRENTLY IF NOT EXISTS`, and run those two statements outside a transaction:
`CONCURRENTLY` cannot run inside one, and most migration runners wrap each migration in a
transaction. If TypeGraph has already built the indexes on open, the `IF NOT EXISTS` form makes the
migration a no-op.

### Redundant kind indexes on upgraded databases

Databases created before this release also carry `typegraph_nodes_kind_idx` and
`typegraph_edges_kind_idx`, both on `(graph_id, kind)`. Each is a prefix of an index TypeGraph keeps
(`kind_created_idx`, and on nodes the primary key), so every query they served still has an index.
New databases no longer create them, and upgrading does not remove them. Keeping them is harmless.

Dropping them is optional. On PostgreSQL it made inserts 7 to 11% cheaper in our measurements (node
bulk insert −11%, single-row node insert −9%, edge bulk insert −7%). Run the concurrent form outside
a transaction, so the drop does not take an `ACCESS EXCLUSIVE` lock that queues behind long-running
reads:

```sql
-- PostgreSQL: run each statement on its own, not inside BEGIN ... COMMIT
DROP INDEX CONCURRENTLY IF EXISTS "typegraph_nodes_kind_idx";
DROP INDEX CONCURRENTLY IF EXISTS "typegraph_edges_kind_idx";
```

```sql
-- SQLite
DROP INDEX IF EXISTS "typegraph_nodes_kind_idx";
DROP INDEX IF EXISTS "typegraph_edges_kind_idx";
```

Use your custom table names if you configured them. If you manage the schema with drizzle-kit, the
next `drizzle-kit generate` produces a migration with two plain `DROP INDEX` statements for these
indexes. On PostgreSQL those take an `ACCESS EXCLUSIVE` lock inside the migration transaction.
Either delete the two statements from the generated migration, which is harmless because the
indexes are redundant, or delete them and run the concurrent form above separately.

## Next Steps

- [Performance Overview](/performance/overview) — Best practices, N+1 prevention, batch patterns
- [Query Profiler](/performance/profiler) — Automatic index recommendations
