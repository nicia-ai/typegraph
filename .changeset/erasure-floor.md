---
"@nicia-ai/typegraph": minor
---

Add a graph-wide erasure floor to recorded history, ahead of an operation that erases it.

Removing a node's recorded rows leaves no trace in the rows that stay. A reader that computes "what changed since" from an older anchor would then report too little, and a merge would take a branch's copy of the removed node for a new one. The recorded clock now has an `erasure_floor` column for the instant of the last commit that removed history. `store.changesSince()` answers `unbounded` for an anchor before it, `tx.assertUnchangedSince()` throws `ReadSetUnverifiableError`, and `mergeIncremental()` and `planMergeIncremental()` refuse a recorded fork point before it with `BaseVersionMismatchError` and `details.reason` `"recorded-fork-point-erased"`. `store.recordedErasureFloor()` returns the instant, or `undefined`.

Nothing in this release erases history or sets the floor. Until something does, every result stays as it was, with one exception: `store.changesSince()` now answers `unbounded` when a `store.clear()` commits while it reads. It could return an incomplete key list before.

**Upgrading.** The base schema goes from version 9 to 10, which adds one nullable column and rewrites no rows.

- Run `createStoreWithSchema()` or `backend.adoptBaseSchema()` once with DDL privileges. Until then, verified-schema loading, graph templates, `pruneRecordedInstants()` and working-copy cloning refuse the database with `BaseSchemaMigrationError`. A plain `createStore()` keeps working.
- Opening a local SQLite database with `openMode: "read-only"` cannot adopt the schema, so it refuses a version 9 database. Open the database writable once first.
- If you manage DDL yourself, run `ALTER TABLE "typegraph_recorded_clock" ADD COLUMN "erasure_floor" TEXT` and then advance the base-schema marker to 10.
- Adoption is one-way: earlier releases refuse a database at version 10 on those same entry points. Their plain `createStore()` does not check the version and would ignore a floor, so upgrade every process that shares the database before you use a later release that can erase history.
- A custom engine profile that replaces `baseSchemaRuntime` must supply `ensureRecordedErasureFloorStorage`.
