---
"@nicia-ai/typegraph": patch
---

`updateWhere()` and `compareAndSet()` now run as one rollback unit, from their statement to their last sidecar write, so a refused or failed set update leaves nothing behind even when the caller catches the error inside `store.transaction()` and commits (#948).

The statement writes the rows and returns them; the Store then validates exactly the rows it returned (their schema, the uniqueness keys their stored properties derive, the sidecar inputs), so a trigger or another writer that changed what was written is judged by what was stored. A refusal or failure after the statement — an invalid row, a unique key another node holds, a key another writer takes between the claim check and the re-claim, a failing sidecar write — rolls back the rows, claims, fulltext and vector entries, recorded history, the transaction receipt and the revision clock together, and the error is rethrown. Outside a transaction the update opens its own, which is the unit; inside `store.transaction()` or a transaction handed to TypeGraph, the unit is a savepoint the call owns exclusively.

Upgrade notes:

- Inside a transaction, `updateWhere()` and `compareAndSet()` now hold a savepoint unit like `bulkHardDelete()`: a call started on the same transaction while the update runs is refused with `TransactionCallRefusedError` (`details.reason: "savepoint-open"`), and an update started while another call on the same transaction is still running is refused with `"siblings-in-flight"`, both before any statement. Await the update before starting other calls on the transaction.
- A set update inside a transaction that cannot hold a savepoint is refused before its first statement with `ConfigurationError` (`details.code` `SET_UPDATE_UNIT_UNAVAILABLE`) instead of running unprotected. `details.state` is `"transaction-without-savepoints"` inside a Cloudflare Durable Object storage transaction (`store.transaction()` on `drizzle(ctx.storage)`), and `"transaction-without-statement-execution"` on a transaction port that exposes no `executeStatement`. Call the update on the store itself there; it then opens its own transaction.
- A set update whose statement cannot fit the backend's `capabilities.maxBindParameters` (the candidate query's parameters plus one per `compareAndSet()` expected value) is refused before any statement with `SET_UPDATE_BIND_BUDGET_EXCEEDED`. The count follows the selection's predicates, not the number of rows written.
- A custom transaction port must now offer `checkUniqueBatch`, `hardDeleteUniquesByNodeIds` and `insertUniqueBatch` together for a set update on a constrained kind; a port missing any of them is refused with `SET_UPDATE_UNIQUENESS_UNSUPPORTED` before the statement rather than after it.
