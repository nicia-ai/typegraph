---
"@nicia-ai/typegraph": minor
---

Use `openLocalSqliteStoreFromInterchange` from `@nicia-ai/typegraph/sqlite/local` to load a decoded graph snapshot into a fresh in-memory SQLite store. The helper validates the snapshot before opening SQLite and closes the connection if import fails, including when the importer reports row errors. Call `store.close()` when finished with a successfully opened store.
