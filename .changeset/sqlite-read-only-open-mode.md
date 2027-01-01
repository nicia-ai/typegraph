---
"@nicia-ai/typegraph": minor
---

Open a local SQLite database without writing to it. `createLocalSqliteStore` and `createLocalSqliteBackend` accept `openMode: "read-only"`, which requires an existing file, opens it read-only at the driver, and runs no DDL, no write pragma and no migration.

Reads, queries, search, recorded history, graph algorithms, exports and transactions opened with `accessMode: "read_only"` work as usual. Every write on the Store or the backend is refused with `UnsupportedBackendCapabilityError` before a statement is sent. A database whose schema is missing, older or newer than the code is refused with the existing schema errors instead of being migrated. Options that only affect writes, such as the `journalMode` pragma or `schemaManagement`, are refused rather than ignored.

`LocalSqliteOpenMode` gains the `"read-only"` member, so an exhaustive `switch` over it needs a new case.
