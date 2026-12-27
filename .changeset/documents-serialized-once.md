---
"@nicia-ai/typegraph": patch
---

Writes serialize, parse and send each document fewer times. The cost of these copies grew with the size of the document:

- A PostgreSQL `update()` outside a transaction, and the updates of a bulk upsert, bound each new document three times in one statement. They now bind it once.
- An update of a live node on SQLite parsed the stored document three times. It now parses it once.
- `bulkCreate()` on its portable path serialized each document twice, and now does so once.
- `compareAndSet()`, `updateWhere()` and coalescing upserts compared documents by serializing both sides. They now compare the values, and serialize only when a value has no plain JSON form.

Stored data and results are unchanged. The text and parameters of the affected statements change.
