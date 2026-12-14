---
"@nicia-ai/typegraph": patch
---

Refuse a Store transaction after an untrusted backend member may have written and then failed, unless its attempt was restored through a savepoint. A custom or decorated `updateNode` or `updateEdge` that writes before refusing with `no_row_returned` can no longer let an import, retry, or merge path continue and commit that partial write. Import reports a per-row error after a successful savepoint restore; on a backend without savepoints, the transaction is doomed.

When a custom or decorated member fails after a possible write, the outcome depends on whether the call runs in an attempt unit:

- Retry and import attempts run in a savepoint unit where the backend supports one; a failed attempt is restored and the transaction stays usable (for example the reopen in `upsertById`, or an import row), so a later write can commit.
- An adopted, engine-serialized SQLite write through a decorated `executeStatement` that fails after a possible effect inside its guard savepoint can now continue once the guard has restored the database and the associated in-memory state and completed its cleanup. The failed operation still rejects with its original error. A failed restore, a failed cleanup, or a transaction the engine ended remains terminal.
- An ordinary Store operation has no attempt unit, so such a failure dooms the transaction.
- A nested call (for example provenance `unRetract` inside another running call) or a call running beside a concurrent sibling cannot open its own unit, so it dooms the transaction instead of retrying; restoring it would also undo the sibling's work.
- Savepointless sessions doom on the first such failure.

Check transaction liveness before each physical statement, including later chunks of one member and catalog probes. On synchronous SQLite drivers, a transaction ended by the engine is recorded before a later statement can reach autocommit.

A backend built over a caller's transaction (`createSqliteBackend(tx)`, `createPostgresBackend(tx)`) now admits every statement it sends on that transaction, including schema bootstrap DDL, extension DDL, statistics refresh and catalog reads. Once the transaction is doomed or the engine has ended it, those calls reject with `TransactionDoomedError` before sending anything, instead of running on whatever session the connection holds next. A failed atomic program on a PostgreSQL session still rolls back its own savepoint, so its typed refusal is reported. PostgreSQL transaction control issued directly by caller code on the raw transaction handle stays outside this guarantee.
