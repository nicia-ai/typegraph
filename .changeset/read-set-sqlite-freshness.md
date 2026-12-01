---
"@nicia-ai/typegraph": patch
---

`tx.assertUnchangedSince()` refuses an adopted SQLite transaction whose writer slot cannot be established. It throws `ConfigurationError` (`details.code: "READ_SET_SNAPSHOT_NOT_WRITE_FENCED"`) before submitting an assertion statement, instead of reading an unproven snapshot. Run the assertion inside a write transaction opened by `store.transaction()` and re-read under a fresh anchor before retrying.
