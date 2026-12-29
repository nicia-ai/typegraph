---
"@nicia-ai/typegraph": minor
---

A soft delete of an edge on a history store commits the deletion and its recorded history in one PostgreSQL statement, after one read. Until now it sent seven messages and held the graph's lock across most of them.

This applies to a single edge `delete()` outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. When another writer changed the edge after it was read, the delete runs again in a transaction, as every one did before. So does the delete of an edge that a store without history created and no history store has changed. The delete of a composition edge that can separate a required part from its whole runs in a transaction from the start. Recorded history is unchanged, and releases can be mixed during a rolling deployment.
