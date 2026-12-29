---
"@nicia-ai/typegraph": minor
---

A create on a history store commits its row and its recorded history in one PostgreSQL statement. Commits of one graph are recorded one after another, and until now each held the graph's lock while the client and the server exchanged several messages. The statement takes the lock itself, so the network no longer sits inside it: with many clients writing to one graph, the rate no longer falls as the connection gets slower.

This applies to a single `create()` outside `store.transaction()`, on a store opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend, for a node kind with no disjointness, search field or embedding and at most one uniqueness constraint, which must have the scope `"kind"`, on a graph without Operational Identity. The id can be generated or your own; one that is taken is refused by a transaction, as before, and so is a uniqueness key that another node holds. That refusal costs one more round trip than it did. Every other write, and the first write to a new graph, runs in a transaction as before. So does every create while a store that tracks revisions without history has installed its change journal in the same database. Recorded history is unchanged, and releases can be mixed during a rolling deployment.
