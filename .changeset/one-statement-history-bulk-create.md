---
"@nicia-ai/typegraph": minor
---

`bulkCreate()` and `bulkInsert()` of nodes on a history store commit their rows and their recorded history in one PostgreSQL statement, outside `store.transaction()`. The batch is written completely or not at all, under one recorded revision, as before. It no longer opens a transaction, so the graph's lock is not held while the client and the server exchange messages.

This applies on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. The node kinds in the batch may have no uniqueness constraint, disjointness, search field or embedding, and the graph no Operational Identity. A batch that repeats an id, names one that is taken or creates composition edges runs in a transaction as before, and so does every batch of edges. A batch with a taken id costs one more round trip than it did before it is refused.
