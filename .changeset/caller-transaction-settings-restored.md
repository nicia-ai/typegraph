---
"@nicia-ai/typegraph": minor
---

TypeGraph leaves your PostgreSQL transaction with the settings it had. An algorithm's `workingMemory` left `work_mem` changed, working-copy operations left `lock_timeout` and `search_path` changed, and an adopted schema write that ran out of its wait budget left a shortened `lock_timeout` (#1004, #1013). Each now restores the value before it returns. Await each such call before starting other work on the transaction.

Working-copy ledger statements now wait at most `cleanupLockTimeoutMs` for a lock on every `control`, a pool included, where they used to wait without a bound. One that times out has committed nothing and can be retried.

**Upgrade note for custom dialect adapters:** `DialectAdapter.setTransactionWorkingMemory(workingMemory)`, which returned a statement, is replaced by `transactionWorkingMemory(workingMemory)`, which returns the setting (`{ name, value }`, or `undefined`).
