---
"@nicia-ai/typegraph": minor
---

A node or edge update on a history store commits its row and its recorded history in one PostgreSQL statement, after one read. Until now it sent six or more messages and held the graph's lock across most of them, so all updates of one graph waited for each other's network round trips.

This applies to a single `update()` outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. The statement replaces the row only if it is still what the update read. When another writer changed it in between, the update runs again in a transaction and merges into the current row, as before. So does the first update of a row that a store without history created, and a node update that changes the key of a uniqueness constraint or removes an embedding. These cost one more round trip than they did. Updates that state `validFrom`, `validTo` or `clearValidTo`, and updates of composition edges, still run in a transaction from the start. Many clients that update the same row at once gain nothing. Recorded history is unchanged, and releases can be mixed during a rolling deployment.
