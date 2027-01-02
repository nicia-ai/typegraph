---
"@nicia-ai/typegraph": minor
---

Let a backend for a PostgreSQL-compatible engine decline statements its engine lacks.

Declare `capabilities.writesInWith: false` for an engine without `INSERT`, `UPDATE` or `DELETE` inside `WITH`, and `capabilities.rowsFromJson: false` for one without `json_populate_recordset`. TypeGraph then sends the same writes as several statements, or binds each value on its own. Both also need `recordedCommit` lowered to `"atomic-clock"` or `"per-step"`, and `writesInWith: false` needs `atomicNodeInsertClaims: false`; a contradicting declaration is refused when the backend is built and names what to change. Nothing changes for a backend that declares neither.

Fix two writes that took PostgreSQL row locks on a backend that declares `writeFence.mechanism: "row"`: `bulkUpsertById()` on existing nodes, and the removal of cardinality claims when edges are hard deleted or erased. Neither sends `FOR UPDATE` or `FOR NO KEY UPDATE` there now.

Fix managed writes that ran without the schema fence on such a backend. Batch creates, upserts, updates and deletes of nodes, batch creates of edges and `tx.writeNodeUpsertBatch()` were sent as one statement that could not carry the fence, so a write could commit under a schema version that a concurrent schema change was replacing. They now take the fence row first and run as several statements of one transaction. A backend with no write fence refuses them, as it already refused single creates. `updateResolvedNodesBatch` is absent under `mechanism: "row"`, because one statement without row locks cannot update all of its rows or none; `bulkUpsertById()` updates existing nodes one at a time there. Nothing changes for the bundled PostgreSQL and SQLite backends.

On PostgreSQL, `LIKE` and `ILIKE` predicates no longer carry `ESCAPE '\'`. Backslash is already PostgreSQL's default, so matches and index use stay the same; only the SQL text differs.
