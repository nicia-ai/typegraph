---
"@nicia-ai/typegraph": minor
---

Pass a nonempty list of edge kinds to `traverse()` or `optionalTraverse()` to follow any listed kind in one step. The edge alias exposes the shared properties and the union of the listed kinds, and `.to()` accepts the union of their endpoints for the chosen direction. Lists work with recursive traversal and ontology expansion. Use `expand: "none"` to restrict the returned edges to the listed kinds. Empty lists are rejected.
