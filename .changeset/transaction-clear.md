---
"@nicia-ai/typegraph": minor
---

Added `tx.clear(options?)` to `TransactionContext` so callers can atomically clear and repopulate a graph inside a single `store.transaction(...)`, `store.transactionWithReceipt(...)`, `store.withTransaction(...)`, or `store.withRecordedTransaction(...)` boundary.

`tx.clear(options?)` shares its core execution path with `store.clear(options?)`: it honors `preserveContributionMaterializations` (defaulting to preserving graph-local contribution markers and refusing a stated `true` with `UnsupportedBackendCapabilityError` before locking or deleting on backends without `clearGraphPreservingContributionMaterializations`), deletes per-field vector rows transactionally via DML without emitting DDL inside the transaction, rotates the durable revision origin (refusing with `RECORDED_RELATIONS_MISSING` before deleting anything if `revision_origins` does not exist on a lazy custom backend), reseeds the live revision clock under `revisionTracking`, discards buffered pre-clear recorded-capture touches and identity transition notes for the cleared graph under `history: true`, and defers resetting Store-level schema metadata until commit so a rollback preserves the prior schema version and graph state intact.
