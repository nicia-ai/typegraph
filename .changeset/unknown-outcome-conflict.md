---
"@nicia-ai/typegraph": patch
---

`TransactionOutcomeUnknownError` now says whether the transaction failed on a conflict: `details.conflict` is `true` for a serialization failure, a deadlock, or a `TransactionConflictError`.

Since 0.77, a PostgreSQL transaction that read `tx.sql`, or was opened with `transactionWithNative()`, rejects with `TransactionOutcomeUnknownError` when it meets a conflict, with the `TransactionConflictError` as its `cause`. A retry loop that checks only `instanceof TransactionConflictError` stopped retrying those without any type error. Retry on both: `error instanceof TransactionConflictError || (error instanceof TransactionOutcomeUnknownError && error.details.conflict)`, as long as your callback sends no `COMMIT`, `ROLLBACK` or `BEGIN` through the native handle.
