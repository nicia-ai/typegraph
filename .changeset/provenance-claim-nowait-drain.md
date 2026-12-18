---
"@nicia-ai/typegraph": patch
---

Fixed two PostgreSQL deadlocks (present in 0.76.0) between claiming a merge-provenance sidecar graph (`openProvenanceStore()` or `merge()` with `persistProvenance: true`) and concurrent writers (a writer deleting edges before nodes, or a concurrent write on the sidecar graph itself) on the bundled PostgreSQL backends (`createPostgresBackend` and `createPostgresTransactionBackend`).

Previously, the sidecar ownership claim took a blocking multi-table lock while holding the sidecar graph's schema fence. On the bundled PostgreSQL backends, the claim now uses `NOWAIT` behind a savepoint: on contention it rolls back, performs a lock-free wait until the conflicting writer finishes, and retries, or surfaces a retryable `TransactionConflictError` if retries are exhausted or the claim runs inside a caller-owned transaction. Derived wait-mode PostgreSQL profiles (`deriveEngineProfile` over `buildPostgresEngineProfile`) and backends without an outer `executeStatement` keep the previous blocking claim. Other lock-order hazards are unchanged.
