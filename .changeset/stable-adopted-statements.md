---
"@nicia-ai/typegraph": minor
---

Allow `createSqliteBackend` and `createLocalSqliteBackend` to reuse prepared statements across caller-owned transactions on the original better-sqlite3 database. Set `adoptionStatementCache: "stable-connection"` only when the connection, preparation behavior and statement settings remain fixed. The default keeps a separate cache for each adoption.
