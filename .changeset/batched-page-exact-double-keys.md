---
"@nicia-ai/typegraph": patch
---

A `page()` read through `store.batchOnce()` on libSQL now carries every double sort key exactly, so its walk reads each row `execute()` returns once. The batch envelope renders a REAL with 15 significant digits on the SQLite libSQL ships, so three rows tied on every other key whose sort values were `0.29999999999999993`, `0.3` and `0.30000000000000004` paged as the first and third. A search page carried the exact value only for a property declared `z.number()`; a page of a query without a search, and a key of a property typed as a union of a string and a number, did not. The exact encoding now follows the value the engine returns rather than the declared type: each keyset key read from a property or a computed expression travels with a companion holding its exact binary text whenever it is a REAL, for every query a page reads. Pages read alone, and every key on PostgreSQL, whose JSON renders a number exactly, are unchanged.
