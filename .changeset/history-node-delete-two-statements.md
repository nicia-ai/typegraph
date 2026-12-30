---
"@nicia-ai/typegraph": minor
---

`delete()` and `bulkDelete()` of nodes on a history store now take two PostgreSQL statements in one transaction, however many nodes they name. Before, every node of a batch was deleted and checked for edges on its own while the transaction held the graph's lock. Recorded history is unchanged: a batch is still one revision.

This applies outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend, to node kinds whose `onDelete` is `"restrict"`, the default, and that have no search field, embedding or composition edge, in a graph without Operational Identity. Other deletes, those with an `expect` guard, and those of more than 5,000 nodes or more bind parameters than the backend allows run as before. A delete that is refused with `RestrictedDeleteError` takes more round trips than it did, because it runs again in a transaction to name the edges.

`bulkDelete()` of many nodes on a store without history no longer takes time that grows with the square of their number on PostgreSQL.
