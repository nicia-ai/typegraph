---
title: Graph Algorithms
description: Traversal, connectivity, label propagation, and PageRank on store.algorithms
---

Graph queries like "are Alice and Bob connected?" or "who is within two hops
of this node?" are common enough that writing them as recursive CTEs by hand
gets repetitive. TypeGraph exposes the high-utility algorithms as a small
facade on the store:

```typescript
store.algorithms.shortestPath(alice, bob, { edges: ["knows"] });
store.algorithms.weightedShortestPath(alice, bob, {
  edges: ["knows"],
  weightProperty: "strength",
});
store.algorithms.reachable(alice, { edges: ["knows"] });
store.algorithms.canReach(alice, bob, { edges: ["knows"] });
store.algorithms.neighbors(alice, { edges: ["knows"], depth: 2 });
store.algorithms.degree(alice, { edges: ["knows"] });
store.algorithms.weaklyConnectedComponents({
  edges: ["knows"],
  nodeKinds: ["Person"],
});
store.algorithms.stronglyConnectedComponents({
  edges: ["knows"],
  cyclesOnly: true,
});
store.algorithms.findCycles({ edges: ["knows"], maxLength: 4 });
store.algorithms.labelPropagation({
  edges: ["knows"],
  nodeKinds: ["Person"],
});
store.algorithms.pageRank({ edges: ["knows"], nodeKinds: ["Person"] });
store.algorithms.personalizedPageRank({
  edges: ["knows"],
  seeds: [{ id: alice.id, kind: "Person" }],
});
```

Traversal calls use a set-based breadth-first frontier. Each level expands the
current `(id, kind)` set with a bind-limit-aware SQL query. Transactional
backends keep the visited set in a temporary working table; backends without a
pinned transaction send the frontier inline, packing one too large for the
statement's bind parameters into a JSON parameter. Each node is admitted
only at its minimum depth. Reachability rounds deduplicate edge targets before
checking target-node visibility and do not compute unused predecessors.
`shortestPath` and `canReach` search from both endpoints, retain predecessors for
path reconstruction, and stop when the frontiers meet.
`degree` remains a single `COUNT` query. Exact algorithms behave identically on
SQLite and PostgreSQL; PageRank follows the numerical-tolerance contract below.

The inline fallback is intentionally limited to bounded traversals. Whole-graph
iterative algorithms such as WCC, label propagation, and PageRank require a pinned transactional connection and
fail through their typed capability gate when one is unavailable; they never
silently switch to a second full algorithm implementation.

## When to Reach for Algorithms

| You want to... | Use |
|----------------|-----|
| Find the fewest-hop route between two nodes | `shortestPath` |
| Find the cheapest route by a numeric edge property | `weightedShortestPath` |
| Score each reachable node by the strongest bottleneck route | `widestPathScores` |
| List every node reachable from a source | `reachable` |
| Check whether a node is reachable at all | `canReach` |
| Get the k-hop neighborhood of a node | `neighbors` |
| Count incident edges (in, out, or both) | `degree` |
| Partition all visible nodes by undirected connectivity | `weaklyConnectedComponents` |
| Find mutually reachable groups or nodes in directed cycles | `stronglyConnectedComponents` |
| Inspect concrete directed cycles | `findCycles` |
| Find deterministic communities by neighbor-label voting | `labelPropagation` |
| Rank nodes by global structural importance | `pageRank` |
| Rank nodes relative to weighted seed nodes | `personalizedPageRank` |
| Filter, sort, or project over traversal results | `.query().traverse()` / `.recursive()` |
| Hydrate an entity plus all its relationships | `store.subgraph()` |

Traversal algorithms return lightweight `{ id, kind, depth }` records rather
than fully hydrated nodes. WCC and SCC return one
`{ id, kind, componentId, componentKind, size }` membership per visible node
(SCC adds `hasCycle`), so the two results join on `(componentKind, componentId)`.
`widestPathScores` returns `{ id, kind, score }` records ordered by `(id, kind)`.
Label propagation returns `{ id, kind, labelId, labelKind }` memberships.
PageRank returns `{ id, kind, score }` records ordered by descending score.
Use `store.nodes.<Kind>.getByIds(...)` when you need the full node data.

## Shared Options

The unweighted traversal methods share the following options. Weighted methods list their options below.

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `edges` | `readonly EdgeKinds<G>[]` | *(required)* | Edge kinds to follow |
| `maxHops` | `number` | `10` | Maximum traversal depth (1 – 1000) |
| `direction` | `"out" \| "in" \| "both"` | `"out"` | Edge direction |
| `cyclePolicy` | `"prevent" \| "allow"` | `"prevent"` | Compatibility option; both values use set-based node de-duplication |
| `temporalMode` | `TemporalMode` | `graph.defaults.temporalMode` | Filter applied to nodes and edges along the traversal — see [Temporal Behavior](#temporal-behavior) |
| `asOf` | `string` (ISO-8601) | *(none)* | Snapshot timestamp, required when `temporalMode: "asOf"` |
| `expand` | `"none" \| "implying" \| "inverse" \| "all"` | `"none"` | Ontology edge expansion mode — see [Ontology Expansion and Identity Resolution](#ontology-expansion-and-identity-resolution) |
| `resolveIdentity` | `boolean` | `false` | Collapse `sameAs` equivalence classes via `identityClosure` (supported in `"current"` valid-time mode only) |
| `workingMemory` | `string` | *(inherits server `work_mem`)* | Opt-in, transaction-scoped `work_mem` override for iterative rounds on PostgreSQL (`SET LOCAL` semantics); validated as `<digits>kB\|MB\|GB` within 64kB–2147483647kB, ignored by SQLite |

### Ontology Expansion and Identity Resolution

Every algorithm accepts `expand` and `resolveIdentity`, and the whole-graph
algorithms that take `nodeKinds` (`weaklyConnectedComponents`,
`stronglyConnectedComponents`, `findCycles`, `labelPropagation`, `pageRank`,
and `personalizedPageRank`) also accept `expansion`:

- **`expand`** (`"none" | "implying" | "inverse" | "all"`, default **`"none"`**)
  expands `edges` through declared `implies` and `inverseOf` ontology relations.
  Unlike `query().traverse()`, which defaults to `"inverse"` and reads
  `queryDefaults.traversalExpansion`, algorithms default to `"none"` and do
  **not** inherit `queryDefaults`.
  - `"none"` — only the listed edge kinds.
  - `"implying"` — adds edge kinds that transitively imply the listed kinds
    without flipping direction.
  - `"inverse"` — adds declared inverse edge kinds in the opposite physical
    direction (single inverse step).
  - `"all"` — repeats `implies` and `inverseOf` to a fixpoint (for example,
    `inverseOf(A, B), implies(C, B), inverseOf(C, D)` also reaches `D`).
- **`expansion`** (`"exact" | "subclasses"`, default **`"exact"`**) controls
  whether `nodeKinds` expands through `subClassOf` and `equivalentTo`. Unlike
  `query().from()`, which defaults to `"subclasses"` and reads
  `queryDefaults.expansion`, algorithms default to `"exact"` and do **not**
  inherit `queryDefaults`. Passing `expansion: "subclasses"` without `nodeKinds`
  or passing `"narrower"` throws `ConfigurationError`.
- **`resolveIdentity`** (`boolean`, default `false`) collapses
  `sameAs`-equivalent nodes onto their canonical `(class_kind, class_id)`
  representative via `identityClosure` so edges incident to any alias
  participate in the traversal or induced subgraph. Because `identityClosure`
  materializes only the live `"current"` state, `resolveIdentity: true` is
  refused with `ConfigurationError` under `"asOf"`, `"includeEnded"`,
  `"includeTombstones"`, or `recordedAsOf`.

Every algorithm rejects with `KindNotFoundError` when `edges`, or the
`nodeKinds` scope of `labelPropagation`, `weaklyConnectedComponents`,
`stronglyConnectedComponents`, `findCycles`, and `pageRank`, names an
unregistered kind. A view returned by `store.asOf(...)` or `store.view(...)`
exposes the same algorithms with its temporal coordinate sealed: stating
`temporalMode` or `asOf` on a view call rejects with `ConfigurationError`
(`STORE_VIEW_SEALED_COORDINATE`).

`direction: "both"` treats edges as undirected. `cyclePolicy` remains accepted
for compatibility with recursive query-builder traversals, but it does not
change these algorithms: their node-set results and shortest paths never need
to revisit a node.

## shortestPath

Finds the fewest-hop path from `from` to `to`. Returns `undefined` when no
path exists within `maxHops`.

```typescript
const path = await store.algorithms.shortestPath(alice, bob, {
  edges: ["knows"],
  maxHops: 6,
});

if (path) {
  console.log(`${path.depth} hops:`, path.nodes.map((n) => n.id));
}
```

The result contains the ordered sequence of nodes (endpoints inclusive) and
the hop count:

```typescript
type ShortestPathResult = Readonly<{
  nodes: readonly Readonly<{ id: string; kind: string }>[];
  depth: number;
}>;
```

Source equal to target returns a zero-length path containing just that
node. Endpoints that don't pass the resolved temporal filter return
`undefined` — see [Temporal Behavior](#temporal-behavior).
When several minimum-hop paths exist, predecessor and meeting-node ties use
the smallest `(id, kind)` identity under portable binary ordering, so the
selected path is identical across backends and execution strategies.

## weightedShortestPath

Finds the minimum-total-weight path from `from` to `to`, weighting each
traversed edge by a numeric property stored on it. This is the shape of
LDBC's "trusted connection paths" query (Interactive IC14): the cheapest
route where each hop's cost reflects, say, interaction strength — which is
usually not the fewest-hop route.

```typescript
const path = await store.algorithms.weightedShortestPath(alice, bob, {
  edges: ["knows"],
  weightProperty: "interactionCost",
  direction: "both",
});

if (path) {
  console.log(`weight ${path.totalWeight} over ${path.depth} hops`);
}
```

```typescript
type WeightedShortestPathResult = Readonly<{
  nodes: readonly Readonly<{ id: string; kind: string }>[];
  depth: number; // hop count, nodes.length - 1
  totalWeight: number; // sum of traversed edge weights
}>;
```

Options differ from the unweighted traversals:

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `edges` | `readonly EdgeKinds<G>[]` | *(required)* | Edge kinds to follow |
| `weightProperty` | `string` | *(required)* | Top-level edge property holding each edge's non-negative numeric weight. An all-digit name (`"0"`), `"-"`, or a name containing a double quote or a NUL character throws `ConfigurationError`: a JSON path cannot address it as an object key on every backend |
| `defaultWeight` | `number` | *(none)* | Substituted for edges missing the property; must be non-negative and within the audit's upper bound (~9.7e288) |
| `direction` | `"out" \| "in" \| "both"` | `"out"` | Edge direction |
| `maxIterations` | `number` | `1000` | Relaxation-round backstop; exceeding it throws `GraphAlgorithmConvergenceError` |
| `temporalMode` / `asOf` / `workingMemory` | | | Same as the shared options above |

There is no `maxHops`: cost-ordered search does not settle nodes in hop
order, so a hop bound is not a natural stopping rule here. The algorithm
relaxes frontier nodes round by round (with parallel edges collapsing to
their cheapest member), prunes any candidate costing strictly more than a
known path to the target — equal-cost candidates stay in play so every
equal-cost route to the target is considered — and stops when no distance
improves.

**Weights are validated up front.** Before any traversal rounds run, every
visible edge of the selected kinds is audited; the call throws a typed
`InvalidEdgeWeightError` naming the offending edge when a weight is:

- **negative** — the pruning that makes the search terminate early assumes
  non-negative weights, so they are rejected rather than silently mis-answered;
- **non-numeric** — a JSON string like `"5"` does not count; the property
  must be stored as a JSON number (a JSON `null` counts as missing, not
  non-numeric);
- **out of range** — a magnitude above ~9.7e288 (bounded so path sums can
  never overflow the double range, on either backend) or a nonzero
  magnitude below the smallest IEEE 754 double. One engine caveat:
  SQLite's JSON parser rounds sub-denormal text like `1e-400` to `0`
  before SQL can observe it, so only PostgreSQL can reject that case;
- **missing** without a configured `defaultWeight`.

The audit covers the selected edge kinds globally (not just edges the
traversal happens to reach), so a data problem fails deterministically no
matter which endpoints you query. Weight arithmetic uses IEEE 754 double
precision on both backends: total weights are always backend-identical,
and — unless a single call's `edges` list exceeds the backend's
bind-parameter budget (hundreds of kinds, where equal-weight predecessor
ties can resolve differently) — so is the returned node sequence.

Path extraction honors the backend's
[`recursiveTraversal`](/backend-setup#recursive-traversal-capability) declaration. A supported
backend reconstructs the result with one recursive statement. A backend declaring
`{ supported: false, reason }` still runs the full weighted search when it supports the temporary
working-table operations the algorithm requires; TypeGraph reconstructs the same result by walking
predecessors instead, using `path.depth + 1` extraction statements. This affects round trips, not
the selected path or its weight. The unweighted traversal algorithms do not emit a recursive CTE
and are unaffected by this capability.

## widestPathScores

For each node reachable from a source, `widestPathScores` returns the highest minimum edge weight over all
routes to that node. For example, a direct link with capacity 3 loses to a two-hop route with capacities 8
and 5. The best bottleneck score is 5.

```typescript
const scores = await store.algorithms.widestPathScores(alice, {
  edges: ["knows"],
  weightProperty: "capacity",
  direction: "out",
});
// Each row has { id, kind, score }, ordered by (id, kind) in binary order.
```

Pass a node or an explicit `{ kind, id }` so nodes of different kinds can share an ID. The result omits the
source, even when a cycle leads back to it. A missing or invisible source yields an empty array after the
weight audit.

Weights may be negative, zero, or positive. Every visible edge of the selected kinds must have a numeric
weight within the supported magnitude (about 9.7e288), including edges disconnected from the source. Set
`defaultWeight` to supply a value for an absent property or JSON null. Without a default, either raises
`InvalidEdgeWeightError`. Other nonnumeric values, including numeric strings, raise the same error even with
a default.

The options match `weightedShortestPath` except that `maxHops` and `cyclePolicy` do not apply and weights may be
negative: `edges`, `direction` (`"out"`, `"in"`, or `"both"`), `weightProperty`, `defaultWeight`, `maxIterations`,
`workingMemory`, `temporalMode`, and `asOf`. Both algorithms refuse NaN, infinite, and nonnumeric weights with
`InvalidEdgeWeightError`; only `weightedShortestPath` also refuses negative weights. Valid-time and
recorded-time views supply their pinned coordinates. Each round propagates improvements until scores settle.
`maxIterations` defaults to 1000 and includes the final round that confirms convergence. An exhausted bound
raises `GraphAlgorithmConvergenceError`.

The weight audit and traversal share one transaction snapshot. Backends with interactive transactions can
use a temporary working table or an inline frontier. A backend without interactive transactions
raises `UnsupportedBackendCapabilityError` before reading the graph. PostgreSQL must report repeatable-read
or serializable isolation on the actual transaction.

## reachable

Returns every node reachable from `from` within `maxHops`, annotated with
the shortest depth at which it was discovered.

```typescript
const reachable = await store.algorithms.reachable(alice, {
  edges: ["knows"],
  maxHops: 3,
});
// [{ id, kind, depth: 0 }, { id, kind, depth: 1 }, ...]
```

Pass `excludeSource: true` to drop the zero-depth source entry. Results are
sorted by ascending depth.

## canReach

Fast boolean check that uses the same balanced bidirectional BFS as
`shortestPath` and stops as soon as the two visited sets meet.

```typescript
const connected = await store.algorithms.canReach(alice, bob, {
  edges: ["knows"],
  maxHops: 6,
});
```

Use this when you only care whether a path exists. It shares the same search
cost as `shortestPath` but does not return the reconstructed path.

## neighbors

The k-hop neighborhood of a node, with the source always excluded. `depth`
defaults to `1`, so `neighbors(alice)` returns Alice's immediate
connections.

```typescript
const immediate = await store.algorithms.neighbors(alice, {
  edges: ["knows"],
});

const twoHop = await store.algorithms.neighbors(alice, {
  edges: ["knows"],
  depth: 2,
});
```

Semantically equivalent to `reachable({ maxHops: depth, excludeSource: true })`,
but the name reads more naturally for neighborhood queries.

## degree

Counts the edges incident to a node. An edge counts only when the edge and both
of its endpoint nodes are visible under the resolved temporal filter, the same
rule the traversals follow: an edge to a node whose `validTo` has passed is not
counted, and a node that is not visible itself has degree 0. Self-loops
contribute once when `direction` is `"both"`. Parallel edges each count, so a
degree can be larger than the number of `neighbors`.

```typescript
const friends = await store.algorithms.degree(alice, {
  edges: ["knows"],
  direction: "out",
});

const connections = await store.algorithms.degree(alice, {
  edges: ["knows"],
  // direction: "both" is the default
});

const everything = await store.algorithms.degree(alice);
// No `edges` option counts all edge kinds in the graph
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `edges` | `readonly EdgeKinds<G>[]` | all kinds | Edge kinds to count (empty array returns 0) |
| `direction` | `"out" \| "in" \| "both"` | `"both"` | Count outgoing, incoming, or either |
| `temporalMode` | `TemporalMode` | `graph.defaults.temporalMode` | Filter applied to the counted edges and both of their nodes |
| `asOf` | `string` (ISO-8601) | *(none)* | Snapshot timestamp, required when `temporalMode: "asOf"` |

`degree` runs a single `COUNT` query, not a recursive CTE, so it's
efficient even for hub nodes with thousands of edges. The query also checks the
node at the other end of each edge, so its cost grows with the edges it counts.

## PageRank and Personalized PageRank

`pageRank` scores every visible node by the stationary probability of a random
walk over the selected edges. `personalizedPageRank` uses the same power
iteration but teleports to weighted seed nodes instead of uniformly across the
graph. Both methods operate on the visible induced graph; `nodeKinds` can narrow
that graph without allowing transitions through excluded nodes.

By default, every algorithm's `nodeKinds` matches each listed kind exactly
(`expansion: "exact"`). Unlike a query source, which is polymorphic by default
and reads `queryDefaults.expansion`, algorithms do not include `subClassOf` or
`equivalentTo` kinds unless you pass `expansion: "subclasses"` alongside
`nodeKinds` (see [Scope at a glance](/queries/source#scope-at-a-glance)).

```typescript
const globalScores = await store.algorithms.pageRank({
  edges: ["knows", "cites"],
  nodeKinds: ["Person", "Paper"],
  direction: "out",
  topK: 20,
});

const relatedToAlice = await store.algorithms.personalizedPageRank({
  edges: ["knows"],
  direction: "both",
  seeds: [
    { id: alice.id, kind: "Person", weight: 3 },
    { id: bob.id, kind: "Person" }, // weight defaults to 1
  ],
});
// [{ id, kind, score }, ...] — highest score first

// Edge weights: rank leaves a node in proportion to each edge's `strength`.
const weightedRelatedToAlice = await store.algorithms.personalizedPageRank({
  edges: ["knows"],
  weightProperty: "strength",
  defaultWeight: 1, // for edges that do not store a strength
  seeds: [{ id: alice.id, kind: "Person" }],
});
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `edges` | `readonly EdgeKinds<G>[]` | *(required)* | Edge kinds defining transitions |
| `nodeKinds` | `readonly NodeKinds<G>[]` | all visible kinds | Induced node subgraph to rank |
| `direction` | `"out" \| "in" \| "both"` | `"out"` | Follow stored, reversed, or undirected transitions |
| `weightProperty` | `string` | *(none: every edge counts 1)* | Top-level edge property holding each edge's non-negative numeric weight. An all-digit name (`"0"`), `"-"`, or a name containing a double quote or a NUL character throws `ConfigurationError`, as on `weightedShortestPath` |
| `defaultWeight` | `number` | *(none)* | Substituted for edges missing the property; requires `weightProperty`, and must be non-negative and within the audit's upper bound (~9.7e288) |
| `dampingFactor` | `number` in `[0, 1)` | `0.85` | Probability of following an edge rather than teleporting |
| `tolerance` | positive finite `number` | `1e-8` | Maximum per-node score change accepted as convergence |
| `maxIterations` | positive integer | `1000` | Power-iteration backstop; exceeding it throws |
| `topK` | positive safe integer | all scores | Return the first K scores after deterministic ordering |
| `workingMemory` | PostgreSQL memory string | inherited | Same transaction-scoped override described above |

Personalized seeds are qualified by the full `(kind, id)` identity so same-ID
nodes of different kinds remain distinct. Seed weights must be finite and
positive; duplicates are combined and the vector is normalized. A seed outside
the temporal/node-kind scope throws `ConfigurationError` instead of silently
losing teleport mass.

Dangling-node mass is redistributed through the same teleport vector, keeping
the scores normalized to approximately one. Parallel physical edges retain
their multiplicity. With `direction: "both"`, a physical self-loop contributes
once rather than once per expansion direction.

With `weightProperty`, a node's rank is distributed over its out-edges in
proportion to their weights instead of equally: parallel edges add their
weights, and a zero-weight edge carries nothing. A node whose out-edge weights
sum to zero is dangling, exactly as a node with no out-edge is. The weights go
through the same up-front audit as `weightedShortestPath` (see
[weightedShortestPath](#weightedshortestpath)): before any round runs, a
negative, non-numeric or out-of-range weight on any visible edge of the
selected kinds, or a missing one with no `defaultWeight`, throws
`InvalidEdgeWeightError`. The audit covers the selected edge kinds as a whole,
including edges whose endpoints `nodeKinds` leaves out. `defaultWeight` without
`weightProperty` throws `ConfigurationError`. Without `weightProperty` the
walk, its statements and its scores are the unweighted ones.

Only the ratio between one node's out-edge weights matters, so their scale
does not: a node's lone out-edge carries its whole rank at any accepted weight.
The one limit is the double range itself, and the two engines differ at it.
Rank that reaches a node through very light edges can become too small to
represent: a single edge more than about 300 orders of magnitude lighter than
its node's total out-weight, or a chain of lighter-than-average edges whose
shares multiply below about `1e-308` (two edges in a row each carrying a
`1e-170` share of their node's rank, for example). SQLite rounds that rank to
zero and returns scores. PostgreSQL raises a numeric value out of range error
(SQLSTATE `22003`) from the round that produced it. No bound on an individual
weight can rule this out, because the product depends on the path, so the
audit does not refuse such weights. Keep the weights of one node's edges
within a few hundred orders of magnitude of each other, well inside any
practical scale, and the limit is never reached.

PageRank uses double-precision arithmetic on both backends. Repeated runs on
SQLite are deterministic; on PostgreSQL a plan change between runs can reorder
floating-point summation and shift scores by a few last bits, which can reorder
near-tied rows. SQLite and PostgreSQL scores are expected to agree within the
requested numerical tolerance rather than bit-for-bit. Exact score ties use
portable binary `(id, kind)` ordering. As with WCC, an exhausted iteration
budget throws `GraphAlgorithmConvergenceError`—partial scores are never
returned.

`topK` bounds only result extraction: TypeGraph applies the limit in SQL after
ordering by descending score and the deterministic tie-breaker, so rows beyond
K do not reach the driver. PageRank still initializes and iterates over the
entire visible induced graph; `topK` does not make the graph computation itself
partial.

Convergence needs roughly `ln(1/tolerance) / ln(1/dampingFactor)` rounds in the
worst case. With the default `tolerance` and `maxIterations`, damping factors
above roughly `0.985` cannot converge in time — every round still runs against
the full working table before the budget-exhaustion error is thrown — so raise
`maxIterations` (or loosen `tolerance`) alongside a high damping factor. The
tolerance is also absolute: typical scores are on the order of `1/N`, so
reliably ranking the low-score tail of a large graph calls for a
proportionally smaller tolerance.

## labelPropagation

Runs deterministic synchronous Community Detection using Label Propagation
(CDLP) over the undirected projection of selected edge kinds. Each visible node
starts with its own `(id, kind)` identity as its label. A round adopts the most
frequent label among the node's visible neighbors from the previous round;
equal vote counts resolve to the minimum label under portable binary ordering.

```typescript
const memberships = await store.algorithms.labelPropagation({
  edges: ["knows", "worksAt"],
  nodeKinds: ["Person", "Company"], // optional; all kinds by default
  maxIterations: 1000, // default
  onMaxIterations: "throw", // default; "return" accepts the fixed-round labeling
});
// [{ id, kind, labelId, labelKind }, ...]
```

The graph is a neighbor set for voting: parallel edges and repeated selected
edge kinds do not multiply a vote, and self-loops do not make a node its own
neighbor. An isolated in-scope node therefore retains its initial label.
Labels and vote counts are exact integers, and edge-kind chunks are accumulated
before a label is staged, so results do not depend on bind limits or chunk
order. Changed-node frontiers restrict each later round to nodes whose neighbor
labels may have changed.

Synchronous voting has no self-vote, so structures whose neighborhoods mirror
each other never converge — they alternate between two labelings forever. This
covers every tree-shaped component (an isolated edge pair, a path, a star, an
org-chart hierarchy), every even-length cycle, and complete bipartite blocks;
empirically most sparse random graphs contain at least one such component.
One oscillating component anywhere in the selection prevents global
convergence, and raising `maxIterations` cannot help. Dense neighborhoods
built on odd cycles — triangles, cliques, and communities of them — converge.

`onMaxIterations` selects the completion contract:

- `"throw"` (default) returns only a converged labeling. A detected
  period-two oscillation throws `GraphAlgorithmConvergenceError` immediately
  rather than burning the remaining budget, and exhausting `maxIterations`
  throws the same typed error. Partial labelings are never returned.
- `"return"` yields the labeling after exactly `maxIterations` synchronous
  rounds (or at convergence, whichever comes first) — the fixed-round
  contract of the LDBC Graphalytics CDLP benchmark. Synchronous rounds are
  deterministic and chunk-independent, so this labeling is exact and
  identical on SQLite and PostgreSQL. Use it for tree-shaped or mixed data
  where a converged labeling need not exist; a detected oscillation
  fast-forwards to the parity-exact final labeling instead of running every
  remaining round.

Like WCC and PageRank, label propagation requires
`backend.capabilities.graphAnalytics?.supported === true`, runs in one
repeatable snapshot, honors temporal and recorded-time views, and accepts the
transaction-scoped `workingMemory` option.

## stronglyConnectedComponents

Partitions the visible graph into groups of nodes that can reach each other
using the selected edges in their stored direction. The default result includes
isolated nodes and other singletons. Set `cyclesOnly: true` to return just the
components with multiple members or a visible self-loop.

```typescript
const cyclicMemberships = await store.algorithms.stronglyConnectedComponents({
  edges: ["dependsOn"],
  nodeKinds: ["Task"], // optional
  cyclesOnly: true,
  maxWorkingSetSize: 100_000, // default
});
// [{ id, kind, componentId, componentKind, size, hasCycle }, ...]
```

`edges` requires at least one registered edge kind. `nodeKinds` defaults to all
visible nodes and matches exact kinds unless `expansion: "subclasses"` is set.
An edge participates when both
endpoints are in the selection and the edge is visible at the same temporal
coordinate. As in WCC, the component identity is the smallest `(id, kind)` member
under portable binary ordering, `size` counts the component's visible nodes, and
memberships are ordered by `(componentId, componentKind)`, then by the member's
`(id, kind)`. Joining an SCC result to a WCC result on `(componentKind,
componentId)` therefore needs no translation. `hasCycle` is true when the
component has multiple members or a visible self-loop (note that under
`expand: "inverse"` or `"all"` with a self-inverse edge such as
`inverseOf(peer, peer)`, a single physical edge makes its endpoints mutually
reachable so `hasCycle` can be `true` even though `findCycles` excludes 2-cycles
that reuse one physical edge).

One SQL statement reads the selected node and edge rows at a consistent
snapshot, including on adapters without a temporary-table capability. TypeGraph
computes the components in memory using iterative Tarjan's algorithm. The
positive safe-integer `maxWorkingSetSize` caps the combined node and edge rows.
Parallel edges and self-loops each count as rows, and the limit applies before
`cyclesOnly` filters the output. An oversized selection throws
`GraphAlgorithmWorkingSetLimitError` from `@nicia-ai/typegraph/errors`.

Use the same method on `store.asOf(validAt).algorithms` or
`store.asOfRecorded(recordedAt).algorithms` for a pinned view. Import
`StronglyConnectedComponentsOptions` and `StronglyConnectedComponentMembership`
from `@nicia-ai/typegraph/store` when you need the named types.

## findCycles

Returns a bounded sample of elementary directed cycles. Each cycle visits a
node identity `(kind, id)` once and follows selected edges in their stored
direction, including the closing edge. Both endpoints must be visible and
inside the exact `nodeKinds` selection, which defaults to all kinds.

```typescript
const { cycles, truncated } = await store.algorithms.findCycles({
  edges: ["dependsOn"],
  nodeKinds: ["Task"],
  maxLength: 10,
  maxCycles: 50,
});

for (const cycle of cycles) {
  console.log(cycle.nodes.map((node) => node.id), cycle.edges);
}
```

Each cycle starts at its smallest node by `(id, kind)` in binary order.
`edges[i]` connects `nodes[i]` to `nodes[(i + 1) % length]`, so an edge
closing a cycle requires no repeated node. A self-loop has length 1. When
selected parallel edges connect the same two nodes, the hop uses the smallest
edge ID in binary order, with edge kind breaking ties. Cycles that reuse the
same physical edge more than once (such as traversing a single
`inverseOf(peer, peer)` edge forward and backward as a 2-cycle) are excluded and
do not count toward `maxCycles` or `truncated`; real 2-cycles made of two
distinct edges and length-1 self-loops are kept.

The result is sorted by length and then by the canonical node sequence, which
compares nodes by `(id, kind)`. When `maxCycles` truncates, the result is the
first `maxCycles` cycles of that order: truncation drops the longest cycles and
the canonically last cycles of the cut length, and never a shorter cycle in
favor of a longer one. The same graph therefore returns the same cycles on
every backend and run. `truncated` is true when the search finds another
cycle within `maxLength` after reaching `maxCycles`. Exactly `maxCycles`
qualifying cycles returns `truncated: false` when the search exhausts the
graph.

| Option | Default | Bound |
|--------|---------|-------|
| `maxLength` | 20 | Number of edges per qualifying cycle |
| `maxCycles` | 100 | Number of returned cycles |
| `maxWorkingSetSize` | 100,000 | Total selected node and edge rows before filtering to cyclic components, including each parallel edge |
| `maxSearchSteps` | 1,000,000 | One step per hop examined during forward search or reverse distance pruning, plus `length - 1` steps per recorded cycle |

All four limits must be positive safe integers. An oversized selection throws
`GraphAlgorithmWorkingSetLimitError`. Exhausting the search budget throws
`GraphAlgorithmSearchLimitError`, including when checking whether more
qualifying cycles exist. Both errors are exported by `@nicia-ai/typegraph/errors`.
Use `stronglyConnectedComponents({ edges, cyclesOnly: true })` when you need
every node that participates in a cycle.

`findCycles` reads the induced graph in one SQL statement, so it works without
temporary-table support. It searches only cyclic strongly connected components.
Reverse distances prune paths that cannot close within `maxLength`, and
later multi-vertex searches skip finished start vertices and those with no
remaining incoming hops from other vertices. The same method is available on
`store.asOf(validAt)`, `store.asOfRecorded(recordedAt)`, and either view's
`algorithms` facade. Import `FindCyclesOptions`, `FindCyclesResult`,
`ElementaryCycle`, and `PathEdge` from `@nicia-ai/typegraph/store` when you
need the named types.

## weaklyConnectedComponents

Computes an exact partition over the undirected projection of the selected edge
kinds. By default every visible node is returned. `nodeKinds` restricts the
operation to the induced subgraph over those kinds; an in-scope node with no
selected incident edge forms a singleton component.

```typescript
const memberships =
  await store.algorithms.weaklyConnectedComponents({
    edges: ["knows", "worksAt"],
    nodeKinds: ["Person", "Company"], // optional; all kinds by default
    minComponentSize: 2, // optional; singleton components are omitted
    maxIterations: 1000, // default
  });
// [{ id, kind, componentId, componentKind, size }, ...]
```

The component identity is the smallest `(id, kind)` member under portable
binary ordering. Results and representatives are therefore deterministic on
SQLite and PostgreSQL even when the PostgreSQL database uses a linguistic
default collation. Edges are always treated as undirected—WCC has no
`direction` option.

`minComponentSize` is an inclusive positive safe-integer filter: a value of
`2` returns every member of components containing two or more nodes, while a
value of `1` preserves the default result. TypeGraph computes component sizes
and filters memberships in extraction SQL, before rows reach the driver. The
full visible induced graph is still processed to convergence, so the option
bounds result materialization rather than WCC computation.

WCC is iterative and runs multiple SQL rounds in one repeatable snapshot. It
requires `backend.capabilities.graphAnalytics?.supported === true`; built-in
SQLite and PostgreSQL connections that permit temporary tables advertise
support. Cloudflare D1, Durable Objects SQLite, `neon-http`, and other
restricted backends throw `UnsupportedBackendCapabilityError` before temporary
state is created. PostgreSQL is checked again at execution time, because a read
replica or a role without `TEMP` can reject the working-table transaction even
when the backend's static capability is true: a replica refuses the read-write
transaction itself, and a role without `TEMP` refuses the `CREATE TEMP TABLE`
inside it. Both are reported as `UnsupportedBackendCapabilityError`; its `cause`
preserves the original database error. If propagation has not converged after
`maxIterations`, TypeGraph throws `GraphAlgorithmConvergenceError` rather than
returning a partial partition.

Each round expands only the indexed frontier of nodes whose label changed in
the previous round. Candidate labels remain staged until every edge-kind chunk
has run, preserving synchronous and bind-limit-independent iteration semantics;
only changed rows are written back. Late convergence rounds therefore avoid
rescanning the full edge set and do not churn unchanged working rows.

PostgreSQL refreshes planner statistics for a sufficiently large temporary
working table and refreshes them again after multiplicative growth. This avoids
plans based on PostgreSQL's initial one-row estimate for a new temporary table.
The policy is automatic, applies to WCC, label propagation, PageRank, and growing traversal frontiers, and is
a no-op on SQLite.

PostgreSQL working-table operations use one `repeatable_read` snapshot across
rounds. When running one inside an existing PostgreSQL transaction, open the
outer transaction with `repeatable_read` isolation and `read_write` access.
PostgreSQL requires write access to create the temporary working table.
TypeGraph refuses mismatched settings before it applies `workingMemory` or
creates the working table. Provision the graph schema before opening this
transaction.

Iterative operations (WCC, label propagation, PageRank, and the working-table traversals) accept an opt-in
`workingMemory` override of the session's `work_mem` for their rounds. When
set, it is applied with `SET LOCAL work_mem` semantics for the operation only —
the session and server settings are never modified. On a transaction the
backend opens itself, the override ends with that transaction. On a store over
a caller's transaction (`createPostgresBackend(tx)`), the operation runs in a
savepoint, which would keep the override, so the caller's own `work_mem` is
read in the statement that applies the override and restored before the
operation returns; an operation that fails rolls back to its savepoint, which
discards the override too. Await each such operation before starting other work
on the caller's transaction: the transaction's statements are serialized one at
a time, not operation by operation, so two overlapping operations can
interleave their apply and restore statements and leave one override in place.
When omitted (the default), operations inherit the server's configured
`work_mem`.

Note that `work_mem` is a threshold each sort/hash operator (and each parallel
worker) may allocate up to, **not** a per-operation budget: a single round can
allocate several multiples of it, and concurrent algorithm calls multiply
again. Raise it deliberately — for example `workingMemory: "64MB"` keeps
whole-graph rounds from spilling their sorts to disk on large single-tenant
analytical runs (such as LDBC SNB SF1-scale benchmarks) — rather than as a
blanket setting on a shared cluster. The value must be a plain integer with a
`kB`, `MB`, or `GB` suffix within PostgreSQL's accepted `work_mem` range
(64kB to 2147483647kB) — both backends reject malformed or out-of-range
values with the same error. SQLite validates and otherwise ignores it.

Without `nodeKinds`, WCC seeds every visible node, so unrelated nodes still
appear as singleton components. On heterogeneous graphs, pass the kinds that
define the graph being analyzed. For example, `{ edges: ["knows"], nodeKinds:
["Person"] }` avoids seeding posts and comments while retaining isolated people.

Temporal views expose the same facade with the coordinate sealed:

```typescript
const historical = await store
  .asOf("2024-01-01T00:00:00.000Z")
  .algorithms.weaklyConnectedComponents({ edges: ["knows"] });
```

## Passing Nodes or IDs

The point-to-point and unweighted traversal methods accept either a raw ID string or any object with
an `id: string` field — `Node`, `NodeRef`, the lightweight records returned by
traversals, and `store.subgraph()` results all work. WCC is a whole-graph
operation and does not take a node identifier. Global PageRank is also
whole-graph; personalized PageRank instead takes explicit `{ id, kind, weight? }`
seed identities. `widestPathScores` likewise takes a source with both kind and ID.

```typescript
const alice = await store.nodes.Person.getById(aliceId);

// Equivalent while no other kind has a node with these IDs
store.algorithms.canReach(alice, bobId, { edges: ["knows"] });
store.algorithms.canReach(alice.id, bobId, { edges: ["knows"] });
store.algorithms.canReach(aliceId, { id: bobId }, {
  edges: ["knows"],
});
```

Nodes of different kinds can share an ID. An object that carries a `kind` names exactly that
`(kind, id)` node, and a kind the graph does not register throws `KindNotFoundError`. A raw ID, or an
object without a `kind`, names every visible node that holds the ID: traversals start from or stop at any
of them, and `degree` counts the edges of all of them. A zero-hop path exists only when the source and the
target name the same node, not when two nodes merely share an ID.

## Direction and Cycles

`direction: "both"` lets you treat a directed edge kind as undirected for
reachability questions:

```typescript
// Did Dave ever know Alice, regardless of who "added" whom first?
const knew = await store.algorithms.canReach(dave, alice, {
  edges: ["knows"],
  direction: "both",
});
```

For unweighted reachability, a node enters the visited set once, at its minimum
depth. This differs from `.recursive()`, whose path-returning semantics use the
per-path behavior described in
[Cycle Detection](/queries/recursive#cycle-detection). The algorithm
`cyclePolicy` option is therefore compatibility-only.

## Depth Limits

`maxHops` is capped at `MAX_EXPLICIT_RECURSIVE_DEPTH` (1000). The default of 10
covers typical connectivity questions on most graphs. Within that bound,
single-source traversal examines each reached node once and each incident edge
at most once per direction, rather than enumerating paths.

Each expanded level costs a database round trip (inline working relations are
split to respect the backend bind limit). Transactional backends keep those
statements in one snapshot and drop their temporary working table in a
`finally` cleanup; non-transactional backends use their normal best-effort
multi-statement behavior. The application-clock valid-time instant is pinned
once for the whole traversal, and recorded-time views remain pinned to their
requested recorded coordinate.

## Temporal Behavior

Algorithms honor the same temporal model as the rest of the store. The
default temporal mode is `graph.defaults.temporalMode` (typically
`"current"`), and every algorithm accepts per-call `temporalMode` and
`asOf` options.

```typescript
// Default: uses graph.defaults.temporalMode — typically "current".
await store.algorithms.shortestPath(alice, bob, { edges: ["knows"] });

// Snapshot at a specific point in time. Both nodes and edges must have
// been valid at that timestamp to participate in the traversal.
await store.algorithms.shortestPath(alice, bob, {
  edges: ["knows"],
  temporalMode: "asOf",
  asOf: "2023-01-15T00:00:00.000Z",
});

// Include validity-ended (but not soft-deleted) rows — useful for
// historical traversal without needing a specific timestamp.
await store.algorithms.reachable(alice, {
  edges: ["knows"],
  temporalMode: "includeEnded",
});

// Include soft-deleted rows too. Traversal can cross through tombstones.
await store.algorithms.canReach(alice, ghost, {
  edges: ["knows"],
  temporalMode: "includeTombstones",
});
```

**Semantic rules:**

- The temporal filter applies to **both nodes and edges** along the
  traversal. An edge can only be traversed if it passes the filter *and*
  its endpoint node passes too.
- `asOf` is required when `temporalMode: "asOf"` and rejected (throws
  `ValidationError`) in every other mode — pinning an instant is only
  meaningful in `"asOf"` mode.
- Temporal filtering is orthogonal to `cyclePolicy` — cycle detection
  operates on path membership, not on time. A node that was valid → ended
  → re-valid is not treated as "visited" just because it appears in two
  validity periods.
- The shortest-path self-path short-circuit also respects the resolved
  mode: calling `shortestPath(a, a, ...)` returns `undefined` if node `a`
  does not pass the temporal filter, and a zero-hop result otherwise.

## End-to-End Example

The runnable example
[`examples/14-research-copilot.ts`](https://github.com/nicia-ai/typegraph/blob/main/packages/typegraph/examples/14-research-copilot.ts)
combines every algorithm with semantic search and ontology-expanded topic
matching over a corpus of landmark ML papers. It produces an
explainable literature-review digest in one run against a single SQLite
file — a good starting point for your own RAG + graph workloads.

## What's Not Included

These algorithms cover shortest path (weighted and unweighted), widest path
scores, reachability, neighborhoods, degree, weakly and strongly connected
components, bounded elementary cycle enumeration, deterministic label
propagation, and global and personalized PageRank. They do **not** cover:

- Topological sort
- Centrality measures beyond degree (betweenness, closeness, eigenvector)
- Modularity-optimizing community detection such as Leiden or Louvain

For those, export edges via `.query().traverse()` or `store.subgraph()` and
use a specialized library such as
[graphology](https://graphology.github.io/) in memory. See
[Limitations](/limitations#graph-analytics-limits) for the full list
of excluded analytics.
