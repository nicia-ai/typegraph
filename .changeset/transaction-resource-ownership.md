---
"@nicia-ai/typegraph": patch
---

Keep unrelated work outside a transaction on a shared SQLite, PGlite or PostgreSQL connection. Use the callback's transaction context for nested work and finish or close a streaming export before reusing its connection. TypeGraph now refuses operations that would wait for their own transaction or snapshot.

Adopted transactions bind bundled methods on demand. PostgreSQL edge batches acquire their endpoint locks before claims and across all insertion chunks, preserving result order. If a batch has both missing endpoints and conflicting claims, fix missing endpoints first.

Set a multi-attempt retry budget only on a Store that opens a fresh transaction. TypeGraph now refuses this option on a Store built over an existing transaction. Retry the entire operation at the outer transaction boundary. Root atomic edge batches and PostgreSQL writer drains report serialization failures and deadlocks as transaction conflicts with the original cause.
