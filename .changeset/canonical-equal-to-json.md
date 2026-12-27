---
"@nicia-ai/typegraph": patch
---

Comparing two JSON-shaped values, as coalescing writes, graph diffs and schema diffs do, no longer treats an array that defines its own `toJSON()` as equal to a plain array with the same elements.
