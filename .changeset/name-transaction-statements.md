---
"@nicia-ai/typegraph": patch
---

Send statements inside a PostgreSQL transaction as named prepared statements, as statements outside one already are. On `node-postgres` and `@neondatabase/serverless`, a write with `history: true` no longer makes the server parse and plan its statements again while it holds the graph lock. `prepareStatements: false` still turns names off everywhere. Statements that bind no parameters are never named, inside a transaction or outside one, because their text can differ on every call. A long-lived connection therefore keeps more prepared statements, one for each distinct statement text it has sent inside a transaction, such as each batch size.
