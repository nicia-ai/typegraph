---
"@nicia-ai/typegraph": patch
---

Reduce the CPU cost of reads. The bundled SQLite and PostgreSQL backends now render the SQL of `getByIds`, edge `getById`, `find` without `where`, `count`, `findFrom` and `findTo` once per statement shape and bind each call's values to it, instead of rebuilding the same text on every call. Mapping rows to nodes, edges and `select` results no longer copies stored properties key by key or recomputes column names for every row. The SQL sent, the returned objects and the errors for corrupt rows are unchanged.
