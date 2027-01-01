---
"@nicia-ai/typegraph": minor
---

Add `redactStoreOperation()` and `listStoreOperationsQuoting()` to remove personal data from stored durable operations.

`operateStore()` stores each operation's metadata, mutation, result and receipt, and `store.erase()` does not reach them. Deleting such a row by hand is unsafe, because a retry would then apply the mutation again. `redactStoreOperation(store, { target, idempotencyKey })` overwrites the stored payload and its digest and keeps the key. From then on `operateStore()` refuses that key with the new `DurableOperationRedactedError` before it runs the callback, and `getStoreOperation()` returns the same error. The key itself stays, so do not put personal data in it.

`listStoreOperationsQuoting(store, { ids })` lists, page by page, the operations whose stored payload contains one of the ids as a whole string or object key. It does not find other data about a node, such as a name.

Both work on the existing table; there is no schema change. A process on an earlier release refuses a redacted key with `DurableOperationEvidenceError` and does not apply it again.
