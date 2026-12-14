---
"@nicia-ai/typegraph": patch
---

Refuse a Store transaction after an untrusted backend member may have written and then failed, unless its attempt was restored through a savepoint. A custom or decorated `updateNode` or `updateEdge` that writes before refusing with `no_row_returned` can no longer let an import, retry, or merge path continue and commit that partial write. Import reports a per-row error after a successful savepoint restore; on a backend without savepoints, the transaction is doomed.

Where savepoints exist, a decorated-member failure inside a Store write now restores the failed attempt and lets later writes in the transaction continue instead of dooming the transaction.

On decorated or custom backends, a Store call nested inside another running call, such as provenance `unRetract`, cannot open its own savepoint. Its first failure without proof of no change now dooms the transaction instead of retrying.

When a decorated member fails inside a retried Store write, such as `upsertById` reopening a tombstone, a successful savepoint restore now keeps the transaction usable and lets a later write commit.

When concurrent calls run in one transaction, a decorated-member failure dooms the transaction instead of restoring its attempt, because a restore would also undo the concurrent call's work.

Check transaction liveness before each physical statement, including later chunks of one member and catalog probes. On synchronous SQLite drivers, a transaction ended by the engine is recorded before a later statement can reach autocommit.
