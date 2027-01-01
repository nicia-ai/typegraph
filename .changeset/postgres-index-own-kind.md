---
"@nicia-ai/typegraph": minor
---

**Action required on PostgreSQL: rebuild your number and boolean indexes.** After this upgrade, queries do not use a declared index that reads a number or boolean property until you rebuild it. Results stay correct, but those queries read every node or edge of the kind: an equality query on 100,000 nodes went from under 1 ms to about 40 ms, and `bulkFindByIndex` with 1,000 inputs from 0.13 s to 12 s. SQLite is not affected, and neither are indexes that read only strings or dates.

`store.materializeIndexes()` now reports each such index as `failed`, with an error that names the index and the steps. It never drops one for you. To rebuild without a slow period, for each index:

1. Run `ALTER INDEX "<index name>" RENAME TO "<index name>_old"`. The release you are running keeps using it.
2. Call `store.materializeIndexes()` from the new version. It builds the missing index without blocking writes.
3. Deploy the new version everywhere, then run `DROP INDEX CONCURRENTLY "<index name>_old"`.

The [index documentation](https://typegraph.dev/performance/indexes#rebuilding-number-and-boolean-indexes-on-postgresql) has a query that lists the affected indexes. If you use drizzle-kit, generate and check a migration instead. Until an index is rebuilt, `evolve()` with `eager` throws `EagerMaterializationError` after its schema commit.

**What this fixes.** All kinds share one table, and such an index converted the property of every row, so a write of another kind with text in a property of the same name failed with `invalid input syntax for type numeric` (or `boolean`). The index now converts only values stored as a number or boolean. This applies to keys, covering fields and the `where` of a partial index, on nodes and edges. The index still covers every kind, so it keeps serving queries on a supertype, and `unique` indexes keep comparing kinds.

Queries that test very many rows by an indexed number or boolean are slower than before, for example 34 ms instead of 23 ms to count 47,500 matching nodes.

Dropping an index that `materializeIndexes()` reports with a different signature, then calling it again, now builds the index on PostgreSQL, as the error message says. Before, the error stayed.
