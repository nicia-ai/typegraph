---
"@nicia-ai/typegraph": patch
---

Fix a PostgreSQL deadlock (present in 0.76.0) when bulk edge writes (`bulkCreate`, `bulkInsert`, `bulkUpsertById`, and durable-identity `bulkGetOrCreateByEndpoints`) run concurrently with node deletes over overlapping endpoints. Previously, atomic edge batches locked endpoint node rows in input or `(from, to)` order while node deletes locked node rows in sorted `(kind, id)` code-point order, allowing a batch with an edge whose source sorts after its target to deadlock (`40P01`) against a concurrent delete of the same nodes. Atomic edge batches and bulk durable-identity edge convergence now deduplicate all batch endpoints and lock them in global `(kind, id)` code-point order, matching every other node-locking path.
