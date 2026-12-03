---
"@nicia-ai/typegraph": patch
---

Query field typing now reads `z.literal` and `z.enum` correctly under Zod 4. A `z.literal` field is typed by its literal value instead of `"unknown"`, and a numeric `z.enum` (`z.enum({ Low: 2, High: 10 })`) is typed as a number. On PostgreSQL, ordering by a numeric enum field now sorts numerically instead of as text (`2` before `10`), matching SQLite, and numeric predicates such as `.gt(5)` on such a field now work instead of throwing. Upgrade note: queries that ordered by a numeric enum field on PostgreSQL will return rows in a different order.
