---
"@nicia-ai/typegraph": minor
---

New SQLite databases no longer create `typegraph_nodes_deleted_idx` and `typegraph_edges_deleted_idx`. No TypeGraph query needs them on SQLite, so node and edge writes no longer pay to maintain them. PostgreSQL is unchanged.

Existing SQLite databases keep the indexes, which is harmless. To get the cheaper writes there too, run `DROP INDEX IF EXISTS "typegraph_nodes_deleted_idx"` and `DROP INDEX IF EXISTS "typegraph_edges_deleted_idx"`, using your own table names if you configured them. If you manage the schema with drizzle-kit, the next `drizzle-kit generate` emits the same two statements. Keep the indexes, or create your own, only if your own SQL filters a whole graph by `deleted_at`.
