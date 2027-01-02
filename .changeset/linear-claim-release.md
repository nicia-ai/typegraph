---
"@nicia-ai/typegraph": patch
---

Deleting many nodes of a kind with a unique constraint no longer costs the square of the batch on PostgreSQL. The statement that releases the deleted nodes' unique values compared every one of them with the whole list of ids, or, on tables PostgreSQL had not analyzed since a large load, with every live node of the kind.
