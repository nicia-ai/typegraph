---
"@nicia-ai/typegraph": patch
---

Adopted SQLite and PostgreSQL transactions defer construction of the bundled command port until it is used. Retained PGlite bindings now reject statements with `TransactionClosedError` before reaching the driver after the caller commits or rolls back.
