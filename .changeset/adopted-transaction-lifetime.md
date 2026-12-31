---
"@nicia-ai/typegraph": minor
---

TypeGraph now checks that an adopted transaction is still the one you handed over (#1034, #1063, #1074).

- A stale adopted SQLite, libSQL or PGlite transaction raises `TransactionClosedError` before any statement. Such a backend could write in autocommit, or into a later transaction on the same connection. If you send `BEGIN` yourself on a raw SQLite connection, TypeGraph may not notice that you ended that transaction and started another.
- On node-postgres, postgres-js and Neon's serverless driver, a transaction handle TypeGraph did not see open is refused with `UNWITNESSED_POSTGRES_TRANSACTION`, because a pooled connection can serve another transaction after its callback returns.
- A read-only transaction stays read-only when another store adopts its handle. Writes, history capture and schema adoption are refused before any statement.
- A savepoint on your transaction that asks for another `isolationLevel` or `accessMode` is refused with `NESTED_TRANSACTION_OPTIONS_MISMATCH`.
- `tx.assertUnchangedSince()` refuses an adopted SQLite transaction whose writer slot it cannot take, with `READ_SET_SNAPSHOT_NOT_WRITE_FENCED`.
- A transaction object from another loaded copy of `drizzle-orm` is recognized as a transaction (#993).

**Upgrade notes**

- On node-postgres, postgres-js and Neon's serverless driver, move joint application and graph writes into an adapter store's `store.transaction()` callback and write your own rows through `tx.sql`. For history, schema evolution or a transaction-scoped backend, use the handle that `backend.transactionWithNative()` passes to its callback.
- Adopt a SQLite transaction after `BEGIN`, finish all adopted work before `COMMIT`, and discard the context afterwards.
- Set `retry: { attempts }` only on a store that opens its own transactions. It is refused on a store built over an existing one; retry the outer transaction instead.
- Read `tx.backend` as a property. Code that inspects descriptors should allow a getter.
