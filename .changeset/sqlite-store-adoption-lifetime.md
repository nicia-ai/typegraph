---
"@nicia-ai/typegraph": patch
---

For a caller-owned SQLite transaction, call `store.withTransaction()` or `store.withRecordedTransaction()` after `BEGIN` and wait for all adopted work to finish before `COMMIT` or `ROLLBACK`. When the driver exposes transaction state, the Store now refuses to hand out a context on an idle connection. It also rejects an adoption if it observes the transaction ending before it constructs the receipt, even when the callback issued no statements. Discard the context after use. A raw end and restart between observations can be invisible to the driver probe.
