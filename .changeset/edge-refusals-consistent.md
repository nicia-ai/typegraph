---
"@nicia-ai/typegraph": patch
---

Edge writes report the same error on every backend. A write onto a deleted endpoint raises `EndpointNotFoundError` even when it would also exceed a cardinality bound (#980), and a batch with both a missing endpoint and an occupied id reports the endpoint. Creating an edge with the id of a deleted edge of the same match identity raises `EdgeMatchIdentityConflictError` inside a transaction too (#1047).
