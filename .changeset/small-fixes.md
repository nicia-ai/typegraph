---
"@nicia-ai/typegraph": patch
---

- Aggregate queries and relations run in `store.batch()` and on a transaction passed to `executeOn()` (#986).
- Bulk writes read their input list once, so an item appended during the call is neither written nor counted (#1034).
- An array that defines its own `toJSON()` is no longer treated as equal to a plain array with the same elements (#1080).
- Streaming exports and nested transactions that would wait for their own connection are refused instead of hanging. Close a streaming export before you reuse its connection (#1074).
- Two contexts that a custom adapter builds from one transaction object each take the graph's write lock (#979), and a lock held by another transaction is never reused (#1034).
- SQLite writes keep less memory between garbage collections (#1074).
