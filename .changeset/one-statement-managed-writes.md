---
"@nicia-ai/typegraph": minor
---

Send managed single-item writes to PostgreSQL in fewer round trips. On a store opened with `createStoreWithSchema`, without history or revision tracking:

- an update of a node or edge sends 2 messages instead of 6: the read, then one statement that writes, checks and returns the row;
- a node delete sends 5 instead of 7, and an edge delete 2 instead of 5;
- a `bulkCreate` that fits one statement sends 1 instead of 3;
- a create of a node kind with one `scope: "kind"` uniqueness constraint, a generated id and no search field sends 1 instead of 4.

A program of one statement now runs without a `BEGIN` and `COMMIT` around it, because PostgreSQL already applies one statement completely or not at all. Refusals, their error types and what they leave behind are unchanged.

A pool capped at one connection (`max: 1`, common in serverless functions) now takes the same programs as a larger pool.

A prepared edge batch with fewer than ten distinct endpoints now settles on one server-side plan. PostgreSQL planned it again on every execution, which took longer than running it.

Triggers: these statements return the row as a `BEFORE` trigger left it. A change an `AFTER` trigger makes to the same row is stored but is not part of the returned row, as was already the case for a single create.
