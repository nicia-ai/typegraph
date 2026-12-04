---
"@nicia-ai/typegraph": minor
---

The internal runtime ports on `Store`, `HistoryStore` and transaction contexts are now opaque in the published type declarations. `[STORE_RUNTIME]` is typed `StoreRuntimeHandle<G>` and `[TRANSACTION_RUNTIME]` is typed `TransactionRuntimeHandle`, in place of the full internal port types. The declarations no longer expose TypeGraph's operation, session and transaction-runtime machinery, so internal changes stop moving the published types. Run-time behaviour does not change: the ports keep their symbols and shape, and two copies of the same TypeGraph release still interoperate.

### Breaking

Code that read the unsupported `@internal` `[STORE_RUNTIME]` or `[TRANSACTION_RUNTIME]` properties loses their member types. The published declarations also remove `StoreRuntime`, `TransactionRuntime`, and the operation and session types reachable only through those ports, including `Operation`, `OperationEntry`, `OperationScoped`, `TransactionSession`, `ManagedWriteState`, and `WriteTransactionSession`. Use the public `Store` and transaction-context methods instead. No public method, option or result type changes.
