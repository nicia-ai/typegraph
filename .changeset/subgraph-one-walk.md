---
"@nicia-ai/typegraph": minor
---

`subgraph()` costs what the neighborhood costs, not what the number of paths through it costs. The walk used to keep one row per distinct path, which grows exponentially with depth on a connected graph; it now keeps each node once per depth. Results are unchanged. `cyclePolicy` is still accepted and both values return the same subgraph, as they did before.

`store.subgraph()` is now one statement on every backend, composition reads included, where it was 2 on SQLite, 3 on PostgreSQL and 4 with `composition`. Its nodes and edges therefore come from one snapshot.

A walk with `direction: "both"`, or over a composition that mixes `partOf` and `hasPart` edges, looks each edge's far end up once instead of twice, and PostgreSQL no longer prices it so high that it compiles the query first.

The `subgraphMembershipStrategy` field of `DialectCapabilities` and the `DialectSubgraphMembershipStrategy` type are removed; nothing chooses between two forms any more.
