---
"@nicia-ai/typegraph": minor
---

Add `store.algorithms.findCycles` for inspecting elementary directed cycles on SQLite and PostgreSQL, including valid-time and recorded-time views. Each cycle includes its nodes and the edge used at each hop. Results are ordered by length, then by the canonical node sequence, which compares nodes by `(id, kind)`. When `maxCycles` truncates the result, the longest cycles are dropped, never a shorter one, so the same graph returns the same cycles on every backend. The result reports when the cycle count limit omits additional qualifying cycles. The search bounds the graph selection and enumeration work and throws a typed error if either budget is exceeded.
