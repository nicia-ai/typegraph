---
"@nicia-ai/typegraph": patch
---

Write many upserts of stored nodes with one join, and only the uniqueness claims that move

The statement behind `store.nodes.<Kind>.bulkUpsertById` looked each node up in the list of new values once per clause, so its cost grew with the square of the number of nodes. It now joins the table to that list. A call that moves some uniqueness keys no longer falls back to one update per node: all nodes are written together, and only the claims of nodes whose key changes are rewritten. A call in which one node takes a key that another node of the same call gives up is still applied in order, one node at a time.

This also fixes `bulkUpsertById` refusing an update with a `UniquenessError` although the update kept the node's unique key, when the node held a date claim written in an older format.
