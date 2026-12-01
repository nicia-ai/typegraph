---
"@nicia-ai/typegraph": patch
---

`updateWhere()` and `compareAndSet()` roll back the row, claims, sidecars and revision work together if the update fails. A caller can catch a refusal inside a transaction and commit unrelated successful work. The update has exclusive use of the transaction while it runs. Await it before issuing another call on that transaction.

Existing transactions without savepoint support, including Cloudflare Durable Object storage transactions, refuse the update with `SET_UPDATE_UNIT_UNAVAILABLE`. Run the update on the Store so it can open a transaction of its own. Built-in statements that exceed the executing port's bind budget refuse before taking the write fences.
