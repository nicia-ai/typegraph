---
"@nicia-ai/typegraph": patch
---

A caught write failure can no longer commit a node without its required claim or search projection, or a hard delete that removed only part of a composition. TypeGraph restores the operation when it owns a savepoint. If an earlier write may have reached the database and cannot be restored, later calls reject with `TransactionDoomedError`. A TypeGraph-owned transaction rolls back. Roll back a native transaction you supplied before retrying.

Node and edge `bulkHardDelete()` include revision advancement in the rollback unit. A backend that cannot protect the required writes refuses before dispatch. Row-only bulk creates still permit earlier complete rows to commit when a later statement receives a confirmed recoverable refusal.
