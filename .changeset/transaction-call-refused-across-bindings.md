---
"@nicia-ai/typegraph": minor
---

The overlapping-call refusal now holds across every transaction context of one native transaction, and an adoption of a transaction while another call's savepoint unit is open on it is refused before its callback runs.

The calls running on a transaction and the savepoint unit one of them holds open (a node or edge `bulkHardDelete`, an adopted merge apply) belong to the native transaction, not to the transaction context a call came through. So does what a unit restores when it rolls back. Before this release two contexts over one native transaction, for example a history Store's `withRecordedTransaction` and a plain Store's `withTransaction` on the same `sql` transaction, were not checked against each other: a write through one context while the other held a unit open completed and reported success, and the unit's rollback then removed its row. A history write lost that way left its recorded version and its receipt count behind with no live row. An adoption started inside another context's unit returned a receipt of 1 for a row and a recorded version that both disappeared.

`TransactionCallRefusedError` (`TRANSACTION_CALL_REFUSED`) now covers those overlaps:

- `details.reason: "savepoint-open"`: a call, read or write, started through any context while another call's unit is open on the same native transaction is refused before it issues any statement.
- `details.reason: "siblings-in-flight"`: a `bulkHardDelete` or adopted merge apply started while a call is still running through any context of the same native transaction, reads included, is refused before its first statement.
- `details.reason: "adopted-under-savepoint"` (new): `withTransaction`, `withRecordedTransaction` or `withEvolvedTransaction` called while another call holds a unit open on the native transaction is refused before its callback runs and before the Store issues any statement. `withEvolvedTransaction` is refused before it takes the schema fence. On libSQL, which has no adopted schema-write transaction, `withEvolvedTransaction` is still refused with `UnsupportedBackendCapabilityError` first.

What an adoption sends outside its callback is a call of its own: `withRecordedTransaction`'s isolation check, schema lock and capture flush, and `withEvolvedTransaction`'s probe, schema fence, preflight and schema commit. A unit another context tries to open while they run is refused (`siblings-in-flight`), and a flush that would start while another call's unit is open is refused before its first statement (`savepoint-open`), so the adoption rejects instead of returning a receipt for history the unit would roll back.

TypeGraph joins two contexts only when it can prove they run on one native transaction. A transaction you begin yourself on better-sqlite3 is identified only by its connection, so two adoptions of it are still treated as two transactions and are not checked against each other. The sessions of one such context still share what a unit restores. Calls awaited one after another are unaffected and issue exactly the statements they did before.

### Upgrade notes

- Code that runs a call through one Store's transaction context while another Store's `bulkHardDelete` or adopted merge apply on the same native transaction is still running now rejects with `TransactionCallRefusedError` (`savepoint-open`). Await that call before using the other context.
- A `bulkHardDelete` or adopted merge apply started while a call through another context of the same native transaction is still running rejects with `siblings-in-flight`. Await the other context's calls first.
- `withTransaction`, `withRecordedTransaction` and `withEvolvedTransaction` called from inside another call's savepoint unit (for example from a hook that runs during an adopted merge apply) now throw or reject with `adopted-under-savepoint`. Adopt the transaction before starting that call, or after it has settled.
