---
"@nicia-ai/typegraph": patch
---

`TransactionOutcomeUnknownError` now says whether a conflict ended the transaction: `details.conflict` is `true` for a serialization failure, a deadlock, or a `TransactionConflictError`, and `false` when the callback recovered from it by rolling back to a savepoint, or when the reply to a later statement was lost, as that statement may have been the rollback or the `COMMIT`.

Since 0.77, a PostgreSQL transaction that read `tx.sql`, or was opened with `transactionWithNative()`, rejects with `TransactionOutcomeUnknownError` when it meets a conflict, with the `TransactionConflictError` as its `cause`. A retry loop that checks only `instanceof TransactionConflictError` stopped retrying those without any type error. Retry on both: `error instanceof TransactionConflictError || (error instanceof TransactionOutcomeUnknownError && error.details.conflict === true)`, as long as your callback sends no `COMMIT`, `ROLLBACK` or `BEGIN` through the native handle.

Fix two cases in which a transaction was retried for the wrong reason. A conflict that the transaction had recovered from no longer makes a later, unrelated failure count as a conflict. A transaction that read `tx.sql` is no longer retried automatically when a batch update asks for a fresh transaction because a row was deleted and created again while it waited; it rejects with `TransactionOutcomeUnknownError` and `details.conflict: true`, like every other conflict there.

Fix a transaction reported as `TransactionRolledBackError` although it may have committed: when the connection was lost during the `COMMIT` and the driver rejected with the client's own error, as Drizzle releases before `DrizzleQueryError` do. The driver's error now propagates. A socket's `EPIPE` is no longer taken for an answer of the database.
