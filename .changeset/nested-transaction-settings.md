---
"@nicia-ai/typegraph": patch
---

A PostgreSQL savepoint opened on a caller's transaction now checks explicit `isolationLevel` and `accessMode` against the settings of the enclosing session. Matching requests run normally. A mismatch raises `ConfigurationError` with `details.code === "NESTED_TRANSACTION_OPTIONS_MISMATCH"` before the callback starts. Set the desired access and isolation when opening the outer transaction. Calls that omit both options use the enclosing settings without an extra query.

Adopting an ended libSQL or PGlite transaction handle now raises `TransactionClosedError` before SQL when the driver reports that the transaction ended. Open a new transaction to continue.


TypeGraph-owned SQLite callback backends now refuse statements after their callback ends. Extracted backend methods observe the same lifetime as the backend. A fresh transaction or an explicitly supplied live query target can still be used.

Two independent recorded callbacks for the same graph on the same transaction can no longer race to write the same history revision. An overlap raises `TransactionCallRefusedError` with `details.reason === "recorded-capture-active"` before the second callback runs. Await the first recorded callback, including its flush, before starting the next one.
