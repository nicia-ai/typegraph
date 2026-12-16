---
"@nicia-ai/typegraph": patch
---

Creating an edge with an explicit ID that matches a tombstoned edge with the same match identity inside a transaction now raises `EdgeMatchIdentityConflictError`, as outside a transaction, instead of a generic `ValidationError`; a batch with a missing endpoint and an occupied ID now reports the endpoint error on every backend.
