---
"@nicia-ai/typegraph": patch
---

Graph algorithms now honor the kind of the node you pass. Nodes of different kinds can share an ID, but `shortestPath`, `weightedShortestPath`, `reachable`, `canReach`, `neighbors` and `degree` looked only at the ID of a node or `{ kind, id }` reference. With a `Person` and a `Company` both called `"1"`, a path between them was reported as zero hops, `neighbors` left out the company, and `degree` could count the edges of the wrong node. These methods now start from, stop at and count exactly the node you name.

A raw ID string, or an object without a `kind`, still names every visible node with that ID. For such an ID, `degree` now counts the edges of every kind that holds it instead of picking one kind arbitrarily.

An object whose `kind` is not registered on the graph is now refused with `KindNotFoundError`, where the kind was previously ignored. `NodeIdentifier` declares the optional `kind` it accepts.
