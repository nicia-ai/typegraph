# Write benchmark matrix

Run from the repository root after building the workspace package, or point
`--package-dir` at an installed TypeGraph package containing its ESM exports and
driver dependencies. The script uses Node.js and the selected installation's
dependencies.

```sh
node packages/benchmarks/scripts/write-matrix.mjs \
  --package-dir=/path/to/node_modules/@nicia-ai/typegraph \
  --engines=sqlite-memory,sqlite-file,pglite \
  --workloads=root-create,owned-empty,adopted-empty \
  --operations=5 --warmups=0 --samples=1 --latency --sql-counts
```

Use `--help` to list the workload names and defaults. Set `POSTGRES_URL` to a
test database where the connected role can create and drop a temporary
benchmark schema. The harness opens fresh storage per engine, workload,
history mode, and measurement pass. File-backed SQLite uses a temporary
directory.

Use `--revision` to label the output with the tested source revision.

The timing pass emits one JSON line per sample window. The workload rounds
`--operations` up to a whole batch, reporting the resulting `rows` and
`invocations`. Each invocation is one root operation, transaction, or edge
batch. By default the harness measures elapsed wall time, CPU time, and
observed GC for the window. Use the same flags and driver versions for both
revisions and alternate revision order across repeated runs.

- `--latency` adds `invocationLatencyMilliseconds` to each timing window with
  count, minimum, maximum, and nearest-rank p50, p95, and p99 across individual
  awaited invocations. Each measurement covers the whole batch or transaction
  where applicable. The extra clock reads and samples affect window timing.
- `--sql-counts` reruns the selected cases after timing completes and emits a
  separate JSON line per window with `sqlCounts`. The counts cover the same
  workload invocations and exclude provisioning, warmups, seeding, and
  verification. `total` sums `byDispatch`. `transactionControl` is a subset of
  those dispatches classified by their leading SQL tokens.
- `--negative-control` skips one invocation in the first write window and
  should exit nonzero when workload verification detects the missing result.

SQLite counts each better-sqlite3 prepared statement `run`, `get`, `all`, or
`iterate`, plus each database `exec` call, in both file and memory modes.
Transaction control is recognized on statements and at the start of `exec`.

PostgreSQL counts outgoing simple Query and extended Execute messages on
the pg pool's connections. Transaction control is classified on simple Query
messages, including the transaction boundaries used by these workloads.

PGlite counts simple Query and extended Execute messages passed into WASM.
It classifies transaction control using the simple Query or the unnamed
statement's Parse prefix, including PGlite's internal transaction commands.

A multi-statement simple Query or SQLite `exec` is one dispatch. Prepared SQL,
protocol setup and synchronization, implicit transaction boundaries, trigger
statements, and engine internals are outside the counts. Protocol dispatches
do not measure network packets or round trips. Classification covers the
benchmark's SQL forms and only the leading command of a dispatch. The output
contains aggregate counts without SQL text, bound parameters, or connection
credentials.

## Cost baseline

`cost-baseline/` compares each operation with the least it could cost: minimal
SQL, the Store's own SQL on the bare driver, the backend, the Store, and the
Store with history. See [its README](cost-baseline/README.md).
