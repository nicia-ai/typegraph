---
"@nicia-ai/typegraph": minor
---

Refresh planner statistics during a load made of small bulk calls

`autoRefreshStatistics` looked at one `bulkCreate` or `bulkInsert` call at a time, so a load in calls of fewer than 1,000 rows never refreshed the statistics, and PostgreSQL went on planning for empty tables until autovacuum caught up. The store now counts the rows of a kind across its autocommit bulk calls. It refreshes when they reach the threshold, and again each time the kind has grown by half. Loading 10,000 nodes with a unique constraint in calls of 100 took 3 seconds instead of 30 in a local measurement.

Set `autoRefreshStatistics` to `false` or to a higher number if a store should not run `ANALYZE` after many small bulk writes.
