---
title: Predicates
description: Complete reference for filtering predicates by data type
---

Predicates are the building blocks for filtering in TypeGraph queries. Each data type has its own
set of predicates optimized for that type.

## How Predicates Work

Predicates are accessed through property accessors in `whereNode()` and `whereEdge()`:

```typescript
.whereNode("p", (p) => p.name.eq("Alice"))
//                     ^accessor ^predicate
```

The accessor provides type-safe access to the field, and returns a predicate builder with methods
appropriate for that field's type. Edge fields work the same way:

```typescript
.whereEdge("e", (e) => e.role.eq("admin"))
```

New queries can also use the typed expression context passed as the second callback argument. This
is the recommended form when a predicate combines fields, arithmetic, parameters, or subqueries:

```typescript
import { expr } from "@nicia-ai/typegraph";

.whereNode("p", (_person, e) =>
  expr.gt(e.p.age, expr.literal(18)),
)
```

The first argument preserves the existing accessor API. Both forms compile through the same
predicate representation. See [Database Expressions](/queries/expressions) for composition and
null semantics.

## Predicate Types

| Type | Predicates | Section |
|------|------------|---------|
| All types | `eq`, `neq`, `in`, `notIn`, `isNull`, `isNotNull` | [Common](#common-predicates) |
| String | `contains`, `startsWith`, `endsWith`, `like`, `ilike` | [String](#string) |
| Searchable string | `matches` | [Searchable](#searchable) |
| Number | `gt`, `gte`, `lt`, `lte`, `between` | [Number](#number) |
| Boolean | *(common only)* | [Boolean](#boolean) |
| Date | `gt`, `gte`, `lt`, `lte`, `between` | [Date](#date) |
| Array | `contains`, `containsAll`, `containsAny`, `isEmpty`, `isNotEmpty`, `lengthEq/Gt/Gte/Lt/Lte` | [Array](#array) |
| Object | `get`, `field`, `hasKey`, `hasPath`, `pathEquals`, `pathContains`, `pathIsNull`, `pathIsNotNull` | [Object](#object) |
| Embedding | `similarTo` | [Embedding](#embedding) |
| System metadata (`$meta`) | Date operators on timestamps, number operators on `version` | [Metadata](/queries/filter#metadata) |
| Subquery | `exists`, `notExists`, `inSubquery`, `notInSubquery` | [Subqueries](/queries/advanced) |

## Combining Predicates

All predicates can be combined using logical operators:

### AND

```typescript
p.status.eq("active").and(p.role.eq("admin"))
```

### OR

```typescript
p.role.eq("admin").or(p.role.eq("moderator"))
```

### NOT

```typescript
p.status.eq("deleted").not()
```

### Complex Combinations

```typescript
p.status
  .eq("active")
  .and(p.role.eq("admin").or(p.role.eq("moderator")))
```

Parenthesization is handled automatically. Vector similarity predicates cannot be nested under
`OR` or `NOT`.

---

## Common Predicates

These predicates are available on **all** field types:

| Predicate | Description | SQL |
|-----------|-------------|-----|
| `eq(value)` | Equals | `= value` |
| `neq(value)` | Not equals | `!= value` |
| `in(values[])` | Value is in array | `IN (...)` |
| `notIn(values[])` | Value is not in array | `NOT IN (...)` |
| `isNull()` | Is null/undefined | `IS NULL` |
| `isNotNull()` | Is not null | `IS NOT NULL` |

`eq` and `neq` accept `param()` references for [prepared queries](/queries/execute#prepared-queries).
`in` and `notIn` accept one in place of the **whole** list — `p.id.in(param("ids"))`, bound with
`execute({ ids: [...] })` — but not in place of an individual element.

Equality and membership values follow the field's schema type. For example, a `number` field
accepts numbers (or a parameter), while a `string` field accepts strings. `eq` and `neq` also
accept a compatible explicit `fieldRef<T>` when comparing two query fields. Values that enter
through a dynamic accessor or another unchecked boundary are validated while the predicate is
built and are refused before TypeGraph compiles SQL when their runtime type disagrees with the
registered schema.

---

## String

String predicates for text matching and pattern searches.

### Equality

```typescript
p.name.eq("Alice")       // Exact match
p.name.neq("Bob")        // Not equal
```

### Substring Match

```typescript
p.name.contains("ali")   // Case-insensitive substring match
```

### Prefix/Suffix

```typescript
p.name.startsWith("A")   // Case-insensitive prefix match
p.name.endsWith("ice")   // Case-insensitive suffix match
```

### Pattern Matching

```typescript
p.email.like("%@example.com")  // SQL LIKE (case-sensitive) — % = any chars, _ = single char
p.name.ilike("alice%")         // Case-insensitive LIKE
```

### List Membership

```typescript
p.status.in(["active", "pending"])
p.status.notIn(["archived", "deleted"])
```

### Null Checks

```typescript
p.email.isNull()
p.email.isNotNull()
```

### Reference

| Predicate | Accepts | Description | SQL | Case |
|-----------|---------|-------------|-----|------|
| `eq(value)` | `string \| param()` | Exact match | `=` | sensitive |
| `neq(value)` | `string \| param()` | Not equal | `!=` | sensitive |
| `contains(str)` | `string \| param()` | Substring match | `ILIKE '%str%'` | insensitive |
| `startsWith(str)` | `string \| param()` | Prefix match | `ILIKE 'str%'` | insensitive |
| `endsWith(str)` | `string \| param()` | Suffix match | `ILIKE '%str'` | insensitive |
| `like(pattern)` | `string \| param()` | SQL LIKE pattern | `LIKE` (`GLOB` on SQLite) | sensitive |
| `ilike(pattern)` | `string \| param()` | Case-insensitive LIKE | `ILIKE` | insensitive |
| `in(values[])` | `string[]` | In array | `IN (...)` | sensitive |
| `notIn(values[])` | `string[]` | Not in array | `NOT IN (...)` | sensitive |
| `isNull()` | — | Is null | `IS NULL` | — |
| `isNotNull()` | — | Is not null | `IS NOT NULL` | — |

> **Wildcard escaping:** User input passed to `contains`, `startsWith`, and `endsWith` is
> automatically escaped — `%` and `_` characters are treated as literals. Use `like` or `ilike`
> when you need wildcard control.
>
> **Case:** `like` is case-sensitive on both backends. `ilike`, `contains`, `startsWith`, and
> `endsWith` fold case the way the database does. SQLite folds ASCII letters only, unless the ICU
> extension is loaded. PostgreSQL follows the database's `LC_CTYPE`: a UTF-8 locale folds `É` to `é`,
> while the `C` locale folds ASCII only. Characters other than `%`, `_`, and `\` have no special
> meaning in a `like` pattern on either backend.
>
> **Trailing escape:** a `like` or `ilike` pattern that ends with a single `\` escapes nothing. A
> literal pattern like that throws `ConfigurationError` (`LIKE_PATTERN_TRAILING_ESCAPE`) when the
> predicate is built; a `param()` pattern like that matches nothing. Write `\\` for a literal backslash.

---

## Number

Number predicates for numeric comparisons and ranges.

### Equality

```typescript
p.age.eq(30)
p.age.neq(0)
```

### Comparisons

```typescript
p.salary.gt(50000)   // Greater than
p.salary.gte(50000)  // Greater than or equal
p.age.lt(65)         // Less than
p.age.lte(65)        // Less than or equal
```

### Range

```typescript
p.age.between(18, 65)  // Inclusive on both bounds
```

### List Membership

```typescript
p.priority.in([1, 2, 3])
p.priority.notIn([0])
```

### Null Checks

```typescript
p.score.isNull()
p.score.isNotNull()
```

### Reference

| Predicate | Accepts | Description | SQL |
|-----------|---------|-------------|-----|
| `eq(value)` | `number \| param()` | Equals | `=` |
| `neq(value)` | `number \| param()` | Not equals | `!=` |
| `gt(value)` | `number \| param()` | Greater than | `>` |
| `gte(value)` | `number \| param()` | Greater than or equal | `>=` |
| `lt(value)` | `number \| param()` | Less than | `<` |
| `lte(value)` | `number \| param()` | Less than or equal | `<=` |
| `between(lo, hi)` | `number \| param()` | Inclusive range | `BETWEEN lo AND hi` |
| `in(values[])` | `number[]` | In array | `IN (...)` |
| `notIn(values[])` | `number[]` | Not in array | `NOT IN (...)` |
| `isNull()` | — | Is null | `IS NULL` |
| `isNotNull()` | — | Is not null | `IS NOT NULL` |

---

## Boolean

Boolean fields support only the [common predicates](#common-predicates):

```typescript
p.isActive.eq(true)
p.isActive.neq(false)
p.isVerified.isNull()
p.role.in(["admin", "moderator"])  // works on string enums too
```

No additional boolean-specific predicates are provided — `eq(true)` and `eq(false)` cover the
typical cases.

---

## Date

Date predicates for fields whose schema type is a date (`z.date()`). A `Date` operand is compared as
its `toISOString()` value.

Equality and membership (`eq`, `neq`, `in`, `notIn`) take a `Date`, not a string. A string operand is
refused when the predicate is built, with `UnsupportedPredicateError`
(`Expected a date literal for field "…", got string.`); convert it with `new Date(value)`.

The range comparisons (`gt`, `gte`, `lt`, `lte`, `between`) also take a string, but only in the
canonical form the store writes a date property in: UTC ISO-8601 with exactly three fractional
digits, `YYYY-MM-DDTHH:mm:ss.sssZ` (`new Date(value).toISOString()` produces one). Any other string
— `"2024-01-01"`, `"2024-01-01T00:00:00Z"`, an offset such as `"+01:00"`, a string with no zone, or an
impossible date such as `"2024-02-30T00:00:00.000Z"` — is refused when the predicate is built, with
`UnsupportedPredicateError`. SQLite compares the stored value as text and PostgreSQL as a
`timestamptz` instant, and the two agree only on canonical text, so a refused string would have matched
different rows on the two backends. Converting it yourself makes you choose the time zone it names;
TypeGraph does not guess.

A `Date` or string operand must fall in the years 0001 to 9999. After 9999 a `Date`'s `toISOString()` is
the extended `+010000-…` form, which sorts as text before every four-digit year. Year 0000 is canonical
text that SQLite compares, but PostgreSQL's `timestamptz` cast refuses it (`date/time field value out of
range`), so `gte("0000-01-01T00:00:00.000Z")` failed there. Both are refused the same way.

The same check applies to every operator, to each bound of `between`, to each element of an `in` /
`notIn` list, to a nested date property reached through `get()`, to values bound to a `param()` when a
prepared query executes, and in the expression context to a literal or parameter compared with any
date-valued expression, including one a `coalesce` or `when` forwards
(`expr.gte(expr.coalesce(ctx.d.publishedAt, expr.literal(fallback)), expr.param("from", "date"))`
checks both `fallback` and `from`). It also applies to a value tested for membership in a date array —
`expr.arrayContains`, `contains`, `containsAll`, `containsAny`, and `pathContains` on a date-array JSON
path — to `pathEquals` on a date JSON path, to a date a `$scalar()` or `in` / `notIn` subquery projects
and compares with a date property (typed by the projected date when an `inSubquery` field reference
states no type). A refused operand never reaches SQL. An accepted string and a
`Date` compile as the same kind of operand, so `between` and a list bound to an `in` / `notIn`
`param()` may mix them. `$meta` timestamps make the same decision (refusing with `ValidationError`);
see [Metadata](/queries/filter#metadata).

### Stored date values

The same range applies to the values a date property stores. `z.date()` accepts any valid `Date`, and
the store writes it as its `toISOString()` text, but PostgreSQL cannot cast the text of a `Date` in year
0000 (`date/time field value out of range`), before the common era (`-000001-…`), or after 9999
(`+010000-…`) to `timestamptz`. Once stored, such a value made every date predicate, `orderBy`, and
typed read of that property fail on PostgreSQL for the whole query, while SQLite answered (and compared
the latter two out of chronological order). Every write that stores props — `create`, `update`,
`upsertById`, the bulk and get-or-create methods, on nodes and edges — now refuses a `Date` outside the
years 0001 to 9999 anywhere in the props, including inside arrays and nested objects, with
`ValidationError` naming its path. Trusted import, which stores props verbatim, refuses a date property
that is not a canonical UTC instant in those years with `TrustedImportError`
(`details.reason === "invalid_stream"`). `importGraph` refuses such a `Date` in the props each
`onUnknownProperty` strategy stores (including one a coercing schema produces from text, and, under
`"allow"`, one at an unknown property), reporting the row in `errors`. Validity bounds (`validFrom`,
`validTo`), `asOf` and recorded-time coordinates, the timestamps of interchange and merge documents,
and an archived identity transition's `recordedAt` and retention cut's `prunedBeforeRecordedAt` refuse
year 0000 the same way: they are stored in, or compared with, PostgreSQL `timestamptz` columns.

The refusal does not repair rows written before it. On such a row:

- `getById`, `find`, and a query that selects the whole node still return the stored text, on every
  backend.
- On PostgreSQL, a query that filters, orders by, or selects that property fails with the database's
  cast error (`22008`, `22007` or `22009`). On SQLite it runs, comparing the stored text.
- On PostgreSQL, if the graph declares an index on the property, the same queries also fail on stored
  text without a UTC offset, such as `2024-01-01`; see
  [date properties on PostgreSQL](/performance/indexes#limitations).
- Repair the row by writing a valid `Date` to the property, for example
  `store.nodes.Event.update(id, { at: new Date(…) })`. That write runs on every backend.

### Equality

```typescript
p.createdAt.eq(new Date("2024-01-01T00:00:00.000Z"))
p.createdAt.neq(new Date("2024-01-01T00:00:00.000Z"))
```

### Comparisons

```typescript
p.createdAt.gt("2024-01-01T00:00:00.000Z")   // After
p.createdAt.gte("2024-01-01T00:00:00.000Z")  // On or after
p.createdAt.lt(new Date())                   // Before now
p.createdAt.lte("2024-12-31T23:59:59.999Z")  // On or before
```

### Range

```typescript
p.createdAt.between("2024-01-01T00:00:00.000Z", "2024-12-31T23:59:59.999Z")
```

### List Membership

```typescript
p.birthday.in([new Date("2024-01-01T00:00:00.000Z"), new Date("2024-07-04T00:00:00.000Z")])
```

### Null Checks

```typescript
p.deletedAt.isNull()
p.verifiedAt.isNotNull()
```

### Reference

| Predicate | Accepts | Description | SQL |
|-----------|---------|-------------|-----|
| `eq(value)` | `Date \| param()` | Equals | `=` |
| `neq(value)` | `Date \| param()` | Not equals | `!=` |
| `gt(value)` | `Date \| string \| param()` | After | `>` |
| `gte(value)` | `Date \| string \| param()` | On or after | `>=` |
| `lt(value)` | `Date \| string \| param()` | Before | `<` |
| `lte(value)` | `Date \| string \| param()` | On or before | `<=` |
| `between(lo, hi)` | `Date \| string \| param()` | Inclusive range | `BETWEEN lo AND hi` |
| `in(values[])` | `Date[] \| param()` | In array | `IN (...)` |
| `notIn(values[])` | `Date[] \| param()` | Not in array | `NOT IN (...)` |
| `isNull()` | — | Is null | `IS NULL` |
| `isNotNull()` | — | Is not null | `IS NOT NULL` |

---

## Array

Array predicates for fields that contain arrays (e.g., `tags: z.array(z.string())`).

### Containment

```typescript
p.tags.contains("typescript")              // Has specific value
p.tags.containsAll(["typescript", "nodejs"]) // Has ALL values
p.tags.containsAny(["typescript", "rust"])   // Has ANY value
```

Containment predicates (`contains`, `containsAll`, `containsAny`) are only available when the
array element type is a scalar — `string`, `number`, `boolean`, or `Date`. They will not
type-check for arrays of objects or arrays.

### Empty Checks

```typescript
p.tags.isEmpty()      // Empty array OR null
p.tags.isNotEmpty()   // Has at least one element
```

### Length Predicates

```typescript
p.scores.lengthEq(3)    // Exactly 3 elements
p.scores.lengthGt(0)    // More than 0 elements
p.scores.lengthGte(3)   // 3 or more elements
p.scores.lengthLt(10)   // Fewer than 10 elements
p.scores.lengthLte(5)   // 5 or fewer elements
```

### Reference

| Predicate | Accepts | Description | SQL |
|-----------|---------|-------------|-----|
| `contains(value)` | `T` | Has value | JSON array contains |
| `containsAll(values[])` | `T[]` | Has all values | AND of contains |
| `containsAny(values[])` | `T[]` | Has any value | OR of contains |
| `isEmpty()` | — | Empty or null | `IS NULL OR length = 0` |
| `isNotEmpty()` | — | Has elements | `IS NOT NULL AND length > 0` |
| `lengthEq(n)` | `number` | Exactly n elements | `json_array_length(col) = n` |
| `lengthGt(n)` | `number` | More than n | `json_array_length(col) > n` |
| `lengthGte(n)` | `number` | n or more | `json_array_length(col) >= n` |
| `lengthLt(n)` | `number` | Fewer than n | `json_array_length(col) < n` |
| `lengthLte(n)` | `number` | n or fewer | `json_array_length(col) <= n` |

> **Note:** `isEmpty()` matches both empty arrays (`[]`) and null/undefined values. Use `isNull()`
> to check specifically for null.

---

## Object

Object predicates for JSON/object fields. Supports both fluent chaining with `get()` and
[JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901) syntax for deep access.

### Nested Access with `get()`

Type-safe chaining through known keys:

```typescript
p.metadata.get("theme").eq("dark")
p.settings.get("notifications").get("email").eq(true)
```

`get()` returns a typed field builder — if the nested field is a string you get string predicates,
if it's a number you get number predicates, and so on.

### Nested Access with `field()`

Access nested fields by JSON Pointer path:

```typescript
p.config.field("/settings/theme").eq("dark")
p.config.field(["settings", "theme"]).eq("dark")  // Array form
```

Like `get()`, `field()` returns a typed field builder for the resolved path. Use `field()` when
you need to reach deeply nested paths in a single call.

### Key Existence

```typescript
p.metadata.hasKey("theme")                   // Has top-level key
```

### Path Operations

```typescript
p.config.hasPath("/nested/key")              // Has nested path
p.config.pathEquals("/settings/theme", "dark")  // Value at path equals scalar
p.config.pathContains("/tags", "featured")   // Array at path contains value
p.config.pathIsNull("/optional")             // Value at path is null
p.config.pathIsNotNull("/required")          // Value at path is not null
```

### Reference

| Predicate | Accepts | Description |
|-----------|---------|-------------|
| `get(key)` | `string` (key name) | Access nested field, returns typed field builder |
| `field(pointer)` | `string \| string[]` (JSON Pointer) | Access field by path, returns typed field builder |
| `hasKey(key)` | `string` | Has top-level key |
| `hasPath(pointer)` | `string \| string[]` | Has nested path |
| `pathEquals(pointer, value)` | pointer + `string \| number \| boolean \| Date` | Value at path equals scalar |
| `pathContains(pointer, value)` | pointer + `string \| number \| boolean \| Date` | Array at path contains value |
| `pathIsNull(pointer)` | `string \| string[]` | Value at path is null |
| `pathIsNotNull(pointer)` | `string \| string[]` | Value at path is not null |

> **JSON Pointer syntax:** Use `/key/nested/value` string form or `["key", "nested", "value"]`
> array form. `pathEquals` only works on scalar values (not objects or arrays). `pathContains`
> requires the path to point to an array.

---

## Embedding

Embedding predicates for vector similarity search on embedding fields.

### similarTo()

Find similar vectors using distance metrics:

```typescript
p.embedding.similarTo(queryEmbedding, 10)  // Top 10 similar (cosine)
```

### With Options

```typescript
p.embedding.similarTo(queryEmbedding, 10, {
  metric: "cosine",      // "cosine" | "l2" | "inner_product"
  minScore: 0.8,         // Minimum similarity threshold
})
```

### Reference

| Predicate | Accepts | Description |
|-----------|---------|-------------|
| `similarTo(embedding, k)` | `number[], number` | Top k most similar vectors (cosine) |
| `similarTo(embedding, k, opts)` | `number[], number, SimilarToOptions` | Top k with custom metric and threshold |

### Distance Metrics

| Metric | Description | Range | Default | Best For |
|--------|-------------|-------|---------|----------|
| `cosine` | Cosine similarity | 0–1 (1 = identical) | Yes | Normalized embeddings, semantic similarity |
| `l2` | Euclidean distance | 0–∞ (0 = identical) | | Absolute distances, unnormalized vectors |
| `inner_product` | Inner product (PostgreSQL only) | -∞ to ∞ | | Maximum Inner Product Search (MIPS) |

### Example: Semantic Search

```typescript
const similar = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.embedding.similarTo(queryEmbedding, 20, {
      metric: "cosine",
      minScore: 0.7,
    })
  )
  .select((ctx) => ({
    id: ctx.d.id,
    title: ctx.d.title,
    content: ctx.d.content,
  }))
  .execute();
```

> **Limitations:** Results are automatically ordered by similarity (most similar first).
> `similarTo` cannot be nested under `OR` or `NOT`. Requires pgvector (Postgres) or
> sqlite-vec (SQLite) to be loaded at runtime.

---

## Searchable

Node-level fulltext match predicate, exposed via `n.$fulltext.matches()`.
Only available on nodes whose schema has at least one `searchable()`
field. See the [Fulltext Search guide](/fulltext-search) for the full
story.

### $fulltext.matches()

Find the top-k most relevant matches against the combined content of all
`searchable()` fields on the node:

```typescript
d.$fulltext.matches("climate change", 10)  // Top 10 websearch matches
```

Only exposed on nodes with at least one `searchable()` field:

```typescript
const Document = defineNode("Document", {
  schema: z.object({
    title: searchable({ language: "english" }),
    body: searchable({ language: "english" }),
    authorId: z.string(),  // Plain string — indexed content comes from title + body
  }),
});
```

### With Options

```typescript
d.$fulltext.matches("machine learning", 20, {
  mode: "websearch",  // "websearch" | "phrase" | "plain" | "raw"
  language: "english",
  minScore: 0.01,
})
```

### Reference

| Predicate | Accepts | Description |
|-----------|---------|-------------|
| `$fulltext.matches(query, k)` | `string, number` | Top k websearch matches |
| `$fulltext.matches(query, k, opts)` | `string, number, MatchesOptions` | Top k with parse mode and filters |

### Query Modes

| Mode | Description | Example |
|------|-------------|---------|
| `websearch` (default) | Google-style: quoted phrases, `-excluded`, `OR` | `"New York" -Times` |
| `phrase` | Treats the whole query as an exact phrase | `climate change` |
| `plain` | ANDs all whitespace-separated terms (no special syntax) | `climate change` |
| `raw` | Dialect-native syntax passed through unchanged | Postgres tsquery / FTS5 MATCH |

### Example: Multi-Tenant RAG Filter

```typescript
const results = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext
      .matches("quarterly earnings", 20)
      .and(d.tenantId.eq(tenant.id))
      .and(d.published.eq(true))
  )
  .select((ctx) => ctx.d)
  .execute();
```

### Example: Hybrid Search ($fulltext + similarTo)

Combine fulltext and vector in one query — TypeGraph fuses the two
ranked lists with Reciprocal Rank Fusion at the SQL layer:

```typescript
const results = await store
  .query()
  .from("Document", "d")
  .whereNode("d", (d) =>
    d.$fulltext
      .matches("renewable energy", 50)
      .and(d.embedding.similarTo(queryVec, 50))
      .and(d.tenantId.eq(tenant))
  )
  .fuseWith({ k: 60, weights: { vector: 1.0, fulltext: 1.5 } })
  .select((ctx) => ctx.d)
  .limit(10)
  .execute();
```

> **Limitations:** Results are ordered by relevance rank (highest first).
> At most one `$fulltext.matches()` per query. Cannot be nested under
> `OR` or `NOT`.

---

## Parameterized Predicates

Use `param(name)` to create a named placeholder for [prepared queries](/queries/execute#prepared-queries).

```typescript
import { param } from "@nicia-ai/typegraph";

const prepared = store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.eq(param("name")))
  .select((ctx) => ctx.p)
  .prepare();

const results = await prepared.execute({ name: "Alice" });
```

### Supported Positions

| Position | Supported | Example |
|----------|-----------|---------|
| Scalar comparisons (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`) | Yes | `p.age.gt(param("minAge"))` |
| `between` bounds | Yes | `p.age.between(param("lo"), param("hi"))` |
| String operations (`contains`, `startsWith`, `endsWith`, `like`, `ilike`) | Yes | `p.name.contains(param("search"))` |
| `in` / `notIn` (whole list) | Yes | `p.id.in(param("ids"))` with `execute({ ids: [...] })` |
| `in` / `notIn` (one element) | No | Bind the whole list instead |
| Array predicates | No | — |
| Subquery predicates | No | — |

See [Prepared Queries](/queries/execute#prepared-queries) for full usage and performance details.

## Next Steps

- [Filter](/queries/filter) — Using predicates in queries
- [Subqueries](/queries/advanced) — `exists()`, `notExists()`, `inSubquery()`, `notInSubquery()`
- [Overview](/queries/overview) — Query builder categories
