---
"@nicia-ai/typegraph": patch
---

Keep the native transaction state shape stable when a SQLite writer slot is released. Transactional SQLite writes use fewer instructions as a result.
