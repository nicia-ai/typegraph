---
"@nicia-ai/typegraph": minor
---

Most queries that could return another value's data because of the names they use are now refused before any SQL is sent, the same way on every backend. Name collisions inside recursive traversals and subqueries are not checked yet.

- Aliases and output keys that no engine can tell apart are refused with `SQL_IDENTIFIER_COLLISION`: names that differ only in letter case, long names that PostgreSQL clips to the same 63 bytes, and an edge `e` beside a node `e_from` when the statement reads both generated columns. Result names over 63 bytes are refused with `SQL_IDENTIFIER_TOO_LONG` (#951).
- `whereNode()` and `whereEdge()` predicates that read a field of another alias are refused with `UnsupportedPredicateError`. They compared the target with itself (#969).
- `having()` can compare with a field that no other clause reads (#965).

**Upgrade notes**

- Rename aliases and `aggregate()` or `project()` keys that differ only in letter case, and shorten very long ones.
- Rename aliases and keys that start with `__tg`, in any letter case. The prefix is reserved for generated names (#977).
- Compare two aliases in `where((ctx) => ...)`, and correlate a subquery through `ctx.$exists()` or `ctx.$scalar()`.
