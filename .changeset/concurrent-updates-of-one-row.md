---
"@nicia-ai/typegraph": minor
---

Concurrent updates of one node or edge no longer lose each other's changes (#1034, #1090).

An update reads the row, merges your fields into it and writes it back. On PostgreSQL another session could commit in between, and its change was overwritten; with a unique field, the row could even end up storing a value that no claim reserved. A node update now locks its row from that read until it commits, or proves in the write that the row is still what it read. An edge update holds the row or checks the properties it read. Later writers wait, then merge into the row the earlier ones left, and `bulkUpsertById` calls that update the same edges in different orders no longer deadlock. On SQLite, where one writer runs at a time, nothing changes.

**Upgrade notes**

- Concurrent writers of one node wait for each other on PostgreSQL. Two transactions that update the same nodes one by one in different orders can deadlock, as they could before; a bulk update locks its rows in id order.
- On a backend without transactions (D1, Neon HTTP), an update that keeps losing to other writers still throws `DatabaseOperationError` after its retries, and an update of a kind with a unique constraint is refused with `CONSTRAINT_WRITE_FENCE_UNSUPPORTED`. `bulkReplaceById()` still serves such a kind there.
- `importGraph()` with `onConflict: "update"` reports a node another session changed meanwhile with `INTERCHANGE_NODE_UPDATE_TARGET_CHANGED` and leaves that session's write in place.
- **Custom backends must declare `capabilities.nodeUpdatePrecondition`** and apply `expectedVersion` and `expectedProps` in `updateNode` and `updateResolvedNodesBatch`. A backend that declares neither `"held-read"` nor `"version-and-props"` has its node updates refused with `NODE_UPDATE_PRECONDITION_UNSUPPORTED`, and an update of a kind with a unique constraint needs `"held-read"`. `lockNodes` must accept the `"update"` purpose, and `updateEdge` must match no row when the stored props differ from `expectedProps`. A wrapper that replaces one of these members must restate `capabilities`. The contract is in [Backend authoring](https://typegraph.dev/backend-authoring).
