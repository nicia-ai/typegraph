---
"@nicia-ai/typegraph": minor
---

A declared index on a `z.date()` property now works on PostgreSQL. `store.materializeIndexes()` builds it, and equality, range, membership and order queries on the property use it. Until now every PostgreSQL driver refused the declaration with `UnsupportedBackendCapabilityError`. `bulkFindByIndex()` accepts date keys on both backends.

Results do not change for any stored date that states its UTC offset, which includes every date the store writes. If your graph declares such an index, PostgreSQL now refuses stored text without an offset (such as `2024-01-01`, possible only in rows a release before 0.76 or raw SQL wrote): building the index reports `failed`, and a query that reads the row fails with a database error instead of using the session time zone. Write a `Date` to the property to repair the row.

Run `store.materializeIndexes()` after upgrading if you already declare a date index: until the index is built, queries on that property are slower than before.

`capabilities.dateIndexExpressions` is now `true` on the bundled PostgreSQL backends. A custom backend can still declare `false` to refuse these indexes.
