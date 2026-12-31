---
"@nicia-ai/typegraph": patch
---

Fixed deadlocks (`40P01`) and one race between concurrent PostgreSQL writers. Statements that lock several rows now lock them in one order.

- Bulk edge writes and a concurrent delete of the nodes they connect (#1066).
- Edge deletes and bulk updates that touch the same edges, including the edges a node delete removes (#1105).
- An edge or node hard delete and a concurrent create of an edge with a cardinality bound (#994).
- `store.rebuildContribution("fulltext")` and `store.materializeRemovals()` beside writers of the same graph. They now give up their lock and retry. When the retries run out, `rebuildContribution()` throws a retryable `TransactionConflictError` and `materializeRemovals()` reports the entry as `failed` with it (#1088).
- Claiming a merge-provenance sidecar graph beside writers, which now retries the same way (#1065).
- A node delete with `onDelete: "restrict"` could leave a live edge on the deleted node when another transaction created that node meanwhile. A delete now changes only the rows it locked (#1074).

A node hard delete also releases the edge claims of every edge it removes; the leftover rows only took space (#994). On a database created before the edge claim relation existed, a hard delete that removes an edge now reports `EDGE_CLAIM_RELATION_MISSING`: run the generated migration SQL.

Custom backends that hold constraint claims should release them in `hardDeleteNode` and `hardDeleteNodesBatch` when `releaseEdgeClaims` is `true`. Custom statement builders that write several edges receive the row lock as an optional last argument.
