---
"@nicia-ai/typegraph": minor
---

A node update on a history store commits its row and its recorded history in one PostgreSQL statement, after one read. Until now it sent six messages and held the graph's lock across most of them, so all updates of one graph waited for each other's network round trips.

This applies to a single node `update()` outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. The statement replaces the row only if it is still what the update read. When another writer changed it in between, the update runs again in a transaction and merges into the current row, as before. So does an update that changes the key of a uniqueness constraint, removes an embedding or states `validFrom`, `validTo` or `clearValidTo`. The first two cost one more round trip than they did. Many clients that update the same node at once gain nothing. Recorded history is unchanged, and releases can be mixed during a rolling deployment.
