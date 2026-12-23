---
"@nicia-ai/typegraph": minor
---

New SQLite databases no longer create `typegraph_nodes_deleted_idx` and `typegraph_edges_deleted_idx`. No TypeGraph query needs them on SQLite, so node and edge writes no longer pay to maintain them. The PostgreSQL schema is unchanged.

This raises the base schema to version 10 on both databases. The step changes no storage, but like every base-schema version it needs one privileged open (`createStoreWithSchema()`) or `backend.adoptBaseSchema()`, and 0.76 and earlier refuse a database that has adopted it. Upgrade every process that shares a database before any of them opens it with this release.

Existing SQLite databases keep the indexes, which is harmless. To get the cheaper writes there too, run `DROP INDEX IF EXISTS "typegraph_nodes_deleted_idx"` and `DROP INDEX IF EXISTS "typegraph_edges_deleted_idx"`, using your own table names if you configured them. If you manage the schema with drizzle-kit, the next `drizzle-kit generate` emits the same two statements. Keep the indexes, or create your own, only if your own SQL filters a whole graph by `deleted_at`.
