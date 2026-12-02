---
"@nicia-ai/typegraph": minor
---

Add `store.algorithms.widestPathScores(source, options)` for ranking the strength of connections from one node. Each reachable node receives the highest minimum edge weight along any route from the source, returned as `{ id, kind, score }` ordered by `(id, kind)`. The options match `weightedShortestPath` (`edges`, `direction`, `weightProperty`, `defaultWeight`, `maxIterations`, `workingMemory`, and the temporal options) except that `maxHops` and `cyclePolicy` do not apply. Signed weights, multiple edge kinds, and valid-time and recorded-time views are supported; NaN, infinite, and nonnumeric weights throw `InvalidEdgeWeightError`.
