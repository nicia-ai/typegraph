---
"@nicia-ai/typegraph": minor
---

Add `tx.clear(options?)`, so a graph can be cleared and repopulated in one transaction (#1035, #1044). It accepts the options of `store.clear()`, runs behind a savepoint, so a caught failure leaves no partial deletion, and counts in the receipt as `writes.clears`.

It works in `store.transaction()` and `store.transactionWithReceipt()`, and in the adopted transactions of an unversioned store. It is refused, before any row is deleted, with:

- `ADOPTED_TRANSACTION_CLEAR_UNSUPPORTED` on an adopted transaction of a schema-managed store: use `store.transaction()` and write your own rows through `tx.sql`;
- `EVOLVED_TRANSACTION_CLEAR_UNSUPPORTED` inside `withEvolvedTransaction()`;
- `UnsupportedBackendCapabilityError` where the session has no savepoints, such as Durable Objects;
- `SCHEMA_WRITE_REQUIRES_READ_COMMITTED` on PostgreSQL at any other isolation level.

On PostgreSQL a clear locks the content tables that every graph in the database shares. It fails fast with a retryable `TransactionConflictError` while any graph has a write in flight, and once it holds the locks, writers on every graph wait until the transaction commits.
