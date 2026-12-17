---
"@nicia-ai/typegraph": patch
---

Fixed a PostgreSQL deadlock (present in 0.76.0) when claiming a merge-provenance sidecar graph via `openProvenanceStore()` (or `merge()` with `persistProvenance: true`) concurrently with a hard node delete that removes connected edges before the node row, or with a single-statement write on the same graph.

Previously, the sidecar ownership claim took a blocking multi-table lock across the nodes and edges tables while holding the sidecar graph's schema fence, which could form a lock-order cycle with concurrent writers. On PostgreSQL, the claim now acquires those table locks with `NOWAIT` behind a savepoint; on contention it rolls back, waits without holding any locks until the conflicting writer finishes, and retries cleanly (or surfaces a retryable `TransactionConflictError` if retries are exhausted or the claim runs inside a caller-owned transaction).
