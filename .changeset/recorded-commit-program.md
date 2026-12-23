---
"@nicia-ai/typegraph": minor
---

Write a history-enabled transaction's recorded commit in fewer statements. On PostgreSQL, a transaction that changed up to eight entities now allocates its revision, retains the anchor, and closes and opens its history rows in one statement, instead of six for a single node or edge write. SQLite advances the clock in one statement instead of reading and then writing it. Recorded history is unchanged, and the per-graph clock lock is still taken, so releases can be mixed during a rolling deployment.

Backends declare what their engine can fuse with the new optional `capabilities.recordedCommit`: `"per-step"`, `"atomic-clock"` or `"single-statement"`. A backend that declares nothing keeps the previous sequence. If your PostgreSQL-compatible engine inherits `POSTGRES_CAPABILITIES` but does not support data-modifying `WITH` statements, override it with `recordedCommit: "per-step"`.
