---
"@nicia-ai/typegraph": patch
---

Accept PGlite 0.6 as an optional peer alongside 0.5. When PGlite rejects after PostgreSQL answers `COMMIT` with `ROLLBACK`, the transaction error reports the observed commit reply and retains the original statement failure as its cause. Use `@electric-sql/pglite-pgvector@0.1.0` with PGlite 0.6.0 when enabling vector support.
