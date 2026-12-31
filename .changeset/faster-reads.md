---
"@nicia-ai/typegraph": minor
---

Reads take fewer round trips and less client time. Results are unchanged.

- Reads through `store.asOfRecorded()` send one message instead of three (#1097).
- `store.subgraph()` is one statement on every backend, where it was two to four, so its nodes and edges come from one snapshot. Its cost follows the size of the neighborhood instead of the number of paths through it, which grew exponentially with depth on a connected graph (#1099).
- `findByConstraint`, and `getOrCreateByConstraint` when the node exists, take one round trip instead of two. `bulkFindByConstraint` and `bulkGetOrCreateByConstraint` read the matching nodes in one statement per kind instead of one per node (#1100, #1104).
- `store.query()...execute()` compiles its SQL once per query shape instead of on every call, also through `first()`, `count()`, `exists()`, `paginate()`, `stream()`, projections, aggregates, set operations, `store.batch()` and collection `find()` (#1074). Its cost no longer grows with the number of kinds in the graph (#1078). Vector, full-text and hybrid queries, recorded-time reads and relations still compile per query.
- Mapping rows to nodes and edges does less work per row, and `getByIds` prepares one statement for lists of any length (#1074, #1098). With node-postgres and Neon's client, TypeGraph turns timestamps into ISO text directly. Type parsers you registered still apply to your own queries.

**Upgrade notes**

- A custom backend that supplies `compileSql` must render one fragment to the same text every time, because later queries with other values reuse it. `paginate()`, `stream()`, `count()` and `exists()` now run through `executeRaw` when the backend has it, as `execute()` did.
- Custom backends can offer the one-statement constraint lookup through the optional member `findUniqueHolders`.
- The `subgraphMembershipStrategy` field of `DialectCapabilities` and the `DialectSubgraphMembershipStrategy` type are removed.
