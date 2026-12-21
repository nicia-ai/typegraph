---
"@nicia-ai/typegraph": patch
---

Reduce memory retained between garbage collections during SQLite writes by storing lazy backend state on each binding and using a method to resolve projection services.
