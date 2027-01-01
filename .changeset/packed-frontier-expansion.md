---
"@nicia-ai/typegraph": patch
---

Graph traversals send far fewer statements on backends without temporary tables, such as Cloudflare D1, Durable Objects SQLite and stateless HTTP drivers. `reachable`, `neighbors`, `canReach`, `shortestPath` and `weightedShortestPath` used to split a large frontier into statements of about 45 nodes under a 100-parameter limit. They now send a frontier that does not fit one statement as a single JSON parameter, so expanding 1,000 nodes takes one statement instead of more than 20. Smaller frontiers and results are unchanged.
