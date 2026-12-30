---
"@nicia-ai/typegraph": minor
---

On PostgreSQL a transaction on a history store now saves its history in one statement however many rows it changed. Before, a transaction that changed more than 8 rows used at least three statements, and on a database without fresh statistics one of them read every current history row of the graph, so loading a new graph in batches became slower with every batch. The rows are sent as one JSON parameter and written in time proportional to their number. Recorded history is unchanged and no migration is needed.

A backend for a PostgreSQL-compatible engine that declares `capabilities.recordedCommit: "single-statement"`, or inherits it from `createPostgresBackend()`, now also needs `json_populate_recordset`. Declare `"per-step"` if the engine lacks it.
