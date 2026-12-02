---
title: Source
description: Starting queries with from()
---

Every query starts with `from()`, which specifies the node kind or explicit list of kinds to query
and assigns an alias for referencing it throughout the query.

## Basic Usage

```typescript
const results = await store
  .query()
  .from("Person", "p")  // Start from Person nodes, alias as "p"
  .select((ctx) => ctx.p)
  .execute();
```

## Parameters

```typescript
.from(kind, alias, options?)
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `kind` | `string \| readonly string[]` | The node kind to query (must exist in your graph definition), or a nonempty list of kinds |
| `alias` | `string` | A unique identifier for referencing this node in the query |
| `options.expansion` | `"exact" \| "subclasses" \| "narrower"` | The alias's expansion axis. `"subclasses"` (the default) includes nodes of subclass kinds; `"exact"` is the named kind alone; `"narrower"` follows `broader`/`narrower` descendants instead |

## Multiple kinds in one query

Pass a nonempty list to scan several registered kinds in one SQL query:

```typescript
// Person and Company both declare a string name property.
const page = await store
  .query()
  .from(["Person", "Company"], "entity")
  .whereNode("entity", (entity) => entity.name.startsWith("A"))
  .orderBy("entity", "name")
  .select((ctx) => ctx.entity)
  .paginate({ first: 20 });
```

A list source follows the same expansion rule as `from(kind)`: each listed kind expands through
its subclasses and `equivalentTo` kinds unless the call or the store says otherwise, and the
source scans the union. `from(["Media", "Company"], "entity")` therefore also returns `Podcast`
rows when `Podcast` is a subclass of `Media`. Pass the same `expansion` option a single kind
takes, or rely on [`queryDefaults.expansion`](/schemas-stores#createstoregraph-backend-options):

```typescript
// Only rows whose kind is exactly Media or Company.
store.query().from(["Media", "Company"], "entity", { expansion: "exact" });
```

The alias is typed kind by kind, the way `from(kind)` would type each listed kind: a listed kind
the ontology affects has its `kind` and `NodeId` widened, while the other listed kinds keep their
literal types. `{ expansion: "exact" }` keeps the exact union. Repeated kinds, including a kind
that is both listed and reached through another listed kind's expansion, are normalized; an empty
list is rejected, and unknown kinds throw `KindNotFoundError`. For a reusable list, preserve its
nonempty tuple type with `as const`.

Predicates and database expressions expose compatible properties shared by every listed kind,
plus system fields such as `id` and `kind`. A property present on only one kind, or declared with
incompatible types across kinds, cannot be used as a shared query field. A subclass reached
through a listed kind reads each shared property as that listed kind declares it, the same way a
single polymorphic alias does (see [Subclass Expansion](#subclass-expansion)). Full-node selections
retain each kind's properties as a discriminated union; check the returned node's `kind` before
reading kind-specific properties.

Multi-kind sources use the existing graph scope, visibility, temporal, identity, traversal,
aggregation, and prepared-query paths. They also compose with `batchOnce()` like single-kind
sources. Use them for a single ordered stream, such as a directory of people and companies.
For separate result lists with independent filters and limits, use
[one-statement batches](/queries/execute#batch-execution) instead.

Node identity across kinds is `(kind, id)`. Cursor pagination and streaming append missing
`kind ASC` and `id ASC` keys to make page boundaries deterministic, including when two kinds
contain the same ID. For queries that fan out through traversals, also order by the traversed row
identities when one source node can produce multiple rows. The input list's order does not order results:
specify `orderBy()`.
Restart saved multi-kind cursors from older versions if they lack the `kind` identity column.

This is one source scan, but it does not guarantee an index-only plan or eliminate a database
sort; verify the execution plan for your selected kinds, filters, and ordering.

## Aliases

The alias is used throughout the query to reference the node:

```typescript
const results = await store
  .query()
  .from("Person", "person")
  .whereNode("person", (p) => p.status.eq("active"))  // Reference in filter
  .orderBy("person", "name", "asc")                    // Reference in ordering
  .select((ctx) => ({
    name: ctx.person.name,                             // Reference in selection
    email: ctx.person.email,
  }))
  .execute();
```

Aliases must be unique within a query. TypeScript enforces this at compile time:

```typescript
store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e")
  .to("Company", "p")  // TypeScript error: alias "p" already in use
```

Two alias prefixes are reserved, in any letter case: `cte_`, which every alias CTE starts
with, and `__tg`, under which the library names what it generates beside your names (a
subquery's renamed aliases, hidden ordering columns). An alias such as `__tg_x`, `__TG_x`
or `__Tg` is refused with a `ValidationError` carrying the code `SQL_IDENTIFIER_COLLISION`,
even when it is not otherwise a valid identifier (`__tg-bad`), where you pass it —
`from()`, `traverse()`, `to()`, `parts()`, `wholes()`, a `recursive()` depth or path
alias, the same calls inside a `$exists()` or `$scalar()` subquery — and again when a
query AST is compiled, before any SQL is sent.

Each alias also becomes part of the SQL names the query compiles to (`cte_<alias>`,
`<alias>_<column>`), which PostgreSQL clips to 63 bytes and the engines compare without
regard to letter case. A query whose generated names would collide under those rules —
aliases `item` and `Item`, two long aliases that share their first 59 characters, an
edge alias `e` beside a node alias `e_from` when whole rows are selected — or whose
result column `<alias>_<field>` would exceed 63 bytes is refused before any SQL is sent
with a `ValidationError` carrying the code `SQL_IDENTIFIER_COLLISION` or
`SQL_IDENTIFIER_TOO_LONG` (see [Errors](/errors#sql_identifier_collision-and-sql_identifier_too_long)).
Short, distinct aliases avoid both. An alias may mix letter case (`Doc`, `Friend`) on
every backend: each generated name is spelled the same way, unquoted, wherever a
statement declares or reads it, so PostgreSQL folds every spelling to the same name.

## Subclass Expansion

A query against a kind that other kinds declare `subClassOf` (or that
participates in a registered-kind `equivalentTo`/`sameAs`) is **polymorphic by
default**: `subClassOf` carries a structural contract (the child's schema
extends the parent's, checked at compile time and at registry build), so a
supertype query that silently excluded its subtypes would be a partial answer
presented as complete.

```typescript
// Graph definition with subclass relationships:
// subClassOf(Podcast, Media)
// subClassOf(Article, Media)
// subClassOf(Video, Media)

// Query Media and all subclasses (default behavior)
const allMedia = await store
  .query()
  .from("Media", "m")
  .select((ctx) => ({
    // Runtime values: "Media", "Podcast", "Article", or "Video" — the row's
    // actual kind. Static type: `string`, because the alias is widened for a
    // kind the ontology can affect (see below).
    kind: ctx.m.kind,
    title: ctx.m.title,
  }))
  .execute();

// Query only exact Media nodes
const exactMedia = await store
  .query()
  .from("Media", "m", { expansion: "exact" })
  .select((ctx) => ctx.m)
  .execute();
```

By default (`expansion` absent, or explicitly `"subclasses"`):

- Results include nodes of the specified kind AND all subclass kinds — AND any
  kind declared `equivalentTo` the specified kind (or one of its subclasses),
  since equivalence is mutual subsumption and folds into the same closure
- The `kind` field in results reflects the actual node kind, so its type is
  widened to `string` (and the row's id brand widened correspondingly) for a
  kind the ontology can actually affect — a graph declaring no subsumption
  relations keeps its exact literal types
- Only the properties the structural contract guarantees — the PARENT kind's
  own properties — are statically accessible; a subclass-only field needs
  `fromDynamic()` or a cast, the same way a graph-extension kind's field does
- Each of those properties is read as the parent kind declares it, in
  `select()`, `whereNode()`, `orderBy()` and `groupBy()` alike. A subclass that
  omits a parent-optional property, or narrows its type, does not change that:
  its rows read as absent or as the parent's type. `$fulltext.matches()` is
  likewise available when the parent kind declares a `searchable()` field, and
  matches only the rows that have searchable content. A subclass that
  redeclares that field as a plain string (or an `embedding()` field as a plain
  number array) is still a valid subtype, but its rows would never reach the
  index, so `$fulltext.matches()` refuses and names the kind, and the embedding
  accessor is not offered

**Annotating a relation as `OntologyRelation` widens every alias in the
graph.** Every relation factory returns a typed relation carrying its
meta-edge name and endpoint kinds, which is what lets the alias type tell
"this relation does not touch my kind" from "this relation was never typed".
Storing one in a variable annotated `OntologyRelation` (or the whole array in
a `readonly OntologyRelation[]`) erases those literals, and the alias type
then widens every kind in the graph conservatively rather than risk typing a
polymorphic alias as exact. Let the relation types be inferred, or annotate
with `typeof` the factory call, if you want the narrow types back.

**An endpoint declared as a union of kinds widens every kind the union can
hold.** A helper that declares a subclass of either media root —
`(root: typeof Audio | typeof Video) => subClassOf(Episode, root)`, or the
same helper annotated `NodeType<"Audio" | "Video">` — keeps its meta-edge name
and its endpoint kind literals, so nothing is erased, but its declared type no
longer says which root the call passed. Both `Audio` and `Video` therefore get
the polymorphic alias type, while a kind the union cannot hold stays exact.
Pass the root directly (`subClassOf(Episode, Audio)`) if you want only the
root you named to widen.

**A subclass only an extension declares is refused, not mistyped.** The
`kind`/`NodeId` widening above is computed from your compile-time graph
definition. A `subClassOf` an [extension](/graph-extensions) adds through
`store.evolve(...)` changes what the live registry returns, and it stays
live: `createStoreWithSchema(graph, backend)` folds the persisted extension
back in on every later boot. Neither changes the compile-time `G`, so
`from("Media", "m")` would type `m` as exact `Media` while a row could come
back as the extension's `Podcast`. A query whose alias states no `expansion`
over such a kind is therefore refused with `ConfigurationError`
(`QUERY_ALIAS_EXPANSION_UNTYPED_SUBCLASSES`, naming the kind and the extra
kinds) on `from()`, a list source, and `to()`, by every terminal that returns
rows: `execute()`, `first()`, `paginate()`, `stream()`, `prepare()`,
`compile()`, and an `aggregate()`, whose result can carry the alias's `kind`
or id. `count()` and `exists()` type no row, so they answer the unstated
expansion, extension subclasses included. A list source is refused only
for an extra kind no member of its type admits: a kind the list itself names
is typed exactly by the list, and so is a kind in the expansion of a listed
kind the compile-time graph already types polymorphically. State the axis to
choose:

```typescript
// Typed polymorphically: kind is string, the id is not Media's own NodeId.
store.query().from("Media", "m", { expansion: "subclasses" });
// Media rows only, typed exactly.
store.query().from("Media", "m", { expansion: "exact" });
// Or reach the kind as a runtime kind.
store.query().fromDynamic("Media", "m");
```

**The refusal reaches every deployment that shares the database.** An
extension is persisted, so once one service calls `store.evolve(...)`, every
other service running the same code graph folds it back in on its next
`createStoreWithSchema(...)` boot, and its unchanged unstated-expansion
queries over the subclassed kind start refusing too. Those services opt out
without a code change per query by passing
`queryDefaults: { expansion: "exact" }` in the options of `createStore` or
`createStoreWithSchema` (an exact default never expands, so it never outgrows
the alias type), or by
redeploying with the relation declared in the code graph, which types the
alias polymorphically.

A kind the compile-time graph's ontology affects (it has a compile-time
subclass, say) is not refused when an extension adds another one.
`store.search()` is never refused: its `expansion: "subclasses"` hit is typed
polymorphically whatever the compile-time graph declares, as a stated
`"subclasses"` alias is.

The refusal is decided from the **values** of the graph's ontology at run time,
because the store cannot see the type it was declared with. So it also fires
where the static type already widened: for a store typed over a wide graph
type (`Store<GraphDef>` in generic tooling or a wrapper), and for an ontology
whose literals an `OntologyRelation` annotation erased. Such code reads its
aliases as `string`-kinded anyway, so state `expansion` on the call or use
`fromDynamic()`.

### Scope at a glance

| Surface | Default scope | How to change it | Follows `queryDefaults.expansion`? | Static `kind` type |
|---------|---------------|------------------|------------------------------------|--------------------|
| `from(kind, alias)` | The kind, its subclasses and its `equivalentTo` kinds | `expansion: "exact" \| "subclasses" \| "narrower"` | Yes | `string` for a kind the compile-time ontology affects, else the literal; `"exact"` keeps the literal, a stated `"subclasses"` widens |
| `from([kinds], alias)` | Each listed kind expanded as `from(kind)` would, deduplicated | The same `expansion` option | Yes | Per listed kind, as `from(kind)` types it |
| `traverse(...).to(kind, alias)` | Same as `from(kind)` | The same `expansion` option | Yes | Same as `from(kind)` |
| `fromDynamic()` / `toDynamic()` | Same as `from(kind)` | The same `expansion` option | Yes | `string` (untyped for `"narrower"`); the token's literal for a `RuntimeNodeKind` under `"exact"` |
| [`parts()` / `wholes()`](/queries/recursive#composition-shortcuts-parts-and-wholes) | Every kind the composition relation reaches | `maxHops`, `via` | No | Untyped |
| Node collection reads (`find`, `count`, `updateWhere`, `compareAndSet`) | The exact kind | No option; query instead | No | The literal |
| [`store.search`](/fulltext-search) (`fulltext`, `vector`, `hybrid`) | The exact kind | `expansion: "exact" \| "subclasses"` | No | The literal; `"subclasses"` widens, as a stated `from(kind, alias, { expansion: "subclasses" })` does |
| [`subgraph({ includeKinds })`](/schemas-stores#storesubgraphroot-options) | Exactly the listed kinds | List every kind to include | No | Not applicable |
| [`store.getNodeByRef({ kind, id })`](/schemas-stores#storegetnodebyrefreference) | The exact kind | No option; name the row's own kind | No | The literal for a literal `kind`, else the graph's node union |
| [Graph algorithms' `nodeKinds`](/graph-algorithms) (`pageRank`, `personalizedPageRank`, `labelPropagation`, `weaklyConnectedComponents`, `stronglyConnectedComponents`, `findCycles`) | Exactly the listed kinds | List every kind to include | No | Not applicable |

An omitted `expansion` means the store default everywhere in the query
builder, and nowhere else. A kind whose subclasses only a persisted extension
declares is refused when the axis is left to the default (see above).

Pass `{ expansion: "exact" }` to narrow one alias back to the exact
kind, or set `queryDefaults.expansion: "exact"` on `createStore(...)` to
restore the exact-kind rows everywhere. The store default changes which rows
come back, not how an alias is typed: an alias over an affected kind keeps the
widened `kind` and `NodeId` types whatever the default, so state
`{ expansion: "exact" }` on the call to keep the literal alias type. `search()`, the collection
APIs (`find`, `count`, `updateWhere`, `compareAndSet`), `getNodeByRef()`,
`subgraph({ includeKinds })` and the graph algorithms' `nodeKinds` are
unaffected by this default and stay exact-kind: `pageRank({ nodeKinds:
["Party"] })` ranks `Party` nodes only, not the `Person` rows a polymorphic
`from("Party", "p")` returns, so list the subclasses to include them. An
`updateWhere()` `candidates` query is an ordinary query, though: it follows
this default, and it must resolve to exactly one kind, so pass
`{ expansion: "exact" }` when the candidate kind has subclasses or equivalents
(see [`updateWhere`](/schemas-stores#updatewhereparams)).

### `expansion: "narrower"` — kind-level taxonomies

`broader`/`narrower` model a hierarchy that is **not** a subtype relationship
— no schema contract is claimed, so the alias type stays untyped (`NodeAlias`,
no static property access). Use it for a small, fixed vocabulary known at
schema-authoring time; for a vocabulary that grows at runtime, prefer an
instance-level concept kind with a `broader` **edge** traversed
with `.recursive()` (see [Ontology](/ontology)).

```typescript
// ontology: [broader(Podcast, Media), broader(Video, Media)]
const rows = await store
  .query()
  .from("Media", "m", { expansion: "narrower" })
  .select((ctx) => ctx.m)
  .execute();
```

One alias carries exactly one axis, because `expansion` is one option with
one value — a contradiction like "subclasses and narrower" is not
expressible. An expansion naming a kind that is not registered, or (on
`to()`/`toDynamic()`) that the traversed edge does not admit as an endpoint,
is refused rather than silently narrowed; so is an `expansion` value outside
the three axes (`QUERY_ALIAS_EXPANSION_INVALID`), which only a JavaScript
caller can reach.

Omitting `options` entirely, passing `{}`, or passing an explicit `undefined`
all mean the same thing — take the store default — so an options bag can be
forwarded through your own helper without special-casing the empty case. A bag
whose `expansion` is not one literal forwards too, typed by every axis it can
carry: the alias takes the narrowest type all of them admit. A bag that can
only say `"exact"` keeps the exact type; one that may say `"subclasses"`, or
leave the store default for an affected kind, gives the polymorphic type (an
exact row is assignable to it); only a bag that can carry `"narrower"` is
untyped, as `"narrower"` itself is. Type the parameter with the exported
`AliasExpansionOptions`, or narrower:

```typescript
import type { AliasExpansionOptions } from "@nicia-ai/typegraph/query";

function people(options?: { expansion?: "exact" | "subclasses" }) {
  // p keeps Person's properties; its kind is string and its id the widened brand
  return store.query().from("Person", "p", options).select((ctx) => ctx.p.name);
}

function anyAxis(options: AliasExpansionOptions) {
  // may be "narrower", so the alias is untyped: no static property access
  return store.query().from("Person", "p", options);
}
```

## Runtime-declared kinds

`from()` requires `kind` to be a compile-time literal in your graph
definition. For kinds added at runtime via [graph
extensions](/graph-extensions), use `fromDynamic()`:

```typescript
// "Paper" was added by store.evolve(extension), so it isn't in the
// compile-time graph type. fromDynamic accepts arbitrary string kinds.
const recent = await store
  .query()
  .fromDynamic("Paper", "p")
  .whereNode("p", (p) => p.field("year").number().gte(2020))
  .select((ctx) => ctx.p)
  .execute();
```

The kind is validated against the registry — typos throw
`KindNotFoundError` instead of silently producing an empty query.
The alias's predicate accessor is `DynamicNodeAccessor`, which exposes
schema properties through a `.field(name)` discriminator —
`.field("year").number().gte(2020)` for type-narrow predicates,
`.field("year").eq(...)` directly for `BaseFieldAccessor` methods. See
[Traverse ▸ The `.field()`
discriminator](/queries/traverse#the-field-discriminator) for the full
surface.

`fromDynamic` mixes freely with typed `traverse` / `to` and the dynamic
siblings. See [graph extensions ▸ Querying extension
kinds](/graph-extensions#querying-extension-kinds) for the full story.

Passing Store-issued runtime-kind evidence instead of a string narrows the
alias to the graph-extension definition, so ordinary typed property access is
available. String inputs retain the discriminator-based dynamic surface.

## Return Type

`from()` returns a `QueryBuilder` that provides access to all query methods:

- [Filter](/queries/filter) - `whereNode()`, `whereEdge()`
- [Traverse](/queries/traverse) - `traverse()`, `optionalTraverse()`
- [Recursive](/queries/recursive) - `.recursive()`, and the composition
  shortcuts [`parts()` /
  `wholes()`](/queries/recursive#composition-shortcuts-parts-and-wholes)
- [Shape](/queries/shape) - `select()`, `aggregate()`
- [Order](/queries/order) - `orderBy()`, `limit()`, `offset()`
- [Aggregate](/queries/aggregate) - `groupBy()`, `groupByNode()`
- [Temporal](/queries/temporal) - `temporal()`
- [Compose](/queries/compose) - `pipe()`

## Next Steps

- [Filter](/queries/filter) - Reduce results with `whereNode()`
- [Traverse](/queries/traverse) - Navigate to related nodes
- [Shape](/queries/shape) - Define output with `select()`
