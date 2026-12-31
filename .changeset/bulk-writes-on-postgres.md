---
"@nicia-ai/typegraph": minor
---

Bulk writes on PostgreSQL send less and stay fast on tables without planner statistics.

- The rows of a batch insert travel as one JSON parameter instead of one parameter per value. Creating 1,000 nodes in one call takes less than half as long (#1108).
- `edges.*.bulkUpsertById` writes all edges that only get new properties in one statement per chunk: 1,000 stored edges take 7 messages instead of 1,006. This applies on SQLite too (#1106).
- `nodes.*.bulkUpsertById` no longer takes time that grows with the square of the number of nodes, and a call that moves some uniqueness keys no longer falls back to one update per node (#1107). `bulkDelete()` of nodes loses the same quadratic cost (#1095).
- Bulk creates of edges, and of nodes with a unique constraint, no longer read a large part of a table that PostgreSQL has not analyzed yet. In a local measurement on a store without history, loading 5,000 nodes with a unique constraint in calls of 100 took 0.8 seconds instead of 7.4 on 0.76, and 5,000 edges 0.3 instead of 1.8. With history on, such loads in small calls take about as long as before (#1110).
- The automatic statistics refresh after a large bulk write analyzes only the tables the write filled, and a store that keeps loading one kind refreshes again only once that kind has grown by half (#1082). Call `store.refreshStatistics()` after a load to bring every table up to date.

`bulkUpsertById` also no longer refuses an update that keeps the node's unique key with a `UniquenessError` when the node held a date claim written in an older format.

**Upgrade note:** a PostgreSQL-compatible engine under the bundled PostgreSQL backend now needs `json_populate_recordset`, because batch inserts use it (#1108).

Custom backends can opt in to the edge path with the optional `updateEdgePropsBatch` member. `backend.refreshStatistics()` accepts an optional list of relations; a backend that ignores it and refreshes everything remains correct.
