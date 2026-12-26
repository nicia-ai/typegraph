# Cost baseline, 2026-12-26

What one TypeGraph operation costs at `60ec25a26d7` (#1074), compared with the least it could cost,
and where the remaining cost lies. The full tables are in [the
measurements](cost-baseline-2026-12-26-measurements.md); the harness is
`packages/benchmarks/scripts/cost-baseline`.

**Conditions.** One host (Xeon E-2288G, 16 threads, Node.js 24.18) ran the client, PostgreSQL 18 in
a container, and a relay that adds network delay. Every network delay is therefore simulated, and
nothing here was measured between separate machines. Layer cells are medians of three rounds, lock
cells of two. SQLite instruction counts repeat to 0.3% (median spread). PostgreSQL times spread by
14% between rounds, so read differences below about 20% there as noise. The layer tables add no
network delay.

## Summary

1. **Plain reads and plain creates are close to the floor.** A PostgreSQL point read costs 0.28 ms
   against 0.23 ms for bare SQL. A create is one exchange, 0.55 ms against 0.40 ms.
2. **With history on, one graph writes at the rate of one over the time its lock is held.** That
   held at every delay and client count measured. Separate graphs do not share the limit. The lock
   is held for about three and a quarter round trips plus 3 ms of work.
3. **Much of that 3 ms is avoidable without a redesign.** Statements inside a transaction are sent
   unnamed, so PostgreSQL parses and plans each again. Naming them in a replay removed 1.0–1.4 ms
   and 58–72% of the server CPU of a single history write. The client spends a further 1.8 ms of CPU
   around the statements.
4. **Compare-and-set, unique create and delete are the outliers on the client.** They rebuild SQL
   text whose shape never changes, and compare-and-set also builds Zod schemas on every call.
5. **`bulkCreate()` of 1,000 rows spends about half its time on statistics.** The insert is one
   exchange. Eighteen more follow to run `ANALYZE` on every table.

## Client cost: SQLite

Thousand instructions per operation, 256-byte documents. SQLite's own work is included in every
column.

| Operation | Minimal SQL | The Store's SQL, bare driver | Store | Store, history |
| --- | ---: | ---: | ---: | ---: |
| Point read | 24 | 26 | 80 | – |
| Node create | 133 | 128 | 262 | 920 |
| Node update | 74 | 108 | 468 | 1,007 |
| Node delete | 90 | 175 | 1,018 | 1,565 |
| Unique create | 191 | 230 | 1,314 | 1,748 |
| Compare-and-set | 52 | 127 | 3,574 | 3,956 |
| Empty transaction | 15 | 16 | 227 | 344 |
| Batch of 1,000 | 107,622 | 90,314 | 227,433 | 498,557 |

Without history, the SQL the Store chooses is within a factor of 2.5 of minimal, and often equal.
The rest is the library's own work. A CPU profile of each Store path attributes it as follows
(percent of time, one profile per row):

| Operation | TypeGraph | Node.js runtime and SQLite | Drizzle | Zod | Garbage collection |
| --- | ---: | ---: | ---: | ---: | ---: |
| Node create | 32 | 63 | 1 | 0 | 1 |
| Node update | 59 | 36 | 1 | 0 | 3 |
| Node delete | 41 | 31 | 19 | 0 | 8 |
| Unique create | 47 | 31 | 21 | 0 | 1 |
| Compare-and-set | 39 | 15 | 25 | 14 | 8 |
| Empty transaction | 44 | 36 | 0 | 0 | 18 |
| Node create, history | 49 | 40 | 1 | 0 | 9 |
| Batch of 100, history | 36 | 53 | 9 | 0 | 1 |

- **Rebuilt SQL.** Drizzle's share is statement text assembled from its parts and rendered on every
  call. Creates, updates and reads already use precompiled statements and show about 1%.
  `insertUnique`, `checkUnique`, `lockNodes`, `findEdgesConnectedTo`, `insertNodesBatchReturning`
  and `updateNodeSet` do not.
- **Rebuilt schemas.** `validateNodePropertySubset` builds a new Zod object for the patched
  properties on each compare-and-set, once for the expectation and once for the patch. It is 14% of
  the call, and most of the 418 KB the call allocates is schemas and SQL fragments.
- **Transactions.** An empty transaction costs 227 thousand instructions and 34 KB, against 15
  thousand for `BEGIN` and `COMMIT`. This is the cost of building the transaction's context and
  backend, and every write that opens a transaction pays part of it.
- **Retained memory** after an operation is at most 2 KB, on history batches, and about zero
  elsewhere. No layer leaks.

The first single-row call in a process is about 15 to 45 times slower than a warm one, mostly
compilation: 2.8 ms for a create and 16.6 ms for a compare-and-set.

## Document size

At 64 KB the document dominates, so each extra pass over it shows. This table counts how many times
one operation serializes or parses the document in JavaScript.

| Operation | SQLite serialized | SQLite parsed | PostgreSQL serialized | PostgreSQL parsed |
| --- | ---: | ---: | ---: | ---: |
| Node create | 1 | 1 | 1 | 1 |
| Node update | 1 | 4 | 4 | 2 |
| Compare-and-set | 2 | 1 | 2 | 1 |
| Batch create | 2 | 1 | 1 | 1 |
| Node create, history | 1 | 1 | 2 | 1 |
| Batch create, history | 2 | 1 | 3 | 1 |

A PostgreSQL update of a 64 KB document sends 263 KB: the old document once and the new one three
times. With history on, every PostgreSQL write sends the document a second time for the history row,
although the server already holds it in the live row.

## Graph size

A one-row query that application code builds on each call costs 279 thousand instructions in a graph
of 5 kinds and 807 thousand in one of 500. The prepared form costs about 75 thousand at any size.
The growth is one list of registered kinds, built for each query and compared with the previous
query's as JSON text.

## PostgreSQL

256-byte documents. CPU is per operation; the replay column runs the Store's own statements on the
bare driver.

| Operation | Exchanges | p50 ms, minimal | p50 ms, replay | p50 ms, Store | Client CPU ms, Store | Server CPU ms, Store |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Point read | 1 | 0.23 | 0.21 | 0.28 | 0.17 | 0.04 |
| Node create | 1 | 0.40 | 0.37 | 0.55 | 0.30 | 0.12 |
| Unique create | 1 | 0.42 | 0.61 | 1.30 | 0.94 | 0.32 |
| Node update | 2 | 0.35 | 0.66 | 1.11 | 0.74 | 0.20 |
| Compare-and-set | 4 | 0.26 | 1.30 | 2.82 | 1.91 | 0.65 |
| Node delete | 5 | 0.35 | 1.13 | 2.01 | 1.00 | 0.42 |
| Batch of 1,000 | 19 | 28.7 | 108 | 156 | 74.1 | 96.4 |
| Node create, history | 5 | – | 2.26 | 3.94 | 2.23 | 1.20 |
| Node update, history | 6 | – | 2.64 | 4.18 | 2.28 | 1.35 |
| Node delete, history | 9 | – | 3.76 | 5.66 | 2.80 | 1.92 |

- **Exchanges** decide latency on a real network. Update reads the row before it writes.
  Compare-and-set opens a transaction to hold the schema row. Delete reads, opens a transaction and
  sends two statements.
- **Batch of 1,000.** `autoRefreshStatistics` defaults to a threshold of 1,000 rows and runs after
  every call that reaches it, so a loader that sends 1,000 rows at a time analyzes every table each
  time. The backend method inserts the same rows in 45 ms with one exchange. The insert binds 8,002
  parameters, because the graph id, kind and timestamps are repeated on every row.
- **Unnamed statements.** Outside a transaction, statements run as named prepared statements. Inside
  one, the operation adapter falls back to Drizzle's `execute()`, which never names them, while the
  adapter beside it for compiled statements reaches the pinned client and does.

Replaying the history statements unnamed as sent, and then named (median of three runs):

| Operation | p50 ms | p50 ms, named | Server CPU ms | Server CPU ms, named | Bytes sent | Bytes sent, named |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Node create, history | 2.27 | 1.22 | 1.16 | 0.33 | 5,145 | 1,177 |
| Node update, history | 2.53 | 1.48 | 1.23 | 0.43 | 5,771 | 1,426 |
| Node delete, history | 3.50 | 2.06 | 1.72 | 0.73 | 6,144 | 1,213 |
| Transaction of 10 creates, history | 5.55 | 3.85 | 2.50 | 1.39 | 15,804 | 9,760 |

## Recorded-write concurrency

A history write takes its graph's lock in the first statement after `BEGIN` and holds it until
`COMMIT` returns. Writes per second, 32 clients:

| One-way delay | Node creates, one graph | 1 / lock held | Same creates, one graph per client | Same creates, no history |
| --- | ---: | ---: | ---: | ---: |
| 0 ms | 318 | 333 | 750 | 9,267 |
| 0.5 ms | 149 | 154 | 799 | 8,991 |
| 2.5 ms | 52 | 53 | 643 | 5,428 |

- **The lock explains the ceiling.** With 8 or more clients, throughput is 93–101% of `1 / held` in
  every run. Going from 8 to 32 clients adds only waiting: at 0.5 ms, p50 goes from 49 to 211 ms.
- **Which rows are written does not matter.** Updates of one shared row and of separate rows in one
  graph run at nearly the same rate (113 and 119 per second at 0.5 ms).
- **The control is limited by something else.** With one graph per client the ceiling moves to about
  800 per second, which is one Node.js client process at full CPU.
- **Time under the lock**, for a create at 0.5 ms one way: first write 1.6 ms, history flush 2.3–2.6
  ms, commit 1.5 ms, and the rest is the reply to the lock request and client work in between.
  Fitting the three delays gives about 3.25 round trips plus 3 ms.
- **Ten creates in one transaction** hold the lock for about 30 ms at 0.5 ms one way, of which 20 ms
  is the ten sequential inserts. One graph then writes about 340 nodes per second.

**Without history, contended updates of one row fail, and throughput falls.** Updates are optimistic
there, and one that finds its row changed four times is refused with `could not be applied to stable
rows after 4 attempts`. With no network delay one client updates a row about 980 times a second.
Eight clients complete 395 and 17% of attempts fail; 32 clients complete 189 and about 36% fail. It
is documented by its error and is not a consistency defect, but an application sees failures where a
row lock would have made it wait.

## What to do next

In this order. The first three keep the SQL and the protocol as they are.

1. **Name statements inside transactions** by dispatching them on the pinned client, as compiled
   statements already are. This is the largest gain for its size: about 1 ms of a history write, all
   of it under the graph lock. It must keep `prepareStatements: false` and the cache limit working.
2. **Precompile the remaining statements** and memoize the property-subset schemas, per schema and
   property set. This removes most of the gap for compare-and-set, unique create and delete.
3. **Stop analyzing every table after every large batch.** Analyze the tables the batch wrote, and
   only when they have grown enough to matter.
4. **Reduce client work in history capture.** The Store spends 2.2 ms of CPU on a history create
   where the replay spends 0.4, and most of the difference is under the lock.
5. **Send batches as typed arrays** of columns instead of one parameter per value, with graph id,
   kind and timestamps bound once. The statement text then has one shape for every batch size and
   can be named.
6. **Shorten the lock.** Three changes could, each needing a model checked in the lock-order spec
   first: sending the history flush and `COMMIT` together, writing history rows from the live rows
   on the server, and taking the lock after the live writes. At 2.5 ms one way each round trip
   removed is worth about 5 ms of a 19 ms hold.
7. **Fuse update, compare-and-set and delete** into fewer exchanges, and wait for the row instead of
   failing once an update has lost several attempts.

The repeated document copies and the cost per registered kind are being fixed separately, and this
baseline predates both fixes.
