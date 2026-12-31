---
"@nicia-ai/typegraph": minor
---

`createSqliteBackend` and `createLocalSqliteBackend` reuse prepared statements across adoptions of one synchronous better-sqlite3 database (#1074). Set `adoptionStatementCache: "per-adoption"` when statement settings or preparation hooks change during the backend's lifetime. Set `"stable-connection"` to require an eligible connection. Both explicit modes require interactive transactions.
