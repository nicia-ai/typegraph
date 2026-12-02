---
"@nicia-ai/typegraph": patch
---

Decide what a failed write does to its transaction from what the write actually sent. Inside `store.transaction()` or an adopted transaction, a write that fails before it changed anything (a uniqueness, disjointness or cardinality refusal decided before any statement wrote, a duplicate id SQLite rejected, an update whose row no longer matches) leaves the transaction usable, so a caller can catch the refusal and carry on. A write that fails after it changed something dooms the transaction: every later call raises `TransactionDoomedError` and the transaction cannot commit, unless the failed work ran inside a savepoint whose rollback undid it.

This closes cases where a caught failure could commit part of a write. A refused edge create no longer commits the cardinality claim it took before the insert failed, and a failed node create or update no longer relies on a compensating delete of the claims it issued, which could itself fail or be refused on an aborted PostgreSQL transaction.

Behaviour changes to check if you catch write errors inside a transaction:

- A refusal raised after the same call already wrote (for example a uniqueness refusal on a node's second unique key, or a refusal from a later leg of a bulk write) now dooms the transaction on SQLite as well as PostgreSQL. Previously SQLite could commit after a compensating cleanup. Retry the whole transaction instead of catching and continuing.
- An edge create refused because an endpoint is missing or deleted is decided after the create's first statement, so it dooms the transaction. So does an edge create refused because its match identity is held by another live edge: finding the owner updates that row in place. On SQLite, so does an edge create refused for a taken cardinality slot or a duplicate id after it wrote its claim. On PostgreSQL, `bulkReplaceById` losing a unique key dooms the caller's transaction, because the fused replacement statement cannot prove it changed nothing.
- A custom backend whose graph commands answer `unsupported`, or a backend member you wrap or decorate, is now treated as possibly having written, because TypeGraph cannot prove otherwise. A refusal that follows it in the same call dooms the transaction.
- A Store bound over a driver's nested transaction (a savepoint the driver opened) records a failure after a write on that nested transaction instead of dooming the whole transaction: once the driver rolls the nested transaction back, the enclosing transaction is usable again.
- `importGraph()` with `onConflict: "update"` still reports a row refused by a declared constraint as a per-row error. It now runs such a row inside a savepoint when the row owes uniqueness claims, so the rollback provably undoes them. On a transactional backend that cannot open savepoints, the import now stops at the first such row that already wrote instead of continuing.
- After a failed TypeGraph call inside a transaction where you also used `tx.sql`, rolling back your own savepoint recovers the transaction only when the failed call had not written. After a write, the transaction is doomed.
