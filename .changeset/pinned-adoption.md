---
"@nicia-ai/typegraph": patch
---

Adopted SQLite and PostgreSQL transactions defer construction of the bundled command port until it is used. After the caller commits or rolls back, retained PGlite bindings refuse new statements before they reach the driver. A closed client raises `TransactionClosedError`. Store calls that already know the transaction aborted can report `TransactionDoomedError` with the original failure.
