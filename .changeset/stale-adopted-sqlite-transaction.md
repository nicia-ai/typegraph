---
"@nicia-ai/typegraph": patch
---

Compared with 0.76.0, reads and writes through a stale adopted transaction on a better-sqlite3 or bun:sqlite connection now throw `TransactionClosedError` with code `TRANSACTION_CLOSED` before reaching the driver. This applies to transactions TypeGraph opened: previously, a retained adopted backend (and a Store built over it) could run calls in autocommit or in a later transaction on the same connection. Adopt a live transaction and do not reuse the adopted backend or Store after its transaction ends. libSQL pinned handles, Durable Object storage, transactions begun directly on the raw connection by the caller, and PGlite are unchanged.
