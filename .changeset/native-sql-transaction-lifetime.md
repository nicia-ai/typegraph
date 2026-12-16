---
"@nicia-ai/typegraph": patch
---

Seal `tx.sql` handles from `store.transaction()` and `store.transactionWithReceipt()` when their transaction ends. A retained handle, including a builder, prepared statement, or driver client reached through it, now throws `TransactionClosedError` before sending SQL instead of running in autocommit or inside a later transaction. Use these handles only inside the transaction callback.

Upgrade notes: For a transaction TypeGraph opens, `tx.sql` is now a facade rather than the raw driver object. Identity comparisons with the driver's transaction object and driver-class `instanceof` checks no longer hold. Two `tx.sql` handouts from different TypeGraph transactions are distinct even if the driver reuses one native object. Objects reached through the handle, including builders, prepared statements, and the session/client, are facades too, so identity comparisons with their raw driver counterparts also no longer hold. An adopted context still returns the exact object passed, whether raw driver object or a live `tx.sql` facade. Adopting a live facade still works, and the facade closes with its owning transaction. History-enabled `withRecordedTransaction()` continues to guard access to `tx.sql`.
