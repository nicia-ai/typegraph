---
"@nicia-ai/typegraph": minor
---

A durable PostgreSQL working copy's locator records the schema of the ledger that holds its allocation (#1013). Each call used to find the ledger through the connection's `search_path`, so after a change to the path, destroying a branch could fail and leave its tables behind.

The manager accepts only schemas it trusts: those in the new `ledgerSchemas` option or, without it, the ones its `control` connection resolves when the manager is built. Any other schema is refused with `WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED`. Only an allocation creates a ledger now.

**Upgrade notes**

- **Upgrade every process that reopens or destroys durable working copies before any process creates new ones.** Earlier releases refuse the new locator version. Descriptors you have stored keep working.
- With ledgers in more than one schema, list all of them in `createPostgresWorkingCopyManager({ ledgerSchemas })`, `control`'s own included. List only schemas whose writers you trust equally: a role that can write one trusted ledger can remove allocations in the others.
- Without `ledgerSchemas`, build the manager once `control` can serve a query and its `search_path` is final.
- Give `connect` a path that includes the schema `control` allocates in. Another path is refused with `BranchError`.
- `PostgresUnsealedAllocation` has a new `ledgerSchema` field. Pass it back to `abortAllocation`.
