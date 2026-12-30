---
"@nicia-ai/typegraph": patch
---

A constraint lookup reads a key's reservation and the node that holds it in one statement. `findByConstraint` used to send two and `getOrCreateByConstraint` of an existing node one more than it needed; the bulk calls also save a round trip. Results are unchanged.

Custom backends can offer the same read through the new optional member `findUniqueHolders`. Without it the store reads the reservations and then their nodes, as before.
