---
"@nicia-ai/typegraph": patch
---

On node-postgres and postgres-js, adopting a transaction handle whose lifetime TypeGraph cannot verify raises `ConfigurationError` with `details.code === "UNWITNESSED_POSTGRES_TRANSACTION"`. A pooled connection can serve another transaction after its original callback returns. The adapter now requires evidence from the transaction opener before exposing graph operations on that connection.

Move joint application and graph writes into an adapter Store’s `store.transaction` callback. Use the graph context for graph writes and `tx.sql` for application rows. For history, schema evolution, or a transaction-scoped backend, use the native handle supplied by the original adapter backend’s `transactionWithNative` callback. Await all work before returning. If the transaction fails after exposing its native handle, inspect `TransactionOutcomeUnknownError.cause` and reconcile the outcome before retrying.
