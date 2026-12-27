---
"@nicia-ai/typegraph": minor
---

The automatic planner-statistics refresh after a large bulk write costs much less. It now analyzes only the tables the write filled, instead of every TypeGraph table, and a store that keeps loading the same kind refreshes again only once the rows written to that kind have grown by half since the last refresh. The first write of a kind that reaches the `autoRefreshStatistics` threshold still always refreshes. Call `store.refreshStatistics()` after a load to bring every table fully up to date.

`backend.refreshStatistics()` accepts an optional list of relations to refresh. A custom backend that ignores it and refreshes everything remains correct.
