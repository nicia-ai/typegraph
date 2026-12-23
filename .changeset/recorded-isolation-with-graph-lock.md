---
"@nicia-ai/typegraph": patch
---

A history-enabled Store on PostgreSQL no longer sends a statement of its own to read the session's isolation level. The statement that takes the graph's write lock reports it, so a recorded write outside a transaction and a recorded `store.transaction()` each cost one round trip less, and a transaction that writes nothing takes no lock and sends only `BEGIN` and `COMMIT`. `withRecordedTransaction()` checks the isolation, the schema version and the graph lock in one statement instead of three, which saves two round trips.

History capture still requires `read_committed`, judged by what the session reports and never by what was requested. A requested unsupported level is refused before the transaction opens, as before. When the unsupported level comes from a server, database or role default, `store.transaction()` now refuses at its first write, inside the callback, and rolls back; before, it refused ahead of the callback. On such a server a callback that writes nothing now succeeds. `withRecordedTransaction()` still refuses before its callback, and leaves your transaction holding neither the schema lock nor the graph lock.

A custom backend that implements `lockSchemaVersionAndGraphWrite` can receive the new optional `acquireOnlyAt: "read_committed"`: at any other isolation, take no lock and resolve with the isolation the session reports. A backend that ignores it is still refused by TypeGraph, but the caller's transaction keeps the locks until it ends.
