---
"@nicia-ai/typegraph": patch
---

Concurrent writes of the same edges no longer deadlock on PostgreSQL. A statement that deletes or updates several edges used to lock each one where its scan found it, so `edges.bulkDelete()` running beside a cascading delete of a node those edges connect could fail with SQLSTATE `40P01`. Every such statement now locks its edges in id order before it changes the first one. This covers `bulkDelete`, `bulkHardDelete` and `bulkUpsertById` of edges, and the edge deletes of a node's `delete`, `hardDelete` and `bulkHardDelete`. A write that names one edge takes no extra lock, and nothing changes on SQLite, where one writer runs at a time.

A custom SQL engine that supplies its own statement builders receives the row lock as an optional last argument of the builders that write several edges. A builder that ignores it still works and keeps its own lock order.
