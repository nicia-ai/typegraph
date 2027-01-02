---
"@nicia-ai/typegraph": patch
---

`bulkUpsertById()` now restores soft-deleted nodes as a batch. Before, a restored node with a unique constraint took about five statements of its own, so restoring 500 of them sent about 2,500. The same call now sends about ten statements, plus more only when a batch is too large for the database's bind-parameter limit. Results, errors, validity windows and history rows are unchanged, and the schema still runs once for each restored node.

`bulkUpsertById()` updates of live nodes now write the unique key a create would write when the constraint covers a date field whose stored value reads back in another form. Before, such an update could leave a key that did not match a later create of the same value, so the duplicate was accepted.

On PostgreSQL, updating or restoring one node with several unique constraints could deadlock with a bulk write of the same keys, because the two locked the keys in different orders. So could a bulk create of a kind that has both a constraint shared with other kinds and one of its own. A call that created some nodes and updated or restored others could deadlock in the same way, because it locked the keys of the new nodes first. Every node write now locks its keys in one order, and a call that writes several nodes locks the keys of all of them in that order. Two `bulkUpsertById()` calls that each named a node twice could also deadlock on the nodes themselves; such a call now locks its nodes in id order, as others do.

When `bulkUpsertById()` changes one unique key of a live node, it no longer rewrites the others. Before, a key that did not change could be stored in another form, for example for a `Date` in a field declared as `z.unknown()`.

If a concurrent writer takes one of the unique keys while such a batch is being written, the enclosing transaction can no longer commit. Updates of live nodes through the same call already behaved this way.

Custom backends: entries passed to `updateResolvedNodesBatch` may now carry `restoredWindow`, which asks for a deleted row to become live. A backend that does not support it must return `[]` for such a set; the store then restores the nodes one at a time. `hardDeleteUniquesByNodeIds` takes an optional `liveOnly`, which a backend may ignore. The new optional member `hardDeleteUniquesByConstraints` removes the live entries a set of nodes holds under some constraints in one statement; without it the store calls `releaseUniquesByOwner` once per node.
