---
"@nicia-ai/typegraph": minor
---

Pass `openMode: "existing"` to `createLocalSqliteStore` or `createLocalSqliteBackend` to require a database file that already exists. A missing file yields a `ConfigurationError` without creating a database. Existing mode uses the normal writable open and provisioning behavior. The default `"create"` mode continues to open or create a database.
