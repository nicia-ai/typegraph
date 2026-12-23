---
"@nicia-ai/typegraph": patch
---

`backend.transactionWithNative()` on a node-postgres or Neon serverless pool sets TypeGraph's transaction marker in the `BEGIN`'s own message instead of in a statement of its own, which saves one round trip. An adopted write (`withTransaction()`, `withRecordedTransaction()`) on that handle now costs the same number of round trips as the same write in `store.transaction()`. `tx.sql` still sets the marker when it is first read, so a transaction that never reads it pays nothing.
