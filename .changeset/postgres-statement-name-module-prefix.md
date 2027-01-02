---
"@nicia-ai/typegraph": patch
---

Two copies of TypeGraph sharing one PostgreSQL pool no longer collide on prepared-statement names. Each loaded copy prefixes the names it prepares with a random token unique to that copy, so pg no longer refuses the second copy's different SQL under a name the first copy already used. The same SQL is still prepared once per copy on a connection.
