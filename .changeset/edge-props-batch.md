---
"@nicia-ai/typegraph": minor
---

Write the new properties of many edges in one statement

`store.edges.<kind>.bulkUpsertById` sent one `UPDATE` per edge that already existed. It now updates all edges that only get new properties together, in one statement per bind-parameter chunk: 1,000 stored edges take 7 messages on PostgreSQL instead of 1,006. This applies to every edge kind, with or without history, on PostgreSQL and SQLite. Edges that are revived or get another validity window are still updated one at a time, together with the rest of their call.

Custom backends can opt in with the new optional `updateEdgePropsBatch` member. Without it they keep getting one `updateEdge` per edge.
