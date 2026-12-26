---
"@nicia-ai/typegraph": patch
---

SQLite writes no longer read the stored schema document to check the active schema version, so update and adopted-write cost no longer grows with the size of the schema. On synchronous drivers, statements in an adopted transaction (`withTransaction()`, `withRecordedTransaction()`) are sent directly instead of through an extra asynchronous step.
