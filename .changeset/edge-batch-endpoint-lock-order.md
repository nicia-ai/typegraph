---
"@nicia-ai/typegraph": patch
---

Fix a PostgreSQL deadlock (present in 0.76.0) where bulk edge writes (`bulkCreate`, `bulkInsert`, `bulkUpsertById`, and `bulkGetOrCreateByEndpoints`) could deadlock with a concurrent node delete over the same nodes. Bulk edge writes now lock endpoint nodes in the same canonical order that node deletes use. Other lock-order hazards remain unchanged.
