---
"@nicia-ai/typegraph": minor
---

Reuse compiled SQL across ad-hoc queries of the same shape. `store.query()...select().execute()` used to compile its statement for every builder instance, so a call that builds its query each time paid for compilation each time. The operand values are now lifted out of the query and the compiled remainder is kept per Store, so only the first query of a shape compiles. This covers `execute()`, `first()`, `count()`, `exists()`, `paginate()`, `stream()`, projections, aggregates, set operations, `store.batch()` and collection `find()`. The SQL text and parameters are unchanged. Vector, full-text and hybrid queries, recorded-time reads, reads inside `withCheckedReads()` and relations still compile per query.

Custom backends that supply `compileSql` must render one fragment to the same text every time: the result is now reused by later queries with different values. `paginate()`, `stream()`, `count()` and `exists()` now run through `executeRaw` when the backend has it, as `execute()` already did.
