---
"@nicia-ai/typegraph": minor
---

Add `materializeGraph(store, options?)` to load typed node and edge arrays from one consistent read transaction. Rows are sorted by ID within each kind, declared date properties are revived, and callers can select kinds or set a total record cap.
