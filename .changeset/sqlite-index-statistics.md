---
"@nicia-ai/typegraph": minor
---

SQLite databases now start with declared planner statistics for the node, edge and recorded relations. Without statistics, SQLite's own estimate prefers the creation-order index over the endpoint index, so `edges.findFrom`, `degree`, `neighbors`, `reachable` and `shortestPath` read every edge of a kind until something ran `ANALYZE`. On a graph with 50,000 nodes and 100,000 edges that had never been analyzed, `edges.findFrom` drops from about 45 ms to 0.1 ms and `shortestPath` from about 300 ms to 3 ms.

A new database gets the statistics when it is created, and an existing one when `createStoreWithSchema` or `materializeSystemIndexes()` next runs. Statistics measured by `refreshStatistics()` or your own `ANALYZE` are never replaced. A connection that cannot store them (Cloudflare D1, Durable Objects, a remote libSQL server, a read-only database) works as before without them. Custom backends can provide the same step through the optional `catalog.ensureIndexStatistics` member.
