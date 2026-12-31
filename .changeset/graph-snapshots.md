---
"@nicia-ai/typegraph": minor
---

Load, compare and open whole graphs:

- `materializeGraph(store, options?)` loads typed node and edge arrays from one consistent read transaction, sorted by id within each kind, with declared dates revived. Callers can select kinds or cap the total (#1038).
- `diffGraphs(base, head)` and `GraphDiffSchema` compare two interchange documents without a database and report added, removed and modified nodes and edges in deterministic order (#1037).
- `openLocalSqliteStoreFromInterchange` from `@nicia-ai/typegraph/sqlite/local` loads a decoded snapshot into a fresh in-memory SQLite store, and closes it if the import fails (#1038).
- `openMode: "existing"` on `createLocalSqliteStore` and `createLocalSqliteBackend` requires a database file that already exists. A missing file raises `ConfigurationError` and creates nothing (#1037).
