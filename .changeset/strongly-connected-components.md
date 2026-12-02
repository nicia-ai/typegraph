---
"@nicia-ai/typegraph": minor
---

Add `store.algorithms.stronglyConnectedComponents` for finding mutually reachable groups in a directed graph on SQLite and PostgreSQL. Use `cyclesOnly` to find nodes participating in cycles, including self-loops, and `nodeKinds` to analyze an induced subgraph. The algorithm supports valid-time and recorded-time views and throws `GraphAlgorithmWorkingSetLimitError` if the selected nodes and edges exceed `maxWorkingSetSize`.
