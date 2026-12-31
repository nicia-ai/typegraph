---
"@nicia-ai/typegraph": minor
---

A call that would run inside another call's savepoint is now refused with the new `TransactionCallRefusedError`, instead of reporting success for a write that savepoint's rollback then removed (#1034).

`bulkHardDelete`, `updateWhere()`, `compareAndSet()` and `applyMergePlanInTransaction` run behind a savepoint inside your transaction, and on a backend built over your own transaction handle every write does. Rolling back a savepoint undoes every statement sent since it was taken, whichever call sent it. TypeGraph now tracks the calls running on each native transaction, across every store and context adopted on it, and refuses an overlap before it sends a statement. `details.reason` says why:

| Reason | Meaning |
| --- | --- |
| `savepoint-open` | another call's savepoint is open |
| `siblings-in-flight` | a call that needs a savepoint started while others were running |
| `adopted-under-savepoint` | the transaction was adopted while a savepoint was open on it |
| `recorded-capture-active` | two recorded callbacks for one graph overlapped on one transaction |

Calls are refused rather than queued, because a queued call would deadlock when the open one awaits it. Calls awaited one after another send the statements they did before.

**Upgrade notes**

- Inside a transaction, await the calls named above before starting others. Under `Promise.all` they now reject. Reads count as calls, and so does each page of a stream.
- On a store built over `createPostgresTransactionBackend(tx)`, or a SQLite backend over a Drizzle transaction, await every write, `store.transaction()` and direct backend member before the next. Plain reads can still run side by side.
- A hook that writes through a captured `tx` during an adopted merge apply is refused. Write after the merge has settled.
- `applyMergePlanInTransaction()` throws `TransactionCallRefusedError` and `TransactionDoomedError` themselves, not inside a `MergeError`.
- Statements sent through `tx.sql` are not tracked. Run them between TypeGraph calls.
- `store.transaction()` waits for calls the callback did not await. If one of those writes fails, the transaction rolls back and rejects with `TransactionDoomedError`. Calls made after the callback ended raise `TransactionClosedError`.
