---
"@nicia-ai/typegraph": minor
---

Single writes on a PostgreSQL store without history or revision tracking take fewer round trips (#1074). On a store opened with `createStoreWithSchema`:

- an update of a node or edge sends 2 messages instead of 6;
- an edge delete sends 2 instead of 5, and a node delete 5 instead of 7;
- a `bulkCreate` that fits one statement sends 1 instead of 3;
- a create of a node kind with one `scope: "kind"` uniqueness constraint, a generated id and no search field sends 1 instead of 4.

A pool capped at one connection, common in serverless functions, takes the same paths. Refusals, their error types and what they leave behind are unchanged. These statements return the row as a `BEFORE` trigger left it. A change an `AFTER` trigger makes to the same row is stored but is not in the returned row, as was already true of a single create.

Writes also cost less on both sides of the connection. Statements inside a transaction are now named prepared statements on `node-postgres` and Neon's serverless driver, as those outside one already were, so a long-lived connection keeps more of them; `prepareStatements: false` still turns names off (#1079). Write statements are built once per shape instead of on every call, and each document is serialized, parsed and sent fewer times (#1046, #1053, #1074, #1077, #1081). SQLite writes no longer read the stored schema document to check the schema version.
