---
"@nicia-ai/typegraph": patch
---

An update or delete on a history store no longer slows down as the graph's history grows. Two cases read far more of the recorded relations than the one interval they close.

On SQLite, once the database had been analyzed (`store.refreshStatistics()`), every edge write read all of the graph's open edge intervals. On PostgreSQL, a node or edge write prepared while the relations were still small could keep a plan that read all of the graph's history, until autovacuum analyzed the tables. Both now find the interval by the entity's kind and id. Edges removed together with a hard-deleted node can still take the longer read. Recorded history is unchanged and no migration is needed.
