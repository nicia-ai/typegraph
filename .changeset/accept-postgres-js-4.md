---
"@nicia-ai/typegraph": minor
---

Accept postgres-js 4. The `postgres` peer range is now `>=3.4.0 <5.0.0`, so a fresh `npm install @nicia-ai/typegraph drizzle-orm` no longer fails with `ERESOLVE`, and the `overrides.drizzle-orm.postgres` workaround can be removed ([#1048](https://github.com/nicia-ai/typegraph/issues/1048)).

postgres-js 4 rejects when the server answers its `COMMIT` with `ROLLBACK`, which postgres-js 3 resolves. TypeGraph reports that as `TransactionRolledBackError` (`detectedBy: "commit-reply"`), or as `TransactionOutcomeUnknownError` once the transaction's raw SQL handle was read.

With postgres-js 4, a parameter the driver cannot serialize aborts the transaction on the server. A later statement in it is refused, where postgres-js 3 would have run it.
