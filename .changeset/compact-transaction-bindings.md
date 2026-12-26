---
"@nicia-ai/typegraph": patch
---

Reduce setup work for SQLite transactions by sharing statement methods across private bindings. Each transaction keeps its own execution state. TypeGraph now creates the read-only `tx.backend` view on first access for Store transactions with immutable bundled backends. Read it as a property. Code that inspects descriptors should allow an enumerable getter, as for adopted transactions.
