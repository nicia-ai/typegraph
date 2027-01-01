---
"@nicia-ai/typegraph": minor
---

`store.algorithms.degree()` now counts an edge only when the edge and both of its endpoint nodes are visible at the read coordinate. Before, it checked the edge alone, so it still counted an edge to a node whose `validTo` had passed or whose `validFrom` was in the future, although `neighbors()`, `reachable()` and the path methods already left that node out. The rule applies in every temporal mode and to `degree()` on store views, including recorded ones.

**Upgrade note:** `degree()` can return a smaller number for graphs that hold edges to nodes outside their validity window, and returns 0 for a node that is not visible itself. Pass `temporalMode: "includeEnded"` to count edges whatever the validity window of the edge and its nodes. To count edges by their own validity alone, as `degree()` did before, use `store.edges.<kind>.count({ from: node })` or `count({ to: node })`. Parallel edges still count one each, so a degree can be larger than the number of neighbors. Checking the other endpoint makes the count of a node with very many edges slower than before.
