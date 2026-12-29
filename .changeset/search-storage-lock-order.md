---
"@nicia-ai/typegraph": patch
---

Fixed PostgreSQL deadlocks between the operations that drop or replace a search table and concurrent work on the same graph.

`store.rebuildContribution("fulltext")` waited for the shared fulltext table while it held the graph's schema row. A create of a kind with `searchable()` fields holds that table while it waits for the row, so PostgreSQL ended one of the two with `40P01`. `store.materializeRemovals()` did the same with the vector table of a removed kind or embedding field, beside a transaction that had read or written that table and then wrote a node.

On the bundled PostgreSQL backends, both now take the table lock with `NOWAIT`. On contention they roll back, wait for the other session with no lock held, and retry. When retries are exhausted, or on a backend built over a caller-owned transaction, `rebuildContribution()` throws a retryable `TransactionConflictError`, and `materializeRemovals()` reports the entry as `failed` with that error. Derived PostgreSQL profiles keep their blocking lock.

When other graphs have rows in the fulltext table, `rebuildContribution("fulltext")` now runs its `CREATE INDEX IF NOT EXISTS` before its transaction. That statement locks the table against writers even when the index exists, so it could deadlock the same way, and it blocked every graph's fulltext writes until the refill committed.
