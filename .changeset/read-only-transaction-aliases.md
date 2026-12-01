---
"@nicia-ai/typegraph": patch
---

A read-only Store transaction now keeps its access mode when another Store adopts the same native handle or a bundled adapter constructs a backend over it. Reads continue to work. TypeGraph refuses a write, history capture, or schema adoption that needs a write fence before issuing SQL. Complete the read-only transaction before starting a write transaction. Caller-authored SQL sent directly to the native driver or through a raw backend member follows the database's own read-only rules.
