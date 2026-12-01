---
"@nicia-ai/typegraph": minor
---

Pass the caller’s transaction to `retract(source, tx)`, `retractMany(sources, tx)`, `unRetract(source, tx)` or `unRetractMany(sources, tx)` to record dependent writes together. A failure after a transition has written requires rollback. When TypeGraph owns the transaction, it rolls back even if the callback catches the error. Roll back a native transaction you supplied after an adopted callback rejects.

Await a retraction before starting a provenance read or a second retraction on the same transaction. Overlapping calls receive `PROVENANCE_TRANSITION_OVERLAPPING`, including calls through separate Drizzle wrappers on one raw SQLite connection. On PostgreSQL, run a caller-supplied write transaction at read committed isolation. A retraction that opens its own transaction requests this isolation automatically.

Use `sources.map((source) => provenance.retract(source))` or `provenance.retractMany(sources)`. Passing the verb directly to `map` supplies an array index as its transaction argument and raises `PROVENANCE_TRANSACTION_ARGUMENT_INVALID`.
