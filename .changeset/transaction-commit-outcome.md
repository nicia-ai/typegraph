---
"@nicia-ai/typegraph": minor
---

`store.transaction()` no longer reports success on PostgreSQL when the database rolled the transaction back (#943).

A statement that fails inside a PostgreSQL transaction aborts all of it, even when the callback catches the error or the client never sees it. The database then answers `COMMIT` with `ROLLBACK`, and the drivers resolved that as a success. TypeGraph now reads the reply and rejects with the new `TransactionRolledBackError`, whose `cause` is the first error the database reported. This adds no statement. `details.conflict` says whether a serialization failure or deadlock was involved, in which case `retry: { attempts }` runs the callback again.

A callback that receives a raw SQL handle (`tx.sql`, `transactionWithNative()`) can end the transaction itself, which TypeGraph cannot fully detect. As a defence, it plants a marker when the handle is handed out and checks it before `COMMIT`; when the outcome cannot be proved, it rejects with the new `TransactionOutcomeUnknownError`. On node-postgres and Neon's serverless driver the check travels in the `COMMIT`'s own message, so nothing can run between the two (#1074).

**Upgrade notes**

- To continue after an expected failure on PostgreSQL, run the failing statement in a savepoint, such as `tx.sql.transaction(...)`. A callback that caught the error and returned used to resolve with nothing saved.
- An attempt that was handed a raw SQL handle is never retried automatically, `retry: { attempts }` included. If your callback sends no transaction control, catch `TransactionOutcomeUnknownError` and run the transaction again yourself.
- Do not send `COMMIT`, `ROLLBACK` or `BEGIN` through a raw handle inside a transaction TypeGraph opened.
- An error thrown by `onOperationEnd` or `onBulkOperationEnd` still rejects a transaction whose writes are saved.
- PGlite 0.6 is accepted beside 0.5 (#1034). With vector support, install the matching `@electric-sql/pglite-pgvector`.
- Omit `execution.commitOutcome` when you forward a root backend's capabilities to a backend over a transaction. It is refused there with `TRANSACTION_SCOPED_COMMIT_OUTCOME` (#993).
