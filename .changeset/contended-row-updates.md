---
"@nicia-ai/typegraph": minor
---

Concurrent updates of one row on PostgreSQL now wait their turn, and each merges into the row the others left.

- A node update, `upsertById` or `bulkUpsertById` on a store without history threw `DatabaseOperationError: Atomic node update could not be applied to stable rows after 4 attempts` when enough sessions wrote the same row. After one missed attempt it now runs in a transaction that locks the row. Hooks still fire once per operation. A backend without transactions (D1, Neon HTTP) has no lock to wait for and keeps the retries and the error.
- An edge update could silently overwrite an update that another session committed after the edge was read. This affected `update`, `bulkUpsertById`, `getOrCreateByEndpoints` with `ifExists: "update"` and `reparent`, with and without history. The update now either holds the row it merges into or states the props it read and merges again when they changed.
- An edge update that waited while another session hard-deleted the edge and created it again under the same id and endpoints threw `EdgeNotFoundError`. It now updates the edge that is there.
- `bulkUpsertById` calls that update the same edges in different orders no longer deadlock.

Custom backends: `updateEdge` now receives `expectedProps` and must match no row when the stored props differ. A backend that ignores it can still overwrite a concurrent update. The optional new member `lockEdges(graphId, ids)` reads and locks edge rows until the transaction ends; without it the store relies on `expectedProps`.
