---
"@nicia-ai/typegraph": minor
---

Add `store.algorithms.stronglyConnectedComponents` for finding mutually reachable groups in a directed graph on SQLite and PostgreSQL. Memberships follow the `weaklyConnectedComponents` convention, so the two results join on `(componentKind, componentId)`: the component is named by its smallest `(id, kind)` member in binary order, `size` counts its visible nodes, and memberships are ordered by component then member `(id, kind)`. `hasCycle` additionally marks components with several members or a self-loop. Use `cyclesOnly` to find nodes participating in cycles, including self-loops, and `nodeKinds` to analyze an induced subgraph. The algorithm supports valid-time and recorded-time views and throws `GraphAlgorithmWorkingSetLimitError` if the selected nodes and edges exceed `maxWorkingSetSize`.
