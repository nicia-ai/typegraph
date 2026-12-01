---
"@nicia-ai/typegraph": patch
---

Mark the transaction doomed when a callback passed to `withRecordedTransaction()` or `withEvolvedTransaction()` rejects. The adoption rethrows the callback's original error. TypeGraph rolls back Store-owned transactions even when the outer callback catches that error. If you own the native transaction and catch the error, roll it back before continuing.

After a raw SQLite adopted transaction is doomed, fresh adoption on the same connection is refused until TypeGraph observes that transaction end. After rolling back, let TypeGraph run an empty read-only transaction on that connection before the next raw `BEGIN`.
