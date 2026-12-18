---
"@nicia-ai/typegraph": patch
---

Compared with 0.76.0, reads and writes through a stale adopted SQLite transaction now throw `TransactionClosedError` with code `TRANSACTION_CLOSED` before reaching the driver. Previously, those calls could run in autocommit or in a later transaction on the same connection. Adopt a live transaction and do not reuse an adopted backend or Store after its transaction ends.
