---
"@nicia-ai/typegraph": patch
---

Creating, updating and deleting single edges, and deleting single nodes, now render their SQL once per statement shape instead of on every call. On SQLite a standalone edge create does about 70% less work in JavaScript. The statements and their parameters are unchanged.
