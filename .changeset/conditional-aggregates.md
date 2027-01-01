---
"@nicia-ai/typegraph": minor
---

`count`, `countDistinct`, `sum`, `avg`, `min`, and `max` accept a `where` predicate that limits that one aggregate, so several totals come from one query: `aggregate({ all: count("p"), highRisk: count("p", { where: (p) => p.isHighRisk.eq(true) }) })`. The callback is typed by the alias it aggregates, accepts `param()` in prepared queries, and also works in the `having()` helpers. Results are the same on SQLite and PostgreSQL, and match a separate query with the predicate in `whereNode()`.

`having()` can now compare an aggregate over an edge alias, such as `havingGt(countEdges("e"), 1)`; it previously failed with a SQL error.
