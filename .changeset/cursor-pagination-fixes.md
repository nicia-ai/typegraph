---
"@nicia-ai/typegraph": patch
---

Paging through a query no longer skips, repeats or misorders rows in some edge cases (#1034):

- A number sort key past JavaScript's exact integer range on SQLite is refused with `CURSOR_KEY_UNREPRESENTABLE` when a cursor would have to carry it, instead of skipping or repeating the row.
- `store.batchOnce()` pages on libSQL carry fractional sort keys exactly.
- A page ordered by a property of unknown type sorts as `execute()` does on PostgreSQL.
- A cursor whose value does not fit the ordered field, or that nests more than 1,000 levels deep, is refused with `ValidationError` instead of failing in the database.
- A page that would not move past its cursor is refused, so `stream()` always ends.
