---
"@nicia-ai/typegraph": patch
---

On PostgreSQL, a declared index that reads a number or boolean property no longer makes writes of other kinds fail. All kinds share one table, and the index converted the property of every row, so a kind with a text property of the same name was refused with `invalid input syntax for type numeric` (or `boolean`). The index now covers only the kind it is declared on. This applies to keys, covering fields and the `where` of a partial index, on nodes and edges. SQLite is unchanged.

**Upgrading:** an index you have already built keeps its old definition. `store.materializeIndexes()` reports it as `alreadyMaterialized`, queries keep using it, and the failing writes keep failing. To fix it, wait until every instance runs this version, run `DROP INDEX CONCURRENTLY "<index name>"`, then call `store.materializeIndexes()`. The [index documentation](https://typegraph.dev/performance/indexes#number-boolean-and-date-indexes-on-postgresql) has a query that lists the affected indexes. If you use drizzle-kit, its next migration drops and recreates them.

**After an index is rebuilt**, on PostgreSQL:

- A query on a supertype that expands to several kinds returns the same rows, but no longer uses the index and can be much slower. Query each kind separately, or keep the old index, if you rely on this.
- A `unique` index on a number or boolean property with `scope: "graph"` or `scope: "none"` no longer compares rows of different kinds.
