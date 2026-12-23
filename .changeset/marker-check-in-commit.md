---
"@nicia-ai/typegraph": patch
---

On node-postgres and Neon's serverless driver, the check TypeGraph makes before committing a transaction whose raw SQL handle was handed out (`tx.sql`, `transactionWithNative()`) now travels in the `COMMIT`'s own message, which saves one round trip. The server runs the `COMMIT` only if the check passed.

This also closes a window. The check used to be a statement of its own, so a raw `ROLLBACK` and `BEGIN` sent through the handle without being awaited could run between the check and the `COMMIT`, and TypeGraph then committed the transaction your code had opened and reported success. It now rejects with `TransactionOutcomeUnknownError` and commits nothing. postgres-js and PGlite send their `COMMIT` where TypeGraph cannot add to it, so they keep the separate check and that window. Ending a TypeGraph transaction through its raw handle remains unsupported on every driver.
