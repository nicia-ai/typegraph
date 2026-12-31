---
"@nicia-ai/typegraph": patch
---

Properties typed `z.date()` work on every write path.

- A partial update no longer fails, or replaces the date with its `.catch()` fallback, on a kind with a date property it does not touch. `validateStore()` no longer reports stored dates as violations (#992).
- `updateWhere()` and `compareAndSet()` accept a `Date` in the patch, and `compareAndSet()` in `expected` (#1005).
- `importGraph()` accepts the date text `exportGraph()` writes, and a graph merge applies rows with dates (#1005).
- Each `Date` is stored as the instant it holds. Its own `toJSON` or `toISOString`, if overridden, is never called, so the row and its uniqueness claim always agree. An invalid `Date` anywhere in the properties is refused with `ValidationError` (#1005).

**Upgrade notes**

- On PostgreSQL, an index that reads a date property is refused with `UnsupportedBackendCapabilityError` before any DDL. It never could be built there: the engine failed with `42P17`. `store.materializeIndexes()` then builds none of that call's indexes; pass `{ kinds }` to build the others. SQLite builds such indexes as before. Backends declare this with `capabilities.dateIndexExpressions` (#1002).
- A hand-built index declaration whose fields and value types differ in length is refused with `INDEX_FIELD_VALUE_TYPES_MISMATCH` (#1002).
