---
"@nicia-ai/typegraph": patch
---

Reads that return many nodes or edges cost less client time on PostgreSQL. A list of two or more ids is now sent as one array parameter, so `getByIds` prepares one statement for lists of any length, where it used to build one text per list length. With node-postgres and Neon's client, timestamps in statements TypeGraph runs are turned into their ISO form directly from the server's text instead of through a `Date`. Results are unchanged. Timestamp type parsers you registered yourself still apply to your own queries on the same client.
