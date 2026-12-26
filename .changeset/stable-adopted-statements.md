---
"@nicia-ai/typegraph": minor
---

`createSqliteBackend` and `createLocalSqliteBackend` now reuse prepared statements by default across direct adoptions of the original eligible synchronous better-sqlite3 database. Separate handles and other drivers keep a fresh cache per adoption by default. Set `adoptionStatementCache: "per-adoption"` when preparation hooks or statement settings change during the backend's lifetime, including between transactions, or when a hook depends on fresh preparation per adoption. Set `adoptionStatementCache: "stable-connection"` to require an eligible connection explicitly. Both explicit modes require interactive transactions.
