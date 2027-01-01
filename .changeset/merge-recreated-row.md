---
"@nicia-ai/typegraph": patch
---

`mergeIncremental()` no longer overwrites or deletes a row that another writer replaced while the merge was being planned. The commit checked that a node still had the version the plan saw, but a node that is hard-deleted and created again under the same ID starts at version 1 again, so the new node could be updated or deleted as if it were the old one. A node or edge that did not exist at planning time was not checked at all, and a concurrent change to an edge's validity window went unnoticed.

The commit now compares each row it writes or deletes with what the plan read: whether it exists and is live, its properties and validity window, and a node's version or an edge's endpoints. A difference refuses the merge with the existing `BaseVersionMismatchError`, and nothing is written; run the merge again to plan against the current rows. Concurrent writes to other rows still do not refuse a merge.
