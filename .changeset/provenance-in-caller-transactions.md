---
"@nicia-ai/typegraph": minor
---

Pass your own transaction to `retract(source, tx)`, `retractMany(sources, tx)`, `unRetract(source, tx)` or `unRetractMany(sources, tx)` to record dependent writes together with the transition (#1034). A failure after a transition has written requires a rollback; TypeGraph does it for transactions it opened.

Provenance checks no longer judge stale support:

- `assertHolds(tx, …)` and a writable `holding(tx)` refuse, on PostgreSQL, a transaction whose snapshot could predate another session's retraction. Run them at read committed. In an adopted SQLite transaction they take the writer slot first, and throw `TransactionConflictError` when another connection committed since your snapshot; begin such a transaction with `BEGIN IMMEDIATE`.
- Retraction closes a required composition part whose validity window has ended or not begun together with its whole, and reopens it with it. A reopen restores each fact's stored validity window instead of starting a new one.

**Upgrade notes**

- Write `sources.map((source) => provenance.retract(source))` or call `retractMany(sources)`. Passing the verb itself to `map` supplies an array index as the transaction and raises `PROVENANCE_TRANSACTION_ARGUMENT_INVALID`.
- Await a retraction before starting a provenance read or another retraction on the same transaction. Overlapping calls receive `PROVENANCE_TRANSITION_OVERLAPPING`.
- A read-only `holding(tx)` on a backend that declares a `row` write fence is refused with `UnsupportedBackendCapabilityError`. Call `holding()`. The bundled backends' default fences are unaffected.
- Merge applies and provenance transitions now count their node deletions and revivals in the transaction's receipt.
