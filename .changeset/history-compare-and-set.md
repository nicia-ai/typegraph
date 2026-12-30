---
"@nicia-ai/typegraph": minor
---

`compareAndSet()` on a history store now takes a read and one statement on PostgreSQL, with no open transaction. Before, it sent five messages and held the graph's lock across three of them. A call that finds the node in another state answers `false` from its read alone, without a lock. Recorded history is unchanged.

This applies outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. A call that changes a uniqueness key or removes an embedding runs in a transaction as before, and so does one whose node was changed by another writer after the read and still meets the expectations.
