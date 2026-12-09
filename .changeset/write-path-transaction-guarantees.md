---
"@nicia-ai/typegraph": minor
---

Strengthened the Store write-path transaction guarantees so every write validates and applies through a single transaction-gated path, failed writes that may have left partial effects doom the enclosing transaction with the translated error as `cause`, and PostgreSQL engine aborts are refused consistently before follow-up statements run.

### Behavior changes

- **Duplicate edge-id `ValidationError` details and message.** Supplying an edge ID that already exists now checks existence before inserting and rejects with a `ValidationError` whose `details.id` carries the exact colliding edge ID and whose message names the duplicate ID, rather than surfacing a generic primary-key constraint error.
- **History-store `query_timeout` rejection type.** When a history-store transaction's read is abandoned by a client `query_timeout` and the server aborts the transaction, the pre-commit history capture flush now probes transaction liveness, observes the engine abort, and dooms the transaction before `COMMIT` is sent — rejecting with `TransactionDoomedError` instead of `TransactionRolledBackError`. Plain stores without history capture continue to reject with `TransactionRolledBackError`.
- **Typed refusal after a PostgreSQL engine abort.** After an engine-level abort inside a transaction (such as a `statement_timeout` cancellation or failed statement), subsequent Store calls on that transaction now reject with a typed `TransactionDoomedError` (with the original failure as `cause`) instead of forwarding PostgreSQL's raw `"current transaction is aborted"` driver error.
- **Immediate refusal when reusing a tombstoned edge ID during a concurrent `hardDelete`.** Creating an edge with the same ID as a soft-deleted edge whose concurrent `hardDelete` has not yet committed now refuses immediately with `ValidationError` (because the pre-insert probe observes the still-visible tombstone under `READ COMMITTED`) instead of waiting on the primary-key lock.
- **Custom command port `execute` captured once at port construction.** A custom or decorated command port's `execute` function is now captured once when the gated command port is built rather than re-read on every command invocation, so swapping `execute` on the same port object after first use does not change the function invoked.
