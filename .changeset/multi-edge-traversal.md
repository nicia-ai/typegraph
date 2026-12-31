---
"@nicia-ai/typegraph": minor
---

`traverse()` and `optionalTraverse()` accept a nonempty list of edge kinds and follow any of them in one step (#1039). The edge alias exposes the shared properties and the union of the listed kinds, and `.to()` accepts the union of their endpoints. Lists work with recursive traversal and ontology expansion. Use `expand: "none"` to restrict the returned edges to the listed kinds.
