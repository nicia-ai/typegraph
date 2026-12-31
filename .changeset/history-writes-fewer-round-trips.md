---
"@nicia-ai/typegraph": minor
---

Writes on a history store take far fewer round trips on PostgreSQL. Commits of one graph are recorded one after another, and each used to hold the graph's lock while the client and the server exchanged several messages, so the network limited how many writers a graph could serve. Most single calls now send one statement that takes the lock itself. (#1074, #1083, #1091, #1092, #1093, #1094, #1095, #1096)

| Call, outside `store.transaction()` | Now |
| --- | --- |
| `create()` of a node or edge | one statement |
| `update()` of a node or edge, edge `delete()`, `compareAndSet()` | one read, then one statement |
| `bulkCreate()` and `bulkInsert()` of nodes | one statement for the batch |
| node `delete()` and `bulkDelete()` | two statements in one transaction, for up to 5,000 nodes |

This applies to stores opened with `createStoreWithSchema(..., { history: true })` over a bundled PostgreSQL backend. Some calls still open a transaction: those on a graph with Operational Identity, on kinds with some constraint, search or composition features, and a call that meets a conflict. A refused or conflicting call can cost one round trip more than before. [Performance](https://typegraph.dev/performance/overview) lists the conditions.

Any other history transaction now saves its history in one statement, however many rows it changed, and no longer sends a statement of its own to read the isolation level. An update or delete no longer slows down as the graph's history grows (#1085). SQLite advances the recorded clock in one statement.

Recorded history is unchanged, no migration is needed, and releases can be mixed during a rolling deployment.

**Upgrade notes**

- When a server, database or role default sets an isolation level other than read committed, `store.transaction()` on a history store now refuses at its first write, inside the callback, instead of before the callback. A callback that writes nothing succeeds.
- Custom backends can declare `capabilities.recordedCommit` as `"per-step"`, `"atomic-clock"` or `"single-statement"`. One that declares nothing keeps the previous sequence. A PostgreSQL-compatible engine that inherits `"single-statement"` needs data-modifying `WITH` statements; declare `"per-step"` if it lacks them.
