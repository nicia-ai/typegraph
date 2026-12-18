---
"@nicia-ai/typegraph": patch
---

Reuse compiled SQL for node updates and their planning reads. Node writes send the same SQL and values while spending less CPU building each statement.
