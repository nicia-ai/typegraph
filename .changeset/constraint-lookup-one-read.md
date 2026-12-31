---
"@nicia-ai/typegraph": patch
---

A constraint lookup reads a key's reservation and the node that holds it in one statement. `findByConstraint`, and `getOrCreateByConstraint` when the node exists, take one round trip where they took two; the bulk calls also save one. Results are unchanged.

Custom backends can offer the same read through the new optional member `findUniqueHolders`. Without it the store reads the reservations and then their nodes, as before.
