---
"@nicia-ai/typegraph": minor
---

Add three graph algorithms, on SQLite and PostgreSQL, with valid-time and recorded-time views:

- `store.algorithms.findCycles` lists elementary directed cycles with the edge used at each hop, shortest first. When `maxCycles` truncates the result, the result says so, and the longest cycles are the ones dropped (#1039).
- `store.algorithms.stronglyConnectedComponents` finds mutually reachable groups. Memberships follow the `weaklyConnectedComponents` convention, `hasCycle` marks components with several members or a self-loop, and `cyclesOnly` keeps only those (#1038).
- `store.algorithms.widestPathScores(source, options)` gives every reachable node the highest minimum edge weight along any route from the source (#1040).

`findCycles` and `stronglyConnectedComponents` throw a typed error when the graph selection exceeds their work budget. `widestPathScores` throws `InvalidEdgeWeightError` for NaN, infinite and nonnumeric weights.
