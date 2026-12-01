---
"@nicia-ai/typegraph": patch
---

`edges.*.bulkUpsertById()` now accepts plain `string` IDs in addition to branded `EdgeId<E>` values on both `Store` and `TransactionContext`, matching `nodes.*.bulkUpsertById()`, `nodes.*.upsertById()`, `nodes.*.bulkReplaceById()`, and `edges.*.bulkInsert()`. Callers upserting edges with deterministic external string IDs no longer need to wrap them with `asEdgeId()`. Returned edges retain their branded `EdgeId<E>`, and ID-referencing operations (`getById`, `getByIds`, `update`, `delete`, `hardDelete`, `bulkDelete`, `bulkHardDelete`) remain branded.
