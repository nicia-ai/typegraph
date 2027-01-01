---
"@nicia-ai/typegraph": patch
---

`bulkFindByIndex` now uses the declared index on PostgreSQL. It compared values in a form PostgreSQL cannot look up in an index, so every call read all nodes of the kind, unless it only looked for missing values. Results are unchanged, and no index needs rebuilding.
