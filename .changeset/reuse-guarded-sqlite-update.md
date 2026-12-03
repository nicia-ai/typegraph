---
"@nicia-ai/typegraph": patch
---

Repeated single-row updates in synchronous SQLite transactions reuse the compiled UPDATE shape. Each write binds its own values and checks the version and stored properties of the row it read.
