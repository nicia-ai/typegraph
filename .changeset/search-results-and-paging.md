---
"@nicia-ai/typegraph": minor
---

Full-text, vector and hybrid queries return the same rows in the same order through every terminal, and can be paged.

- `paginate()`, `page()` and `stream()` read every row `execute()` returns exactly once. The cursor used to ignore relevance, so pages repeated some rows and dropped others. An `orderBy()` is no longer required (#1034).
- `first()`, `count()`, `exists()`, `prepare()`, `executeOn()`, `store.batchOnce()` and `asRelation()` select the rows `execute()` selects (#995).
- Aggregates over a search run on PostgreSQL, and groups are ordered by their best match on every backend (#971).
- A final `.limit()` no longer cuts rows before an aggregate or a sort that needed them (#971).
- Ties are broken by node id, or by storage order in sqlite-vec's nearest-neighbor search, so which tied match makes the top `k` no longer depends on the query plan (#1034).
- Node aliases with uppercase letters work in searches on PostgreSQL (#972), and a vector search inside a transaction works on a connection that has not used pgvector yet (#1004).

**Upgrade notes**

- Relevance now comes before `orderBy()` in every terminal, and in a relation built from a search. An `orderBy()` after `asRelation()`, or before `first()` on a grouped search, only breaks ties. To sort by another field, sort the returned rows in your code (#995).
- Restart any paged search without a cursor. Cursors issued by earlier releases, or for another search, are refused with the issue code `SEARCH_CURSOR_MISMATCH`. Cursors of queries without a search still work.
- A search predicate on an `optionalTraverse()` target now keeps start rows without a match. Use `traverse()` to drop them (#1034).
- A search predicate that was silently ignored is now refused with `UnsupportedPredicateError`: on an alias of a recursive traversal, in `having()` and in `whereEdge()`. So is `fuseWith()` on a query with a recursive traversal (#1003).
- A zero embedding no longer matches a cosine search, on any backend.
- An approximate search on libSQL cannot be paged, because its index returns different neighbors on each run; `execute()` still runs it. A custom vector strategy must declare `repeatableApproximateSearch` before its approximate searches can be paged.
- A custom `DialectAdapter` must supply `numberCursorKey`, `relevanceCursorKey`, `batchExactDouble` and `capabilities.textAdmitsNul`. [Backend authoring](https://typegraph.dev/backend-authoring) describes them.
