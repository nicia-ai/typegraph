# Cost baseline

Measures what one TypeGraph operation costs at each layer between the bare
database and the Store, so that a change can be judged against the least the
operation could cost rather than against the previous release. The assessment
of the last run is in `packages/benchmarks/reports/`.

## Layers

| Layer | What runs |
| --- | --- |
| `native` | The smallest SQL that has the operation's effect, prepared once, on the bare driver |
| `equivalent` | The exact statements the Store sent, replayed on the bare driver |
| `backend` | The public backend method, where one exists |
| `store` | The public Store method |
| `history-equivalent`, `history` | `equivalent` and `store` on a Store with `history: true` |

`equivalent` is a recording: one copy of the database records the text, values,
prepared names and pipelining of every driver call the Store makes, and a second
identical copy replays them. The gap from `native` to `equivalent` is the price
of the SQL the Store chose. The gap from `equivalent` to `store` is the
library's own work around it.

## Running

Build the package under test first. The instruction counter is a small addon
that needs Linux and `kernel.perf_event_paranoid` of 2 or less; without it the
instruction columns read 0 and every other column is unaffected.

```sh
cd packages/benchmarks/scripts/cost-baseline
gcc -shared -fPIC -O2 -I"$(dirname "$(dirname "$(node -p process.execPath)")")/include/node" \
  instructions.c -o /tmp/instructions.node
export INSTRUCTIONS_ADDON=/tmp/instructions.node
export POSTGRES_URL=postgresql://typegraph:typegraph@127.0.0.1:5432/typegraph

node run.mjs --package-dir=../../../typegraph --output=/tmp/layers.jsonl --parts=sqlite,postgres
node run.mjs --package-dir=../../../typegraph --output=/tmp/locks.jsonl --parts=locks --rounds=2
node --expose-gc kinds.mjs ../../../typegraph > /tmp/kinds.jsonl
node json.mjs ../../../typegraph sqlite 4096 > /tmp/json.jsonl
node json.mjs ../../../typegraph postgres 4096 >> /tmp/json.jsonl
node report.mjs /tmp/layers.jsonl /tmp/locks.jsonl /tmp/kinds.jsonl /tmp/json.jsonl
```

`run.mjs` takes `--workloads`, `--bytes`, `--one-way` and `--rounds` to narrow a
run. Three rounds of both engines take about 40 minutes on 16 threads; leave the
machine otherwise idle, because the PostgreSQL columns are times.

`attribute.mjs <package> <workload> [--history]` profiles one Store workload on
SQLite and prints its CPU time by package and by function.

`postgres.mjs <package> <workload> history-equivalent 256` with
`NAME_STATEMENTS=1` replays the Store's statements as named ones, to show what
the server spends parsing and planning statements that were sent unnamed.

### PostgreSQL

The role must be a superuser that can create databases: server CPU is read from
`/proc/<pid>/schedstat` through `pg_read_file`, and planning time from
`pg_stat_statements`. Start the server with:

```sh
docker run -d --name cost-baseline -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=typegraph -e POSTGRES_PASSWORD=typegraph -e POSTGRES_DB=typegraph \
  pgvector/pgvector:0.8.6-pg18 -c shared_buffers=2GB -c max_connections=300 \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on
```

The server and the client share the machine, and network delay is added by
`relay.mjs`, a proxy process that also counts exchanges and bytes. An exchange is
a wait for the server: messages sent together count once. Label numbers from
this harness as simulated.

## What the numbers are

- **Instructions** are user-space instructions of the main thread, and repeat to
  about 2% between runs. They include the SQLite engine, which runs on that
  thread. Prefer them to microseconds for a change in library code.
- **Allocated bytes** are heap growth between two collections with a young
  generation large enough that none happens in between.
- **`held`** in the lock table runs from the moment the graph lock is granted to
  the end of `COMMIT`, seen from the client. `1 / held` is the throughput that
  one lock allows, whatever the number of clients.
- **`graphs`** is the control for the lock table: the same writes, each client
  in its own graph, so nothing waits for a lock.
