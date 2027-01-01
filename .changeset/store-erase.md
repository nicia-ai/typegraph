---
"@nicia-ai/typegraph": minor
---

Add `store.erase(references)`, which hard-deletes nodes and removes their recorded history.

`hardDelete()` on a `history: true` store keeps every recorded version of the node and of its edges. `store.erase()` removes those too, with their revision journal entries, in one transaction, and accepts nodes that were hard-deleted before. It returns an `ErasureReport`: how many of the named nodes it found, the rows it removed by relation, and `notReached`, the places in the same database that can hold copies. If a row of an erased node is left, the call throws and rolls back.

**It erases this store's graph only.** It does not reach branches, working copies, other databases, exports, backups, logs, stored results of durable operations, merge provenance, values quoted in other nodes, or the engine's own files. TypeGraph does not decide what a regulation requires.

**Before the first call**, upgrade every process that shares the database to this release and adopt base-schema version 10. An earlier release does not read the erasure floor: it can report too few changes since an older anchor, and merge an erased node back.

- The store must be opened with `history: true`. A graph with Operational Identity enabled is refused with `ERASURE_IDENTITY_UNSUPPORTED`, and an engine that keeps recorded time itself with `UnsupportedBackendCapabilityError`.
- An erasure makes every recorded anchor and fork point from before it too old for `changesSince()`, `tx.assertUnchangedSince()` and `mergeIncremental()`, whatever it was about. Take new anchors and fork branches again.
- The call holds the graph's write lock and reads the whole revision journal of the graph, which has no index by entity: about 0.3 to 0.4 seconds with one million entries. Name many nodes in one call.
