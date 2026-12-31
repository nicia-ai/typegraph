---
"@nicia-ai/typegraph": patch
---

`bulkFindByConstraint` and `bulkGetOrCreateByConstraint` read the nodes their keys resolve to in one statement per kind. They used to read them one at a time, so a call with N matches cost N round trips. Results are unchanged.
