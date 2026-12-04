---
"@nicia-ai/typegraph": patch
---

SQLite and PostgreSQL transaction backends now build their operation members on first use instead of all at once, so a transaction builds only the statement families it actually calls.
