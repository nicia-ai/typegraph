---
"@nicia-ai/typegraph": minor
---

Reads through `store.asOfRecorded()` on a history store now send one message instead of three. A read proves that its rows belong to the graph the anchor was taken from by returning the graph's origin with them, rather than asking for it before and after. This applies on every bundled backend to point reads, scans, queries, `count()` and `exists()`.

A read that finds no row, and a read whose statements cannot carry the origin, asks for it once, after the read. An anchor that `clear()` or `rotateAllocationOwner()` retired is refused with `GRAPH_ALLOCATION_OWNER_MISMATCH` as before. The check of an external recorded relation is unchanged.
