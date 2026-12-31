---
"@nicia-ai/typegraph": patch
---

Keep bulk creates fast on PostgreSQL tables without planner statistics

A bulk create of nodes with a unique constraint, or of edges, looked up its claims and endpoints in a way that PostgreSQL planned badly until a table had been analyzed: it read a large part of the table for each row. Loading 10,000 nodes with a unique constraint in calls of 100 took 2 seconds instead of 27 in a local measurement, and 10,000 edges half a second instead of 10. This also holds inside a transaction, where the statistics cannot be refreshed.
