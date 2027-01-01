---
title: Erasing Data
description: An operator's runbook for removing a subject's data with store.erase(), and from the copies and database files it does not reach.
---

[`store.erase(references)`](/schemas-stores#storeerasereferences) removes nodes, and everything one
graph's tables hold about them, in one transaction. A deployment usually has more copies than that.
This page lists the other places in the order to work through them.

TypeGraph does not decide what a regulation requires, and following this page does not establish
compliance with one. It describes where data is kept and what removes it.

Do the steps in order. The database files come last, because every earlier step deletes rows and so
leaves more behind in them.

## 1. Upgrade every process

An earlier release does not read the erasure floor. It can report too few changes since an older
anchor, and merge an erased node back. Before the first call:

1. Upgrade every process that shares the database to a release that has `store.erase()`.
2. Adopt [base-schema version 10](/backend-setup#base-schema-version-10-the-erasure-floor), by opening
   the graph with `createStoreWithSchema()` or calling `backend.adoptBaseSchema()`.

Pause merges into the graph, imports, and other jobs that could write the subject again until you
are done.

## 2. Erase the subject in every graph that holds it

List what can hold the subject before you start:

- **Graphs.** [`listGraphIds(backend)`](/multiple-graphs#listgraphidsbackend-options) lists the graphs
  of one database. Run it on every database, including staging copies and restored backups.
- **Branches, working copies and forks.** A branch is a copy of its source. It can live in another
  database, and the source keeps no complete list. Use the records your application keeps.
- **Nodes.** Name every node that is about the subject. Composition parts that are still attached to
  a named whole go with it. Name parts that were detached or deleted earlier yourself.

Before the call, write down the IDs of the subject's edges if you
[persist merge provenance](/graph-merge#provenance): the next step needs them. `findFrom()` and
`findTo()` return the current ones. Then erase, on each store:

```typescript
const subject = [
  { kind: "Person", id: "p1" },
  { kind: "Address", id: "a7" },
] as const;

const report = await store.erase(subject);

report.subjects.found; // how many of them this graph knew
report.notReached; // other places in this database to look at
```

The report never holds the IDs of what was erased, so you can keep it. Keep the list of erased IDs
somewhere outside the database too, for as long as a backup that contains them exists: you need it to
[erase again after a restore](#backups-and-point-in-time-recovery). That list is itself data about
the subject.

For each working copy or branch, destroy it if it is no longer needed, or erase in it as well:

| `place` | What to do |
|---------|------------|
| `"workingCopy"` | Find the branch by its `allocationId` in your application's records. Destroy it with `destroyDurableBranch()`, or reopen it with `reopenDurableBranch()` and erase there. |
| `"unattributedWorkingCopies"` | The manager's `listUnsealedAllocations()` lists them with their state and age. They may be in use: remove one with `abortAllocation()` only after you confirm that nothing uses it. |

`store.erase()` needs a store with `history: true`. On a branch or store without it, `hardDelete()`
removes the rows, and a revision journal can keep the node's kind and ID.

A branch from before the erasure still holds the subject. `mergeIncremental()` refuses it when it has
a recorded fork point, and a snapshot `merge()` refuses it because the target has moved. Take new
branches from the erased graph.

## 3. Remove merge provenance

A merge with `persistProvenance: true` stores one contribution per merged entity in a separate
*sidecar* graph. A contribution holds no properties, but it names the entity and the branch's
source entity by ID. `store.erase()` does not write to that graph. It reports what is there:

```typescript
const provenance = report.notReached.find(
  (entry) => entry.place === "provenanceSidecar",
);
// { place: "provenanceSidecar", count: 5210, naming: 3 }
```

`count` is every contribution stored for the graph. `naming` is how many of them name a node the call
was given or deleted with a whole, or an edge it removed. No entry means that the sidecar is empty,
and `naming: 0` means that it has contributions but none of them matched.

Remove the matching ones through the sidecar's own store:

```typescript
import {
  readProvenance,
  readProvenanceStore,
} from "@nicia-ai/typegraph/graph-merge";

// The subject's edges, as collected before the erasure.
const edgeIds = new Set(["knows-17", "lives-at-4"]);

const sidecar = await readProvenanceStore(backend, store.graphId);
if (sidecar !== undefined) {
  const contributions = await readProvenance(sidecar);
  const matching = contributions.filter((row) =>
    row.role === "edge"
      ? edgeIds.has(row.canonicalId) || edgeIds.has(row.sourceId)
      : subject.some(
          (node) =>
            row.sourceId === node.id ||
            (row.canonicalKind === node.kind && row.canonicalId === node.id),
        ),
  );
  await sidecar.nodes.Provenance.bulkHardDelete(matching.map((row) => row.id));
}
```

Include cascaded composition parts in `subject`. Then compare `matching.length` with `naming`:

- **Equal.** Every contribution the report counted is gone.
- **Fewer.** The rest name edges or parts that you have no ID for, such as an edge that was deleted
  before you started. `await sidecar.clear()` removes all contributions of the graph. The next merge
  that persists provenance starts a new sidecar, but earlier contributions do not come back unless
  you merge the same branches again.
- **More.** Contributions were added after the call, or the list names more than the call did.

A few limits apply:

- A source ID has no kind. A contribution of an unrelated source entity with the same ID matches too.
- Contributions name the entity under the IDs of this graph and of the branch. If a branch knew the
  subject by another ID, and the merge mapped it to an erased node, the canonical ID matches it. If
  the merge mapped it to a node that stays, name the branch's ID in the call as well.
- Only the call that removes an edge can count contributions that name it. A later call no longer
  knows the edge, so its `naming` covers nodes only.
- A merge stores its contributions after it commits, in a transaction of its own. A merge that
  committed before the erasure can therefore store rows that name the subject *after* it. Let running
  merges finish, then call `store.erase(subject)` again: it changes nothing in the graph, and `naming`
  counts what is there now.
- If the database has a revision journal, it keeps an entry for each removed contribution. The entry
  holds the contribution's ID, which is a hash of the IDs it named. Someone who can guess those IDs
  can confirm the guess. `sidecar.clear()` removes these entries too.

## 4. Stored durable operations

`operateStore()` keeps each operation's metadata, mutation, result and receipt. The report lists them as
`"storeOperations"`, with a count for the whole graph that includes redacted ones. Do not delete the rows: a
retry would apply the operation again and write the data back. Find the ones that quote an erased node with
`listStoreOperationsQuoting()`, and remove their payload with `redactStoreOperation()`, which keeps the key
so that a retry is refused. [Removing personal data from stored
operations](/graph-merge#removing-personal-data-from-stored-operations) has the code and the limits. Search
for property values too, such as an email address: an ID finds only operations that hold that ID.

Evidence of durable branch operations stays with its branch until you destroy the branch.

## 5. Values in other places

Nothing in the database connects these to the subject, so you have to look for them yourself:

- **Other nodes and edges** whose properties quote the subject, such as a name in a note. On a store
  with history, an update keeps the old value in the recorded versions. Erase the node that holds the
  quote, and create it again without the quote if you need it. The history of an edge goes only with
  one of the nodes it joins.
- **Exports and archives** made with [`exportGraph()`](/interchange), saved merge plans and reports,
  and receipts your application stored.
- **Application and database logs**, caches, search indexes, message queues, analytics copies, and
  anything sent to another service, such as an embedding provider.

## 6. The database engine

Deleting a row does not remove its bytes from disk. This step is about someone who can read the
database's files, its statistics, or its backups. On a managed service, ask the provider which of
these it controls.

`inspectGraphStorage(store)` from `@nicia-ai/typegraph/maintenance` lists the physical tables of a
graph. The statements below use the default names.

### PostgreSQL

**Dead rows.** A deleted row version
[stays in its table until `VACUUM`](https://www.postgresql.org/docs/current/sql-vacuum.html). Run it on
the tables the erasure touched, outside a transaction block:

```sql
VACUUM (ANALYZE, VERBOSE) typegraph_nodes, typegraph_edges,
  typegraph_recorded_nodes, typegraph_recorded_edges;
```

Without a table list it processes every table the role may vacuum. Know what it does:

- It removes dead row versions from the tables, their indexes, and their TOAST tables, and makes the
  space available for reuse. PostgreSQL does not document that it overwrites the bytes, so do not
  rely on it against someone who reads the files.
- It usually keeps the space in the file. `VACUUM FULL` writes the table to a new file and drops the
  old one. It holds an `ACCESS EXCLUSIVE` lock for the whole time, and needs disk space for the second
  copy. From PostgreSQL 19, `REPACK` does this, and `REPACK (CONCURRENTLY)` holds that lock only for
  the final swap. Neither wipes the disk blocks of the old file.
- It cannot remove a row version that an old transaction might still see. Before you run it, look for
  long transactions in `pg_stat_activity`, for prepared ones in `pg_prepared_xacts`, and for old `xmin`
  values in `pg_replication_slots`. A standby with `hot_standby_feedback` can hold rows back too. The
  `VERBOSE` output says how many dead row versions could not be removed yet.

**Planner statistics.** `ANALYZE` stores sample column values, which
[`pg_stats`](https://www.postgresql.org/docs/current/view-pg-stats.html) shows in `most_common_vals`,
`most_common_elems` and `histogram_bounds` to roles that can read the table. Extended statistics keep
them in [`pg_stats_ext`](https://www.postgresql.org/docs/current/view-pg-stats-ext.html). Plain `VACUUM` leaves
them, so use `VACUUM (ANALYZE)` as above. `ANALYZE` replaces the samples, and the replaced ones are
dead rows of `pg_statistic` (and `pg_statistic_ext_data`) until those are vacuumed: run
`VACUUM pg_statistic` afterwards as the database owner or a superuser.

**Write-ahead log.** The WAL
[records every change to the data files](https://www.postgresql.org/docs/current/continuous-archiving.html),
so the segments from when the subject was written still hold it. After a checkpoint, segments that
are no longer needed are
[removed, or renamed and reused](https://www.postgresql.org/docs/current/wal-configuration.html). A
reused segment keeps its old content until it is overwritten. `wal_keep_size`, a failing archive
command, and a [replication slot](https://www.postgresql.org/docs/current/warm-standby.html#STREAMING-REPLICATION-SLOTS)
all keep segments longer. Drop slots that nothing reads any more. `VACUUM` does not touch the WAL.

**Replicas.** A physical standby replays the deletes and the vacuum from the WAL, so check that it has
caught up. A standby that is paused or delayed still has the data. A logical subscriber is a
database of its own: it gets the deletes only if they are published, and it needs its own `VACUUM`.

#### Backups and point-in-time recovery

A base backup holds the database as it was. Together with archived WAL it can restore
[any moment since that backup](https://www.postgresql.org/docs/current/continuous-archiving.html),
including one before the erasure. Nothing in the database can change that. Either delete the base
backups from before the erasure with the WAL archived up to it, or let them expire, and know the date
on which they do. An incremental backup depends on the earlier ones, so do not delete one that a later
backup needs. The same applies to `pg_dump` files and to storage snapshots.

**After any restore to a time before the erasure, erase the subject again** before the database
serves traffic.

### SQLite

SQLite
[does not usually erase deleted content](https://www.sqlite.org/lang_vacuum.html): it marks the space as
free. Three things remove it, and the fulltext table needs one of its own.

After the erasure, with no other connection reading or writing:

```sql
-- Only if the database has the fulltext table. Merges away deleted entries.
INSERT INTO typegraph_node_fulltext(typegraph_node_fulltext) VALUES ('optimize');

-- Only if the database has been analyzed. Replaces the index samples.
ANALYZE;

VACUUM;

PRAGMA wal_checkpoint(TRUNCATE);
```

- **Fulltext.** A deleted FTS5 row
  [stays in the index until a merge removes it](https://www.sqlite.org/fts5.html#the_secure_delete_configuration_option),
  and its text can be reconstructed from there. To SQLite this is live content, so `VACUUM` alone
  copies it, and `PRAGMA secure_delete` does not cover it. `optimize` merges the whole index, which can
  take long on a large one.
- **Statistics.** A build with `SQLITE_ENABLE_STAT4`, such as the one in `better-sqlite3`, stores
  [sample index keys](https://www.sqlite.org/fileformat2.html#the_sqlite_stat4_table) when `ANALYZE`
  runs. `store.refreshStatistics()` runs it. They also survive `VACUUM`.
- **`VACUUM`** rebuilds the file without deleted content. It needs up to twice the size of the database
  in free disk space, and fails while another connection holds a lock that prevents writes.
- **The write-ahead log.** In WAL mode `VACUUM` itself goes through the `-wal` file. Until the
  checkpoint, the database file still has the old content, and the `-wal` file can have older copies.
  `TRUNCATE` empties it. The pragma returns a row whose `busy` column is `1` if a reader or writer kept
  it from finishing: run it again. In rollback-journal mode the pragma does nothing and is not needed.

To leave less behind from now on, turn on both settings *before* data is deleted:

```sql
-- For each connection, every time it opens.
PRAGMA secure_delete = ON;

-- Once: stored in the fulltext table.
INSERT INTO typegraph_node_fulltext(typegraph_node_fulltext, rank) VALUES ('secure-delete', 1);
```

[`PRAGMA secure_delete`](https://www.sqlite.org/pragma.html#pragma_secure_delete) overwrites deleted
content with zeros. Its `FAST` setting leaves content in free pages. The FTS5 option removes entries
from the index when the row is deleted. It makes writes slower, and SQLite older than 3.42.0 can no
longer open the fulltext table after that. You still need the checkpoint.

We checked these steps with SQLite 3.54.1 and the bundled fulltext table. After an erasure with default
settings, `VACUUM` and a checkpoint left the subject's text in the file. `optimize` followed by
`VACUUM` and a checkpoint removed it. With both settings on before the erasure, the checkpoint alone
was enough.

Copies of the database file, including those a backup tool or a file-system snapshot made, keep what
they had. Delete them or let them expire, and erase again after you restore one. No SQL command
overwrites blocks that the file system or an SSD has already released.

### DoltLite

The [DoltLite](/backend-setup#doltlite-experimental) backend is experimental. A DoltLite commit made
before the erasure still holds the subject, and so does a branch that contains one. This includes the
commit that `doltliteWorkingCopyStrategy()` makes for each working copy. Neither `store.erase()` nor
`VACUUM` changes commits.

To remove the subject, put everything after the first commit into one new commit, then collect the
chunks that nothing refers to any more. **This discards the DoltLite commit log.** The graph and
TypeGraph's own recorded history stay.

After the erasure, close every working copy and every other connection. Delete the other branches and
tags, or merge them first and erase again. Then, on the remaining branch and outside a transaction:

```sql
-- Only if the database has the fulltext table. Merges away deleted entries.
INSERT INTO typegraph_node_fulltext(typegraph_node_fulltext) VALUES ('optimize');

-- Only if the database has been analyzed. Replaces the index samples.
ANALYZE;

-- Must list only this branch, and no tag.
SELECT name FROM dolt_branches;
SELECT * FROM dolt_tags;

-- The last row is the first commit, which DoltLite made when it created the file.
SELECT commit_hash, message FROM dolt_log;

SELECT dolt_reset('--soft', '<hash of the first commit>');
SELECT dolt_commit('-A', '-m', 'Restart history after an erasure');
SELECT dolt_gc();
```

We checked these steps with DoltLite 0.51.21. They removed the subject's text from the file. Without
`optimize` it stayed in the fulltext index. Clones, remotes and copies of the file keep what they had.

## 7. Check the result

1. Call `store.erase(subject)` again on each store. `subjects.found` is `0`, and `naming` is `0` or the
   place is not listed.
2. Go through every remaining entry of `notReached` and record what you decided about it.
3. Search the database for a value that only the subject had, such as an email address, including in
   the tables of other graphs and of your application.

An empty `notReached` does not mean that no copy exists: it covers only
[places TypeGraph can see](/schemas-stores#what-an-erasure-does-not-reach) in the same database.
