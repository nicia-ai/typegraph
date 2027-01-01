---
title: Traverse
description: Navigate relationships with traverse() and optionalTraverse()
---

Traversals let you navigate relationships in your graph. Instead of writing complex SQL joins,
describe the path you want to follow.

## Single-Hop Traversal

Follow one edge from a node to connected nodes:

```typescript
const employments = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.id.eq("alice-123"))
  .traverse("worksAt", "e")      // Follow worksAt edges
  .to("Company", "c")            // Arrive at Company nodes
  .select((ctx) => ({
    person: ctx.p.name,
    company: ctx.c.name,
    role: ctx.e.role,            // Edge properties are accessible
  }))
  .execute();
```

## Parameters

### traverse()

```typescript
.traverse(edgeKind, edgeAlias, options?)
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `edgeKind` | `string` or `readonly string[]` | One registered edge kind or a nonempty list of registered edge kinds |
| `edgeAlias` | `string` | Unique alias for referencing this edge |
| `options.direction` | `"out" \| "in"` | Traversal direction (default: `"out"`) |
| `options.expand` | `"none" \| "implying" \| "inverse" \| "all"` | Ontology edge expansion mode (default: `"inverse"`) |
| `options.from` | `string` | Fan-out from a different node alias |

### optionalTraverse()

```typescript
.optionalTraverse(edgeKind, edgeAlias, options?)
```

Uses the same options as `traverse()`, but returns optional edge/node values in the result context.

### to()

```typescript
.to(nodeKind, nodeAlias, options?)
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `nodeKind` | `string` | The target node kind |
| `nodeAlias` | `string` | Unique alias for referencing this node |
| `options.expansion` | `"exact" \| "subclasses" \| "narrower"` | The target alias's expansion axis. `"subclasses"` (the default) includes subclass kinds — and any kind declared `equivalentTo` the target; `"exact"` is the named kind alone; `"narrower"` follows `broader`/`narrower` descendants instead |

## Direction

By default, traversals follow edges in their defined direction (from → to). Use `direction: "in"` to traverse backwards:

```typescript
// Edge definition: worksAt goes from Person → Company

// Forward: Find companies where Alice works
.from("Person", "p")
.traverse("worksAt", "e")           // Person → Company
.to("Company", "c")

// Backward: Find people who work at Acme
.from("Company", "c")
.whereNode("c", (c) => c.name.eq("Acme"))
.traverse("worksAt", "e", { direction: "in" })  // Company ← Person
.to("Person", "p")
```

## Edge Properties

Edges can carry properties. Access them through the edge alias:

```typescript
const employments = await store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e")
  .to("Company", "c")
  .select((ctx) => ({
    person: ctx.p.name,
    company: ctx.c.name,
    role: ctx.e.role,           // Edge property
    salary: ctx.e.salary,       // Edge property
    startDate: ctx.e.startDate, // Edge property
  }))
  .execute();
```

### Edge Object Structure

Each edge provides these fields:

| Property | Type | Description |
|----------|------|-------------|
| `id` | `string` | Unique edge identifier |
| `kind` | `string` | Edge type name |
| `fromId` | `string` | ID of the source node |
| `toId` | `string` | ID of the target node |
| `meta.createdAt` | `string` | When the edge was created |
| `meta.updatedAt` | `string` | When the edge was last updated |
| `meta.deletedAt` | `string \| undefined` | Soft delete timestamp |
| `meta.validFrom` | `string \| undefined` | Temporal validity start |
| `meta.validTo` | `string \| undefined` | Temporal validity end |
| *schema props* | varies | Properties defined in edge schema |

### Filtering on Edge Properties

Use `whereEdge()` to filter based on edge values:

```typescript
const highPaying = await store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e")
  .whereEdge("e", (e) => e.salary.gte(100000))
  .to("Company", "c")
  .select((ctx) => ({
    person: ctx.p.name,
    company: ctx.c.name,
    salary: ctx.e.salary,
  }))
  .execute();
```

## Multi-Hop Traversals

Chain traversals to follow multiple relationships:

```typescript
const projectTasks = await store
  .query()
  .from("Person", "person")
  .whereNode("person", (p) => p.name.eq("Alice"))
  .traverse("worksOn", "e1")
  .to("Project", "project")
  .traverse("hasTask", "e2")
  .to("Task", "task")
  .select((ctx) => ({
    person: ctx.person.name,
    project: ctx.project.name,
    task: ctx.task.title,
  }))
  .execute();
```

Each hop starts from the previous node set and arrives at new nodes.

### Alternative Edge Kinds

Pass a nonempty list to follow any of its edge kinds in one step. `.to()` accepts targets from any
listed edge in the chosen direction. The step uses one edge alias, with properties that every listed
kind declares with compatible types. This applies to filters, selections, and alias-form
`orderBy()`. Selecting `kind` identifies the relationship. Select a single edge kind when you need
properties specific to it. A kind repeated in the list is considered once.

```typescript
const dependencies = await store
  .query()
  .from("Person", "person")
  .traverse(["leads", "supports"], "participation", { expand: "none" })
  .to("Project", "project")
  .traverse("dependsOn", "dependency")
  .recursive({ minHops: 1 })
  .to("Project", "prerequisite")
  .select(({ participation, prerequisite }) => ({
    via: participation.kind, // "leads" | "supports"
    prerequisite,
  }))
  .execute();
```

`optionalTraverse()` accepts the same lists and keeps start rows when none of the listed kinds
matches. Either method throws `ConfigurationError` for an empty array supplied at runtime.

Ontology expansion applies to each listed kind. The alias is typed from the listed kinds. Use
`expand: "none"` when the returned edge must have a listed `kind` and its declared properties, since
an inverse or implying edge can have its own kind and schema.

### Mixed Directions

Combine forward and backward traversals:

```typescript
const teamStructure = await store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e1")                      // Forward: Person → Company
  .to("Company", "c")
  .traverse("manages", "e2", { direction: "in" }) // Backward: Person ← manages
  .to("Person", "manager")
  .select((ctx) => ({
    employee: ctx.p.name,
    company: ctx.c.name,
    manager: ctx.manager.name,
  }))
  .execute();
```

## Optional Traversals

Use `optionalTraverse()` for LEFT JOIN semantics—include results even when the traversal has no matches:

```typescript
const peopleWithOptionalEmployer = await store
  .query()
  .from("Person", "p")
  .optionalTraverse("worksAt", "e")
  .to("Company", "c")
  .select((ctx) => ({
    person: ctx.p.name,
    company: ctx.c?.name,  // May be undefined if no employer
  }))
  .execute();

// Includes all people, even those without a worksAt edge
```

A predicate on the optional target filters the traversal, not the start rows. A start row whose targets
all fail it, or that has none, comes back once with the optional side absent. That holds for a search
predicate too: `$fulltext.matches()`, `.similarTo()` or both on the optional target keep every start
row, with only the targets in the search's top-k candidates on the optional side. In the relevance order,
a row whose optional side is absent has no score and sorts after every matched row on every backend;
`orderBy()` breaks ties among such rows.

```typescript
const peopleWithClimateArticles = await store
  .query()
  .from("Person", "p")
  .optionalTraverse("authored", "a", { direction: "in" })
  .to("Document", "d")
  .whereNode("d", (d) => d.$fulltext.matches("climate", 10))
  .select((ctx) => ({
    person: ctx.p.name,
    title: ctx.d?.title, // undefined when no article of theirs matched
  }))
  .execute();
```

### Mixing Required and Optional

```typescript
const employeesWithOptionalManager = await store
  .query()
  .from("Person", "p")
  .traverse("worksAt", "e1")              // Required: must work at a company
  .to("Company", "c")
  .optionalTraverse("reportsTo", "e2")    // Optional: might not have manager
  .to("Person", "manager")
  .select((ctx) => ({
    employee: ctx.p.name,
    company: ctx.c.name,
    manager: ctx.manager?.name,           // undefined for top-level employees
  }))
  .execute();
```

### Optional Edge Access

With optional traversals, the edge may be `undefined`:

```typescript
.select((ctx) => ({
  person: ctx.p.name,
  company: ctx.c?.name,      // Node may be undefined
  role: ctx.e?.role,         // Edge may be undefined
  salary: ctx.e?.salary,
}))
```

## Ontology-Aware Traversals

If your ontology defines edge implications, expand queries to include implying edges:

```typescript
// Ontology: implies(marriedTo, knows), implies(bestFriends, knows)

const connections = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.eq("Alice"))
  .traverse("knows", "e", { expand: "implying" })
  .to("Person", "other")
  .select((ctx) => ctx.other.name)
  .execute();

// Returns people connected via "knows", "marriedTo", or "bestFriends"
```

`expand: "implying"` is only reachable for endpoint-compatible implications:
every node kind an implying edge (e.g. `marriedTo`) allows on a side must be
assignable to a kind the implied edge (`knows`) allows on that same side.
`implies()` relations that don't satisfy this are rejected with a
`ConfigurationError` when the graph is built into a store, so an
`expand: "implying"` traversal can never fold in rows whose kind couldn't
actually satisfy the traversal's own endpoints. See
[Ontology → Edge Relationships](/ontology#edge-relationships) for details.

If your ontology defines inverse edge kinds, you can expand traversals to include inverse edges:

```typescript
// Ontology: inverseOf(manages, managedBy)

const relationships = await store
  .query()
  .from("Person", "p")
  .whereNode("p", (p) => p.name.eq("Alice"))
  .traverse("manages", "e", { expand: "inverse" })
  .to("Person", "other")
  .select((ctx) => ({
    name: ctx.other.name,
    viaEdgeKind: ctx.e.kind,
  }))
  .execute();

// Traverses both "manages" and "managedBy"
```

You can combine both options:

```typescript
.traverse("knows", "e", { expand: "all" })
```

`expand: "all"` repeats `implies` and `inverseOf` until a fixpoint, so chains
such as `inverseOf(A, B)`, `implies(C, B)`, and `inverseOf(C, D)` also traverse
`D` in the forward direction (while `"inverse"` remains a single inverse step
and `"implying"` never flips direction).

:::note[Default expansion mode]
The default expansion mode for `traverse()` is `"inverse"`, meaning traversals automatically include inverse edge kinds
from your ontology. To opt out for a single traversal, pass `expand: "none"`. To change the default
for all traversals, set `queryDefaults.traversalExpansion` in `createStore` options. (Graph algorithms on
`store.algorithms` default to `expand: "none"` and do not inherit `queryDefaults.traversalExpansion`.)
:::

## Composition Traversals

When the edge you'd traverse is a declared [composition](/ontology#composition)
relation (`partOf` / `hasPart`), `parts()` and `wholes()` are shorter than
`traverse().recursive().to(...)` and stay correct as the relation grows across
edge kinds and orientations — see [Recursive ▸ Composition Shortcuts: `parts()`
and `wholes()`](/queries/recursive#composition-shortcuts-parts-and-wholes) for
the full picture.

## Runtime-declared kinds

For kinds and edges added at runtime via [graph
extensions](/graph-extensions), use the string-keyed siblings
`fromDynamic` (covered on [Source](/queries/source#runtime-declared-kinds)),
`traverseDynamic`, `optionalTraverseDynamic`, and `toDynamic`:

```typescript
const rows = await store
  .query()
  .fromDynamic("Paper", "p")
  .traverseDynamic("authoredBy", "a")
  .toDynamic("Author", "u")
  .whereNode("p", (p) => p.field("year").number().gte(2020))
  .select((ctx) => ({ paper: ctx.p, author: ctx.u, edge: ctx.a }))
  .execute();
```

Each method runtime-validates against the registry — typos throw
`KindNotFoundError`, and a `toDynamic` target that isn't a valid
endpoint for the current edge / direction throws `EndpointError`.

### The `.field()` discriminator

Predicate accessors on dynamic-declared aliases expose schema properties
through a `.field(name)` discriminator. `BaseFieldAccessor` methods
(`eq`, `isNull`, `in`, `notIn`) work directly. Type-specific predicates
sit behind one of:

| Discriminator | Returns |
| --- | --- |
| `.string()` | `StringFieldAccessor` (`gte`, `contains`, `like`, …) |
| `.number()` | `NumberFieldAccessor` (`gte`, `between`, …) |
| `.date()` | `DateFieldAccessor` |
| `.array()` | `ArrayFieldAccessor<unknown>` |
| `.object()` | `ObjectFieldAccessor<...>` |
| `.embedding()` | `EmbeddingFieldAccessor` (`similarTo`) |

Each discriminator validates against the registered Zod schema at
query-build time and throws `TypeError` on mismatch:

```typescript
.whereNode("p", (p) => p.field("year").number().gte(2020))   // ✓
.whereNode("p", (p) => p.field("year").string().eq("2020"))  // throws TypeError
.whereNode("p", (p) => p.field("yera").number().gte(2020))   // throws (unknown property)

// BaseFieldAccessor methods don't need a discriminator.
.whereNode("p", (p) => p.field("year").isNotNull())          // ✓
```

The same `.field()` API is available on edge accessors:

```typescript
.whereEdge("a", (e) => e.field("order").number().eq(1))
```

### Mixed typed and dynamic aliases

Typed and dynamic aliases interleave in one query. Each alias's
predicate accessor is resolved independently — typed aliases keep their
narrow accessors, dynamic aliases get `.field()`:

```typescript
const rows = await store
  .query()
  .from("Document", "d")              // compile-time kind
  .traverseDynamic("taggedWith", "e") // runtime edge
  .toDynamic("Tag", "n")              // runtime target
  .whereNode("d", (d) => d.title.eq("the doc"))                    // typed: direct
  .whereNode("n", (n) => n.field("label").string().eq("research")) // dynamic
  .select((ctx) => ({ doc: ctx.d, tag: ctx.n }))
  .execute();
```

A typed `traverse("knownEdge", "e")` followed by `toDynamic(target, "n")`
keeps `e` typed — `e.role.eq(...)` works without `.field()` because the
edge schema is known at compile time. Only aliases declared via
`fromDynamic` / `traverseDynamic` / `optionalTraverseDynamic` /
`toDynamic` go through the discriminator.

### Optional dynamic traversal

`optionalTraverseDynamic` is the LEFT-JOIN sibling. Source nodes
without a matching edge still surface, with the edge and target aliases
as `undefined`:

```typescript
const papersWithOptionalAuthor = await store
  .query()
  .fromDynamic("Paper", "p")
  .optionalTraverseDynamic("authoredBy", "a")
  .toDynamic("Author", "u")
  .select((ctx) => ({
    paperTitle: ctx.p.title,
    authorName: ctx.u?.name, // undefined for orphan papers
    order: ctx.a?.order,
  }))
  .execute();
```

## Real-World Examples

### Organizational Hierarchy

```typescript
const teamMembers = await store
  .query()
  .from("Person", "manager")
  .whereNode("manager", (p) => p.name.eq("VP Engineering"))
  .traverse("manages", "e")
  .to("Person", "report")
  .select((ctx) => ({
    manager: ctx.manager.name,
    report: ctx.report.name,
    department: ctx.report.department,
  }))
  .execute();
```

### Social Graph

```typescript
const friends = await store
  .query()
  .from("Person", "me")
  .whereNode("me", (p) => p.id.eq(currentUserId))
  .traverse("follows", "e")
  .to("Person", "friend")
  .select((ctx) => ({
    id: ctx.friend.id,
    name: ctx.friend.name,
    followedAt: ctx.e.meta.createdAt,
  }))
  .orderBy("e", "meta.createdAt", "desc")
  .limit(50)
  .execute();
```

### E-Commerce

```typescript
const orderDetails = await store
  .query()
  .from("Order", "o")
  .whereNode("o", (o) => o.id.eq(orderId))
  .traverse("contains", "e")
  .to("Product", "p")
  .select((ctx) => ({
    product: ctx.p.name,
    quantity: ctx.e.quantity,
    unitPrice: ctx.e.unitPrice,
  }))
  .execute();
```

## Next Steps

- [Recursive](/queries/recursive) - Variable-length paths with `recursive()`
- [Filter](/queries/filter) - Filter nodes and edges with predicates
- [Shape](/queries/shape) - Transform output with `select()`
