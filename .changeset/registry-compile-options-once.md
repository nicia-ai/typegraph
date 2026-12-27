---
"@nicia-ai/typegraph": patch
---

An ad-hoc query no longer costs more in a graph with more node kinds. Every `store.query()...execute()` listed all registered kinds and compared the list with the previous query's, so a point query took about three times the instructions in a graph of 500 kinds as in one of 5. The list is now built once per Store. The SQL text and parameters are unchanged.
