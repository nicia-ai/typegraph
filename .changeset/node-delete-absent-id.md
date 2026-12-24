---
"@nicia-ai/typegraph": patch
---

Fix a race on PostgreSQL that could leave a live edge on a deleted node. When a delete of a node with `onDelete: "restrict"` named an id that did not exist yet, another transaction could create that node, and a third could write an edge to it, before the delete's second statement ran. The delete then removed a node it had never locked and missed the uncommitted edge. A delete now changes only the rows its first statement locked; an id that was absent then is left alone. `bulkDelete` was exposed directly, and `delete` was exposed when the node was hard-deleted and created again meanwhile.
