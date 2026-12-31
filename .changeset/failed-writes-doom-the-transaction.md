---
"@nicia-ai/typegraph": minor
---

A write that failed partway can no longer be committed by a callback that caught the error (#1034, #1047). TypeGraph restores the operation behind a savepoint where it can, and the transaction stays usable. Where it cannot, the transaction is doomed: every later TypeGraph call on it is refused with the new `TransactionDoomedError` before any statement, with the original failure as `cause`, and a transaction TypeGraph opened rolls back even when the callback returns normally.

This covers a failed savepoint rollback, a node without its claim or search row, a partial hard delete, a later chunk of a bulk write, a failed custom backend member, and a rejected callback of `withRecordedTransaction()` or `withEvolvedTransaction()`. `updateWhere()` and `compareAndSet()` now roll back as one unit, so a refusal can be caught inside a transaction. On PostgreSQL, a call after a failed statement raises `TransactionDoomedError` instead of the driver's "current transaction is aborted".

**Upgrade notes**

- **Roll back a transaction you own after `TransactionDoomedError`**, or after `withRecordedTransaction()` or `withEvolvedTransaction()` rejects. Committing it can keep part of a failed write, or live rows without their history. After rolling back a raw SQLite transaction, let TypeGraph run an empty read-only transaction on that connection before the next raw `BEGIN`.
- Creating an edge with an id that exists is refused before the insert, with a `ValidationError` whose `details.id` names it.
- A history store whose read was abandoned by a client `query_timeout` rejects with `TransactionDoomedError` instead of `TransactionRolledBackError`.
- `updateWhere()` and `compareAndSet()` inside an existing transaction without savepoints, such as a Durable Object's, are refused with `SET_UPDATE_UNIT_UNAVAILABLE`. Call them on the store.
- A decorated or custom backend member counts as a possible write. If a later call in the same transaction fails, the transaction is doomed. An import with a custom `insertUnique` stops at such a failure instead of continuing with the next row.
- Bundled transaction backends, their `commands` ports and the exported strategy singletons (`fts5Strategy`, `tsvectorStrategy`, `sqliteVecStrategy`, `libsqlVectorStrategy`, `postgresFenceSql`) are immutable. Decorate with `deriveBackend(tx, overrides)`. A custom command port's `execute` is captured when the port is built.
