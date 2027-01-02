---
title: Backend Setup
description: Configure SQLite, PostgreSQL, PGlite, and experimental DoltLite backends for TypeGraph
---

TypeGraph stores graph data in your existing relational database using Drizzle ORM adapters.
This guide covers setting up SQLite, PostgreSQL, PGlite, and the experimental [DoltLite](#doltlite-experimental) backend.

:::note[Custom indexes]
TypeGraph migrations create the core tables and built-in indexes. For application-specific indexes
on JSON properties (and Drizzle/drizzle-kit integration), see [Indexes](/performance/indexes).
:::

## SQLite

SQLite is ideal for development, testing, single-server deployments, and embedded applications.

### Quick Setup

For local Node.js applications that do not need the underlying connection, use
the managed SQLite Store.

```bash
npm install @nicia-ai/typegraph zod drizzle-orm better-sqlite3
```

```typescript
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";

// Omit path for an in-memory database.
const store = await createLocalSqliteStore(graph, { path: "./app.db" });
// Call await store.close() during shutdown.
```

The managed entrypoint provisions the schema and returns a Store without
exposing Drizzle types. It still uses Drizzle and the native `better-sqlite3`
addon at runtime. If your package manager blocks dependency build scripts,
allow the build for `better-sqlite3` so the addon can load.

### Opening an existing SQLite file

For a CLI command that accepts a database path, `openMode: "existing"` makes
a typo fail without creating a database.

```typescript
const store = await createLocalSqliteStore(graph, {
  path: graphPath,
  openMode: "existing",
});
try {
  const claims = await store.nodes.Claim.find();
  console.log(claims.length);
} finally {
  await store.close();
}
```

Both local factories accept this option. It requires a non-empty file path and
refuses an omitted path or `":memory:"`. If the file is missing, they report a
`ConfigurationError` with `details.code` set to
`LOCAL_SQLITE_DATABASE_NOT_FOUND`. Existing mode still opens in the usual
write-capable mode, including applying pragmas and provisioning or migrating
the schema. The default, `openMode: "create"`, opens or creates a file and
supports in-memory databases.

### Reading a SQLite file without writing to it

`openMode: "read-only"` opens an existing, already provisioned file for
reading. Nothing is created, migrated or reconfigured.

```typescript
const store = await createLocalSqliteStore(graph, {
  path: graphPath,
  openMode: "read-only",
});
```

Queries, search, recorded history, exports and graph algorithms work as usual;
algorithms keep their working tables in SQLite's temporary storage, outside the
file. Every write, on the Store or on the backend, is refused with an
`UnsupportedBackendCapabilityError` before a statement is sent. Its
`details.reason` is `"read_only_backend"`. `store.transaction()` needs
`{ accessMode: "read_only" }`, and adopting a transaction with
`withTransaction()` is refused. For the same reason, call
`provenance.holding(tx)` inside such a transaction rather than
`provenance.holding()`.

Opening the file checks it instead of changing it:

| Situation | Error |
| --- | --- |
| The path is omitted, `":memory:"`, or names a missing file | `ConfigurationError`, as in existing mode |
| The TypeGraph tables are missing, or are older or newer than this release | `BaseSchemaMigrationError` |
| The graph was never initialized in this file (Store only) | `ConfigurationError` |
| The stored graph schema differs from the code (Store only) | `MigrationError` |
| Full-text or vector storage the graph needs was never set up (Store only) | `StoreNotInitializedError` |
| An option that only affects writes is set | `ConfigurationError` with `details.code` `LOCAL_SQLITE_READ_ONLY_OPTION` |
| SQLite cannot read the file without writing beside it | `ConfigurationError` with `details.code` `LOCAL_SQLITE_READ_ONLY_UNAVAILABLE` |

The refused options are the `journalMode`, `synchronous` and
`walAutocheckpointPages` pragmas, `schemaManagement`,
`schemaProvisioning: "transactional"` and `adoptionStatementCache`. The
`busyTimeoutMs`, `cacheSizeKib` and `mmapSizeBytes` pragmas still apply.

:::note[WAL databases and read-only directories]
TypeGraph creates databases in WAL mode. SQLite coordinates WAL readers and
writers through `-wal` and `-shm` files beside the database, and a read-only
connection creates them when they are missing. The database file itself is not
changed, and a read-only Store sees what other processes commit.

On a read-only directory or file system, a WAL database opens only if those
files are already there. Otherwise the open fails with
`LOCAL_SQLITE_READ_ONLY_UNAVAILABLE`. To ship a database on read-only storage,
first convert a copy with `PRAGMA journal_mode = DELETE`. TypeGraph does not
fall back to SQLite's `immutable=1`, which skips locking and returns wrong
results if anything else writes the file.
:::

The `db` handle that `createLocalSqliteBackend` returns is the raw Drizzle
connection. SQL you run on it bypasses these refusals, and a write there fails
with the driver's own `SQLITE_READONLY` error.

### Local SQLite with a Drizzle handle

When you need the underlying Drizzle connection, use the explicit adapter.
It requires the same install command as the managed Store.

```typescript
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { createStore } from "@nicia-ai/typegraph";

const { backend, db } = createLocalSqliteBackend({ path: "./app.db" });
const store = createStore(graph, backend);
```

The local backend owns its connection, so it applies performance pragmas at
open: `journal_mode=WAL`, `synchronous=NORMAL`, and a 5s `busy_timeout`. On
file databases this makes single-operation writes roughly 5× faster than the
driver defaults (rollback journal, `synchronous=FULL`). Override individual
values or opt out entirely:

```typescript
// Override one value, keep the other defaults
createLocalSqliteBackend({ path: "./app.db", pragmas: { busyTimeoutMs: 10_000 } });

// Keep better-sqlite3's driver defaults untouched
createLocalSqliteBackend({ path: "./app.db", pragmas: false });
```

:::caution[Fulltext and embeddings require `createStoreWithSchema`]
`createLocalSqliteBackend` creates the base tables but does not durably
materialize strategy-owned storage. If your graph has `searchable()` or
`embedding()` fields, boot with
`const [store] = await createStoreWithSchema(graph, backend);` instead of
bare `createStore()` — otherwise the first fulltext or embedding operation
throws `StoreNotInitializedError`.
:::

### Reusing statements across caller transactions

TypeGraph reuses up to 256 prepared statements per backend by default when you adopt the original
Drizzle database on an eligible synchronous `better-sqlite3` connection with interactive transactions
enabled. Construct the backend while the connection is idle so the setup probe can verify that the
client owns its statements. If the probe cannot establish ownership, the default keeps a fresh cache
per adoption and explicit stable mode refuses construction. Use the original `db` with `store.withTransaction(db)` or
`store.withRecordedTransaction(db, callback)` inside your open transaction. Separate transaction
handles, additional Drizzle wrappers and other drivers get a fresh cache per adoption by default.

If you wrap a native client, pass the wrapper to Drizzle when you create the database. Replacing
only `db.$client` can leave the Drizzle session on a different client. TypeGraph refuses a detected
mismatch before dispatch, including in `"per-adoption"` mode.

Set `adoptionStatementCache: "per-adoption"` to get a fresh cache per adoption on any supported
interactive driver. Use it if your application changes statement settings or preparation hooks during
the backend's lifetime, including between transactions, or needs a hook to run on the first
preparation of each SQL statement in each adoption.

```typescript
const { backend, db } = createLocalSqliteBackend({
  path: "./app.db",
  adoptionStatementCache: "per-adoption",
});
```

Both factories accept `adoptionStatementCache: "stable-connection"` to explicitly require an
eligible connection. Reuse requires a synchronous `better-sqlite3` database with the original native
client, observable open-transaction state and SQL transaction support. The factories raise
`ConfigurationError` when explicit stable mode is unsupported or either explicit mode is selected
with interactive transactions disabled. A stable-cache adoption
raises `ConfigurationError` if the client or its `prepare` method has changed. Keep the same client,
preparation behavior and statement settings, including `defaultSafeIntegers` and row modes, for the
backend's lifetime. TypeGraph checks the identity of `prepare`. The caller controls changes inside a
hook and to driver settings. On a cache miss, `prepare` must return an unbound native statement for
the requested SQL on the original connection.

Each execution still uses the adopted transaction's own admission and liveness checks. SQLite can
report whether a transaction is open. A raw commit or rollback followed by a new `BEGIN` between
checks can escape that observation. Await all adopted work before committing or rolling back the
caller-owned transaction.

### Manual Setup

For full control over the database connection:

```typescript
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createSqliteBackend, generateSqliteMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { createStoreWithSchema } from "@nicia-ai/typegraph";

// Create and configure the database
const sqlite = new Database("app.db");
sqlite.pragma("journal_mode = WAL"); // Recommended for performance
sqlite.pragma("foreign_keys = ON");

// Create Drizzle instance and backend
const db = drizzle(sqlite);
const backend = createSqliteBackend(db);

// createStoreWithSchema auto-creates tables on first run
const [store] = await createStoreWithSchema(graph, backend);

// Clean up when done
process.on("exit", () => sqlite.close());
```

For a fresh database whose DDL is managed externally, use
`generateSqliteMigrationSQL()` with `createStore()` instead:

```typescript
sqlite.exec(generateSqliteMigrationSQL());
const store = createStore(graph, backend);
```

The generated script is complete installation DDL and stamps the current
deployment-wide base-schema marker last; it is not an incremental upgrade
planner. Existing databases attached only through the zero-DDL runtime
factories must apply release-specific additive migrations through their
migration tool. See
[Upgrading deployment-wide base storage](#upgrading-deployment-wide-base-storage)
for the exact SQLite and PostgreSQL statements. A privileged
`createStoreWithSchema()` open adopts missing release storage once, then stamps
a deployment-wide base-schema marker. Warm opens read that marker and issue no
base-adoption DDL.

### SQLite with Vector Search

For semantic search, use the sqlite-vec extension. `createLocalSqliteBackend()` wires the
`sqliteVecStrategy` automatically when the extension loads. For a bring-your-own connection, load the
extension and pass the strategy explicitly:

```typescript
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createSqliteBackend, generateSqliteMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { sqliteVecStrategy } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

const sqlite = new Database("app.db");

// Load sqlite-vec extension
sqlite.loadExtension("vec0");

// Run migrations (core tables)
sqlite.exec(generateSqliteMigrationSQL());

const db = drizzle(sqlite);
const backend = createSqliteBackend(db, { vector: sqliteVecStrategy });
```

sqlite-vec stores embeddings in `vec0` virtual tables and supports the `cosine` and `l2` metrics. Per-field
vector tables are provisioned by `createStoreWithSchema` at boot (not by the generated migration SQL), and the
runtime asserts a durable marker rather than issuing DDL on first write — see
[Database roles & least privilege](#database-roles--least-privilege).

See [Semantic Search](/semantic-search) for query examples.

### libsql / Turso

For edge deployments, shared-driver setups, or Turso cloud databases, use the first-class
libsql backend:

```bash
npm install @libsql/client
```

```typescript
import { createClient } from "@libsql/client";
import { createLibsqlBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql";
import { createStore } from "@nicia-ai/typegraph";

// Local file
const client = createClient({ url: "file:app.db" });

// Or remote Turso database
// const client = createClient({ url: "libsql://my-db.turso.io", authToken: "..." });

const { backend, db } = await createLibsqlBackend(client);
const store = createStore(graph, backend);
```

`createLibsqlBackend` handles DDL execution and configures the correct async
execution profile automatically. It returns both the `backend` and the underlying
Drizzle `db` instance for direct SQL access. The caller retains ownership of the
client and is responsible for closing it when done — this allows sharing a single
client across TypeGraph and other libraries. Its installation is complete: the
factory publishes the deployment-wide base-schema marker, and when it encounters
a pre-0.52 edge table it applies the focused match-identity storage adoption
before retrying the idempotent installation script. The local SQLite factory has
the same behavior.

The libsql backend has native vector and hybrid search, wired automatically via `libsqlVectorStrategy` — no
extension to load. It uses libSQL's built-in engine (`F32_BLOB(N)` storage, `vector_distance_cos` /
`vector_distance_l2`, and DiskANN approximate nearest neighbor via `libsql_vector_idx` + `vector_top_k`) and
supports the `cosine` and `l2` metrics. See [Semantic Search](/semantic-search) for query examples.

:::note[In-memory databases and transactions]
`file::memory:` databases work for all operations, including transactions. On
a local client whose `client.transaction()` would hand the client's connection to the
transaction and lazily open a fresh, empty in-memory database afterwards
([tursodatabase/libsql-client-ts#229](https://github.com/tursodatabase/libsql-client-ts/issues/229)),
`createLibsqlBackend` frames transactions with raw `BEGIN`/`COMMIT` on the single stable
connection instead. See [libsql Single-Connection Transactions](/limitations#libsql-single-connection-transactions).
:::

### API Reference

#### `createLocalSqliteBackend(options?)`

Creates a SQLite backend with automatic database and schema setup.

```typescript
function createLocalSqliteBackend(options?: {
  path?: string; // Database path, defaults to ":memory:"
  adoptionStatementCache?: "stable-connection" | "per-adoption";
  openMode?: "create" | "existing" | "read-only";
  tables?: SqliteTables;
  /**
   * Override the fulltext strategy. Defaults to `fts5Strategy` (SQLite's
   * built-in FTS5 virtual table). Pass `false` to disable fulltext support
   * entirely — the backend then advertises no `capabilities.fulltext` and
   * omits the fulltext CRUD/search methods, and the managed installation
   * never creates the fulltext table. Forwarded to both the installation
   * DDL and `createSqliteBackend`.
   */
  fulltext?: FulltextStrategy | false;
}): { backend: GraphBackend; db: BetterSQLite3Database };
```

#### `createSqliteBackend(db, options?)`

Creates a SQLite backend from an existing Drizzle database instance. Pass `vector` to enable vector search
(for example `sqliteVecStrategy` after loading the sqlite-vec extension).

```typescript
function createSqliteBackend(
  db: BetterSQLite3Database,
  options?: {
    adoptionStatementCache?: "stable-connection" | "per-adoption";
    tables?: SqliteTables;
    /**
     * Override the fulltext strategy. Defaults to `fts5Strategy` (SQLite's
     * built-in FTS5 virtual table). Pass `false` to disable fulltext
     * support entirely — the backend then advertises no
     * `capabilities.fulltext` and omits the fulltext CRUD/search methods,
     * mirroring `vector` left unset. Required for a SQLite build without
     * FTS5 compiled in.
     */
    fulltext?: FulltextStrategy | false;
    vector?: VectorStrategy;
    capabilities?: BundledBackendCapabilityOverrides;
  },
): GraphBackend;
```

Pass `{ fulltext: false }` on a SQLite build without FTS5 compiled in, or
whenever the graph has no `searchable()` fields and you would rather skip
the virtual table than carry it unused:

```typescript
const backend = createSqliteBackend(db, { fulltext: false });
```

#### `generateSqliteMigrationSQL()`

Returns complete fresh-installation SQL for creating TypeGraph tables and
stamping the current deployment-wide base-schema marker in SQLite.

```typescript
function generateSqliteMigrationSQL(
  tables?: SqliteTables,
  fulltextStrategy?: FulltextStrategy | false,
): string;
```

`generateSqliteDDL()` is the lower-level table/index statement array used by
backend bootstrap. It deliberately omits the deployment-wide marker row and is
therefore not a complete installation script. Use `generateSqliteMigrationSQL()`
when the resulting database will be opened through `createVerifiedStore()` or
the DML-only graph-template APIs.

#### `createLibsqlBackend(client, options?)`

Creates a SQLite backend from a `@libsql/client` instance. Runs DDL automatically.
The caller retains ownership of the client and is responsible for closing it.

```typescript
async function createLibsqlBackend(client: Client, options?: { tables?: SqliteTables }): Promise<{ backend: GraphBackend; db: LibSQLDatabase }>;
```

## DoltLite (experimental)

[DoltLite](https://github.com/dolthub/doltlite) is an embedded database that reads and writes SQLite
SQL and adds version control in the manner of Git: commits, branches, and a log, all in one local
file. TypeGraph runs on it through the SQLite dialect, so queries, schema migrations, identity,
fulltext search, recorded history, and the revision journal behave as they do on SQLite.

:::caution[Experimental]
The DoltLite backend is outside the [semver-covered application API](/backend-authoring#stability):
its two entrypoints may change in a minor release. While the backend is experimental, only the latest
DoltLite release at the time of a TypeGraph release is supported, and the minimum can rise in any
release.
:::

### Install DoltLite and create a store

DoltLite runs in Node.js. Install its package next to TypeGraph and Drizzle:

```bash
npm install @nicia-ai/typegraph zod drizzle-orm @dolthub/doltlite@^0.51.21
```

`createDoltliteStore` opens the file, creates or upgrades its tables, and returns a typed Store:

```typescript
import { z } from "zod";
import { defineGraph, defineNode } from "@nicia-ai/typegraph";
import { createDoltliteStore } from "@nicia-ai/typegraph/doltlite";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "people",
  nodes: { Person: { type: Person } },
  edges: {},
});

const store = await createDoltliteStore(graph, { path: "./people.db" });

await store.nodes.Person.create({ name: "Alice" });
await store.close();
```

Without `path`, the database is private and in memory. `path` is a file system path, not a SQLite
`file:` URI. `branch` opens an existing DoltLite branch instead of the default one. `store` and
`schemaManagement` take the same options as the other
[managed Stores](#managed-store-entrypoints).

`openMode: "read-only"` opens an existing file, refuses every write, and checks the schema instead of
migrating it. It refuses a file that an older TypeGraph release created with
`BaseSchemaMigrationError`, until a writable open has upgraded it.

`drizzle-orm` and `@dolthub/doltlite` are optional peer dependencies. When one is missing,
`createDoltliteStore` rejects with a `ConfigurationError` (`MISSING_PEER_DEPENDENCY`) that names the
install command.

### Commit, branch, and merge

`commitDoltlite` records the current state of the file as a DoltLite commit. `branch()` with
`doltliteWorkingCopyStrategy()` makes a working copy on a DoltLite branch, without copying the data,
and `merge()` brings its changes back. Both helpers come from the Drizzle adapter entrypoint:

```typescript
import { z } from "zod";
import { defineGraph, defineNode } from "@nicia-ai/typegraph";
import {
  commitDoltlite,
  doltliteWorkingCopyStrategy,
} from "@nicia-ai/typegraph/adapters/drizzle/doltlite";
import { createDoltliteStore } from "@nicia-ai/typegraph/doltlite";
import { asBranchId, branch, merge, unwrap } from "@nicia-ai/typegraph/graph-merge";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "people",
  nodes: { Person: { type: Person } },
  edges: {},
});

const store = await createDoltliteStore(graph, {
  path: "./people.db",
  store: { history: true, revisionTracking: true },
});
const bob = await store.nodes.Person.create({ name: "Bob" });

const commitHash = commitDoltlite(store, "Add Bob");
console.log(commitHash);

const draft = unwrap(
  await branch(
    store,
    // Not called: the strategy below makes the working copy.
    () => Promise.reject(new Error("unused")),
    { id: asBranchId("draft") },
    doltliteWorkingCopyStrategy<typeof graph>(),
  ),
);
try {
  await draft.store.nodes.Person.update(bob.id, { name: "Robert" });
  unwrap(await merge(store, [draft]));
} finally {
  await draft.close();
}

const merged = await store.nodes.Person.getById(bob.id);
console.log(merged?.name); // "Robert"
await store.close();
```

- A commit covers the whole file on its branch, including other graphs in it. `commitDoltlite` refuses
  to run inside an open transaction.
- A working copy needs a file, not an in-memory database. Creating one makes a commit first. Closing
  it deletes its DoltLite branch.
- `merge()` is TypeGraph's own [graph merge](/graph-merge). Do not use DoltLite's `dolt_merge()` on a
  TypeGraph database: it does not combine the recorded history of two branches.

`createDoltliteBackend` from the same entrypoint returns the backend together with its Drizzle
database and the DoltLite connection. That entrypoint loads Drizzle when it is imported, so a missing
`drizzle-orm` surfaces as the raw module-resolution error (`npm install drizzle-orm`).

### DoltLite limits

- **Vectors are exact only.** Declare an embedding as `embedding(dimensions, { indexType: "none" })`.
  Any other index type, including the default, is refused, and so are `inner_product` and `efSearch`.
  `vector: false` turns vector storage off.
- **One writer at a time**, across all branches of the file. Another writer fails at once with a busy
  error, because `busyTimeoutMs` defaults to `0`. Retry it in a new transaction.
- **No native row merge.** See above.
- **DoltLite's own commands skip TypeGraph's checks.** A raw `dolt_commit()` inside a transaction
  commits that transaction.
- **Erased data stays in earlier commits.** [`store.erase()`](/schemas-stores#storeerasereferences)
  does not rewrite DoltLite commits. [Erasing Data](/erasing-data#doltlite) has the steps that do.
- **No `"existing"` open mode.** `openMode` is `"create"` (the default) or `"read-only"`.
- **Windows and browsers are not validated.**
- **Backups** must copy the DoltLite file itself. SQLite's backup tools do not carry its commits.

In the [parity tables](#sqlite--postgresql-parity), DoltLite follows the SQLite column. Its
vector strategy is `doltlite-vec1`, listed there by name where it differs.

## PostgreSQL

PostgreSQL is recommended for production deployments with concurrent access, large datasets,
or when you need advanced features like pgvector.

`createPostgresBackend` is driver-agnostic. Pick the Drizzle adapter that matches your
runtime, and TypeGraph works the same way against each.

### Choosing a PostgreSQL driver

| Runtime                                                                           | Recommended driver                                                     | Drizzle adapter                                          |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------- |
| Long-lived Node server (Fly, Render, Cloud Run, containers)                       | `pg` (node-postgres) or `postgres` (postgres-js)                       | `drizzle-orm/node-postgres` or `drizzle-orm/postgres-js` |
| Node serverless (Vercel Functions, AWS Lambda, Netlify Functions)                 | `postgres` (postgres-js) — faster cold start, lower per-query overhead | `drizzle-orm/postgres-js`                                |
| Bun server                                                                        | `postgres` (postgres-js) or Bun's built-in SQL                         | `drizzle-orm/postgres-js` or `drizzle-orm/bun-sql`       |
| Edge runtime (Cloudflare Workers, Vercel Edge, Netlify Edge) — needs transactions | `@neondatabase/serverless` Pool over WebSockets                        | `drizzle-orm/neon-serverless`                            |
| Edge runtime — single-statement reads/writes only                                 | `@neondatabase/serverless` `neon(url)` over HTTP                       | `drizzle-orm/neon-http`                                  |
| Cloudflare Hyperdrive                                                             | `pg` or `postgres` (through the Hyperdrive pooler)                     | `drizzle-orm/node-postgres` or `drizzle-orm/postgres-js` |
| Embedded apps, local development, Postgres dialect tests                          | `@electric-sql/pglite`                                                 | `drizzle-orm/pglite`                                     |

:::note[Neon HTTP vs WebSocket]
Both Neon drivers work with TypeGraph. They have different tradeoffs:

- **`drizzle-orm/neon-http`** uses HTTP per statement. Lowest cold-start cost; survives Workers'
  per-request isolation. **Cannot hold a session across statements**, so multi-statement transactions
  are unavailable — TypeGraph auto-detects this driver and sets `capabilities.execution.interactiveTransactions = false`,
  so `store.transaction(...)` refuses rather than pretending to provide rollback. Eligible
  atomic-batch operations remain available when the transport is certified for them.
  A schema-managed Store's write fuses its schema fence into the write's own statement when the
  write fuses, and fails closed otherwise — see
  [The guard every fused write shares](/limitations#the-guard-every-fused-write-shares) for which
  writes fuse and the reasons a write that cannot refuses with.
- **`drizzle-orm/neon-serverless`** uses a WebSocket Pool. Holds a session, supports full transactional
  semantics, but the WebSocket connection lifecycle needs care in serverless / per-request contexts
  (you typically want a fresh Pool per request).

Pick HTTP for stateless reads and for the fused schema-managed writes. Pick WebSockets for schema
migrations, and for any write outside that fused envelope.
:::

### node-postgres (pg)

The default choice for long-lived Node servers. Widest ecosystem and most deployment
documentation.

```typescript
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createStoreWithSchema } from "@nicia-ai/typegraph";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
});

const db = drizzle(pool);
const backend = createPostgresBackend(db);
const [store] = await createStoreWithSchema(graph, backend);
```

For a fresh database managed externally, use `generatePostgresMigrationSQL()` with `createStore()`:

```typescript
import { generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

await pool.query(generatePostgresMigrationSQL());
const store = createStore(graph, backend);
```

As with SQLite, this is complete installation DDL rather than an incremental
upgrade plan. Apply the
[base-schema upgrade](#upgrading-deployment-wide-base-storage)
to an existing database, or let a privileged `createStoreWithSchema()`
preparation adopt the storage before runtime workers use `createStore()`.

### postgres-js

A leaner Postgres client with lower per-query overhead and smaller bundle size. Good
default for Node serverless platforms and Bun. Fully tested against TypeGraph's adapter
and integration suites.

```bash
npm install postgres drizzle-orm
```

```typescript
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createStoreWithSchema } from "@nicia-ai/typegraph";

const sql = postgres(process.env.DATABASE_URL!, {
  max: 10,
  idle_timeout: 30,
});

const db = drizzle(sql);
const backend = createPostgresBackend(db);
const [store] = await createStoreWithSchema(graph, backend);
```

Transactions go through `sql.begin(fn)`; TypeGraph handles this automatically via
Drizzle's `db.transaction()`. Isolation levels are honored the same way as with
node-postgres.

Both postgres-js 3 (3.4 and later) and postgres-js 4 are supported. They differ in one
way inside a transaction: when a parameter cannot be serialized, for example a circular
object sent as JSON, postgres-js 4 aborts the transaction on the server, while
postgres-js 3 left it open to further statements. With either version TypeGraph rejects
the transaction, even when your callback caught the error.

### Neon serverless (WebSockets)

For edge runtimes like Cloudflare Workers, Vercel Edge, and Netlify Edge — anywhere
native TCP sockets aren't available. Neon's `@neondatabase/serverless` driver speaks
the Postgres wire protocol over WebSockets and exposes a pg-Pool-compatible API.

```bash
npm install @neondatabase/serverless drizzle-orm
```

```typescript
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createStoreWithSchema } from "@nicia-ai/typegraph";

const pool = new Pool({ connectionString: env.NEON_DATABASE_URL });
const db = drizzle(pool);
const backend = createPostgresBackend(db);
const [store] = await createStoreWithSchema(graph, backend);
```

When running under Node.js (for local testing), install `ws` and configure it once
before connecting:

```typescript
import { neonConfig } from "@neondatabase/serverless";
import ws from "ws";

neonConfig.webSocketConstructor = ws;
```

Edge runtimes expose `WebSocket` globally and need no extra setup.

### Neon HTTP

For stateless edge workloads where you don't need transactional writes. The HTTP
driver issues one request per query — lowest cold-start cost, no session lifecycle
to manage. TypeGraph auto-detects this driver and sets
`capabilities.execution.interactiveTransactions` to `false` and
`capabilities.execution.unitOfWork` to `"batch"`. On a raw Store,
`store.transaction(...)` refuses rather than silently falling through to
sequential execution.

A schema-managed or verified Store's first write does not universally fail
closed here — it depends on whether the write fuses. A singleton node
create, update, `upsertById`, or delete fuses on a kind with no declared
unique constraint (a create takes a generated or a caller-supplied id) —
except a node delete, which fuses even when the kind DOES carry a declared
unique constraint, because the atomic delete program releases that claim in
the same statement. A singleton edge create fuses when the kind's
cardinality AND targetCardinality are both `"many"`, and edge update and
delete fuse the same way (`EdgeCollection` has no `upsertById`). So do
`bulkInsert`/`bulkCreate`/`bulkDelete`/`bulkReplaceById`/`bulkUpsertById`,
and a constrained write inside an atomic program's claim envelope. Each of
these asserts the active schema version inside the statements neon-http
submits together, and `transaction(queries)` commits or rejects that
submission as a whole. A write that cannot fuse either fails closed with
`BATCH_WRITE_UNSUPPORTED` naming a proven reason (an interactive callback, a
probe-then-write constraint check, Operational Identity, history, or a
schema commit), or — for a write that simply doesn't fit the fused shape,
such as a singleton create, update, or `upsertById` on a uniquely-constrained
kind, or a supplied-id tombstone resurrection — fails closed with the plain
`SCHEMA_WRITE_FENCE_UNSUPPORTED` limitation and no named reason. See
[The guard every fused write shares](/limitations#the-guard-every-fused-write-shares)
for the shared guard and the full reason table.

Schema commits stay refused regardless: `commitSchemaVersion` and
`setActiveVersion` require holding one transaction across their
compare-and-swap read and activating write to eliminate the orphan-row crash
window they exist to fix, so they refuse with a typed `ConfigurationError` on
non-transactional backends. Run schema migrations from a process with a
transactional driver (`drizzle-orm/neon-serverless`, regular `pg`, etc.); the
edge worker can keep using neon-http for reads and for the fused writes
above. A raw `createStore()` remains available for writes outside that
envelope when the application explicitly accepts they are not fenced against
schema changes.

```bash
npm install @neondatabase/serverless drizzle-orm
```

```typescript
import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createStore } from "@nicia-ai/typegraph";

const sql = neon(env.NEON_DATABASE_URL);
const db = drizzle({ client: sql });
const backend = createPostgresBackend(db);
const store = createStore(graph, backend);
// backend.capabilities.execution.interactiveTransactions === false (auto-detected)
```

Use `neon-http` for reads and for the fused schema-managed writes listed
above. Run schema migrations, and any write outside that envelope, through
`neon-serverless`, regular `pg`, or another transactional driver.

### PGlite (Postgres-in-WASM)

[PGlite](https://pglite.dev/) is a full Postgres compiled to WebAssembly that runs
in-process — in Node, Bun, Deno, or the browser — with no server and no native
addon. It's ideal for local development, embedded apps, and running the real
Postgres dialect (including pgvector) in tests without Docker.

`@electric-sql/pglite` is an optional peer dependency. Vector support additionally
uses a separate `@electric-sql/pglite-pgvector` package. Install the extension
version whose peer matches your PGlite version. For PGlite 0.6.0:

```bash
npm install @electric-sql/pglite@0.6.0 @electric-sql/pglite-pgvector@0.1.0
```

The batteries-included helper constructs the engine, loads pgvector, runs the
schema DDL, and returns a ready backend — the Postgres analog of
`createLocalSqliteBackend`:

```typescript
import { createLocalPgliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite";
import { createStore } from "@nicia-ai/typegraph";

// In-memory by default, with pgvector enabled.
const { backend, db, client } = await createLocalPgliteBackend();
const store = createStore(graph, backend);

// backend.close() disposes the PGlite engine.
```

```typescript
// Persistent on disk:
const { backend } = await createLocalPgliteBackend({ dataDir: "./pgdata" });

// No embeddings? Skip the extension (no pgvector dependency needed):
const { backend } = await createLocalPgliteBackend({ vector: false });

// Pass an explicit pgvector extension object:
import { vector } from "@electric-sql/pglite-pgvector";
const { backend } = await createLocalPgliteBackend({ vector });
```

If you construct PGlite yourself, pass its Drizzle database straight to
`createPostgresBackend` — the execution fast path detects PGlite and routes it
correctly:

```typescript
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { drizzle } from "drizzle-orm/pglite";
import { createPostgresBackend, generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

const client = await PGlite.create({ extensions: { vector } });
await client.exec(generatePostgresMigrationSQL());
const backend = createPostgresBackend(drizzle(client));
```

PGlite is single-connection and serial: there is no pooling, so concurrent
`store.transaction()` calls queue rather than run in parallel. It complements,
rather than replaces, a Docker-based Postgres for CI — PGlite exercises the SQL
dialect and pgvector, but not driver-specific behavior (node-postgres statement
naming, postgres-js, pgbouncer, real concurrency).

### PostgreSQL with Vector Search

For semantic search, enable pgvector. `createPostgresBackend` defaults to `pgvectorStrategy`, so no extra
wiring is required:

```typescript
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPostgresBackend, generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// Migration SQL enables the pgvector extension
await pool.query(generatePostgresMigrationSQL());
// Runs: CREATE EXTENSION IF NOT EXISTS vector;

const db = drizzle(pool);
const backend = createPostgresBackend(db);
```

pgvector stores embeddings in per-field typed `vector(N)` tables (provisioned by `createStoreWithSchema` at boot
— the generated migration SQL creates no embedding table) with HNSW or IVFFlat indexes, and supports the
`cosine`, `l2`, and `inner_product` metrics.

See [Semantic Search](/semantic-search) for query examples.

### Refreshing planner statistics after bulk loads

`importGraph()` refreshes planner statistics automatically after an import
that created or updated rows, and `store.materializeIndexes()` does the
same after creating indexes on both bundled backends (pass
`refreshStatistics: false` to opt out). PostgreSQL builds with
`CREATE INDEX CONCURRENTLY`; a custom concurrent backend that does not
implement the index-build claim members (`claimIndexMaterialization` and
`releaseIndexMaterializationClaim`) skips the automatic refresh, so call
`store.refreshStatistics()` after materializing there.

`bulkCreate` and `bulkInsert` on nodes and edges also refresh
automatically when a single autocommit call writes 1,000 rows or more. That refresh covers
only the tables the call filled. When one store keeps loading the same kind, it refreshes
again once the rows written to that kind have grown by half since the last refresh, so a
load split into many calls refreshes a handful of times rather than after each call.
Tune or disable this with the `autoRefreshStatistics` store option:

```typescript
// Consider a refresh only after an autocommit bulk write of 5,000+ rows
const store = createStore(graph, backend, { autoRefreshStatistics: 5000 });

// Never refresh automatically after a bulk write
const store = createStore(graph, backend, { autoRefreshStatistics: false });
```

Bulk writes inside a `store.transaction(...)` block never auto-refresh —
`refreshStatistics()` runs on the store's own connection, which cannot see
the transaction's uncommitted rows — so refresh manually after the
transaction commits. The same applies to
loops of small `bulkCreate` batches that never individually reach the
threshold, and to backend-level batch inserts — the loop example below
covers that pattern.

PostgreSQL's query planner relies on table statistics to choose
between multi-column indexes on `typegraph_edges` (forward vs reverse vs
cardinality), and when those statistics are stale the planner can pick a
reverse-index scan with a filter — turning a 0.5ms forward traversal into a
5ms one. SQLite's planner is similarly sensitive: without `sqlite_stat1`
data, some FTS5 fulltext queries fall back to a plan that's roughly 30×
slower. Autovacuum / background statistics collection will catch up
eventually, but refreshing explicitly gives correct latencies immediately.

A SQLite database does not start without statistics. TypeGraph declares typical ones for the
node, edge and recorded relations when it creates the database, and for an existing
database when `createStoreWithSchema()` or `store.materializeSystemIndexes()` next runs. They keep
edge lookups such as `edges.findFrom` and `store.algorithms.shortestPath` on the endpoint indexes.
`refreshStatistics()` or your own `ANALYZE` replaces them with measured ones, and TypeGraph never
overwrites those. Cloudflare D1, Durable Objects, a remote libSQL server and a read-only database cannot store
declared statistics and work without them.

```typescript
for (const batch of batches) {
  await store.nodes.Document.bulkCreate(batch);
}
await store.refreshStatistics();
```

The implementation runs `ANALYZE` against the TypeGraph-managed tables in
the configured backend — the call is safe regardless of custom table names
or fulltext / embedding configuration. Cloudflare D1 and Durable Object SQLite
reject the performance-only `PRAGMA analysis_limit` tuning statement through
their authorizer. TypeGraph recognizes only that `SQLITE_AUTH` failure and
continues with scoped `ANALYZE`; workerd permits `ANALYZE`, so planner statistics
are still refreshed but without bounded sampling. Unexpected PRAGMA or ANALYZE
failures stay visible through the existing caller warning or rejection. If you
need to bypass the API for an unusual deployment (for example issuing `ANALYZE`
over a separate admin connection), call `backend.execute()` with raw SQL as the
escape hatch.

#### Stale statistics on a large shared table (PostgreSQL)

PostgreSQL's autovacuum re-analyzes a table only after changes reach
`autovacuum_analyze_threshold` + `autovacuum_analyze_scale_factor` × its row
count (50 rows + 10% by default). On a nodes table shared by many graphs, a load
of tens of thousands of nodes of one kind can stay below that trigger
indefinitely, and until it is crossed the planner estimates the new kind at
about one row.

The write phase of `updateWhere()` and `compareAndSet()` reaches the nodes table
only through the selected rows' keys. It reads the candidates once and never
rescans them, so whatever the statistics say it is bounded by one scan of the
nodes table plus a constant amount of work per candidate, as long as each
candidate's id is unique within its graph across kinds. Generated ids are. An
id that other kinds of the same graph also hold costs more, as described
below. Which side of that bound PostgreSQL takes follows its estimate of the
candidate count, not the actual count:

- When the graph is new to the statistics, the estimate is about one row and
  each candidate is looked up by its id: three rows visited and about 29
  buffers per candidate, from 1,000 to 20,000 candidates. The statement of
  earlier releases visited 167 million rows for 1,000 candidates in this state.
- When the graph and the kind are each in the statistics but never together
  (rows of the graph under other kinds, rows of the kind in other graphs),
  PostgreSQL multiplies their frequencies and estimates thousands of
  candidates. It then hashes the candidates against one sequential scan of the
  whole table, even for a single candidate, at every table size measured. The
  statement of earlier releases read only the kind's index range in this state
  and was cheaper in every case:

| Analyzed rows | Candidates | Earlier: rows visited | Earlier: buffers | Now: rows visited | Now: buffers |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50,000 | 1 | 3 | 12 | 50,003 | 704 |
| 50,000 | 4,000 | 12,000 | 100,874 | 62,101 | 101,558 |
| 50,000 | 20,000 | 60,000 | 504,184 | 114,101 | 504,984 |
| 1,000,000 | 1 | 3 | 14 | 1,000,003 | 13,905 |
| 1,000,000 | 4,000 | 12,000 | 105,418 | 1,012,101 | 119,342 |
| 1,000,000 | 20,000 | 60,000 | 526,778 | 1,064,101 | 540,627 |

The figures are for an `updateWhere()` over the whole kind, and are the same on
a server and on PGlite. Above a few thousand candidates the row writes dominate both
statements' buffers. Below that, a call over a few rows of such a kind reads
the whole table until the table is analyzed: 367 ms instead of 1 ms for one
candidate against 1,000,000 analyzed rows on a server, so a loop of small
`updateWhere()` calls there pays one table scan per call. A selection by id is
estimated at one row whatever the graph and kind, so `compareAndSet()` and an
`updateWhere()` by id stay keyed in this state (two or three rows visited).

The per-candidate work assumes ids that are unique within a graph. Each keyed
lookup reads the `(graph_id, id)` index and checks the kind afterwards,
stopping at the first row of the candidate's kind. An id that K other kinds of
the same graph also hold can cost up to K more index entries in each of the
two lookups, which happens when you supply your own ids and reuse them across
kinds. In a test with 1,000 fresh candidates whose ids 100 other kinds of the
graph also held, inserted before the candidates, the two lookups visited
202,000 index entries (101 per candidate each) and the statement used 333,415
buffers, against about 29,000 for unique ids. It is still linear in the
candidates for a given K. The statement of earlier releases had not finished
after 12 minutes on a server in the same state.

Candidate selection is an ordinary query, and it depends on the estimate too.
Selecting a single id from a fresh kind can read the kind's un-analyzed rows
through an index on `graph_id` and filter the id. In
a test with 50,000 analyzed rows of other graphs, `compareAndSet()` and an
`updateWhere()` by id each filtered out 3,999 rows to select one of 4,000 fresh
rows. A loop of single-row mutations over a fresh kind is therefore quadratic,
like other per-row loops over it.

A point lookup by id can likewise pick any index that starts with
`(graph_id, kind)` and filter every row of the kind. In a benchmark with 300,000 analyzed rows of other graphs, one
primary-key `UPDATE` took 6.5 ms instead of 0.06 ms against 40,000
un-analyzed rows of the kind. Per-row work therefore slows as the kind grows:
500 transactions of 20 creates plus 20 edges each went from 15 ms to 18 ms per
batch, and stayed at about 11 ms when the tables were analyzed every 1,000
rows.

`ANALYZE` samples a bounded number of rows, so its cost does not grow with the
table: about 0.4 s for `typegraph_nodes` and 0.65 s for `typegraph_edges`,
both at 300,000 and at 1,000,000 rows. After a large load, call
`store.refreshStatistics()`. To have autovacuum keep up with a steady stream of
committed writes instead, give the TypeGraph tables a size-independent
trigger:

```sql
ALTER TABLE typegraph_nodes SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 10000);
ALTER TABLE typegraph_edges SET (autovacuum_analyze_scale_factor = 0, autovacuum_analyze_threshold = 10000);
```

Autovacuum sees only committed rows and wakes every `autovacuum_naptime`
(one minute by default), so this does not help the remainder of the
transaction that is doing the load. TypeGraph does not set these parameters
itself. The right threshold depends on the write rate, and the setting
outlives the migration that would apply it.

### pgbouncer / transaction-pool mode

By default, the node-postgres / neon-serverless fast path issues server-side
prepared statements (`client.query({name, text, values})`) so PostgreSQL
caches the parsed plan per session. This is incompatible with pgbouncer in
transaction-pool mode: pgbouncer routes successive statements over different
backend connections, so a `name` registered on one connection isn't visible
on the next. Pass `prepareStatements: false` to fall back to unnamed
positional queries:

```typescript
const backend = createPostgresBackend(db, {
  prepareStatements: false, // pgbouncer transaction-pool compatibility
});
```

The in-process cache that maps SQL text → statement name is LRU-bounded
(default 256 entries, override via `preparedStatementCacheMax`). Eviction
never recycles a name, because a live connection may still retain that name for
its original SQL. Therefore this setting does not bound server-side prepared
statement memory. For a high-cardinality stream of SQL text, use
`prepareStatements: false` instead.

### Adopted schema transactions

`store.withEvolvedTransaction(nativeTx, plan, callback, { waitBudgetMs })`
requires an initialized adapter Store and a live native transaction. On
node-postgres, postgres-js and Neon's serverless driver, obtain it from `backend.transactionWithNative`.
Plan the extension outside that transaction with `store.planEvolution()`.
For change plans, the default exclusive schema-fence wait budget is 5,000 ms; a `SchemaFenceTimeoutError`
requires rollback and retry of the complete application transaction. Omit
`waitBudgetMs` for no-op plans, which use ordinary adoption without the exclusive
fence and refuse that option.

Interactive PostgreSQL adapters validate the active session, retain the existing
schema advisory lock → schema row → recorded-write lock order, and use
transaction-scoped advisory locks. This lock lifetime is suitable for transaction
poolers such as Hyperdrive. The adapter restores temporary timeout settings before
the callback, and before it throws a `SchemaFenceTimeoutError` that its own deadline
check raised rather than the database. A PostgreSQL schema write needs a `READ COMMITTED` session: the caller's
transaction is refused with `SCHEMA_WRITE_REQUIRES_READ_COMMITTED` when it runs at
`REPEATABLE READ` or `SERIALIZABLE`, before the adapter acquires anything.
Noninteractive HTTP drivers cannot adopt schema transactions.

SQLite schema adoption requires an active transaction on the backend's exact
native connection with an observable `inTransaction` state, as provided by
better-sqlite3. Drivers without that evidence refuse schema adoption; ordinary
transaction support alone does not imply support for this operation. A deferred
SQLite transaction acquires the writer slot before validating the schema plan.

Adapters default to a DML-only schema provisioning policy. Plans requiring new
vector slots or identity work refuse before taking a mutating fence, running
DDL, or changing schema rows. A privileged adapter configured with
`schemaProvisioning: "transactional"` can apply those plans: it revalidates
storage on the pinned caller session and provisions identity relations, vector
tables, and durable contribution markers inside that same transaction. The
caller must roll back the entire native transaction if any step fails.

```typescript
const backend = createPostgresBackend(db, {
  schemaProvisioning: "transactional",
});
```

Use a connection with permission to run the required DDL for this adapter;
keep the default policy for a runtime role limited to DML.
Bootstrap base storage before this request path; missing bootstrap tables
refuse rather than being created lazily. Database permissions still determine
whether transactional DDL succeeds. Generic eager index materialization,
including concurrent PostgreSQL indexes, remains an explicit post-commit
operation on the refreshed Store.
Custom adapters must implement `adoptSchemaWriteTransaction` with the same
session-bound fencing, finite-wait, and CAS guarantees to support change plans.
See [Graph Extensions](/graph-extensions) for callback and receipt usage.

### Authoritative command sessions

Store create paths use the backend's `commands` port for writes whose
decision and mutation must share one command boundary. First-party paths pass
an explicit command context: a root port owns any internal transaction it
needs and cannot inherit caller coordination, while a transaction-scoped
backend uses the active caller or Store transaction. A
transaction command may additionally carry a coordination token only after it
has acquired the graph's advisory lock; the token is bound to that graph and
transaction session and cannot authorize work on another connection.
On PostgreSQL, the lock statement also observes the effective transaction
isolation and binds it to the same token. A writer that goes on to make a
decision the fence alone protects — match-key convergence, edge acyclicity, a
composition whole's parts closure — additionally advances the graph's row in
`typegraph_fences`, in that statement when the write names such a constraint
up front and in a second statement behind the held lock otherwise, and the
token records that too. Each such decision reads both facts from the token,
not from the caller-requested option or the server's assumed default: read
committed always passes, and repeatable read or serializable pass only when
the fence row was advanced, because that write is what fails a session whose
snapshot predates another decider's commit. A custom backend that takes the
advisory lock but names no fences relation (`tableNames.fences`) is refused at
those two levels. Every other holder of the fence — a history-capturing or
revision-tracking write, a claim-backed constraint, a read — takes the lock
alone and writes no row. See [Write Fence Row](/limitations#write-fence-row)
for the privileges the row needs and how a long-lived snapshot affects it.

`GraphBackend.commands` is a required member as of the authoritative command
port release. Custom backends must expose `{ session, execute }` and implement
the `node.create`, `edge.create`, and `edge.converge-create` commands, or return
a typed `unsupported` result for dimensions they do not provide. The former
optional managed-create and specialized edge-insert hooks are no longer a
complete backend implementation; migrate those branches into the command
port before upgrading.

For a custom backend, the migration shape is:

```typescript
const commands: GraphCommandPort = {
  session: "transaction", // use "root" for a single-statement backend
  async execute(command, context) {
    // Apply every requested dimension, or explicitly refuse the command.
    switch (command.kind) {
      case "node.create": {
        return { outcome: "unsupported", entity: "node", dimensions: ["claims"] };
      }
      case "edge.create": {
        return {
          outcome: "unsupported",
          entity: "edge",
          dimensions: ["endpointPredicate"],
        };
      }
      case "edge.converge-create": {
        return { outcome: "unsupported", entity: "edge", dimensions: ["convergence"] };
      }
    }
  },
};
const backend: GraphBackend = { ...members, commands };
```

Every command port caller must provide the explicit context. TypeGraph-owned
write paths use the command helper, which verifies that any coordination token
belongs to the active graph and transaction session and carries a supported
effective isolation before executing convergence. The portable PostgreSQL
graph-lock path records that isolation automatically. A custom implementation
of `lockSchemaVersionAndGraphWrite` must advance the graph's fence row exactly
when `params.fenceRow` is `"advance"`, and return the
`GraphWriteFenceAcquisition` its combined statement observed and did: the
normalized isolation, and `fenceRow: "advanced"` only if it wrote the row. When
decorating a first-party backend with `decorateBackend`, a same-session
`commands` override retains the session identity. A wrapper that changes
session or forwards to a different connection is a new command boundary and
cannot reuse a token from the original port.

These are four different execution guarantees; do not use “atomic” as a
catch-all:

- **Interactive transaction** (`store.transaction(...)`) pins one session and
  can make several Store operations commit or roll back together. The
  `runOptionallyInTransaction` callback receives
  `{ mode: "interactive-transaction" }` when this boundary was opened, or
  `{ mode: "sequential" }` on a backend without transaction support.
- **Static internal adapter batch** is an adapter implementation detail (for
  example, a D1 batch or a bind-budgeted multi-row insert). It may make one
  precompiled set of statements atomic, but it is not a public Store
  transaction and does not make an arbitrary sequence of Store calls atomic.
- **Certified atomic SQL program** is the backend-authoring transport seam for
  a closed, ordered sequence of statements. A backend earns this capability by
  passing the framework-agnostic conformance runner: result slots and bound
  parameters must be preserved, a failure in a later statement must leave no
  primary or sidecar writes, and an empty program must be a no-op. Certification
  is separate from semantic mutation eligibility; a transport alone does not
  authorize a mutation family. Bundled recognized PostgreSQL drivers provide
  this boundary either through Neon HTTP's transaction batch or a pinned
  interactive transaction; an unrecognized driver leaves it unavailable.
- **Authoritative one-statement command** is the `commands.execute` port. A
  command returns a created/found/rejected/unsupported result after the
  database statement itself owns the decision and mutation. It is the
  transactionless path for eligible durable edge `matchIdentity` convergence;
  it is not a promise that every command or side effect can be fused.

Operational Identity, single-edge claim/cardinality checks, and undeclared
dynamic `matchOn` convergence remain interactive-transaction contracts. A
custom or non-transactional backend must refuse those dimensions rather than
silently falling through to a sequence of independent statements. Eligible
direct edge batches on bundled roots are a narrower static-program contract:
the insert and cardinality sidecars execute in one native atomic exchange. A
declared durable edge `matchIdentity` is different for endpoint convergence:
its canonical key has a database arbiter, so the eligible root create/found
command can be authoritative in one statement.

Backend implementations may also expose the optional
`findEdgesByMatchIdentity` read capability for bounded merge planning. It must
match the complete `(graphId, kind, name, key)` tuple and return tombstoned
owners as well as active rows; omitting it keeps the portable full-clone path.
Custom Drizzle operation strategies can opt in by supplying the corresponding
owner-query builder. A strategy without that builder does not expose the
capability, so callers can detect and retain the portable path.

### Connection Pooling

For production, always use connection pooling:

```typescript
import { Pool } from "pg";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20, // Maximum pool size
  idleTimeoutMillis: 30000, // Close idle connections after 30s
  connectionTimeoutMillis: 2000, // Timeout for new connections
});

// Handle pool errors
pool.on("error", (err) => {
  console.error("Unexpected pool error", err);
});

// Graceful shutdown
process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});
```

### API Reference

#### `createPostgresBackend(db, options?)`

Creates a PostgreSQL backend adapter. Accepts any Drizzle PostgreSQL database
instance, regardless of the underlying driver. Tested with `drizzle-orm/node-postgres`,
`drizzle-orm/postgres-js`, `drizzle-orm/neon-serverless`,
`drizzle-orm/neon-http`, and `drizzle-orm/pglite`. The neon-http driver is auto-detected and
`capabilities.execution.interactiveTransactions` is set to `false` (HTTP can't hold a session); use
`drizzle-orm/neon-serverless` if you need transactional writes.

```typescript
function createPostgresBackend(
  db: AnyPgDatabase,
  options?: {
    tables?: PostgresTables;
    /**
     * Override the fulltext strategy. Defaults to `tsvectorStrategy`.
     * Pass a custom `FulltextStrategy` to swap the fulltext stack, or
     * `false` to disable fulltext support entirely — the backend then
     * advertises no `capabilities.fulltext` and omits the fulltext
     * CRUD/search methods, mirroring `vector: false`.
     */
    fulltext?: FulltextStrategy | false;
    /**
     * Override the vector search strategy. Defaults to
     * `pgvectorStrategy`. Pass a custom `VectorStrategy` to change the
     * storage / index engine, or `false` to disable vector support.
     */
    vector?: VectorStrategy | false;
    /**
     * Override specific backend capabilities. Useful for HTTP-style
     * drivers or test scenarios. neon-http already has
     * `execution.interactiveTransactions: false` auto-applied — pass
     * this to override that or to disable other capabilities for custom
     * drivers.
     */
    capabilities?: BundledBackendCapabilityOverrides;
    /**
     * Use server-side prepared statements on the node-postgres /
     * neon-serverless fast path. Default `true`. Set to `false` when
     * pooling through pgbouncer in transaction-pool mode (named
     * statements are invisible across pooled connections).
     */
    prepareStatements?: boolean;
    /**
     * LRU cap on the number of distinct SQL strings tracked for
     * prepared-statement naming. Default 256. Worst-case server-side
     * footprint is roughly `cap × pool size` prepared statements.
     * Ignored when `prepareStatements` is `false`.
     */
    preparedStatementCacheMax?: number;
  },
): GraphBackend;
```

Pass `{ fulltext: false }` when the graph has no `searchable()` fields and
you would rather skip the fulltext table (`typegraph_node_fulltext`) and its
GIN index than carry them unused:

```typescript
const backend = createPostgresBackend(db, { fulltext: false });
```

#### `createPostgresTransactionBackend(tx, options?)`

Creates a full backend on a live Drizzle PostgreSQL transaction. For server
PostgreSQL drivers, including node-postgres, postgres-js and the Neon WebSocket
Pool, supply the native handle from a TypeGraph transaction callback. PGlite
also accepts a live external handle because its driver reports when it closes. Use it when
TypeGraph's tables share a transaction with other
application tables, especially when TypeGraph uses prefixed table names. Pass
the same `PostgresBackendOptions` as `createPostgresBackend`:

```typescript
import {
  createPostgresBackend,
  createPostgresTransactionBackend,
  createPostgresTables,
} from "@nicia-ai/typegraph/adapters/drizzle/postgres";

const graphTables = createPostgresTables({ nodes: "app_graph_nodes" });
const root = createPostgresBackend(db, { tables: graphTables });

await root.transactionWithNative(async (_target, tx) => {
  const backend = createPostgresTransactionBackend(tx, {
    tables: graphTables,
  });
  // Use the backend or a Store built from it within this callback.
});
```

The factory requires a transaction handle and serializes TypeGraph statements
on its single pinned connection, including concurrent reads started by the
same Store operation. Backends created for the same transaction handle share
one queue. Await all work before returning from the callback. The outer
transaction opener owns commit and rollback.
Every transaction this backend opens for a Store call (each write, and each
`store.transaction()`) is a savepoint on the application's transaction, and a
savepoint's rollback undoes everything issued on that transaction since it was
taken. So while one call's savepoint is open, another TypeGraph call on the
same transaction handle is refused before it issues any statement, with
[`TransactionCallRefusedError`](/errors#transactioncallrefusederror)
(`details.reason: "savepoint-open"`). That covers every member of the
backend, not only Store calls: DDL (`executeDdl`, `ensureExtension`, the
`ensure*` provisioning members), statistics, template instantiation, schema
adoption and the catalog probes. A read on the handle is a call until its
promise settles, and any call other than a read started while one is still
running is refused with `details.reason: "siblings-in-flight"`. Await each
call before starting the next, rather than running them under `Promise.all`. Statements the application
issues on `tx` itself are not refused; one issued while a TypeGraph call's
savepoint is open runs inside that savepoint and is rolled back if the call
fails (see
[Overlapping calls inside one transaction](/limitations#overlapping-calls-inside-one-transaction)).

TypeGraph leaves the transaction's settings as it found them: a unit that sets
a transaction-local setting for itself (an algorithm's `workingMemory`, a
working-copy manager's `lock_timeout` and allocation `search_path`, a vector
search's index parameters) reads the caller's value in the statement that sets
it and restores it before returning. A unit that fails rolls back to its
savepoint, or leaves the transaction aborted for the application to roll back,
and either rollback discards the setting. Await each call before starting another
that needs a savepoint on the same transaction.

`createPostgresBackend(tx)` also routes a PostgreSQL transaction handle to the
transaction-scoped backend automatically. Use `createPostgresTransactionBackend`
when you want the transaction-scoped intent to be explicit; a regular database
handle passed to `createPostgresBackend(db)` still creates the pooled backend.

#### `createLocalPgliteBackend(options?)`

Creates an in-process PGlite backend with automatic engine construction,
schema DDL, and optional pgvector loading. The returned backend owns the PGlite
engine; call `backend.close()` when the process or test is done.

```typescript
async function createLocalPgliteBackend(options?: {
  /**
   * PGlite data directory. Omit for an in-memory database, pass a filesystem
   * path for persistence, or use a runtime-specific scheme such as `idb://`.
   */
  dataDir?: string;
  tables?: PostgresTables;
  /**
   * Omit to load @electric-sql/pglite-pgvector, pass `false` to disable vector
   * support, or pass a PGlite Extension object to control the extension import.
   */
  vector?: false | Extension;
  /**
   * Override the fulltext strategy. Defaults to `tsvectorStrategy`. Pass
   * `false` to disable fulltext support entirely — the backend then
   * advertises no `capabilities.fulltext` and omits the fulltext CRUD/search
   * methods, and the installation DDL never creates the fulltext table.
   */
  fulltext?: FulltextStrategy | false;
}): Promise<{
  backend: GraphBackend;
  db: PgliteDatabase;
  client: PGlite;
}>;
```

#### `generatePostgresMigrationSQL()`

Returns complete fresh-installation SQL for creating TypeGraph tables and
stamping the current deployment-wide base-schema marker in PostgreSQL. It
includes the pgvector extension. The vector-disabled local PGlite factory uses
the same installation builder internally while omitting only that extension.

```typescript
function generatePostgresMigrationSQL(
  tables?: PostgresTables,
  fulltextStrategy?: FulltextStrategy | false,
): string;
```

#### `generatePostgresDDL(tables?)`

Returns individual DDL statements (CREATE TABLE, CREATE INDEX) as an array. Useful when you
need per-statement control, for example to execute them in separate transactions or log them
individually. This low-level array deliberately omits the deployment-wide
marker row, so joining it does not produce a complete installation. Use
`generatePostgresMigrationSQL()` for a database that will be opened through
`createVerifiedStore()` or the DML-only graph-template APIs.

```typescript
function generatePostgresDDL(
  tables?: PostgresTables,
  fulltextStrategy?: FulltextStrategy | false,
): string[];
```

#### `generatePostgresDropSQL(tables?, fulltextStrategy?)`

Returns one `DROP TABLE IF EXISTS` statement for the base and fulltext tables
that `generatePostgresDDL()` would create. Use it to clean up an isolated,
prefixed PostgreSQL table set after closing every backend connected to it.
Pass the same tables and fulltext strategy used at installation. The statement
does not use `CASCADE`: PostgreSQL refuses the drop if an application-owned
object depends on one of these tables. It does not drop graph-scoped vector
tables materialized later at runtime, so a working copy using those tables
needs additional graph-scoped cleanup.

```typescript
function generatePostgresDropSQL(
  tables?: PostgresTables,
  fulltextStrategy?: FulltextStrategy | false,
): string;
```

### Upgrading deployment-wide base storage

Skip this section when `createStoreWithSchema()` or
`createAdapterStoreWithSchema()` owns schema preparation: the bundled SQLite
and PostgreSQL adapters adopt each numbered base-schema release automatically
on the first privileged open. No separate bootstrap command is needed. The
deployment invariant is ordering: that privileged open must finish before any
DML-only runtime worker starts. Base-schema version 1 includes the durable graph
template relation and edge match-identity storage. It is required even for
graphs without a `matchIdentity` declaration because every edge write names the
two nullable columns.

When database DDL is managed externally, apply the matching migration before a
runtime worker opens the new graph schema. Apply the marker write last: it is
the durable proof that every preceding step succeeded. The examples use the
default TypeGraph table names. Replace every occurrence consistently when the
adapter uses custom table names.

For SQLite, run this migration exactly once. SQLite has no portable `ADD COLUMN
IF NOT EXISTS`, so a migration tool must record whether it has already applied
the two `ALTER TABLE` statements. Fresh and published schemas include the
nullable-pair `CHECK` below. Privileged adoption accepts an externally managed
table that already has both columns without that defensive constraint: SQLite
does not expose structural CHECK metadata or support adding one without a full
table rebuild, while TypeGraph writes always bind both values or neither.

```sql
CREATE TABLE IF NOT EXISTS "typegraph_graph_templates" (
  "template_id" TEXT PRIMARY KEY NOT NULL,
  "schema_hash" TEXT NOT NULL,
  "schema_doc" TEXT NOT NULL,
  "created_at" TEXT NOT NULL
);

ALTER TABLE "typegraph_edges"
  ADD COLUMN "match_identity_name" TEXT;

ALTER TABLE "typegraph_edges"
  ADD COLUMN "match_identity_key" TEXT
  CHECK (("match_identity_name" IS NULL) = ("match_identity_key" IS NULL));

CREATE UNIQUE INDEX IF NOT EXISTS "typegraph_edges_match_identity_uq"
  ON "typegraph_edges" (
    "graph_id", "kind", "match_identity_name", "match_identity_key"
  );

CREATE TABLE IF NOT EXISTS "typegraph_base_schema_versions" (
  "installation" INTEGER PRIMARY KEY NOT NULL,
  "version" INTEGER NOT NULL,
  "updated_at" TEXT NOT NULL,
  CONSTRAINT "typegraph_base_schema_versions_singleton_check"
    CHECK ("installation" = 1)
);

INSERT INTO "typegraph_base_schema_versions"
  ("installation", "version", "updated_at")
VALUES (1, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("installation") DO UPDATE SET
  "version" = excluded."version",
  "updated_at" = excluded."updated_at"
WHERE "typegraph_base_schema_versions"."version" <= excluded."version";
```

For PostgreSQL, the adoption statements are idempotent:

```sql
CREATE TABLE IF NOT EXISTS "typegraph_graph_templates" (
  "template_id" TEXT PRIMARY KEY NOT NULL,
  "schema_hash" TEXT NOT NULL,
  "schema_doc" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL
);

ALTER TABLE "typegraph_edges"
  ADD COLUMN IF NOT EXISTS "match_identity_name" TEXT;

ALTER TABLE "typegraph_edges"
  ADD COLUMN IF NOT EXISTS "match_identity_key" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = to_regclass('"typegraph_edges"')
      AND conname = 'typegraph_edges_match_identity_pair_check'
  ) THEN
    ALTER TABLE "typegraph_edges"
      ADD CONSTRAINT "typegraph_edges_match_identity_pair_check"
      CHECK (
        ("match_identity_name" IS NULL) = ("match_identity_key" IS NULL)
      );
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "typegraph_edges_match_identity_uq"
  ON "typegraph_edges" (
    "graph_id", "kind", "match_identity_name", "match_identity_key"
  );

CREATE TABLE IF NOT EXISTS "typegraph_base_schema_versions" (
  "installation" INTEGER PRIMARY KEY NOT NULL,
  "version" INTEGER NOT NULL,
  "updated_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "typegraph_base_schema_versions_singleton_check"
    CHECK ("installation" = 1)
);

INSERT INTO "typegraph_base_schema_versions"
  ("installation", "version", "updated_at")
VALUES (1, 1, NOW())
ON CONFLICT ("installation") DO UPDATE SET
  "version" = excluded."version",
  "updated_at" = excluded."updated_at"
WHERE "typegraph_base_schema_versions"."version" <= excluded."version";
```

The conditional update makes marker publication monotonic: replaying an older
migration can never claim that storage prepared by a newer TypeGraph release is
older. The fresh-installation generators use `DO NOTHING` instead because they
are not upgrade planners; an existing stale marker remains stale until the
numbered privileged adoption lifecycle runs.

`createVerifiedStore`, `assertSchemaCurrent`, and the DML-only graph-template
APIs read this marker and throw `BaseSchemaMigrationError` when it is missing,
stale, or of a [later major version](#base-schema-versions-and-rolling-deploys)
than the running library's. They never attempt repair. Every
schema commit reads it too, so `store.evolve()`, `store.removeKinds()` and
`withEvolvedTransaction()` on a store a plain `createStore` attached refuse
the same way before writing, rather than committing a schema document onto a
database an earlier release still opens. A plain
`createStore` remains a synchronous zero-I/O attach; if it reaches an edge
write on legacy storage, the write fails with `ConfigurationError` and
`details.code === "EDGE_MATCH_IDENTITY_STORAGE_UNAVAILABLE"` rather than a raw
missing-column error.

Provisioning the columns does not authorize re-keying existing data. Adding,
removing, renaming, or changing the fields of a declared `matchIdentity` remains
a breaking graph-schema change while that edge kind has any physical rows,
including tombstones. Export the affected edges, hard-delete them, publish the
new schema, and import them again so every row receives a key under the new
declaration.

### Base-schema versions and rolling deploys

Base-schema versions after 10 follow semver, as `major.minor`:

| Change | What it does | A worker of the previous release |
| ------ | ------------ | -------------------------------- |
| Minor (10.0 to 10.1) | Adds a table or an index | Keeps opening, reading and writing the database, also on connections it already holds |
| Major (10.1 to 11.0) | Anything else, for example a new column | Refuses to open the database, with `reason: "newer"` |

A new column is a major change even when it is nullable. TypeGraph sends prepared statements that
return whole rows, and PostgreSQL refuses to run one again after the columns of its table changed
(`cached plan must not change result type`), so workers that are already connected would fail.

A patch release of the package never changes the base schema. A minor or major release can, and its
release notes name the new version.

To deploy a release that raises the minor version without stopping workers:

1. Run the migration: a privileged `createStoreWithSchema()` of the new release, or the published
   DDL. Running workers and workers of the old release that start afterwards keep working.
2. Replace the workers. The new release refuses a database that step 1 has not reached, so the
   migration always comes first.

Rolling the workers back is the same in reverse, and leaves the database as it is. For a major
version, stop the old workers, migrate, then start the new ones.

Creating an index on a large table blocks its writers until the index is built. Build it first with
`CREATE INDEX CONCURRENTLY`, as the release's notes describe, to keep the workers writing.

Three limits apply:

- TypeGraph 0.78 and earlier open only the exact version they were built for. The first base-schema
  change after them still needs the order of a major version when 0.78 workers are running.
- An old worker does not maintain what it does not know. Wait until every worker runs the new release
  before you use a feature that depends on the new storage. This matters most for `store.erase()`: an
  older release cannot erase data from a table it has never heard of.
- Cloning a [PostgreSQL working copy](/graph-merge/#postgresql-table-backed-working-copies) needs
  a source at exactly the running release's version, because the clone copies every column.

The marker stores one integer. Versions up to 10 are stored as they are, and later ones as
`major * 1000 + minor`, so 10.1 is `10001` and 11.0 is `11000`. Externally managed DDL writes that
integer, and `BaseSchemaMigrationError.details` reports it.

### Base-schema version 10: the erasure floor

Version 10 adds one nullable TEXT column, `erasure_floor`, to the recorded clock
(`typegraph_recorded_clock`, or its configured name). It holds the instant of the last commit that
removed recorded history of the graph, which [`store.erase(references)`](/schemas-stores#storeerasereferences)
sets. It is NULL for a graph that nothing was erased from, and the adoption does not infer an
earlier removal by other means.

Where the column holds an instant, an anchor before it no longer proves what changed since:

- `store.changesSince(anchor)` answers `{ kind: "unbounded" }`;
- `tx.assertUnchangedSince(anchor, ...)` throws `ReadSetUnverifiableError`;
- `mergeIncremental()` and `planMergeIncremental()` refuse the fork point with
  `BaseVersionMismatchError` and `details.reason === "recorded-fork-point-erased"`, when they start
  and again in the commit's transaction;
- a merge compares a branch in full instead of pruning its diff.

Anchors at the instant or after it are unaffected. `store.recordedErasureFloor()` returns the
instant, or `undefined`.

`createStoreWithSchema()`, `createAdapterStoreWithSchema()` and `backend.adoptBaseSchema()` adopt the
column in place, and the managed libSQL factory adopts on open. Adding a nullable column rewrites no
rows. On PostgreSQL the `ALTER` takes the clock table's exclusive lock under the same one-second
bound as [version 9's](#allocation-retention-watermark), and raises `BaseSchemaAdoptionTimeoutError`
when it cannot get it. Externally managed DDL applies this statement and then advances the marker to
10 with the monotonic `INSERT ... ON CONFLICT` shown above:

```sql
ALTER TABLE "typegraph_recorded_clock" ADD COLUMN "erasure_floor" TEXT;
```

Custom profiles supply the adoption step as `ensureRecordedErasureFloorStorage` (see
[Base-schema adoption DDL](/backend-authoring/#base-schema-adoption-ddl-baseschemaruntime)).

A database that has not adopted version 10 reads as one without an erasure, and a plain
`createStore()` keeps working on it. Verified-schema loading, graph-template entry points, pruning
and working-copy cloning refuse it with `BaseSchemaMigrationError` until it is adopted.

Advancing the marker to 10 is one-way. A release that knows only version 9 or lower refuses such a
database on those same entry points, but its plain `createStore()` does not read the marker. It keeps
reading and writing, leaves the column as it is, and does not honour it: it can report too few
changes since an older anchor, and merge a node back that was erased. Upgrade every process that
shares the database before the first `store.erase()`.

### Base-schema version 9: allocation retention and the identity transition log

Version 9 is one release with two parts: a nullable retention column on the recorded clock, and
the two identity transition-log relations. Privileged adoption applies both before it advances the
marker, so a database stamped 9 has the column and both relations.

#### Allocation retention watermark

Among recorded-time APIs, only `pruneRecordedInstants` requires version 9.
As with every base-schema bump, verified-schema loading, graph-template entry points,
and working-copy cloning require adoption to the current version. `resolveRecordedInstant` continues to
read existing pre-v9 allocation logs in one statement without a marker probe.
Version 9 adds nullable TEXT column `anchor_retention` to the recorded clock
(`typegraph_recorded_clock`, or its configured name). Existing rows retain their
clock coordinates and start with no retention watermark. Privileged adoption adds
the column before publishing version 9; externally managed deployments must apply
that additive migration before pruning. Synchronous local SQLite opening preserves
an existing versioned clock and marker until asynchronous privileged adoption. Marker-less local SQLite and managed libSQL
bootstrap upgrade an existing clock before stamping the current marker, including
when legacy edge-identity columns also need adoption. Before pruning an existing
versioned local SQLite file, run `await backend.adoptBaseSchema()` or
`createStoreWithSchema()` with DDL privileges. The managed libSQL factory is
asynchronous and adopts on open.
Custom schema providers must include the column and supply the version 9 adoption
step: the three `baseSchemaRuntime` members listed under
[Base-schema adoption DDL](/backend-authoring/#base-schema-adoption-ddl-baseschemaruntime).
Pruning requires both `recordedAnchorLookup` and `recordedAnchorPruning` capabilities, plus the backend-owned
`assertBaseSchemaCurrent` lifecycle assertion, which reports the actual installed
version in `BaseSchemaMigrationError`. `recordedAnchorLookup` advertises lookup only;
a backend claiming pruning without the required member raises `ConfigurationError`.
Upgrade every reader before enabling a retention job so lookups honor retired coverage.

PostgreSQL checks the column catalog and skips unnecessary DDL. A required ALTER
queues for its exclusive table lock with a one-second maximum `lock_timeout`,
honoring a stricter caller timeout. Queuing lets adoption proceed ahead of later
writers even when captured transactions overlap. The timeout bounds lock acquisition,
not how long the acquired lock is held. A required ALTER holds its exclusive table
lock until the enclosing transaction commits or rolls back. On a root backend this
is the adoption statement's transaction. Inside a caller-owned transaction, releasing
the savepoint keeps the lock until the outer COMMIT or ROLLBACK: writes and lookups
on every graph sharing that clock table can block throughout that period. Run
privileged adoption separately from long migrations, or commit the caller transaction
promptly. The previous timeout setting is restored on success; a failed savepoint
also restores the caller's session. Persistent contention raises
`BaseSchemaAdoptionTimeoutError` with `details.tableName` and the effective session
lock timeout in `details.waitBudgetMs` (including a stricter caller timeout);
the deployment marker stays at its old version. Retry privileged adoption after
transactions using the table have completed.

`pruneRecordedInstants(before, { limit })` persists the coverage boundary and deletes
one bounded revision range per transaction. Each call asserts schema compatibility;
resumed batches do not rewrite a watermark whose boundary has not advanced.
Its result reports `deletedCount`,
`retainedBoundary`, and `hasMore`; resume until cleanup finishes. See
[allocation metadata retention](/queries/temporal#retain-and-prune-allocation-metadata).

#### The identity transition log

Version 9 adds two deployment-wide relations: `typegraph_identity_transitions`, the append-only log
`store.identity.transitionsOf()` and `store.identity.replay()` read, and
`typegraph_identity_transition_retention`, one row per graph holding the watermark
`pruneIdentityTransitions()` advances and the cut an archival restore carried in, each with the
recorded time of the instant it was made at. Every database gets both, whether or not any graph in
it enables identity, the same way version 2 added `fences`. `createSqlSchema` names them `identityTransitions` and
`identityTransitionRetention`; replace the default names below consistently when the adapter
overrides them. The step only creates relations, so it never rewrites existing rows and finishes in
the time two `CREATE TABLE` statements and three `CREATE INDEX` statements on empty tables take.

The privileged open adopts it in place: `createStoreWithSchema()`, `createAdapterStoreWithSchema()`
or an explicit `backend.adoptBaseSchema()`. Until one of them has run, a DML-only or zero-DDL
runtime (`createVerifiedStore()`, graph-template attach) refuses with `BaseSchemaMigrationError`,
so finish privileged adoption before those workers start. A plain `createStore()` attaches without
reading the marker; on an identity graph opened with `history: true`, its first write that records
an identity transition, and any `transitionsOf()`, `replay()` or `pruneIdentityTransitions()` call,
then fails with `ConfigurationError` and `details.code === "IDENTITY_TRANSITION_RELATIONS_MISSING"`,
naming both relations.

Externally managed DDL applies these statements and the retention column above, then advances the
marker to 9 with the monotonic `INSERT ... ON CONFLICT` shown above. For PostgreSQL:

```sql
CREATE TABLE IF NOT EXISTS "typegraph_identity_transitions" (
  "graph_id" TEXT NOT NULL,
  "transition_id" TEXT NOT NULL,
  "recorded_revision" BIGINT NOT NULL,
  "recorded_at" TIMESTAMPTZ NOT NULL,
  "valid_at" TIMESTAMPTZ NOT NULL,
  "cause" TEXT NOT NULL,
  "class_kind" TEXT NOT NULL,
  "class_id" TEXT NOT NULL,
  "prior_class_kind" TEXT,
  "prior_class_id" TEXT,
  "assertion_ids" JSONB NOT NULL,
  "decision" JSONB,
  "tx_id" TEXT,
  "restored_at" TIMESTAMPTZ,
  PRIMARY KEY ("graph_id", "transition_id")
);
CREATE INDEX IF NOT EXISTS "typegraph_identity_transitions_class_idx"
  ON "typegraph_identity_transitions" ("graph_id", "class_kind", "class_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "typegraph_identity_transitions_revision_idx"
  ON "typegraph_identity_transitions" ("graph_id", "recorded_revision");
CREATE INDEX IF NOT EXISTS "typegraph_identity_transitions_prior_class_idx"
  ON "typegraph_identity_transitions" ("graph_id", "prior_class_kind", "prior_class_id", "recorded_revision");
CREATE TABLE IF NOT EXISTS "typegraph_identity_transition_retention" (
  "graph_id" TEXT NOT NULL,
  "pruned_before_revision" BIGINT NOT NULL,
  "pruned_before_recorded_at" TIMESTAMPTZ,
  "restored_pruned_before_revision" BIGINT,
  "restored_pruned_before_recorded_at" TIMESTAMPTZ,
  PRIMARY KEY ("graph_id")
);
```

SQLite uses the same statements with `INTEGER` for the three revision columns and `TEXT` for the
timestamp and JSON columns (`recorded_at`, `valid_at`, `restored_at`, `pruned_before_recorded_at`,
`restored_pruned_before_recorded_at`, `assertion_ids`, `decision`).

Advancing the marker to 9 is one-way: a library release that knows only version 8 or lower refuses a
database stamped 9 as newer, so roll forward rather than back once any process has adopted it. A
PostgreSQL durable working copy carries its own marker; reopening one provisioned under an earlier
version adopts the current base schema into the allocation in place (see
[PostgreSQL table-backed working copies](/graph-merge/#postgresql-table-backed-working-copies)).

### Base-schema version 8: durable Store outcomes

Upgrade storage before enabling durable ordinary mutation outcomes. Version 8
adds `typegraph_store_operations` (or the configured `storeOperations` name),
with a primary key over graph, origin, namespace scope, and caller key. These
structural objects are installed even when optional system indexes are skipped.
The evidence relation is part of the graph's transactional storage, not a
separately committed sidecar. Keep request targets with persisted retry requests;
`clear()` retires both their origin and the evidence. See [durable ordinary
mutation outcomes](/graph-merge#durable-ordinary-mutation-outcomes).

### Base-schema version 7: retained recorded anchors

Upgrade the base schema before starting the new library against an existing
installation. Version 7 adds `typegraph_recorded_anchors` (or the configured
`recordedAnchors` name), its primary key, and a `(graph_id, origin, recorded_at,
revision)` index. These structural objects are installed even when optional
system-index materialization is skipped. Captured transactions append their
allocation anchor atomically; existing historical allocations are not backfilled.
The resolver refuses unlogged coverage with `RECORDED_LOOKUP_HISTORY_NOT_LOGGED`;
it returns `undefined` before the first allocation only when complete coverage is known. Stop older writers
during cutover, because they cannot append the new log. See [anchor ownership and
checkpoint upgrades](/queries/temporal#anchor-ownership-and-checkpoint-upgrades).

### Base-schema version 6: recorded adjacency indexes

Version 6 adds two seven-column indexes to the recorded edges relation, ordered by graph, endpoint kind/id, edge
kind, recorded revision, edge id, and history id. Privileged open adopts them with plain `CREATE INDEX IF NOT
EXISTS`, which blocks history-recording edge writes while each build runs. This runs inline even with
`systemIndexes: "skip"`; base-schema adoption is independent of lazy system-index materialization.

For a large PostgreSQL history, prebuild both indexes before upgrading. Run each statement outside a transaction,
substituting your adapter's table and index names if customized:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_recorded_edges_adjacency_from_idx"
  ON "typegraph_recorded_edges" ("graph_id", "from_kind", "from_id", "kind" COLLATE "C", "recorded_from", "id" COLLATE "C", "history_id" COLLATE "C");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_recorded_edges_adjacency_to_idx"
  ON "typegraph_recorded_edges" ("graph_id", "to_kind", "to_id", "kind" COLLATE "C", "recorded_from", "id" COLLATE "C", "history_id" COLLATE "C");
```

Verify that both indexes are valid and have exactly these definitions before opening the upgraded store. An
interrupted concurrent build can leave an invalid index; drop that index and rerun its build. `IF NOT EXISTS`
trusts an existing name and does not repair a wrong definition. SQLite adopts the same column order with its
default binary text ordering.

### Base-schema version 5: byte-ordered `graph_id` indexes (PostgreSQL)

Version 5 adds one index to each relation `listGraphIds` seeks (`nodes`, `edges` and
`schema_versions`), ordering `graph_id` by bytes instead of by the database collation so that a page's
cursor, prefix and limit bound the walk. SQLite already keeps text indexes in byte order, so its step
only advances the marker. The index is a single-column `graph_id` index: PostgreSQL deduplicates the
repeated values, so it stays small (about 7 MB beside a 97 MB `nodes` heap of one million rows) and
adds 1 to 2% to writes on the relation it lands on (single creates and 1,000-row bulk writes alike).

The privileged open builds the three indexes with a plain `CREATE INDEX`, which blocks writes to the
table while it runs (about 0.1 second per million `nodes` rows on the measurement hardware). This
happens inline at boot even when `systemIndexes: "skip"` is set: that option only defers system index
materialization, not base-schema adoption. For a large deployment, build the indexes first with
`CONCURRENTLY`; the adoption step is `IF NOT EXISTS` and then finds them in place. Run each statement
outside a transaction, and never run the same concurrent build from two sessions at once. Use the
adapter's table names throughout:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_nodes_graph_id_bytes_idx"
  ON "typegraph_nodes" ("graph_id" COLLATE "C");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_edges_graph_id_bytes_idx"
  ON "typegraph_edges" ("graph_id" COLLATE "C");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "typegraph_schema_versions_graph_id_bytes_idx"
  ON "typegraph_schema_versions" ("graph_id" COLLATE "C");
```

`CREATE INDEX CONCURRENTLY` can leave an invalid index behind if it is interrupted; drop it and rerun.
`listGraphIds` checks only that each index exists and is valid, not its definition, so an index you
create by hand under one of these names with a different definition is trusted and makes the walk slow
rather than wrong. Create them exactly as shown.

Advancing the marker to 5 is a one-way step: a library release that predates version 5 refuses a
database stamped 5, so roll forward rather than back once any process has adopted it.

Externally managed DDL applies the same statements, then advances the marker to 5 with the
monotonic `INSERT ... ON CONFLICT` shown above. Until the indexes exist `listGraphIds` still returns
correct pages, by reading and de-duplicating the anchor relations instead of walking them.

## Drizzle-Free Entrypoints

TypeGraph keeps its public core and backend contracts independent of Drizzle:

- `@nicia-ai/typegraph/core` exports graph definition helpers and their
  schema-derived types for packages that only define or share schemas.
- `@nicia-ai/typegraph/backend` exports the complete backend, dialect,
  SQL-fragment, fulltext, and vector strategy contracts for adapter authors.
  This authoring surface is not covered by semver and may change in any
  release; see [Stability](/backend-authoring#stability).
- `@nicia-ai/typegraph/sqlite/local` and
  `@nicia-ai/typegraph/postgres/pglite` create managed Stores without exposing
  adapter-native handles.

Application code imports the Store factories and everyday types from
`@nicia-ai/typegraph`, and the Store's option and result types from
`@nicia-ai/typegraph/store`. Use the `/adapters/drizzle/...` entrypoints only
when the application deliberately owns a Drizzle connection or needs native
transaction interop.

Custom insert builders must apply the same born-ended validity rule as the
built-in adapters. Import its public owner instead of duplicating the bound
comparison. This is the backend authoring surface, which is not covered by
semver; see [Stability](/backend-authoring#stability).

```typescript
import { resolveStampedValidityLowerBound } from "@nicia-ai/typegraph/backend";

const validFrom = resolveStampedValidityLowerBound(
  params.validFrom,
  params.validTo,
  writeInstant,
);
```

Use the same `writeInstant` for the decision and the row's creation/update
stamp. This keeps custom node and edge inserts, plus node resurrection paths
that reset the validity window, aligned with Store and interchange semantics at
the zero-width boundary. Edge resurrection retains its stored lower bound and
does not use this stamping helper.

## Managed Store Entrypoints

For local applications that do not need direct database access, TypeGraph can
own the connection, provision its schema, and return the complete typed Store:

- `@nicia-ai/typegraph/sqlite/local` — Node-only SQLite through the
  native better-sqlite3 addon
- `@nicia-ai/typegraph/postgres/pglite` — in-process PostgreSQL through
  PGlite's WebAssembly runtime
- `@nicia-ai/typegraph/doltlite` — in-process [DoltLite](#doltlite-experimental),
  experimental and not covered by semver

```typescript
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";

const sqliteStore = await createLocalSqliteStore(graph, { path: "./graph.db" });
const postgresStore = await createLocalPgliteStore(graph, { vector: false });
```

These entrypoints expose no adapter-native database handle. The returned
`Store` keeps the complete graph API, including graph-owned
`store.transaction(...)`, but intentionally omits `withTransaction` and
`withRecordedTransaction`, which require a caller-owned adapter handle. The
Store owns its connection, so call `store.close()` during shutdown. Its
declaration surface is safe for strict TypeScript consumers that do not install
unused database drivers.

PGlite vector support is enabled by default and loads the optional
`@electric-sql/pglite-pgvector` package. Install that package when using vector
fields, or pass `{ vector: false }` as above for a smaller non-vector setup.
All managed entrypoints also accept `fulltext: false`, which skips the
fulltext table at bootstrap and returns a backend with no
`capabilities.fulltext`.

The factories accept `store` and `schemaManagement` groups, so the managed
path supports the same hooks, history/revision tracking, custom SQL schema,
query defaults, and migration policy as `createStoreWithSchema`:

```typescript
import { createSqlSchema } from "@nicia-ai/typegraph/query";

const store = await createLocalSqliteStore(graph, {
  path: "./graph.db",
  pragmas: { busyTimeoutMs: 10_000 },
  store: {
    history: true,
    schema: createSqlSchema({
      nodes: "app_nodes",
      edges: "app_edges",
      fulltext: "app_fulltext",
      uniques: "app_uniques",
    }),
  },
  schemaManagement: { systemIndexes: "skip" },
});
```

When a custom SQL schema is supplied, the managed factory provisions those
same physical table names; no separate Drizzle table configuration is needed.

`drizzle-orm` is an optional peer dependency for these managed
entrypoints: they load it only when their factory is called and, when it is
absent, reject with a typed `ConfigurationError` (`MISSING_PEER_DEPENDENCY`)
naming the package and the install command (`npm install drizzle-orm`) rather
than a bare module-resolution stack. The explicit `/adapters/drizzle/...`
entrypoints below expose Drizzle-native backends, connections, or schema
builders — or, for `/adapters/drizzle/engine`, the factory that assembles a
backend from a caller-supplied engine profile — and load `drizzle-orm` when
the module is evaluated. Importing one without the peer installed therefore
surfaces the raw module-resolution error, which names the same package.

## Drizzle Adapter Entrypoints

TypeGraph exposes Drizzle adapters through public entrypoints:

- `@nicia-ai/typegraph/adapters/drizzle/indexes` — Drizzle schema-builder helpers for TypeGraph index declarations
- `@nicia-ai/typegraph/adapters/drizzle/sqlite` — Generic SQLite adapter (any Drizzle SQLite driver)
- `@nicia-ai/typegraph/adapters/drizzle/sqlite/local` — Local Node.js SQLite backend (requires `drizzle-orm` and `better-sqlite3`)
- `@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql` — Batteries-included libsql wrapper (Node.js, Workers, browser)
- `@nicia-ai/typegraph/adapters/drizzle/postgres` — PostgreSQL adapter (any Drizzle Postgres driver)
- `@nicia-ai/typegraph/adapters/drizzle/postgres/working-copy` — PostgreSQL table-backed working-copy manager
- `@nicia-ai/typegraph/adapters/drizzle/postgres/pglite` — Batteries-included PGlite (Postgres-in-WASM) wrapper
- `@nicia-ai/typegraph/adapters/drizzle/doltlite` — [DoltLite](#doltlite-experimental) backend with its commit and
  working-copy helpers (experimental, not covered by semver)
- `@nicia-ai/typegraph/adapters/drizzle/engine` — `createSqlBackend`, `deriveEngineProfile`, the bundled builders, `SqlEngineProfile`
  (backend authoring surface, not covered by semver; see [Stability](/backend-authoring#stability))

Import from the entrypoint matching your database:

```typescript
import { createSqliteBackend, tables as sqliteTables } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { createLibsqlBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/libsql";
import { createPostgresBackend, tables as postgresTables } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { createLocalPgliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite";
```

### Engine profiles

`createPostgresBackend` and `createSqliteBackend` are each `createSqlBackend`
applied to a profile built by `buildPostgresEngineProfile` /
`buildSqliteEngineProfile`, both exported alongside `createSqlBackend` and
`deriveEngineProfile` from the engine entrypoint:

```typescript
import {
  buildPostgresEngineProfile,
  createSqlBackend,
} from "@nicia-ai/typegraph/adapters/drizzle/engine";

const backend = createSqlBackend(buildPostgresEngineProfile(db, options));
```

Most callers adapting a bundled backend want `deriveEngineProfile`, which
builds a variant of a bundled profile — a different lock spelling, a looser
declared capability, a replaced resource-audit verdict — without hand-copying
every other field. A profile written from scratch is not constructible today:
the assembly constructor is unexported, and `createSqlBackend` refuses a
hand-built assembly. See [Authoring an engine profile](/backend-authoring) for
the derivable-field table, the refusals a custom profile can hit, a worked
example, and [what is not derivable yet](/backend-authoring#what-is-not-derivable-yet).

A profile owns everything that genuinely differs between engines: dialect
tokens, the execution adapter, transaction framing, its `fenceSql` lock
spelling (see [Write fence declaration](#write-fence-declaration-writefence)),
provisioning DDL, strategies, and limits. `createSqlBackend` owns everything that is the
same for every SQL engine: deriving the final capabilities, resolving the
write-fence decision once, assembling the mirrored member groups, auditing
the backend's resource shape, and applying the trust marks. A backend minted
this way earns the marks its own declarations back: the schema-fenced-insert
mark only when the resolved fence plan actually fences writers, the
root-autocommit mark only when the profile declares single-statement
durability, and the atomic-program registrations only when its capabilities
support root atomic batching — whether the profile is for a PostgreSQL-wire
engine with a different locking story or an embedded engine with a different
transaction model.

`createSqlBackend` refuses a profile whose resolved capabilities omit
`writeFence` — every mark and registration it applies assumes a
resolvable write-fence decision, and a profile that does not declare one
cannot back that decision soundly. `buildPostgresEngineProfile` and
`buildSqliteEngineProfile` are the reference profiles to read when modeling a
new one.

A profile's `provisioning.catalog` supplies the backend's optional `catalog`
member: physical-schema introspection — table and index existence, each
column's normalized type family and raw declared type (a `CatalogColumn` is
`{ name, kind, declaredType }`; `declaredType` is required, and every custom
`columnTypes` implementation must populate it), and this engine's
index-build facts — for the handful of store paths that need to read the
engine catalog directly instead of compiling a portable query: index
materialization (`store.materializeIndexes()` refuses only once its
empty-candidate short circuit and the status-table ensure step have already
run; `store.materializeSystemIndexes()`, which has no candidate short
circuit, refuses only once that same status-table ensure step has run), the
recorded-time schema check, and the recorded-time migration's column read. A
profile that leaves `catalog` unset builds a backend with no `catalog`
member at all; those paths then refuse with a `ConfigurationError` naming
`catalog` rather than guessing at engine-specific SQL.

`instantiateStatement` — a member of the profile's `graphTemplateRuntime` bag, and so one of the
fields `deriveEngineProfile` can override — is a required builder cloning a durable schema template
into a fresh graph. Given the template and target graph's ids and schema hashes
(`InstantiateGraphTemplateSqlParams`: `templateId`, `templateSchemaHash`, `graphId`, `schemaHash`,
and the three physical table names it reads), it must return the statement that inserts the target
graph's `schema_versions` row from the template's stored document and copies the template's
contribution-marker rows into the target graph — taking the target graph's write lock, the same key
the schema-commit fence takes, co-atomically with the insert on an engine that fences with locks. An
engine whose dialect can compose a data-modifying CTE beside the schema INSERT (PostgreSQL) folds
the marker copy and the lock into that one statement; an engine that cannot (SQLite) instead
supplies the optional `copyContributionMarkers` dep, which runs the marker copy as a second
statement once the schema row is confirmed. The bundled
`postgresInstantiateGraphTemplateStatement` and `sqliteInstantiateGraphTemplateStatement` builders
(`graph-template-sql.ts`) are what `createPostgresBackend` and `createSqliteBackend` supply to
their own profiles; neither is exported, so a from-scratch profile reaches the same shape only by
copying a bundled profile and adapting its statement, while a derived profile can replace the whole
`graphTemplateRuntime` bag through `deriveEngineProfile`.

`FenceSql` (see [Write fence declaration](#write-fence-declaration-writefence))
declares `advisoryLockExpression` and `isolationFactExpression` as the two
composable, no-`SELECT` forms an `advisory`-mechanism backend author
supplies; TypeGraph derives the standalone-statement counterparts
(`acquireKeyed`, `acquireKeyedWithIsolation`, `isolationFact`) from them. A
statement that
must compose a lock or an isolation read INSIDE a larger query it builds
itself — a CTE, a data-modifying statement — embeds the bare expression
directly, rather than running the derived standalone form as its own
preceding statement. The schema write fence's fused schema + graph-write
statement (`postgres-schema-write-fence.ts`) is the one site that needs
this: it puts the expression in its own CTE's `SELECT ... AS "lock_token"`,
resolving the fence target's OWN `FenceSql` — the bundled `postgresFenceSql`
for a bundled backend, a derived profile's own override otherwise — so a
custom spelling backs this fused statement exactly as it backs every
ordinary lock site.

The graph-template instantiation statement's `locked AS (SELECT ...)` CTE is
a DIFFERENT case, not a `FenceSql` consumer at all: it composes the baked
single-argument `advisoryLockSingleExpression` directly.

The ONE lock form with no override point is `advisoryLockSingleExpression`,
the ONE-argument form on a bare key: PostgreSQL stores it in a lock space
distinct from every namespaced two-argument lock, and the schema-commit fence
and graph-template instantiation both take it on the same key so the two
mutually exclude. It is not a `FenceSql` member — both bundled builders bake it
in directly, and a custom profile has no way to replace it.

## Cloudflare D1

TypeGraph supports Cloudflare D1 for edge deployments, with some limitations.

Cloudflare D1 has no interactive transaction primitive, so it cannot commit
TypeGraph schema versions: `commitSchemaVersion` / `setActiveVersion` need to
hold one transaction across their compare-and-swap read and activating
write, and D1 has no session to hold it on. Apply the base DDL with Wrangler
/ drizzle-kit. `capabilities.execution.unitOfWork` reports `"batch"`. A
singleton node create, update, `upsertById`, or delete fuses on a kind with
no declared unique constraint (a create takes a generated or a
caller-supplied id) — except a node delete, which fuses even when the kind
DOES carry a declared unique constraint, because the atomic delete program
releases that claim in the same statement. A singleton edge create fuses
when the kind's cardinality AND targetCardinality are both `"many"`, and edge
update and delete fuse the same way (`EdgeCollection` has no `upsertById`). So do
`bulkInsert`/`bulkCreate`/`bulkDelete`/`bulkReplaceById`/`bulkUpsertById`,
and a constrained write inside an atomic program's claim envelope. Each of
these asserts the active schema version inside the statements
`D1Database.batch()` runs together, so these succeed on a schema-managed
Store. A write that cannot fuse either fails closed with
`BATCH_WRITE_UNSUPPORTED` naming a proven reason (a probe-then-write
constraint check, an interactive callback, Operational Identity, history, or
a schema commit), or — for a write that simply doesn't fit the fused shape,
such as a singleton create, update, or `upsertById` on a uniquely-constrained
kind, or a supplied-id tombstone resurrection — fails closed with the plain
`SCHEMA_WRITE_FENCE_UNSUPPORTED` limitation and no named reason; see
[The guard every fused write shares](/limitations#the-guard-every-fused-write-shares)
for the full reason table. Use a raw `createStore()` only when the
application accepts unfenced writes for the remaining paths:

```typescript
import { drizzle } from "drizzle-orm/d1";
import { createStore } from "@nicia-ai/typegraph";
import { createSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

export default {
  async fetch(request: Request, env: Env) {
    const db = drizzle(env.DB);
    const backend = createSqliteBackend(db);
    const store = createStore(graph, backend);

    // Use store...
  },
};
```

This raw Store does not validate or fence a committed TypeGraph schema version.
For schema commits and multi-statement schema-managed writes on Cloudflare, use
**Durable Objects** (below), whose SQLite storage exposes an interactive
transaction runner.

**Important:** D1 has no interactive transaction primitive
(`D1Database.batch(...)` is transactional, but batch-only — not an
interactive runner), so `store.transaction()` refuses on D1 before invoking
its callback. See
[Limitations](/limitations) for details. For a transactional Cloudflare
SQLite store, use **Durable Objects** (below) instead.

For the same reason, a write guarded by a **declared constraint** — source or
target edge cardinality other than `many`, a `disjointWith` axiom, a
shared-scope unique, or dynamic `getOrCreateByEndpoints` convergence — is
refused on D1 with
`CONSTRAINT_WRITE_FENCE_UNSUPPORTED` rather than committed unfenced. See
[Declared constraints require an interactive transaction](#declared-constraints-require-an-interactive-transaction).

## Cloudflare Durable Objects (SQLite)

A store backed by `drizzle(ctx.storage)` inside a Durable Object is
**auto-detected** as `transactionMode: "do-sqlite"` and reports
`capabilities.execution.interactiveTransactions: true` — no `executionProfile` hint needed.
Unlike D1, Durable Objects expose an interactive storage transaction runner,
so adapter stores can provide fully atomic `store.transaction()` and
`store.withTransaction()` operations.
The runtime authorizer forbids temporary tables, so the same profile reports
`capabilities.graphAnalytics.supported: false`. Traversal algorithms such as
`shortestPath`, `reachable`, and `weightedShortestPath` automatically use their
inline fallback; temporary-table-only analytics such as
`weaklyConnectedComponents` throw `UnsupportedBackendCapabilityError`.
`stronglyConnectedComponents` and `findCycles` read a bounded selection in one
SQL statement and work without temporary tables.
The authorizer also rejects SQLite's `analysis_limit` tuning PRAGMA. Statistics
refresh catches that specific authorization error and still runs scoped
`ANALYZE`; this affects refresh cost only, not query results.
The same profile advertises Cloudflare's 100-bound-parameter query limit.
TypeGraph uses that hard ceiling for its managed write batches and
recorded-history flushes; capability overrides may lower it but cannot raise
it. Literal `.in()` and `.notIn()` query lists are packed into one JSON-bound
parameter, so the list itself does not exhaust the Durable Object budget.

```typescript
import { drizzle } from "drizzle-orm/durable-sqlite";
import { createAdapterStoreWithSchema } from "@nicia-ai/typegraph";
import { createSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

export class MyObject {
  constructor(private ctx: DurableObjectState) {}

  async handle() {
    const db = drizzle(this.ctx.storage);
    const backend = createSqliteBackend(db);
    // Boots schema/DDL outside any storage transaction (no DDL in the
    // business transaction); the schema-version commit uses the
    // do-sqlite runner.
    const [store] = await createAdapterStoreWithSchema(graph, backend);

    // Atomic across TypeGraph + the product's own relational tables:
    await store.transaction(async (tx) => {
      await tx.nodes.Document.update(documentId, props);
      if (tx.sqlAvailability !== "available") {
        throw new Error(`Native transaction unavailable: ${tx.sqlAvailability}`);
      }
      const sqlTx = tx.sql;
      await sqlTx.insert(documentVersions).values(versionRow);
    });
  }
}
```

TypeGraph delegates to the async storage runner
`ctx.storage.transaction(async …)` (Drizzle's own `db.transaction()` on
Durable Objects is `ctx.storage.transactionSync` and cannot span an
`await`, so it is not used). See the
[Cross-Store Transactions recipe](/recipes#cross-store-transactions-drizzle--typegraph)
for the caller-owned (`withTransaction`) and graph-owned (`tx.sql`) shapes.

## Backend Capabilities

Check what features a backend supports:

```typescript
const backend = createSqliteBackend(db);
const store = createStore(graph, backend);

if (store.capabilities.execution.interactiveTransactions) {
  await store.transaction(async (tx) => {
    /* ... */
  });
} else {
  // Handle non-transactional execution
}

if (store.capabilities.vector?.supported) {
  // Vector similarity queries available
}
```

`store.capabilities` is the portable runtime source of truth; adapter authors
can inspect the same object as `backend.capabilities`. The shape is:

| Field                                                                      | Meaning                                                                                             |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `execution`                                                                | Execution boundaries: `interactiveTransactions`, exact-resource `atomicBatch` support, derived `unitOfWork`, and the `commitOutcome` evidence a commit is decided on |
| `windowFunctions`                                                          | SQL window functions such as `ROW_NUMBER()` are available                                           |
| `orderedAggregates?` | Ordered scalar and record collection aggregation; absent means unsupported |
| `constraintClaims?`                                                        | The backend carries the claim relations that fence declared constraints without a lock (see below)  |
| `durableEdgeMatchIdentity?`                                                | Edge writes persist and atomically arbitrate a schema-declared endpoint/property identity            |
| `graphAnalytics?.{supported,mathFunctions}`                                | Static support for whole-graph temporary-table iteration, plus availability of deferred transcendental-math algorithms |
| `vector?.metrics` / `vector?.indexTypes` / `vector?.maxDimensions`         | Vector strategy capabilities (present once a vector strategy is configured)                         |
| `fulltext?.{supported,languages,phraseQueries,prefixQueries,highlighting}` | Fulltext strategy capabilities                                                                      |
| `recursiveTraversal?.{supported,reason}`                                   | Whether the engine can compute a bounded transitive closure of a relation in one round trip — a recursive CTE, or a graph-native expansion operator. **Absent means supported** |
| `dateIndexExpressions?`                                                    | Whether a declared index may read a date-typed property in a key, covering column or partial-index predicate. Every bundled backend declares `true`. `false` makes index materialization refuse such a declaration, and makes queries read an indexed date through the ordinary cast. **Absent means supported** |
| `recordedCommit?` | How much of a history commit one statement may carry: `"per-step"`, `"atomic-clock"` (SQLite) or `"single-statement"` (PostgreSQL). Absent means `"per-step"` (see below) |
| `writesInWith?` | Whether the engine runs an `INSERT`, `UPDATE` or `DELETE` inside a `WITH` clause. Absent means what the dialect has: yes on PostgreSQL, no on SQLite (see below) |
| `rowsFromJson?` | Whether a batch write may read its rows from one JSON parameter through `json_populate_recordset`. Absent means what the dialect has: yes on PostgreSQL, no on SQLite (see below) |
| `writeFence?.{mechanism,drain}`                                            | How this engine excludes concurrent writers, and how far a caller can drain a table lock — see [Write fence declaration](#write-fence-declaration-writefence) |

`recordedCommit` is a promise about your engine, and TypeGraph does not probe for it. `"atomic-clock"` needs an `UPDATE`
that re-reads a row it waited for and supports `RETURNING`. `"single-statement"` also needs
`INSERT` and `UPDATE` inside `WITH`, all reading the snapshot the statement started with. A backend built from
`createPostgresBackend()`, `buildPostgresEngineProfile()` or `POSTGRES_CAPABILITIES` inherits `"single-statement"`.
If your PostgreSQL-compatible engine lacks those statements, declare `capabilities: { recordedCommit: "per-step" }`;
otherwise history-enabled writes fail when they commit.

A PostgreSQL-compatible engine may also lack writes inside `WITH`, or `json_populate_recordset` over a table's row
type. Declare `writesInWith: false` or `rowsFromJson: false`, and TypeGraph uses several statements, or binds every
value on its own, instead. See [Declining a statement form](/backend-authoring#declining-a-statement-form).

`expr.collect()` requires `orderedAggregates: true`. Bundled PostgreSQL supports it. Supported preparable synchronous
SQLite clients and the dedicated async `createLibsqlBackend()` factory are probed when the backend
is created; the query itself adds no discovery statement. Other unprobed SQLite
connections default to unsupported. If you have
verified that your engine supports aggregate-local ordering, declare
`capabilities: { orderedAggregates: true }` in the bundled backend options. Older or unsupported
engines must retain `false`; collection queries are refused before execution.

SQLite introduced `NULLS FIRST` / `NULLS LAST` ordering in version 3.30 and aggregate-local ordering
in [version 3.44](https://www.sqlite.org/releaselog/3_44_0.html).
Collection compilation avoids depending on JSON object subtype preservation during sorting.
Existing reads continue to work when ordered aggregates are unavailable.

Custom dialect adapters implement `orderedScalarJsonArray` with one required object argument:
`{ value, valueType, orderBy, filter }`. Migrate positional implementations by destructuring that
object, applying `filter` as an aggregate `FILTER (WHERE ...)` before wrapping the aggregate in the
empty-input `COALESCE`, and leaving it off when `filter` is `undefined`. The aggregate must preserve
included NULL operands and return `[]` for empty input. The `filter` key itself is required in the
adapter contract, even though its value may be `undefined`, which requires old positional
implementations to migrate explicitly.

The dialect adapter contract also requires `orderedRecordJsonArray` for
`expr.collect({ field: scalarExpression }, options)`. Custom adapters must add this method when
upgrading. It builds an ordered JSON array of flat records with the named projected scalar fields,
honors the required ordering tuple and optional aggregate-local filter, preserves admitted SQL NULL
fields within each record, and returns `[]` for empty input. The same `orderedAggregates` capability
governs scalar and record collections; a custom adapter must supply both SQL emitters before
declaring that capability.

The dialect adapter contract also requires `like(column, pattern)`, the case-sensitive
counterpart of `ilike`, with backslash as the escape character. A custom adapter must
implement it when upgrading; the bundled SQLite adapter emits `GLOB` because SQLite's own
`LIKE` ignores ASCII case.

The former top-level `capabilities.transactions` override is not interpreted
as an alias. Bundled factories refuse it with `LEGACY_CAPABILITY_OVERRIDE`,
including for JavaScript and already-compiled callers, because transaction
availability and atomic batching are now independent facts. Move the value to
`capabilities.execution.interactiveTransactions`; root `atomicBatch` support
is discovered from the bundled transport and cannot be claimed through factory
overrides. Bundled PostgreSQL transaction factories may expose
`atomicBatch: "session"` on the exact already-open transaction object. That
declaration is paired with fresh transport and semantic registrations and is
never inherited by an ordinary derived backend.

`execution.unitOfWork` is derived, never declared by a factory or override:
`"optimistic-retry"` when `interactiveTransactions` is `true` AND the resolved
write fence is `{ mechanism: "row", conflict: "commit-time" }` (see
[Write fence declaration](#write-fence-declaration-writefence) below);
`"interactive"` when `interactiveTransactions` is `true` otherwise; else
`"batch"` when `atomicBatch` is not `"none"` (an HTTP-only driver such as
`drizzle-orm/neon-http`, which cannot hold an open session but does support a
native atomic program); else `"none"`. Only the root capability derivation
ever resolves the write-fence plan needed for the `"optimistic-retry"` arm —
a derived or session-scoped capabilities object (a `store.transaction`
session, a projected backend) has no way to re-resolve that plan for
itself, but it carries the root's answer forward instead of losing it: it
reads whether its own source object was already `"optimistic-retry"` and
keeps the tier for as long as `interactiveTransactions` stays `true`,
falling back to `"interactive"` only for a capabilities object whose source
never carried the tier to begin with.

Two further internal readers key off the `"batch"` value: the batch-tier
write verdict (`resolveBatchWriteVerdict`) that produces
`BATCH_WRITE_UNSUPPORTED` refusals, and the autocommit single-statement
eligibility gate that decides whether a supplied-id singleton create can
fuse its schema fence into one statement. Even absent `"optimistic-retry"`,
`unitOfWork` exists so any caller can tell the execution shapes apart without
re-deriving the same distinction from `interactiveTransactions` and
`atomicBatch` separately.

Under `"optimistic-retry"`, every TypeGraph-owned transaction that acquires a
fence row replays a real commit-time conflict as a whole unit, up to
`OPTIMISTIC_RETRY_ATTEMPTS` (3) attempts, and only exhausting that budget (or
a non-retryable failure) surfaces `TransactionConflictError` to the caller —
see [Retrying on conflict](/schemas-stores#retrying-on-conflict). That covers
every store-owned write (collection create/update/delete, bulk paths,
`importGraph`, identity maintenance, contribution rebuild, index
materialization) as well as the two backend-owned transactions that acquire
the schema-commit fence row directly, outside the store's own write path:
graph-template instantiation and a schema commit (`commitSchemaVersion` and
its three siblings, via `runSchemaWriteTransaction`). A nested write running
inside an existing transaction (`store.transaction`, an adopted transaction)
never retries on its own: it cannot restart a transaction it does not own, so
its conflict propagates unchanged to the outermost store-owned write, or to
`store.transaction` itself. This tier therefore changes behavior only for a
transaction that opens its own top-level connection.

An `"interactive"` backend whose write fence is a keyed acquisition (the
bundled PostgreSQL backends) replays the same way where the per-graph write
fence can refuse a stale snapshot, which is where a lock-only decision
advances the graph's fence row: a store-owned write that names a constraint, a
`bulkUpsertById` or `bulkGetOrCreateByConstraint` (the collection opens their
transaction), and a merge commit are each replayed whole, up to the same three
attempts. A write that names no constraint decides nothing under the fence and
takes one attempt, as before. SQLite takes no keyed acquisition and replays
nothing.

An `"optimistic-retry"` backend requires `node:async_hooks`' `AsyncLocalStorage`
to detect a retried unit nested inside another one; on a runtime where it is
unavailable, the first retried unit `runRetriedUnit` opens is refused with
`OPTIMISTIC_RETRY_REQUIRES_ASYNC_CONTEXT` rather than degrading to independent,
unsafe per-unit retries, while interactive backends are unaffected and keep
retrying (`store.transaction`'s own `retry` option) with no async-context
support at all.

`execution.commitOutcome?` states what tells the backend whether a transaction
it opened, whose callback returned normally, committed:

- `"commit-reply"` (the bundled PostgreSQL backends, every driver): the
  database's reply to the closing `COMMIT` decides. PostgreSQL answers the
  `COMMIT` of a transaction a failed statement aborted with the command tag
  `ROLLBACK`, whatever caused the abort and whether or not the client saw the
  failure. On node-postgres and neon-serverless the backend reads the tag from
  the result of Drizzle's `commit`, through the transaction's pinned client,
  which it observes for the whole attempt; on PGlite from the `COMMIT`'s
  `CommandComplete` message, observed on the instance's protocol stream between
  the callback's return and that `COMMIT`. A PGlite client wrapped so that
  it hides that stream (a wrapper forwarding only `query` and `transaction`)
  cannot yield the reply; there the backend plants its marker before the
  callback runs and reads it back before `COMMIT`, which an aborted
  transaction refuses (two statements, on such clients only). postgres-js does not expose the
  reply of the `COMMIT` that `sql.begin()` sends; instead it refuses to commit a
  transaction in which a statement failed, rolls back, and rejects with that
  failure, which the backend reports as the rollback it is. postgres-js 4 also
  rejects when that `COMMIT` is answered with `ROLLBACK`, which the backend
  reports the same way; postgres-js 3 resolves. A rolled-back
  transaction rejects with `TransactionRolledBackError`; a statement TypeGraph
  sends before the `COMMIT` and that the aborted transaction refuses (`25P02`)
  is reported the same way. A clean transaction sends exactly what it sent
  before: `BEGIN`, its statements, `COMMIT`. Statement failures are observed
  only for the error's `cause` and its retry classification. As a defence
  against transaction control sent through a raw-SQL port (unsupported; see
  below), when such a port is handed out (`tx.sql` is read, a
  `transactionWithNative` callback receives the native handle, a schema
  preflight or a `schemaWriteTransaction` callback is handed `executeSchemaDdl`)
  the backend first hands the driver a transaction-local setting (`SET LOCAL`,
  which takes no snapshot) whose value it generates for the attempt, reads it
  back before `COMMIT`, and never retries the attempt automatically: a missing
  marker or a failure is `TransactionOutcomeUnknownError`. A rollback to one of
  TypeGraph's own savepoints that undid the marker sets it again. A backend
  built over a transaction handle opens savepoints rather than transactions
  and declares no evidence.
- `"statement-scoped"` (the bundled SQLite backends): a failed statement undoes
  only itself and leaves the transaction usable, and a transaction the engine
  ended refuses the closing `COMMIT`, so the `COMMIT`'s own result is the
  outcome. This evidence cannot tell TypeGraph's transaction from one the
  callback opened in its place through `tx.sql`.

Pass `createPostgresBackend` the Drizzle database itself, not a `Proxy` or other
wrapper that supplies its own `transaction`. On a node-postgres or Neon pool,
`transactionWithNative()` sends the marker in the same message as `BEGIN`; with
such a wrapper it goes separately, one more round trip per transaction, and
nothing reports it. Put instrumentation on the pool or its clients, or in
Drizzle's `logger`.

Transaction control (`COMMIT`, `COMMIT AND CHAIN`, `ROLLBACK`, `BEGIN`) sent
through any member that forwards caller-supplied SQL text, inside a transaction
TypeGraph opened, is unsupported: it can end or replace the transaction in ways
that cannot be fully detected. The members that forward caller SQL text, and
whether handing them out counts as a release (marker set, never retried):

| Member | Where a caller holds it inside a TypeGraph-owned transaction | Release |
| ------ | ------------------------------------------------------------ | ------- |
| `tx.sql` (Store transaction context) | `store.transaction()` callback | Yes, when read |
| Native handle (2nd argument) | `transactionWithNative` callback | Yes, when the callback receives it |
| `executeSchemaDdl` | schema preflight; `schemaWriteTransaction` callback | Yes, on first call |
| `executeRaw(sqlText, params)` | `backend.transaction()` / `transactionWithNative` callback's transaction backend | No |
| `execute(query)`, `executeStatement(query)` | same; the query is a branded compiled fragment, which `sql.raw` can carry | No |
| `executeTemporaryStatement(query)` | same; its input cannot be built through the public API | No |
| `executeDdl(ddl)` | runs outside any transaction by contract | Not applicable |

`commitOutcome` belongs to a backend that commits its own transactions. Leave it out when you forward a root
backend's capabilities to `createPostgresBackend(tx)` or `createPostgresTransactionBackend(tx)`: only you observe
that transaction's commit, so the declaration is refused with a `ConfigurationError` whose `details.code` is
`TRANSACTION_SCOPED_COMMIT_OUTCOME`.

A custom backend that declares no `commitOutcome` behaves exactly as it always
has: TypeGraph commits whatever its callback returned on, apart from
re-checking the session after a failure it caught itself while compensating a
constraint claim. Declare `"statement-scoped"` only when the engine really
keeps a transaction usable after any failed statement.

`graphAnalytics.supported` describes the backend shape, not mutable PostgreSQL
session state. A hot standby or a role without the database `TEMP` privilege can
still reject the working-table transaction that the iterative graph algorithms
open: a standby refuses the read-write transaction itself, and a role without
`TEMP` refuses the `CREATE TEMP TABLE` inside it. Both refusals reach the caller
as `UnsupportedBackendCapabilityError`, with the PostgreSQL error retained as
its `cause`.

### Durable edge match identity capability

`capabilities.durableEdgeMatchIdentity: true` is a correctness promise. A
custom backend making it must provide all of these guarantees:

- Every edge write carrying `InsertEdgeParams.matchIdentity` stores both the
  name and key with the row. They are either both absent or both present.
- A database constraint atomically owns uniqueness over `(graph_id, kind,
  match_identity_name, match_identity_key)`. Soft deletion keeps the key;
  physical hard deletion releases it.
- `commands.execute()` handles a durable `edge.converge-create` as one database
  decision and returns the authoritative `created` or `found` row. Returning
  `unsupported` fails closed with
  `DURABLE_EDGE_MATCH_IDENTITY_COMMAND_UNSUPPORTED`; TypeGraph does not fall
  back to a read-then-write race.
- Storage exists before runtime writes. Implement
  `ensureEdgeMatchIdentityStorage` for privileged schema adoption, or provision
  the columns, pair constraint, and unique arbiter independently before setting
  the capability.

`insertEdgesDurableBatchReturning` is an optional throughput member. When
implemented, every input must carry a durable identity, conflicts are omitted
from the returned rows, and returned rows identify exactly which inputs were
created. Omitting it preserves correctness through per-row authoritative
commands, but loses the set-oriented bulk/import fast path.

`findEdgesByHeterogeneousEndpointSet` is likewise an optional set-read
optimization. An input carrying `opposite` requests an exact directed endpoint
pair, not every edge incident to the first endpoint. One call may contain only
incident inputs or only exact-pair inputs; mixing the two modes is refused. A
backend that omits the member retains the exact per-pair fallback.

### Node-row locks (`lockNodes`)

Every `GraphBackend` implements the required
`lockNodes(graphId, kind, ids, lock)` member. The store's portable edge writes
check endpoint liveness through it, its portable node deletes take their
preflight through it (see
[Edge endpoints and concurrent node deletes](#edge-endpoints-and-concurrent-node-deletes)),
and its portable node updates read the row they are planned from through it
(see [Node updates and concurrent writers](#node-updates-and-concurrent-writers)).
Single-statement commands and closed atomic programs take the same locks inside
their own SQL. The contract:

- Return the rows `getNodes(graphId, kind, ids)` returns, live and tombstoned
  alike.
- Acquire them in code-point order of `id` (PostgreSQL: `ORDER BY id COLLATE "C"`).
- Hold them locked until the surrounding transaction ends: `"edgeEndpoint"`
  takes a lock that admits other endpoint locks and ordinary row updates but
  waits on a delete's lock (PostgreSQL `FOR KEY SHARE`); `"delete"` takes a lock
  that waits on every endpoint lock (PostgreSQL `FOR UPDATE`); `"update"`, a
  node update's planning read, takes a lock that waits on, and is waited on by,
  every other writer of the row, delete included, but not an endpoint lock
  (PostgreSQL `FOR NO KEY UPDATE`).
- On an engine whose writers serialize — the backend declares
  `writeFence: { mechanism: "engine-serialized" }`, or `"caller-serialized"` —
  the plain ordered read is a complete implementation, because no other writer
  can hold any of the locks. The store does not call it for `"update"` there;
  it reads the row with `getNode` / `getNodes` inside its write transaction.
- On an engine with no row locks — the backend declares
  `writeFence: { mechanism: "row" }` — take an exclusive per-node lock before
  the plain ordered read, in the caller's transaction. The bundled operation
  layer takes one keyed fence row per id, in the same code-point order, for
  every purpose.

The bundled backends implement it on every driver. There is no fallback: the
store calls it unconditionally.

A custom command port carries the same obligation: when it reports `created`
for `edge.create` or `edge.converge-create`, the statement that inserts must
check both endpoints live and take the `"edgeEndpoint"` lock on both rows
(`FOR KEY SHARE`, a fence row under a `row` write fence, or equivalent), in
(kind, id) code-point order, until the transaction ends. A port that cannot returns `unsupported` with the
`endpointPredicate` dimension, and the store's portable path takes the lock.

### Node updates and concurrent writers

A node update reads its row, merges the patch over it, plans its uniqueness
claim transition from it and probes the keys it will take, then writes. Every
one of those decisions depends on the row and on the claims beside it, so the
store protects the read through the write, and conditions the write on the
row's `version` and stored `props` as a backstop
(`capabilities.nodeUpdatePrecondition`). What protects the window, per bundled
backend:

| Backend | What holds the planning read to the write | `nodeUpdatePrecondition` |
| ------- | ----------------------------------------- | ------------------------ |
| PostgreSQL (`pg`, `postgres-js`, PGlite, Neon serverless) | The planning read is `lockNodes(…, "update")`, `SELECT … FOR NO KEY UPDATE`, inside the update's transaction and held until it commits: another session's update, move, soft delete or hard delete of the row waits for it. Sets of rows lock in id order. | `"held-read"` |
| SQLite family (better-sqlite3, libSQL) | The update's write transaction is `BEGIN IMMEDIATE`, which takes the database's one writer slot before the planning read runs, also for a call made outside `store.transaction()` (the store opens that transaction for the call). Inside a transaction the caller began `DEFERRED`, SQLite refuses the write (`SQLITE_BUSY`) if another connection committed after the read's snapshot. | `"held-read"` |
| Transactionless (D1, Neon HTTP) | Nothing holds the read. The write's `version` + `props` predicate is the only fence: it refuses a write whose row no longer holds what was read, which closes the merged patch, the only decision such a backend runs: a schema-managed store's portable update is refused there (`SCHEMA_WRITE_FENCE_UNSUPPORTED`), and any update of a kind with a unique constraint is refused before any statement (`CONSTRAINT_WRITE_FENCE_UNSUPPORTED`), because the predicate would not close a decision derived from the claims beside the row. | `"version-and-props"` |

A kind with no unique constraint, no identity, history or revision tracking
updates through the atomic resolved program where the backend has one (the
PostgreSQL drivers, libSQL, D1): its read is not held, and its only decision
is the merged patch, which the program's own predicate compares. The atomic
`bulkReplaceById()` submission reads nothing first; on PostgreSQL its first
statement locks the node rows (`FOR NO KEY UPDATE`) before it releases any
claim, so it and an ordinary update of the same node take the row before
the claims, in one order. The atomic resolved update batch states each
member's preimage on the UPDATE's own target row, so a member whose row
another writer changed while the batch waited for it is excluded by the
row recheck, and the program's terminal assertion then fails the whole
submission rather than committing part of it.

The portable `bulkReplaceById()` path (revision tracking or history, or a
backend without the atomic replacement) locks the rows its partition read
finds, and takes the schema-version and graph write fences before that
read: every write takes them in one order — schema fence, graph write
fence, identity lock, node rows — so it cannot deadlock against an
ordinary update of the same node.

A custom backend at `"version-and-props"` runs no update of a kind with a
unique constraint: the store refuses it before any statement
(`NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ`), because only a held read closes a
claim decision. See [Backend authoring](/backend-authoring).

A resolved program whose guard misses runs again through the portable path when
the backend has transactions: the update takes the row lock, waits for the
writers before it, and merges its patch into the row they left. Any number of
concurrent updates of one row therefore all succeed. A transactionless backend
has no lock to wait for. It repeats the program a few times and then throws a
`DatabaseOperationError`.

### Edge updates and concurrent writers

An edge update merges its patch over the row it read, so it needs that row to
be the one it writes. On PostgreSQL its portable path reads with
`lockEdges(graphId, ids)`, `SELECT … FOR NO KEY UPDATE` in id order, inside the
update's transaction. SQLite holds its writer slot before the read. Where the
read is not held, the UPDATE states the props it read (`expectedProps`), and a
miss makes the store read the row and merge again. That applies to a backend
without `lockEdges`, and to an update that revives an edge or clears its
`validTo`: those may lock the edge's endpoints, and a node delete locks a node
before its edges, so they do not lock the edge row first. The atomic resolved
program states the whole row it read on the UPDATE's own target row, as the
node program does.

### Validity-end clearing capability

Custom backends must advertise `capabilities.clearValidTo: true` only when both
`updateNode` and `updateEdge` apply `clearValidTo: true` by storing SQL `NULL` in
`valid_to`. The built-in SQLite and PostgreSQL adapters do. An explicit clear on
a backend without that promise is refused with `ConfigurationError` code
`CLEAR_VALID_TO_UNSUPPORTED` before coalescing or writes, so the result
does not depend on whether the target row is already open. Omission still means
preserve; custom backends that do not support clearing remain compatible with
all writes that omit the option.

### Recorded-table migration DDL (`recordedTableDdl`)

`GraphBackend.recordedTableDdl` is an optional, synchronous callback used only by the offline
timestamp-only recorded-time preview migration. The migration calls it twice, once with temporary
table names and once with the final names, and expects DDL for `recordedClock`, `recordedNodes`, and
`recordedEdges`. The backend owns this callback because table creation, indexes, and named
constraints are dialect-specific and must not pull Drizzle into portable entrypoints.

A custom backend can omit the callback unless it created data in the old preview schema. If
`migrateLegacyRecordedTime` discovers that schema and the callback is absent, it throws
`UnsupportedBackendCapabilityError` with `details.capability: "recordedTableDdl"`. When the engine
names primary-key constraints, the temporary and final callback results must either both name the
constraint or both omit it; a one-sided result throws `ConfigurationError` code
`RECORDED_DDL_CONSTRAINT_NAME_MISMATCH`.

The callback only describes DDL. It must not execute statements or inspect the catalog, because the
migration invokes it inside its transaction. See
[Migrating Preview Recorded Time](/schema-management#migrating-preview-recorded-time) for the
operator workflow.

### Recursive traversal capability

Both bundled backends declare `capabilities.recursiveTraversal: { supported: true }`. **Absent
means supported** — mirroring `returning`, not `constraintClaims`: every existing custom backend
already runs the six recursive-CTE emission sites unconditionally, so absence meaning unsupported
would refuse traversals that work today.

```typescript
const capabilities: Partial<BackendCapabilities> = {
  recursiveTraversal: { supported: false, reason: "engine has no WITH RECURSIVE / equivalent" },
};
```

A backend that genuinely lacks the primitive declares `{ supported: false, reason }`. A factory
refuses a contradictory declaration — `supported: false` with no `reason`, or `supported: true`
with a dangling `reason` — with `ConfigurationError` details code `CAPABILITY_DECLARATION_CONTRADICTION`.

Five operations refuse when unsupported: variable-length (`traverse`) queries, `store.subgraph()`,
historical identity class reads, identity-expanded historical queries, and the identity
window-ledger read — each throwing `ConfigurationError` code `RECURSIVE_TRAVERSAL_UNSUPPORTED`
with `details.operation` naming the site and `details.reason` echoing the declaration.

`weightedShortestPath` is the one exception: on a backend with temporary statements but no
recursion, it **falls back** to a per-hop predecessor walk instead of refusing, issuing
`pathLength + 1` extraction statements for the path a recursive CTE would have returned in one
round trip. The unweighted `shortestPath` (along with `reachable`, `canReach`, and `neighbors`)
emits no recursive CTE at all — it routes through the iterative working-table or inline path
instead — so it neither refuses nor falls back regardless of this declaration.

<a id="write-fence-declaration-pessimisticlocks"></a>

### Write fence declaration (writeFence)

TypeGraph serializes a family of writes — Operational Identity's mutations, and the
TypeGraph-owned recorded-clock allocation behind `history` / `revisionTracking` — behind a
per-graph fence rather than trusting the engine's default isolation. `capabilities.writeFence`
declares what this backend can provide, as two independent facts, and `resolveWriteFencePlan` is
the one place that declaration turns into a plan every lock site consumes instead of re-deriving:

```typescript
const capabilities: Partial<BackendCapabilities> = {
  writeFence: { mechanism: "advisory", drain: "table-lock" },
};
```

`mechanism` is how the backend excludes concurrent writers. `writeFence` is a discriminated union on
`mechanism`, and `drain` is a field of the `"advisory"` and `"row"` shapes only — `"engine-serialized"`
and `"caller-serialized"` declarations carry no `drain` key at all:

| `mechanism` | Meaning |
| --- | --- |
| `"advisory"` | A keyed `pg_advisory_xact_lock`-style lock a caller takes explicitly. Needs `fenceSql` (below) and a `drain`. |
| `"row"` | A keyed exclusion spelled by TypeGraph itself against the never-dropped fences relation, for an engine with no advisory-lock primitive. Needs a `drain` and a `conflict` (below); a `fenceSql.isolationFactExpression` is optional (absent means recorded capture and match-key convergence fail closed on an unknown isolation fact, exactly as they do for a target that supplies neither). |
| `"engine-serialized"` | The engine serializes writers by construction — SQLite's single writer slot. No lock statement, no `fenceSql`, no `drain`. |
| `"caller-serialized"` | A deployment-level promise, not an engine fact — see below. No lock statement, no `drain`; a `fenceSql` the backend still carries is used only for its isolation-fact read (recorded capture's isolation guard). |

`drain` (on `mechanism: "advisory"` or `"row"` only) is a separate fact: whether a caller that
already excluded other writers can additionally take a relation-wide lock on the table a drain site
protects:

| `drain` | Meaning |
| --- | --- |
| `"table-lock"` | Yes — a `LOCK TABLE`-style statement is available and the drain site takes it. |
| `"quiescent"` | The resource is already exclusive for some other reason (an advisory or row lock layered under a deployment's own `caller-serialized` promise, for instance), so the drain site takes NO statement — one it does not need rather than one it cannot spell. |
| `"none"` | Neither — a drain site refuses, naming the drain. |

A `"table-lock"` drain locks tables that every graph in the database shares. `store.clear()` and
`tx.clear()` are drain sites. On bundled PostgreSQL they lock the content tables, so a clear on one
graph conflicts with in-flight writers on every other graph and blocks them until it commits. See
[Clearing on PostgreSQL blocks writers on every graph](/schemas-stores#clearing-on-postgresql-blocks-writers-on-every-graph).

`conflict` (on `mechanism: "row"` only) is the engine fact for what happens when two writers
acquire the SAME fence row:

| `conflict` | Meaning |
| --- | --- |
| `"wait"` | A lock-based engine — the second acquirer's statement blocks until the first commits, exactly like an advisory lock. |
| `"commit-time"` | An optimistic-concurrency engine — both acquirers proceed and the loser's COMMIT fails. Correctness comes from the retry owner replaying the whole unit, never from waiting, so `conflict: "commit-time"` derives the `"optimistic-retry"` execution tier (see [Backend Capabilities](#backend-capabilities) above) and requires it: declaring it on a non-interactive backend is refused the same way an out-of-place `drain` is. |

TypeGraph cannot check either value. A `row` fence is sound only on an engine that blocks the second
acquirer of a fence row until the first ends, or fails one of two concurrent acquirers at COMMIT
whatever value each wrote. An engine that accepts the fence UPSERT but lets both acquirers commit
satisfies neither and must not declare `row`. Under `"wait"` the engine must also detect a deadlock
between waiting acquirers and abort one of them. TypeGraph retries that abort only when it recognizes
it as a serialization failure: PostgreSQL's `40001` and `40P01` are recognized, and an engine that
reports a deadlock or commit conflict another way declares an `execution.serializationFailure`
classifier (see [Backend authoring](/backend-authoring#declaring-a-serializationfailure-classifier)).

`"engine-serialized"` and `"caller-serialized"` satisfy every drain site unconditionally — a writer
slot and an in-process serialization promise are each already a stronger exclusion than any `drain`
value could add, so attaching one to either mechanism is refused (see **Runtime validation** below)
rather than silently ignored; attaching `conflict` to anything but `"row"` is refused the same way.

`resolveWriteFencePlan` resolves one of five plans:

- `{ kind: "lock", drain, sql }` — take the declared advisory lock (`sql`, the target's own
  spelling), and, when `drain === "table-lock"`, the table lock a drain site needs.
- `{ kind: "row", drain, conflict, sql }` — take the SAME `sql.acquireKeyed` /
  `sql.acquireKeyedWithIsolation` a `"lock"` plan's site calls, spelled instead against the fences
  relation; `conflict` is the one fact a `"row"` site (and the execution tier) reads that a
  `"lock"` site never needs.
- `{ kind: "engine-serialized" }` — no lock needed; the engine serializes writers by construction.
- `{ kind: "caller-serialized" }` — no lock needed; the deployment's own promise excludes concurrent
  writers (see below).
- `{ kind: "unfenced" }` — no declaration at all. Every fence that guards a read-then-write across
  statements refuses rather than running unfenced. Only a predicate carried *inside* the statement
  it guards degrades, since one statement cannot race itself.

Resolution order: (1) the declared `writeFence` value, if present; (2) absent, AND the backend was
built by `createSqliteBackend` / `createPostgresBackend` — derived from `dialect`, which is exactly
what every lock site used to compute inline (this derivation never resolves `"row"`: it is the two
bundled dialects' own `"advisory"`/`"engine-serialized"` split); (3) absent on anything else —
`unfenced`, because an undeclared custom backend is by definition uncertified and inferring lock
support from `dialect` alone is the unsound inference this capability replaces.

The two bundled backends resolve exactly these declarations — copy the one matching your engine:

- PostgreSQL: `writeFence: { mechanism: "advisory", drain: "table-lock" }`
- SQLite: `writeFence: { mechanism: "engine-serialized" }` (no `drain`: the writer slot already
  excludes every drain site's writer, so a drain site under it always takes no statement — the same
  behavior `drain: "quiescent"` describes for `"advisory"`/`"row"`, without a `drain` field to spell it)

A backend that declares `mechanism: "advisory"` also supplies `fenceSql`: `lockTables` (only needed
when `drain: "table-lock"`) plus the two composable, no-`SELECT` forms `advisoryLockExpression` /
`isolationFactExpression` a statement embeds inside a larger query it builds itself (see the
schema-write-fence discussion above) — the complete `FenceSql` bag. `resolveWriteFencePlan`'s `lock`
arm derives the standalone-statement forms every ordinary lock site actually calls — `acquireKeyed`;
`acquireKeyedWithIsolation` (the lock plus the session's isolation-level fact, read in the same
statement it locks in); `acquireKeyedSnapshotFence` (the per-graph write fence of a writer that makes a lock-only decision:
the lock, the isolation fact, and an advance of the key's row in the fences relation, in one
statement); and `isolationFact` — from those two expressions, so a backend author never spells both
forms separately. The fence-row advance is what lets a `REPEATABLE READ` or `SERIALIZABLE` session
make a decision the fence alone protects: a lock cannot refresh a snapshot taken before the wait,
but a session whose snapshot predates another decider's commit cannot update a row that decider
advanced, and fails on it with a serialization failure. Only deciders issue it; every other holder
of the fence issues `acquireKeyedWithIsolation` and writes no row. An `"advisory"` backend that
names no fences relation (`tableNames.fences`) has no `acquireKeyedSnapshotFence` at all, its
deciders take the lock-only statement, and TypeGraph refuses those two
isolation levels on it wherever such a decision is made. `mechanism: "row"` needs no `advisoryLockExpression` at all: TypeGraph
spells its own `acquireKeyed` / `acquireKeyedWithIsolation` against the fences relation (see below),
and a `fenceSql.isolationFactExpression` — when supplied — rides the SAME acquisition statement, so a
`"row"` target's isolation fact is read on the exact connection that took the row. The bundled
PostgreSQL spelling is exported as `postgresFenceSql` from `@nicia-ai/typegraph/adapters/drizzle/postgres`
— pass it straight through as `fenceSql` when wrapping that backend (under either `"advisory"` or
`"row"`), or supply a custom `FenceSql` matching a different engine's lock syntax. A backend that
declares `mechanism: "advisory"` with a `fenceSql` missing a member the resolved `mechanism`/`drain`
combination needs is refused at construction with details code `WRITE_FENCE_SQL_UNAVAILABLE`, naming
the missing member; `"row"` is refused the same way only for `drain: "table-lock"` without
`lockTables` — its acquisition statement needs no author-supplied spelling at all, so a missing
`tableNames.fences` instead refuses the first time a keyed site actually acquires the row, not at
construction; `"engine-serialized"` and `"caller-serialized"` need no `fenceSql` to take a lock at
all.

#### The fences relation

A `"row"`-mechanism backend needs one relation, `typegraph_fences(key TEXT PRIMARY KEY, generation
BIGINT NOT NULL)` (`INTEGER NOT NULL` on SQLite) — part of TypeGraph's base schema on both bundled
dialects, so a fresh install already has it and `generateSqliteMigrationSQL` /
`generatePostgresMigrationSQL` add it to an existing database. It is **never dropped, never cleared
by `clear()`, and never row-deleted** — the same durability contract `schema_versions` and
`recorded_clock` carry. Every acquisition is one portable statement TypeGraph spells itself, never
the profile: `INSERT INTO typegraph_fences (key, generation) VALUES (key, 1) ON CONFLICT (key) DO
UPDATE SET generation = generation + 1 RETURNING generation`, keyed on `${namespace}:${key}` —
the SAME advisory namespaces and per-position keys an `"advisory"`-mechanism backend locks on,
verbatim, so the lock-order contract carries over unchanged to an engine using the fences relation
instead of `pg_advisory_xact_lock`. A custom backend supplies the relation's physical name through
`tableNames.fences` (defaulted to `typegraph_fences` by both bundled factories) exactly as it names
every other TypeGraph-owned table.

#### Runtime validation

TypeScript's discriminated union only holds a caller who goes through the type checker — a plain
JavaScript backend author, or a value round-tripped through JSON or a config file, can still supply
an unrecognized `mechanism` string, an unrecognized `drain` or `conflict` string, a `drain` attached
to `"engine-serialized"` / `"caller-serialized"`, or a `conflict` attached to anything but `"row"`.
`resolveWriteFencePlan` validates every declaration — whether it came from `capabilities.writeFence`
directly or from the first-party dialect fallback — before shaping a plan from it, and refuses with
`ConfigurationError` details code `WRITE_FENCE_DECLARATION_INVALID`, naming the invalid `field`
(`"mechanism"`, `"drain"`, or `"conflict"`) and, for an unrecognized value, the `accepted` list. An
unrecognized `drain` never falls through to behaving like `"quiescent"` — it is refused outright,
the same as an unrecognized `mechanism`. The same validator refuses `conflict: "commit-time"`
outright when the target's own `capabilities.execution.interactiveTransactions` is `false`: that
value is honored only by the `"optimistic-retry"` execution tier, which never derives without an
interactive transaction to replay inside, so accepting the declaration there would silently drop it
rather than apply it.

#### `caller-serialized`: the promise split into two halves

`caller-serialized` is for a deployment that knows its database has no other concurrent writer, but
whose engine is neither an advisory-lock engine nor a single-writer one — a PostgreSQL-wire engine
with no working `pg_advisory_xact_lock` / `LOCK TABLE`, for example. The promise has two halves,
and TypeGraph only enforces the first:

- **In process**, TypeGraph enforces it: every root member the backend classifies as mutating —
  collection writes, `store.transaction` / `transactionWithNative`, schema commits, identity and
  contribution maintenance, index materialization, table/DDL provisioning, `clearGraph`, import,
  and the raw-SQL members (`execute`, `executeRaw`, `executeStatement`,
  `executeTemporaryStatement`) that can carry an arbitrary write — runs through one per-backend
  serialized queue, so two concurrent calls through one pool cannot race each other. A root write
  awaited from inside a `store.transaction` callback is refused rather than left to deadlock behind
  the transaction's own queue slot.
- **Outside the process**, the deployment enforces it: no other client writes to this database
  while this backend is open. TypeGraph cannot see or verify that half; declaring
  `caller-serialized` is asserting it.

Adopting an externally owned transaction (`store.withTransaction(externalTx)`, backed by
`adoptTransaction`) is refused outright on a `caller-serialized` backend, with `ConfigurationError`
details code `CALLER_SERIALIZED_REFUSES_ADOPTION`: an adopted transaction's lifetime belongs to the
caller, not to this backend's write-unit queue, so there is no honest way to hold a queue slot open
for it — queuing it would block every other queued write until the caller's own transaction ends,
and leaving it unqueued would let its writes interleave with the queue's own, silently breaking the
promise `caller-serialized` makes. Open the transaction through this backend's own `transaction()` /
`transactionWithNative()` instead, or do not declare `caller-serialized` on a backend that needs
cross-store adoption.

`createPostgresBackend` accepts `capabilities: { writeFence: { mechanism: "caller-serialized" } }` — a claim about the
deployment — while still refusing `mechanism: "engine-serialized"` outright, because that value is
a claim about the *engine*, which this factory's own engine does not back.

Constructing Operational Identity, or `history: true` / `revisionTracking: true`, against an
`unfenced` backend is refused immediately at `createStore` — never mid-flush — with
`ConfigurationError` details code `IDENTITY_REQUIRES_WRITE_FENCE` (identity) or
`RECORDED_CLOCK_REQUIRES_WRITE_FENCE` (recorded-clock allocation), and the refusal message names
the exact declaration line to add.

A `lock` plan whose `drain` cannot back a site's `requires: "drain"` — `drain: "none"` — is
refused with details code `WRITE_FENCE_UNAVAILABLE`, naming `details.operation` and the drain that
could not be satisfied. `"engine-serialized"` and `"caller-serialized"` satisfy either `requires`
value (`"keyed"` or `"drain"`) without consulting `drain`.

The PostgreSQL schema fence refuses too, and it is worth knowing why it is not on the
degradable side. The per-graph advisory lock plus `SELECT ... FOR UPDATE` a schema commit takes,
and the `FOR SHARE` a managed write takes on that same row, each fence a read-then-write sequence
that spans **statements**: `commitSchemaVersion` reads the active version and then writes the
flip, and a managed write holds its `FOR SHARE` for the remainder of the transaction so the
version it asserted stays true through the writes that follow. Skipping those locks would not
give a slower-but-correct path; it would assert a version and then let the very change the
assertion was checking for land before the write. So a PostgreSQL-dialect backend that resolves
`unfenced` is refused at the schema commit with `WRITE_FENCE_UNAVAILABLE`, naming the operation.

The one part that *does* degrade is the fence folded into a managed insert's own statement. That
predicate is evaluated inside the INSERT that depends on it, and one statement cannot race
itself: with no locking clause the fence subquery still yields no row when the expected version
is no longer active, so the INSERT still writes nothing. This is how SQLite has always run the
path, on the strength of its writer slot.

This matters for a PostgreSQL-wire engine that implements neither `pg_advisory_xact_lock` nor the
`FOR UPDATE` / `FOR SHARE` clauses, and whose engine merges concurrent transactions rather than
serializing them.

`writeFence` has no arm for "no exclusion mechanism at all" — every `mechanism` value claims
something real. An engine with neither locks nor a writer slot nor a caller promise to make has
nothing honest to declare, and `unfenced` is how that shows up downstream — but neither bundled
factory will hand you that backend. `createPostgresBackend` and `createSqliteBackend` both build on
`createSqlBackend`, which refuses at construction, with `ConfigurationError` details code
`ENGINE_PROFILE_REQUIRES_WRITE_FENCE_DECLARATION`, when the resolved capabilities carry no
`writeFence` at all — including `capabilities: { writeFence: undefined }` passed to either factory,
which no longer builds a backend the way it once did:

```typescript
createPostgresBackend(db, {
  capabilities: { writeFence: undefined },
});
// throws ConfigurationError: ENGINE_PROFILE_REQUIRES_WRITE_FENCE_DECLARATION
```

`unfenced` is reachable only outside that gate: a hand-assembled `GraphBackend` that never goes
through `createSqlBackend`, or a custom `SqlEngineProfile` whose `declaredCapabilities.writeFence`
some other override clears before it reaches a call site — never through either bundled factory.
Getting there is a way of admitting the engine truly has nothing to declare; TypeGraph then refuses
a schema-managed store built on it at `createStore`, naming the missing capability, rather than
running a fence the engine cannot enforce.

If the deployment instead knows it is the only writer of this database — a pool clamped to one
connection, or a single-writer topology otherwise enforced outside TypeGraph — declare
`writeFence: { mechanism: "caller-serialized" }` instead (see above): that is
the honest way to spell a deployment convention. Do not reach for `mechanism: "engine-serialized"`
for the same purpose — that declaration means the *engine* serializes writers by construction, and
a deployment convention is not a construction. `createPostgresBackend` refuses that particular
claim outright for this reason.

### Capability bundles

A **capability bundle** groups a set of `GraphBackend` members that one operation family needs
together, with one verdict resolver and one member accessor, so a caller never re-derives "does
this backend support X" from a scattered `undefined` check. Seven pilot bundles ship in this
release:

| Bundle                    | Kind       | Disposition                                                                                                                                                                 |
| ------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claims`                  | gated      | Bidirectional cross-check between the `constraintClaims` declaration and the core members; disagreement in either direction refuses with `CONSTRAINT_CLAIM_SURFACE_MISMATCH` |
| `statementExecution`      | gated      | Core `executeStatement` absent refuses with `IDENTITY_REQUIRES_STATEMENT_EXECUTION`                                                                                          |
| `recordedRevisionOrigins` | gated      | Core `ensureRevisionOriginsTable` absent refuses with the operation's own typed error                                                                                        |
| `batchPointRead`          | graduated  | `getNodes` absent falls back to per-id `getNode`; `getEdges` absent falls back to per-id `getEdge`                                                                           |
| `uniqueSidecarBatch`      | graduated  | `insertUniqueBatch` absent falls back to `issueClaimsIndividually`; `checkUniqueBatch` absent falls back to a per-key loop; `findUniqueHolders` absent falls back to the batch probe and then a node read per kind; `hardDeleteUniquesByConstraints` absent falls back to one `releaseUniquesByOwner` per node; `hardDeleteUniquesByNodeIds` absent refuses with the operation's own typed error |
| `contributionHealth`      | graduated  | `verifyContributions` / `repairContributions` / `rebuildContribution` absent each refuse with the operation's own typed error; `probeContributions` absent falls back to `{ entries: [] }` |
| `endpointSetRead`         | graduated  | `findEdgesByEndpointSet` absent refuses set-oriented `bulkFindFrom` / `bulkFindTo` with `ENDPOINT_SET_READ_UNSUPPORTED`; singleton reads remain available |

The port-mismatch rule that governs every bundle's member accessor is keyed to the disposition,
not blanket: a `refuse`-disposition row whose backend object cannot actually reach the member
throws that bundle's own `portSurfaceCode` (`CONSTRAINT_CLAIM_SURFACE_MISMATCH` for `claims`,
`BUNDLE_PORT_SURFACE_MISMATCH` for the other six); a `fallback`-disposition row whose port cannot
reach the member takes its declared fallback instead of throwing — the verdict said the member
was there, the object it binds against says otherwise, and a fallback row is defined to degrade
rather than assert.

This bundle model ships for **seven of the twenty-one** member-bearing operation families measured
in this workstream; the remaining fourteen are a named follow-up workstream, not a silent gap —
their members keep working exactly as before, unbundled, with an access-count ceiling that
prevents new scattered checks from accumulating ahead of that follow-up.

A backend author does not need to do anything for these seven bundles today: both bundled backends
already carry every core member each bundle's `dialects` scope requires. The atomic transport
conformance runner is the foundation for certifying a **third-party** backend: the author supplies
engine-specific statements, state observers, and exact-root provenance checks, while the runner
asserts the shared transport contract. Bundle verdicts remain a separate check against the declared
capabilities and the object the calls actually execute on. A backend must therefore make every
declared capability (`constraintClaims`, `contributions`, and execution support) truthful about
what the active backend object implements, not just which fields it sets.

Run the conformance fixture in the custom backend's own test suite, then pair
the earned declaration with the exact root transport in its factory:

```typescript
import {
  decorateBackend,
  registerAtomicMutationPrograms,
  registerAtomicSqlProgram,
  runAtomicMutationProgramConformance,
  runAtomicTransportConformance,
} from "@nicia-ai/typegraph/backend";

const backend = createCustomBackend({
  execution: {
    interactiveTransactions: false,
    atomicBatch: "root",
  },
});
registerAtomicSqlProgram(backend, { executeAtomicBatch });
const authorCreatedWrapper = decorateBackend(backend, {});

await runAtomicTransportConformance({
  ...transportCases,
  backend,
  derivedBackends: [authorCreatedWrapper],
  executeAtomicBatch,
});

registerAtomicMutationPrograms(backend, mutationPrograms);
const semanticCases = buildSemanticCases({ backend });

await runAtomicMutationProgramConformance({
  backend,
  derivedBackends: [authorCreatedWrapper],
  equal: deepEqual,
  cases: semanticCases,
});
```

Transport registration is exact-resource evidence only: a derived backend does
not inherit it, and a second registration on the same object is refused rather
than replacing the function production uses. A bundled PostgreSQL transaction
session earns a separate registration bound to its pinned client; it does not
inherit the root's registration.
Create wrappers with the exported `decorateBackend()` seam so the runner can
verify their lineage back to the registered root instead of accepting an
unrelated object as derivation evidence. The conformance fixture's mandatory
provenance checks prove registration, lineage, derived isolation, and—when
applicable—transaction isolation against the real objects supplied by the
backend author. A non-interactive root reports the
transaction-isolation check as skipped rather than claiming evidence it could
not obtain. Transport registration certifies mechanics, not graph semantics, and
therefore does not by itself opt a custom backend into any Store mutation
program.

The separate `registerAtomicMutationPrograms()` call is the semantic boundary:
each member declares one complete TypeGraph mutation family implemented by that
exact backend resource. Omitted families retain the portable path, and an empty profile or
a profile registered before its atomic transport is refused with
`ConfigurationError`.

The semantic executors must preserve the same schema fence, validation,
side-effect, refusal classification, rollback, postimage correlation, result
ordering, and bind-ceiling contracts as the bundled implementation. Registering
one family is not evidence for another. Derived and projected backends inherit
neither registration. An exact transaction session must be registered
independently before Store code can dispatch through it.

`runAtomicMutationProgramConformance()` is the executable semantic boundary.
For every reachable positive-limit variant in `mutationPrograms`, the fixture supplies
three real Store-level cases:

1. an ordered success whose return value and independently read committed state
   both match their oracles;
2. a stale-schema-fence refusal that leaves the database unchanged; and
3. a family-specific typed refusal that either rolls back every sibling write
   after native dispatch or explicitly refuses before dispatch without writing.

The runner resolves the profile from `backend`; it does not accept a detached
profile description, caller-supplied provenance verdict, or fixture-owned
dispatch counter. Before any fixture preparation can write, it validates the
complete case inventory and probes the author's actual derived backend objects.
It observes dispatch inside the exact registered executors and therefore refuses
a success that silently used the portable fallback,
a case bound to a different family claim, a missing or duplicate family case,
and a case that claims an unregistered family. A zero entry limit is an honest
opt-out and does not require an unreachable case. `mutateEdges` has separate
`resolvedSet` and `durableConvergence` variants because proving one does not
prove the other.

Every semantic case identifies the exact `backend` its callbacks use. The
runner checks that binding and the registered profile identity before any
preparation, again between preparation and execution, and after execution, so
a pre-dispatch refusal or a mid-run registry replacement cannot borrow another
root's certificate. The fixture callbacks should invoke public Store methods and inspect committed
rows through an independent database read. Supply at least one real wrapper or
derived backend created with `decorateBackend()`; the runner does not manufacture
a projection and mistake that tautology for author evidence. Do not instrument
or replace the registered executors—the runner owns dispatch evidence. Run
conformance with exclusive use of that exact root: unrelated same-variant writes
during the observation window cannot be distinguished from fixture traffic.
Mark each semantic refusal's `dispatch` as `"required"` or `"pre-dispatch"`
according to the Store contract, and do not use executor return rows as the
state oracle. Stale-fence cases always require native dispatch regardless of a
fixture value supplied by untyped JavaScript. Match
Store-level typed errors rather than raw driver sentinels. The runner is
framework-agnostic, so the same fixture runs in the custom backend's own test
suite. Pair it with the shared cross-backend Store integration suite; transport
conformance alone cannot prove graph semantics.

The profile is family-scoped:

| Member                        | Store operations authorized                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `createNodes` / `createEdges` | Eligible direct `bulkInsert()` and `bulkCreate()` programs                                |
| `replaceNodes`                | Eligible complete-document `nodes.bulkReplaceById()` programs                            |
| `deleteNodes` / `deleteEdges` | Eligible direct `bulkDelete()` programs                                                   |
| `updateNodes` / `updateEdges` | Eligible resolved update-only sets                                                        |
| `mutateNodes` / `mutateEdges` | Eligible mixed create/update sets; the edge family also owns durable endpoint convergence |

Executor limits such as `maxEntries`, `replaceNodes.maxEntries.plain`,
`replaceNodes.maxEntries.claimed`,
`createNodes.claimSupport.maxInputCostPerEntry`, and the two edge mutation
ceilings are part of the registration contract and must be nonnegative
integers; zero honestly declares that the backend's bind budget cannot admit
one member of that shape. TypeGraph validates those declarations before
publishing the exact-root profile. `claimSupport.families` explicitly
advertises `uniqueness` and/or `disjointness`; an empty list with a zero bound
honestly opts out of all claim work. The Store calls the exported
`atomicNodeClaimInputCost()` owner for each member and refuses the native path
when its complete normalized claim set exceeds the executor's declared bound.
Custom executors must use that same helper instead of reproducing its
dialect-reviewed bind formula. `deleteNodes.releasedClaimFamilies` similarly
declares which owner-side claim cleanup the delete program proves.
Bundled replacement executors also expose an `accepts(entries)` pre-dispatch
proof. It packs prepared members with the same bind-weighted planner used by
execution, so claimed batches are admitted by their actual work instead of an
unrelated fixed 32-entry ceiling; `false` is an explicit no-SQL fallback
verdict. Custom executors may provide the same exact admission seam when one
claimed-member ceiling would be needlessly pessimistic.
`replaceNodes.releasedClaimFamilies` declares which previous owner claims the
replacement releases before acquiring its complete postimage claims; the Store
does not infer that proof from `claimSupport`. Node
create/update/mutation executors advertise derived-storage support separately
through `projectionSupport.families`; omission or an empty list honestly opts
out, and the Store never infers projection safety from transport registration
alone. The supported families are `fulltext` and `embedding`.

On a transactionless root, dedicated
update-only and mixed mutation executors are independently reachable Store
families even when their entry ceilings are equal, so each requires its own
conformance evidence. On an interactive root, the collection-level
read/partition/write unit moves into a transaction and exact-root registration
does not follow; the root conformance inventory therefore excludes the mixed
variants while continuing to require direct create, delete, update, and durable
convergence evidence. Bundled PostgreSQL binds the same reviewed lowering to the
exact transaction session and exercises the mixed node and edge variants against
a real engine, including typed refusal rollback. The same session profile
registers `replaceNodes`, so a caller-owned PostgreSQL transaction keeps blind
replacement inside its savepoint-backed atomic program.
An exact `atomicBatch: "session"` conformance fixture includes those mixed
variants even though `interactiveTransactions` is true; nested-transaction
isolation is reported as inapplicable because the fixture resource is already
the open transaction. The transport runner accepts the same exact-session
resource and certifies its ordered slots, parameter preservation, rollback,
and empty-program behavior. Generic derived session objects still lose both
the declaration and the identity-bound registrations.
Backend authors implementing edge
refusal paths use the exported
`AtomicEdgeBatchEndpointRefusalError`,
`AtomicEdgeBatchCardinalityRefusalError`,
`AtomicEdgeConvergenceTombstoneRefusalError`, and
`AtomicEdgeDeleteIdentityRefusalError` signals; restricted node deletion uses
`AtomicNodeDeleteRestrictedRefusalError`. This preserves the Store's existing
typed diagnostic classification rather than exposing driver-specific sentinel
errors.

Execution support is intentionally not collapsed into one ordered “tier.” An
interactive transaction and an exact-root atomic batch are independent facts:
a backend may provide either, both, or neither. Each Store operation selects
the boundary its own semantics require instead of treating one mechanism as a
universal substitute for the other.

Endpoint-set reads have a small, independent conformance fixture for custom
backends. Import `runEndpointSetReadConformance` from the `backend` entrypoint
and provide the exact backend, one or more successful `FindEdgesByEndpointSetParams`
cases, and at least one refusal case. The runner checks that the backend exposes
`findEdgesByEndpointSet`, preserves the expected edge rows, and refuses invalid
requests using the adapter's typed error. It does not create a schema or assume
a driver, so the same fixture can run against any engine. A backend that omits
the member remains valid for singleton reads; Store bulk endpoint reads refuse
with `ENDPOINT_SET_READ_UNSUPPORTED`.

### Declared constraints require an interactive transaction

A **constrained write** — one whose correctness rests on a check-then-write that
no database key repeats at write time — runs its probe and its write under one
per-graph mutual exclusion. That fence is a transaction-scoped construct on both
dialects: SQLite's `BEGIN IMMEDIATE` writer slot, PostgreSQL's
`pg_advisory_xact_lock` (which outside a transaction is taken and dropped inside
its own implicit single-statement one, excluding nothing). A backend reporting
`capabilities.execution.interactiveTransactions: false` can supply neither, so such a write is
**refused** rather than run unfenced — a constraint enforced only when nothing
races is the defect the fence exists to close.

The refusal is a `ConfigurationError` with `details.code`
`CONSTRAINT_WRITE_FENCE_UNSUPPORTED`, and `details.constraint` naming which
class needed the fence, because the way forward differs per class:

| `details.constraint` | The write that needs the fence | Way forward without a transactional backend |
| --- | --- | --- |
| `edgeAcyclicity` | Creating, bulk-creating, or resurrecting an edge whose kind declares `acyclic: true` | Drop `acyclic: true` from the edge and detect cycles in application code |
| `edgeCardinality` | Creating or resurrecting an edge whose `cardinality` is `one`, `unique`, or `oneActive`, or whose `targetCardinality` is `one` or `oneActive` | Declare `cardinality: "many"` and `targetCardinality: "many"` (or omit both) and enforce the limit in application code |
| `edgeComposition` | Creating or resurrecting an edge that realizes a declared `partOf`/`hasPart` pair | Drop the `partOf`/`hasPart` declaration realized by this edge kind and enforce the single-whole rule in application code |
| `edgeMatchKeyConvergence` | `getOrCreateByEndpoints` using an undeclared dynamic `matchOn` key | Declare the edge registration's durable `matchIdentity`, or use `create` with a caller-chosen id |
| `nodeDisjointness` | Creating a node under a kind that participates in a `disjointWith` axiom | Drop the axiom and keep ids distinct across those kinds yourself |
| `nodeUniquenessClaim` | **Updating or resurrecting** a node whose kind declares any unique constraint, of any scope — a transition reserves the new key *before* the row write it gates, and only a transaction can undo the pair together | Drop the constraint, or run updates on a transactional backend. Plain **creates** under a `scope: "kind"` unique are unaffected: their claim follows the row |
| `nodeUniquenessScope` | Creating **or updating** a node under a `scope: "kindWithSubClasses"` unique that actually expands past the node's own kind | Scope the constraint to `"kind"`, which the uniques primary key enforces on its own |

`importGraph` / `importGraphStream` is refused on the same backends whenever any
node kind of the graph owes a claim ahead of its row — that is, declares **any**
unique constraint or has a disjoint partner — or any edge kind's `cardinality`
or `targetCardinality` is non-`many`.
The import writes both creates and updates, so the widest of those placements is
what decides it. A graph declaring an `acyclic: true` edge kind — or any
`partOf`/`hasPart` pair, whose composition relation is checked with the same
exhaustive reachability probe — refuses the same way even when no other
constraint applies: acyclicity has no claim row to substitute for the
per-graph lock import otherwise takes none of, so the whole import is refused
with `details.constraint: "edgeAcyclicity"` before the first chunk. (A
composition edge kind is separately refused with `edgeComposition` first, by
the ordinary claim-backed path above — the composition claim itself needs
only an interactive transaction, not the lock-only fence; it is the
*acyclicity* check over the composition relation that is lock-only.) On a
transactional backend, import instead takes the per-graph lock for the
duration of each chunk it processes — a real change to import's concurrency
posture for such a graph, so every other writer of that graph blocks for the
chunk's duration.

This affects **Cloudflare D1**, **`drizzle-orm/neon-http`**, and any SQLite
backend built with `transactionMode: "none"`. Durable Objects are unaffected —
`do-sqlite` reports `capabilities.execution.interactiveTransactions: true` and fences normally.

Unconstrained writes on those backends are untouched and keep working exactly as
before: an edge with `cardinality: "many"` and `targetCardinality: "many"`
created, updated and deleted; any node
delete, including one whose kind participates in a disjointness axiom (a delete
re-derives no cross-kind verdict); a node whose uniques are all `scope: "kind"`;
and an undeclared `getOrCreateByEndpoints` that *finds* an existing edge in the default
`ifExists: "return"` mode, or resurrects a `many` one — that resurrection is an
id-keyed `UPDATE` that re-derives nothing. With `coalesceUnchangedUpserts`
enabled, confirming that a single `ifExists: "update"` endpoint replay is
unchanged requires the endpoint match-key convergence fence and therefore
refuses on these backends. Outside the native durable-convergence envelope,
the bulk `getOrCreateByEndpoints` form returns an all-live default-`"return"`
batch from one set-oriented root read because that outcome writes nothing.
Inside the native envelope, the authoritative upsert runs first; it preserves
the logical `"found"` outcome in one exchange but may take incumbent-row locks
and produce write amplification. If any member may write, the whole batch
retains that refusal on transactionless roots unless it matches the narrow native
durable-convergence envelope: schema-declared
`matchIdentity`, `cardinality: "many"` and `targetCardinality: "many"`,
declared match fields, default `ifExists: "return"`, and no temporal mutation. That eligible form is one
closed atomic exchange; dynamic match fields, update mode, constrained
cardinality, temporal options, and all transaction-scoped or derived roots
retain the refusal or fallback path required by their contracts.
An otherwise eligible tombstoned winner cannot use the native path: the native
attempt rolls back and transactionless convergence refuses with the typed
`CONSTRAINT_WRITE_FENCE_UNSUPPORTED` (`edgeMatchKeyConvergence`) error. Use a
transaction-capable backend when schema-aware resurrection is required.

### Claim relations, and what they do not promise

Underneath the lock, a declared constraint is also reserved in a **claim
relation** whose primary key admits one live claimant per axis: `uniques` (for
uniqueness scopes and `disjointWith` pairs) and `typegraph_edge_claims` (for
source-side `cardinality: "one" | "unique" | "oneActive"` and, independently,
[target-side `targetCardinality: "one" | "oneActive"`](/core-concepts#target-cardinality)
— an edge kind declaring both axes reserves one row per axis, keyed apart by
the axis name so the two never collide). Both bundled backends carry them
and report `capabilities.constraintClaims: true`. The claim is what makes those
constraints hold for TypeGraph writers that hold no per-graph lock at all —
`importGraph` is the one in the box. The protocol is application-maintained:
raw SQL that writes only `nodes` or `edges` bypasses the corresponding claim
write and can violate the declaration. An out-of-band writer is fenced only if
it participates in the same claim protocol in the same transaction.

Three properties of that mechanism are worth knowing before you rely on it:

- **A claim row's lock is held to the end of the transaction, including on
  refusal.** A caller that catches a typed constraint error and keeps going —
  import's per-row recovery, or your own `try`/`catch` inside
  `store.transaction` — still holds the lock on the row it was refused at, and
  any other writer of that axis waits until the transaction ends. This is
  inherent to every row-lock fence, not specific to this one.
- **Above READ COMMITTED, PostgreSQL reports a serialization failure instead of
  the typed error.** At `REPEATABLE READ` or `SERIALIZABLE`, `INSERT … ON
  CONFLICT DO UPDATE` raises `40001` rather than resolving the conflict, so the
  losing writer sees a serialization failure to retry rather than
  `UniquenessError`. SQLite has no such mode. This is unchanged from earlier
  versions, which already reserved single-kind uniqueness through the same
  statement.
- **Pre-existing violations are neither repaired nor refused at boot.** A
  database that already held two live claimants of one axis before the claim
  relations existed keeps holding them; the next write that touches that axis is
  refused with the ordinary typed error naming the incumbent.
  `store.verifyConstraintFences()` is the read-only diagnostic that makes that
  state legible ahead of time:

```typescript
for (const violation of await store.verifyConstraintFences()) {
  switch (violation.family) {
    case "nodeUniqueness":
    case "nodeDisjointness":
    case "edgeCardinality":
    case "composition": {
      // violation.target names the claim row two claimants contend for
      // (axis and key are storage encodings). `edgeCardinality` also carries
      // plain `edgeKind`, `direction` and `keyedOn`; `composition` carries `part`.
      console.warn(violation.family, violation.target.axis, violation.target.key);
      break;
    }
    default: {
      // These families have no claim row, so no `target` to read.
      console.warn(violation.family);
    }
  }
}
```

`target` exists only on the families that are a contended claim row. Narrow on
`violation.family` before reading it: five of the nine members carry none.
The audit reports these families:

| `family` | Reports | Carries |
| --- | --- | --- |
| `nodeUniqueness` | a uniqueness axis held by more than one live node | `target`, `owners` (each a `concreteKind` / `nodeId` pair, because ids are unique only per kind) |
| `nodeDisjointness` | a `disjointWith` axis held by more than one live node | `target`, `owners` |
| `edgeCardinality` | a source- or target-side cardinality axis held by more than one live edge | `target`, `edgeIds` |
| `composition` | a part holding more than one live whole across every declared composition relation | `target`, `edgeIds` |
| `compositionExistence` | live nodes of an `existence: "required"` part kind with no live whole | `partKind`, `parts` (no `target`) |
| `compositionFutureWindow` | non-deleted rows of a composition realizing edge kind whose `validFrom` or `validTo` is later than now | `edgeKind`, `edgeIds` (no `target`) |
| `compositionWindowOverlap` | a part whose composition edges' valid-time windows overlap | `partKind`, `partId`, `edgeIds` (no `target`) |
| `edgeEndpointAssignability` | edge kinds whose live rows sit outside every endpoint pair the current ontology admits | `edgeKind`, `allowedPairs`, `edges` (no `target`) |
| `edgeAcyclicity` | live edges of an `acyclic: true` relation whose `to` reaches their `from` | `relation`, `edgeIds` (no `target`) |

The audit reads the nodes, edges and `uniques` relations, so it finds
violations that predate the claim tables; it writes nothing, and it repairs
nothing — choosing which claimant keeps the axis is a data-loss decision that
stays with you. `edgeEndpointAssignability` is the same shrink an
[ontology tightening](/schema-evolution#ontology-tightenings-are-checked-against-your-data)
checks against, but reported for a whole graph rather than just the delta one
schema commit proposes.

`compositionExistence` reports every LIVE node of an `existence: "required"`
composition part kind with no live whole. No live whole means either of two
states: the part has no current composition edge at all, or the whole its edge
names is not a live row. The second is why a part left hanging from a
TOMBSTONED whole is reported — a state the delete cascade cannot produce, but a
direct backend write, a custom port, or a bypassed import can. The write path's
own incumbent decision is deliberately narrower: a tombstoned whole still holds
its part's attachment there, so a second whole cannot quietly take it. Unlike
the families a backend answers, this one is a portable scan (`findNodesByKind` paged,
each page's attachments resolved through the same owner the write-path detach
refusal reads, and each page's wholes read once per kind through the batch
point read) rather than a `readConstraintFenceViolations` backend member — this runs only at an
explicit diagnostic call and at schema-tightening-commit time, never on a
write's hot path, so there is no per-dialect SQL for a custom backend to
implement for this family.

`compositionFutureWindow` reports every non-deleted row of a realizing edge
kind whose window starts or ends later than the audit's clock. No composition
edge write may state such a window, and every composition membership decision
relies on that: an open-ended row is a member and an ended one is history.
A row reported here was written before its edge kind realized a pair, or
beneath the store. It is the same kind of portable scan as
`compositionExistence` (`findEdgesByKind` paged, each row judged by the
comparison the write path uses), so a custom backend has nothing to implement
for it either.

A custom backend implementing `readConstraintFenceViolations` may receive an
`edgeEndpointAllowances` declaration (one entry per edge kind, each the
concrete `(fromKind, toKind)` pairs the ontology still admits) and must answer
with a `misassignedEdgeEndpointRows` array — present (even if empty) whenever
`edgeEndpointAllowances` was non-empty. Leaving the key `undefined` when the
family was requested is refused with `CONSTRAINT_FENCE_AUDIT_FAMILY_UNSUPPORTED`
rather than tolerated as a clean result: an empty report there would be
indistinguishable from a database with no violations, which is the one answer
this diagnostic must never fabricate.

### Edge endpoints and concurrent node deletes

A live edge never names a deleted endpoint. Every edge write that creates or
resurrects a live edge checks that both endpoint nodes are live, and every node
delete reads the node's connected edges and removes or refuses them by its
`onDelete` behavior. On SQLite the two writes cannot interleave: each takes the
single writer slot before its first read. On PostgreSQL they can, so the two
checks are paired with row locks — the same pairing a foreign key's referential
check makes with a delete of the referenced row:

- An edge write locks both endpoint rows `FOR KEY SHARE` when it checks their
  liveness, and holds the locks to the end of its transaction. A
  single-statement write (a fused create, convergence, batch or claimed
  create) takes them in that statement; the portable path reads the endpoints
  with `lockNodes` before its insert, in the same transaction. Endpoint locks
  do not conflict with each other or with node property updates, which lock
  rows `FOR NO KEY UPDATE`, so concurrent edge writes and updates on a heavily
  connected node are not serialized.
- A node delete — single, bulk, hard, and the closed restrict-delete program —
  locks its row(s) `FOR UPDATE` before it reads connected edges.
- `store.clear()` deletes the graph's nodes before its edges, so it waits for
  an uncommitted edge write and then removes the edge it committed. Edge
  cardinality claims clear earlier in the sequence, so a claim row the waited-for
  edge wrote can survive. It names an edge that no longer exists, so the next
  write on that axis takes it over; until then `inspectGraphStorage` counts
  one `edgeClaims` row for the cleared graph.
- Both sides take their locks in (kind, id) code-point order: a single-edge
  write names its two endpoints in that order, and a delete locks a kind's
  rows in `id` code-point order.

The outcome depends on which write runs first and on the delete's isolation
level (edge writes at the default READ COMMITTED):

| Order | Delete at READ COMMITTED (default) | Delete at REPEATABLE READ / SERIALIZABLE |
| --- | --- | --- |
| Delete first | The edge write waits for the delete, re-reads the endpoint, and is refused with `EndpointNotFoundError` | Same. An edge write itself running above READ COMMITTED fails with `TransactionConflictError` instead |
| Edge write first | The delete waits for the edge write; its connected-edge read then sees the committed edge, which `cascade` / `disconnect` remove and `restrict` refuses with `RestrictedDeleteError` | **Not closed.** The delete waits, but its transaction snapshot predates the edge's commit, so it does not see the edge and commits a tombstone under it — unless both writers run at SERIALIZABLE, where PostgreSQL aborts the delete with a serialization failure (`TransactionConflictError`) |

The open cell is a PostgreSQL property, not a missing lock: an edge write only
locks the endpoint row and never updates it, and PostgreSQL raises a
serialization failure at REPEATABLE READ only for a row that was updated after
the snapshot. The safe choices are: delete nodes at READ COMMITTED (the
default), or run both the delete and the edge writers at SERIALIZABLE. See
[Limitations](/limitations#concurrent-endpoint-deletes-above-read-committed-postgresql).

Because both sides lock in one order, a single-edge write and a bulk delete
of one kind that covers both its endpoints wait on each other instead of
deadlocking. A deadlock is still possible when a transaction deletes both
endpoints of an edge being created concurrently through several statements
in another order (one endpoint, then the other), when a composition whole's
delete locks the whole and then its parts while an edge write locks the same
nodes in `(kind, id)` order, when `store.clear()` deletes
a graph's nodes while an edge write holds one endpoint and waits on the other,
or when the edge write locks many endpoints at once: a transaction that creates
several edges, or one closed batch edge program, whose rows lock endpoints row
by row. PostgreSQL then aborts one of the two. Inside `store.transaction()`
the abort surfaces as `TransactionConflictError`, retryable with
`store.transaction(fn, { retry })`; a direct store call surfaces the driver's
deadlock error (SQLSTATE `40P01`) unchanged, as it does any other conflict.
See [Limitations](/limitations#deadlocks-between-deletes-and-edge-writes-postgresql)
for the full list and how to retry.

Two writes skip the check by design: `importGraph` with
`validateReferences: false` inserts edges without reading their endpoints,
and provenance retraction closes a node's currency without touching its edges.

On a backend that declares `writeFence: { mechanism: "row" }` — an engine
with neither advisory locks nor row locks — the pairing uses fence rows instead
of row locks. Each edge write and each node delete takes one keyed fence row
per node it locks, as its own statement before the liveness or connected-edge
read and in the same transaction, in (kind, id) code-point order. No row-lock
clause is emitted. Two differences from the row-lock pairing follow:

- A fence row has no shared mode, so concurrent edge writes to one node wait
  for each other, as an edge write and a delete do.
- For the same reason, two transactions that each create several edges can
  deadlock by fencing shared endpoints in opposite orders, where the row-lock
  pairing's shared locks would not. The engine aborts one; inside
  `store.transaction()` that surfaces as `TransactionConflictError`, retryable
  with `store.transaction(fn, { retry })`. A schema-managed store does not
  reach this order, because under a `row` fence its writers already serialize
  on the graph's schema fence row.
- The fence row is a write, so the open cell above closes: a delete above READ
  COMMITTED whose snapshot predates the edge write's commit fails with
  `TransactionConflictError` instead of missing the edge. Under
  `conflict: "commit-time"` the losing transaction's COMMIT fails instead of
  waiting, and the unit owner retries it.

Which locks a backend takes follows its declared write fence, never its SQL
dialect; a backend whose writers serialize takes neither.

The pairing rests on [`lockNodes`](#node-row-locks-locknodes), which every
backend implements.

### SQLite ↔ PostgreSQL parity

The **query language is fully portable** between SQLite and PostgreSQL. Predicates (comparison, string/`ILIKE`,
null, `between`, array, object, JSON-path), fixed and variable-length (recursive) traversals, bounded
neighbor reads, per-edge-kind subgraph windows, one-statement query batches, aggregates
(`count`/`sum`/`avg`/`min`/`max` with `groupBy`/`having`), set operations (`UNION`/`UNION ALL`/`INTERSECT`/`EXCEPT`,
including traversal, subquery, `GROUP BY`/`HAVING`, and per-leaf `ORDER BY`/`LIMIT`/`OFFSET` leaves), ordering with
`NULLS FIRST`/`LAST`, cursor pagination, temporal queries, and the fulltext query modes (`websearch`, `phrase`,
`plain`, `raw`) all behave identically. A query you write against one backend compiles and runs the same way on the
other.

The remaining differences are **engine and runtime capability gaps** — they
stem from what each database or hosted authorizer implements, not from
TypeGraph choosing separate query semantics per backend:

| Capability                                             | SQLite                                            | PostgreSQL                                 | Behavior on the unsupported side                                                                                          |
| ------------------------------------------------------ | ------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Case folding beyond ASCII in `ilike`, `contains`, `startsWith`, `endsWith` | ASCII only (Unicode if the ICU extension is loaded) | Per the database's `LC_CTYPE`: Unicode under a UTF-8 locale, ASCII only under `C` | A non-ASCII letter matches only its own case. `like` is case-sensitive on both. |
| Whole-graph temporary-table analytics                  | ✓ standard connections / ✗ D1 and Durable Objects | ✓ connection-based drivers / ✗ `neon-http` | Throws `UnsupportedBackendCapabilityError`; traversal algorithms with an inline engine fall back automatically            |
| Vector metric `inner_product`                          | ✗                                                 | ✓                                          | Rejected at compile time on SQLite (`sqlite-vec`/`libsql-native`/`doltlite-vec1` expose `cosine` + `l2`; `pgvector` adds `inner_product`) |
| Vector index type `ivfflat`                            | ✗                                                 | ✓                                          | Index declaration is **skipped** on SQLite (`indexTypes`: `hnsw`/`none` vs `hnsw`/`ivfflat`/`none`). `doltlite-vec1` has only `none` and **refuses** any other type |
| Declared index over a date property (`capabilities.dateIndexExpressions`) | ✓ | ✓ every driver | Serves the same queries with the same results for every date the store writes. On PostgreSQL the index covers only the kind it is declared on, and a stored date without a UTC offset (possible only in rows an older release or raw SQL wrote) is refused with a database error instead of being read in the session time zone; see [Indexes](/performance/indexes#limitations). A custom backend that declares `false` refuses the declaration with `UnsupportedBackendCapabilityError` (`details.capability` `dateIndexExpressions`, with `kind`, `indexName`, `field` and `position`) before any DDL |
| Filtered approximate search **guarantees** a full page | ✓ `sqlite-vec`, `doltlite-vec1` / ✗ `libsql-native` | ✗ (`pgvector` recovers, but is bounded)    | Only `sqlite-vec` and the exact `doltlite-vec1` guarantee it; the others can return **fewer than `limit`** rows under heavy filtering — see below      |
| Repeatable approximate search (`vector.repeatableApproximateSearch`) | ✓ `sqlite-vec`, `doltlite-vec1` (`holds: "always"`) / ✗ `libsql-native` | ✓ (`pgvector`, `holds: "for-unchanged-plan"`: hold the vector indexes, planner statistics and planner and index search settings constant between pages) | libSQL's DiskANN starts each search from a random node, so an approximate `execute()` can return different neighbors on an unchanged database. `paginate()`, `page()` and `stream()` refuse an approximate search there, including one inside a subquery of the paged query, with `UnsupportedBackendCapabilityError` (`details.capability` `vector.repeatableApproximateSearch`); exact search pages on every backend |
| Per-query fulltext `language` override                 | ✗                                                 | ✓                                          | Throws on SQLite — FTS5's tokenizer is fixed at table-create time; `tsvector` accepts a regconfig per query               |
| HNSW `efSearch` query tuning                           | ✗                                                 | ✓ transactional HNSW drivers               | Refused, never ignored: `UnsupportedBackendCapabilityError` with `details.capability` `vector.searchFrontierTuning` on **any** SQLite backend (vector and hybrid alike — neither `sqlite-vec`'s `vec0` KNN nor `libsql-native`'s DiskANN has a per-search frontier), and on transaction-less Postgres or a non-HNSW slot |
| Bounded planner-statistics sampling                    | ✓ standard connections / ✗ D1 and Durable Objects | Native `ANALYZE` sampling                  | Restricted SQLite skips `analysis_limit` but still attempts scoped `ANALYZE`. Performance only — same results             |
| TypeGraph Identity Profile                             | ✓ transactional drivers                           | ✓ transactional drivers                    | Enabled graphs fail fast on non-atomic drivers; identity-disabled graphs retain their ordinary path. Replay (`store.identity.replay` / `transitionsOf`) additionally requires `history: true` — refuses with `IDENTITY_REPLAY_REQUIRES_HISTORY` otherwise, on both dialects |
| Constraint claim relations (`capabilities.constraintClaims`) | ✓                                           | ✓                                          | Identical relations and identical statements on both dialects. A third-party backend that omits them declares `constraintClaims` absent and keeps the per-graph lock as its only fence; under that lock every constrained write is probed before it lands, including "one whole per part" across every realizing edge kind |
| Composition claim (`partOf`/`hasPart`)                 | ✓                                                  | ✓                                           | One reserved axis in `typegraph_edge_claims`, identical on both dialects — no new relation or statement shape. Needs an interactive transaction the same way any other declared-cardinality write does (`CONSTRAINT_WRITE_FENCE_UNSUPPORTED`, `edgeComposition`), and needs `typegraph_edge_claims` to already exist: a deployment initialized before it did raises `EDGE_CLAIM_RELATION_MISSING` on the first `partOf`/`hasPart` write and must be migrated under owner credentials first |
| Durable edge match identity (`capabilities.durableEdgeMatchIdentity`) | ✓ bundled adapters | ✓ bundled adapters | Both dialects persist the same canonical key and use a unique database arbiter. A custom backend must satisfy the full capability contract above or leave the capability absent |
| Managed node projection fusion                        | ✓ registered atomic bulk programs; singleton fallback | ✓ registered atomic bulk programs; singleton create fusion | Eligible node bulk creates and resolved updates group fulltext/vector transitions into the same atomic program as their row mutations on both dialects. PostgreSQL additionally fuses an eligible singleton generated-ID create into one SQL statement when every active strategy supplies an inserted-node builder |
| Managed node claim fusion (`capabilities.atomicNodeInsertClaims`) | ✗ portable transactional fallback             | ✓ PostgreSQL/PGlite                        | SQLite keeps claim acquisition and insertion in the portable transaction. PostgreSQL transaction receivers fuse supported claim plans; a root non-transactional receiver is limited to exactly one generated-id, same-kind uniqueness claim with no other side effects |
| Writes inside `WITH` (`capabilities.writesInWith`)    | ✗ several statements                                 | ✓, declinable                             | A PostgreSQL-dialect engine without them declares `false` and sends the same writes as several statements of one transaction. `tx.writeNodeUpsertBatch()` has no such form and throws `UnsupportedBackendCapabilityError` there, as on SQLite |
| Batch rows as one JSON parameter (`capabilities.rowsFromJson`) | ✗ one parameter per value                   | ✓, declinable                             | A PostgreSQL-dialect engine without `json_populate_recordset` declares `false`. Batches are then split by the bind-parameter limit, as on SQLite |
| Managed edge cardinality fusion                       | ✗ portable transactional fallback                    | ✓ PostgreSQL/PGlite transaction receivers | SQLite keeps its guarded claim and edge insert in the portable transaction. PostgreSQL can combine endpoint liveness, exactly one cardinality claim (source *or* target), and the insert in one statement after any required graph lock. An edge kind constraining **both** axes always takes the portable guarded-claim path on every engine — the fused command carries at most one claim per write in this version |
| Atomic SQL transport (`capabilities.execution.atomicBatch`) | ✓ on certified D1/libSQL roots; otherwise `none` | ✓ on bundled recognized PostgreSQL drivers, including neon-http | `root` means the exact backend owns the atomic boundary; `session` means the exact object is already bound to an open transaction and the outer transaction owns commit/rollback. Both require identity-keyed executor registration. Neon HTTP uses its native transaction batch; session-capable `pg`, postgres-js, neon-serverless, and PGlite drivers can execute programs on one pinned Drizzle transaction. Unrecognized drivers remain `none`. A custom backend must pass the framework-agnostic conformance runner before opting in; omitted support keeps the portable path |
| Eligible registered managed writes                    | ✓ bundled SQLite roots, including D1 and libSQL     | ✓ bundled PostgreSQL roots, including neon-http | Eligible singleton generated-ID nodes and `cardinality: "many"` edges use one authoritative create statement. Eligible node updates may carry fulltext/vector replacements; unconstrained non-durable-identity edge updates, direct edge deletes, and plain restricted node deletes use one authoritative read/gate plus one registered atomic mutation. Generated-, caller-, or mixed-ID node `bulkInsert`/`bulkCreate` batches compose supported multi-claim/cross-scope claim sets with projections in one schema-fenced native program; direct edge programs also maintain durable match identity and cardinality claims. Direct edge `bulkDelete` and plain restricted node `bulkDelete` use the same mutation profile. Eligible mixed `bulkUpsertById` sets, including node projections, use the profile on serverless roots and on exact bundled PostgreSQL transaction sessions; a generic derived backend still loses the evidence. A custom backend may opt in per family only after registering its exact transport and semantic executor. Unregistered or otherwise ineligible families, projected/identity-enabled node deletes, over-budget claimed members, cascade/disconnect deletes, and other managed writes retain the existing path |
| Edge write racing a delete of its endpoint            | ✓ writers serialize on the writer slot            | ✓ for READ COMMITTED deletes; ✗ for a REPEATABLE READ / SERIALIZABLE delete whose snapshot predates the edge's commit, unless both writers run at SERIALIZABLE | The open case commits a tombstone under the edge — see [Edge endpoints and concurrent node deletes](#edge-endpoints-and-concurrent-node-deletes) |
| Typed constraint error above READ COMMITTED            | n/a (no such isolation mode)                      | ✗ at `REPEATABLE READ` / `SERIALIZABLE`    | PostgreSQL raises `40001` from the claim's upsert instead of resolving the conflict, so the loser retries a serialization failure rather than reading `UniquenessError` |
| Node update planning read held to its write (`capabilities.nodeUpdatePrecondition`) | ✓ `BEGIN IMMEDIATE` writer slot / ✗ D1 | ✓ `FOR NO KEY UPDATE` row lock / ✗ Neon HTTP | Without a transaction the write's `version` + `props` predicate is the only fence; see [Node updates and concurrent writers](#node-updates-and-concurrent-writers). |
| Claim row lock released before end of transaction      | ✗                                                 | ✗                                          | Held to commit/rollback on both dialects, refusal included — a caller that catches a constraint error blocks other writers of that axis for the rest of its transaction |
| Single-source bottleneck scores (`widestPathScores`) | ✓ | ✓ | The weight audit and scoring rounds require an interactive transaction. A transactional backend without temporary statements uses the inline frontier. A nontransactional backend raises `UnsupportedBackendCapabilityError` for `interactiveTransactions`. |
| Recursive traversal (`capabilities.recursiveTraversal`) | ✓                                                 | ✓                                          | Identical on both bundled backends. A third-party backend declaring `{ supported: false, reason }` refuses the five recursion-dependent operations with `ConfigurationError` code `RECURSIVE_TRAVERSAL_UNSUPPORTED`; `weightedShortestPath` degrades to a predecessor walk instead — see above. Unweighted `shortestPath` is unaffected — it never emits a recursive CTE |
| Edge acyclicity probe (`acyclic: true`)                 | ✓ index-only scan of `typegraph_edges_from_idx`   | ✓ index-only scan of `typegraph_edges_from_idx` | Both engines enforce the check identically — the same recursive-reachability builder, `UNION` set semantics, and no depth bound. Both refuse without transactions (`CONSTRAINT_WRITE_FENCE_UNSUPPORTED`, `edgeAcyclicity`) and both raise `RECURSIVE_TRAVERSAL_UNSUPPORTED` if `recursiveTraversal` is declared unsupported. No new system index is required |
| Write fence (`capabilities.writeFence`)           | ✓ `engine-serialized` (single writer slot)        | ✓ `lock` (advisory + table locks)          | Identical guarantee, different mechanism. A custom backend that declares no `writeFence` resolves `unfenced` and is refused at construction for Operational Identity or TypeGraph-owned recorded-clock allocation |
| Read-only `provenance.holding(tx)` under a declared `row` write fence | ✗ refused before any statement | ✗ refused before any statement | Identical: the graph write lock under a `row` fence is an upsert of the fence row, which a read-only transaction does not run, so the call throws `UnsupportedBackendCapabilityError` (capability `write transaction access`, `accessMode: "read_only"`) and the transaction stays usable. Use `holding()`, which answers on both dialects. `holding(tx)` in a transaction that can write answers on PostgreSQL only: on SQLite a `row` fence is a keyed fence whose acquisition cannot report the session's isolation (`unknown`), so the call is refused for its snapshot freshness with `UnsupportedBackendCapabilityError` (capability `observedReadCommittedIsolation`) before any read. The bundled backends' default fences (SQLite's writer slot, PostgreSQL's advisory lock) write no row, so the read-only form answers there. See [Provenance](/provenance#locking-and-transactions) |
| Capability bundles (`CAPABILITY_BUNDLES`)               | Identical                                         | Identical                                  | Both bundled backends implement every pilot bundle's core/extra members on both dialects it scopes to. A third-party backend with a port gap refuses (gated core, or a `refuse`-disposition extra) or degrades (a `fallback`-disposition extra) per that bundle's own registry row |
| Engine-native lineage (`backend.lineage`)               | ✗ (recorded-relations lineage via `history`)      | ✗ (recorded-relations lineage via `history`) | Neither bundled profile declares its own `lineage`. `resolveLineage` derives it from the store's recorded relations whenever `history: true` is on, identically on both dialects, so a graph-merge diff against such a store is pruned the same way regardless of backend. Without `history`, no lineage source resolves and the diff is full; the anchor is the durable revision anchor when `revisionTracking: true`, otherwise the compatibility content fingerprint |
| Engine-native recorded time (`backend.recordedTime`)    | ✗ (TypeGraph-owned recorded relations via `history`) | ✗ (TypeGraph-owned recorded relations via `history`) | Neither bundled profile declares `recordedTime`, so `resolveRecordedTimeOwnership` derives `"typegraph-relations"` for both — `history: true` captures into TypeGraph's own recorded relations and clock, identically on both dialects, and every recorded-time integration suite and the parity snapshot run unchanged. A backend that supplies `recordedTime` (and the co-required `lineage`) reads and writes recorded time through its own engine instead: no TypeGraph capture, clock, or recorded relations, `RecordedInstant` anchors in the `e1:` form, and several TypeGraph-relation-specific surfaces refused — see [Engine-native recorded time](/queries/temporal#engine-native-recorded-time) and [Supplying `recordedTime`](/backend-authoring#supplying-recordedtime). No bundled backend implements this today; the capability is proven by a PostgreSQL-family simulation (shared by the always-running `tests/backends/postgres/pglite-engine-native-recorded-time.test.ts` and the `POSTGRES_URL`-gated `tests/backends/postgres/engine-native-recorded-time.test.ts`, both built on `engine-native-recorded-time-simulation.ts`) that dresses TypeGraph's own recorded relations as a temporal-table expression, labeled as a simulation rather than a real third engine |
| Durable ordinary mutation outcomes | ✓ (`revisionTracking` or `history`) | ✓ (`revisionTracking` or `history`) | Atomic caller-key outcomes through `operateStore`; requires `durableStoreOperations`, interactive transactions, and protected revision origins. |
| Wall-clock recorded-anchor lookup | ✓ (`history: true`) | ✓ (`history: true`) | Indexed retained allocation-time lookup via `resolveRecordedInstant`; bounded metadata retention with progress via `pruneRecordedInstants` (base schema 9). Lookup requires `recordedAnchorLookup`; pruning additionally requires `recordedAnchorPruning`. Engine-native histories refuse. |
| Recorded adjacency paging | ✓ (`history: true`) | ✓ (`history: true`) | Candidate-bounded incident edge/neighbor pages. Engine-native and external recorded sources refuse with `RECORDED_ADJACENCY_UNSUPPORTED_SOURCE`. See [temporal queries](/queries/temporal). |

Identity support also has a **driver** dimension inside each dialect:

| Driver                                                       | Atomic identity support | Behavior                                                                                                            |
| ------------------------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Managed SQLite, DoltLite, libSQL, Durable Objects            | ✓                       | Full profile                                                                                                        |
| PostgreSQL `node-postgres`, `postgres-js`, neon-serverless, PGlite | ✓                  | Full profile; identity-affecting writes serialize per graph, limiting each graph to one identity writer at a time   |
| Cloudflare D1                                                | ✗                       | Enabled graphs fail at store construction with `ConfigurationError` details code `IDENTITY_REQUIRES_ATOMIC_BACKEND` |
| `drizzle-orm/neon-http`                                      | ✗                       | Same fail-fast error; identity-disabled graphs retain the ordinary single-statement path                            |

### Filtered approximate search

Every approximate (ANN) vector search carries at least one row filter: the liveness predicate that hides
soft-deleted and out-of-validity rows. A `.where(...)` predicate narrows it further. Engines differ in where they
apply that filter relative to the index traversal, which decides whether a page can come back short. Read it from
`backend.capabilities.vector.filteredApproximateSearch`:

```typescript
const filtered = backend.capabilities.vector?.filteredApproximateSearch;
if (filtered?.guaranteesFullPage !== true) {
  // An approximate search here may return fewer than `limit` rows.
}
```

**Check `guaranteesFullPage`, not `mode`.** `mode` names the mechanism the strategy asks the engine for; only
`guaranteesFullPage` tells you whether a short page is possible.

| `mode`              | Strategy        | `guaranteesFullPage` | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | --------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"filter-pushdown"` | `sqlite-vec`    | `true`               | The filter constrains the `vec0` KNN candidate set itself. `limit` matching rows come back whenever `limit` exist.                                                                                                                                                                                                                                                                                                      |
| `"iterative-scan"`  | `pgvector`      | `false`              | The index is re-entered for more candidates (`hnsw.iterative_scan` / `ivfflat.iterative_scan`, applied automatically on pgvector ≥ 0.8). Much better recall than a post-filter, but **not a guarantee**: the scan stops at `hnsw.max_scan_tuples` / `ivfflat.max_probes`. And on **pgvector < 0.8** there is no iterative scan at all — the backend detects that, warns once, and the search stays `ef_search`-bounded. |
| `"post-filter"`     | `libsql-native` | `false`              | DiskANN's `vector_top_k` is a table function with no filter pushdown and no way to re-enter the index. TypeGraph over-fetches `4 × (limit + offset)` neighbors and filters afterwards, so once more than that headroom is filtered out **the search silently returns fewer than `limit` rows while more matches exist**.                                                                                                |

Heavy tombstone drift — routine in a temporal store — is what turns a bounded search from a theoretical caveat into
a short page. When a full page matters, use an exact search (`approximate: false`), which scans and so applies the
filter to every row; or declare the field's index as `"none"` so it is always brute-forced.

Vector and fulltext capabilities are populated from the configured strategy, so the matrix above reflects the
bundled strategies (`sqlite-vec`/`libsql-native`/`pgvector`, `fts5`/`tsvector`). A custom strategy advertising
different `metrics`/`indexTypes`/`filteredApproximateSearch`/`searchFrontierTuning` shifts these rows accordingly —
always check `backend.capabilities` at runtime rather than hard-coding the dialect.

A search cursor identifies a strategy by its `name`, so a strategy whose ranking changes should change its `name`,
or cursors issued under the old ranking are accepted.
A strategy should also declare `repeatableApproximateSearch`, which cursor pagination of an approximate search needs.
`{ repeatable: true, holds: "always" }` promises that it returns the same rows on every execution over an unchanged
database; `{ repeatable: true, holds: "for-unchanged-plan", holdConstant }` promises that only while the plan and
the settings that tune it stay as they were, and names in `holdConstant` what a caller must hold constant between
pages (pgvector declares this one: the planner can take an exact scan instead of the index, and the index search
settings change which candidates it reads); `{ repeatable: false, reason }` makes paging an approximate search a
typed refusal naming the reason. A strategy that
declares nothing resolves to `repeatable: false` (`resolveRepeatableApproximateSearch`), so it is refused rather than
assumed repeatable. Paging reads the declaration the backend advertises in `capabilities.vector`, which a backend
derives from its strategy unless a `capabilities.vector` override sets its own, so an override that declares
`repeatable: false` refuses paging an approximate search even over a strategy that declares it repeatable. A
strategy whose `buildSearch` is exact (`searchIsExact: true`) serves the exact and the
approximate search through it and never retrieves approximately, so paging its searches is not refused whatever it
declares. A strategy's `buildSearch` must also break distance ties by node id, in byte order, wherever its engine
takes an order (`compileRelevanceCandidateOrder(distance, "asc", { nodeKind: undefined, nodeId }, dialect)`, which
compares the id through `dialect.binaryText`: it scans one kind's table, so the kind the query compiler's own cuts
also order by is constant there) and keep zero-norm embeddings out of a cosine search
(`vectorDefinedDistanceConditions`), as the bundled strategies do. A read an ANN index serves should order by the
distance alone and keep every row tied with the last one it needs, breaking the tie in a sort over those candidates:
a second key on the index scan's own ORDER BY, or a range condition on the distance, can cost the planner off the
index. pgvector's bundled strategy reads `ORDER BY distance FETCH FIRST n ROWS WITH TIES` and applies the tiebreak
and the defined-distance condition in a materialized wrapper.

`searchFrontierTuning` is **required** on a vector strategy's capabilities, so a strategy must state whether it has a
per-search ANN frontier knob rather than inheriting silence. It is a discriminated union: `{ tunable: true, parameter,
indexType, requiresTransactionScope }` names the engine parameter `efSearch` maps to (`pgvector`: `hnsw.ef_search`, on
an `hnsw` slot, needing a transaction to scope it), while `{ tunable: false, reason }` names why the engine has no such
knob and is what makes `efSearch` a typed refusal there. A hand-written strategy that omits the field no longer
compiles.

Both bundled backends advertise `windowFunctions: true`. Relation `topPerPartition()` refuses execution
with `UnsupportedBackendCapabilityError` when a custom backend sets `windowFunctions: false`.
Vector, fulltext, and hybrid relevance-ranking
queries use `ROW_NUMBER()` internally and throw `ConfigurationError` before SQL generation if a custom backend profile
sets `windowFunctions: false` — there the window output *is* the result (the relevance k-cutoff / rank ordinal), so
there is no correct fallback.

`bulkFindByIndex({ limitPerInput })` also uses `ROW_NUMBER()` when available, but it does **not** throw on a
windowless profile: the per-input cap is a transfer optimization with identical row semantics either way, so it
degrades gracefully — fetching all matching ids and capping per group in application code. The unbounded
`bulkFindByIndex` path needs no window and is always available.

:::note[JSON is native on both backends]
SQLite stores JSON as text and queries it with the built-in JSON functions (`json_extract`, `json_each`, …);
PostgreSQL uses native `JSONB`. The dialect layer hides this difference, so JSON-path predicates and **B-tree
expression indexes on scalar JSON properties** (`defineNodeIndex` / `defineEdgeIndex`) are at full parity. The one
JSON-related difference is performance, not capability: PostgreSQL can use a single GIN index to accelerate
array/object **containment** predicates (`contains()` / `containsAll()` / `hasKey()` / `pathEquals()`), whereas on
SQLite those run as `json_each()` scans — correct results, just not index-accelerated. See
[Indexes](/performance/indexes) for the full breakdown.
:::

:::note[Transactions are driver-dependent, not backend-dependent]
Both backends report `execution.interactiveTransactions: true` by default. The exception is symmetric and lives in
specific drivers:
Cloudflare D1 (SQLite) and `drizzle-orm/neon-http` (Postgres) are non-transactional, so they downgrade to
`execution.interactiveTransactions: false`. Operations that require atomicity (`commitSchemaVersion`,
`setActiveVersion`, Operational Identity) throw on those drivers regardless of backend. A
schema-managed Store's write that cannot fuse its schema fence into its own statement fails closed
the same way, because it has no other way to hold the transaction-scoped fence; `store.transaction()`
refuses on those roots regardless. See
[The guard every fused write shares](/limitations#the-guard-every-fused-write-shares) for which
writes fuse. Eligible operations
with a certified atomic SQL program remain available independently of this interactive transaction capability.
:::

:::note[Aggregate set operations are a builder limitation, not a parity gap]
`GROUP BY`/`HAVING` leaves are supported by the set-operation compiler on **both** backends, but the query builder
does not expose `.union()`/`.intersect()`/`.except()` on `.aggregate()` queries. That limit applies equally to SQLite
and PostgreSQL, so it is not a portability difference.
:::

## Connection Management

Connection ownership follows the entrypoint:

- **Managed Store factories** (`/sqlite/local` and `/postgres/pglite`) own the
  connection and provisioned resources. `await store.close()` releases them.
- **Owned local backend factories** (`createLocalSqliteBackend` and
  `createLocalPgliteBackend`) also own their resources. A Store delegates
  `close()` to its backend, so `await store.close()` releases them.
- **Bring-your-own adapter factories** (`createSqliteBackend`,
  `createPostgresBackend`, and `createLibsqlBackend`) leave connection ownership
  with the caller. Their Store's `close()` does not close the supplied client or
  pool.

When you bring your own connection, you are responsible for:

1. **Creating connections** with appropriate configuration
2. **Connection pooling** for production use
3. **Closing connections** on shutdown

```typescript
// You create the connection
const sqlite = new Database("app.db");
const db = drizzle(sqlite);
const backend = createSqliteBackend(db);
const store = createStore(graph, backend);

// You close the connection
process.on("exit", () => {
  sqlite.close();
});
```

Here `store.close()` leaves `sqlite` open because the application supplied the
connection. Close the driver or pool through its own API.

### Serialized connections

Some drivers run every statement through **one** connection. Two long-lived
interchange streams cannot share such a connection — an export snapshot holds a
read transaction for the whole stream while an import writes one per chunk — so
TypeGraph refuses the second one with a typed error instead of letting it hang
(see
[Interchange serialized-connection guard codes](/errors#interchange-serialized-connection-guard-codes)).

Recognizing a serialized connection means recognizing the *driver*, from the
shape of the client object. That is deliberately conservative: a driver
TypeGraph cannot positively identify is left unmarked, because refusing a pooled
connection would refuse work that succeeds.

| Driver / configuration                                                                        | Detected           | Notes                                                                                                          |
| --------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| better-sqlite3, bun:sqlite, sql.js, local libSQL (`file:` / `:memory:`), Durable Object storage | ✓ automatic        | One handle, one connection                                                                                       |
| PGlite                                                                                        | ✓ automatic        | One in-process WASM connection                                                                                   |
| Bare `pg` / neon-serverless `Client`, a checked-out `PoolClient`                               | ✓ automatic        | One owned socket                                                                                                 |
| `pg` `Pool` capped at one (`{ max: 1 }`, `{ max: "1" }`, `{ poolSize: "1" }`)                  | ✓ automatic        | pg-pool does not coerce the cap, so the string forms are the same one-connection pool                            |
| postgres-js capped at one (`{ max: 1 }`, `?max=1`, `PGMAX=1`)                                  | ✓ automatic        | Same reasoning on the postgres-js side                                                                           |
| Default-size pools, `neon-http`, D1, RDS Data API, remote libSQL (`http` / `ws`)               | — deliberately not | Each statement gets an independent connection; refusing would refuse work that succeeds                          |
| `expo-sqlite`, `op-sqlite`, `sqlite-proxy`, `pg-proxy`, a bespoke adapter                      | ✗ **declare it**   | Serialized in fact, but the client exposes no shape TypeGraph can attribute to a known driver                    |
| Bun `SQL` (Postgres) at `{ max: 1 }`                                                           | ✗ **declare it**   | The cap is readable, but nothing identifies the driver, and a cap on an unknown client is not evidence           |
| postgres-js 3 with a string cap other than one, e.g. `?max=5`                                  | ✗ **declare it**   | Opens exactly one connection, because version 3 does not turn the value into a number. Version 4 opens the five, and needs no declaration                  |

For the rows marked **declare it**, tell TypeGraph what it cannot see. The
option is on `createSqliteBackend` and `createPostgresBackend` — the two
factories that resolve it. The batteries-included wrappers
(`createLibsqlBackend`, `createLocalSqliteBackend`, `createLocalPgliteBackend`)
do not take it, because each already detects its own connection.

`{ mode: "shared", resource: pool }` is incorrect for a `pg.Pool` that can open
multiple connections, even if several backends use that pool. Each transaction
checks out its own connection; marking the pool as one resource makes independent
snapshot exports and imports contend for a single lease and refuses concurrent
operations that the pool can run. Leave the declaration absent for such a pool.

```typescript
const sql = postgres(process.env.DATABASE_URL + "?max=5");

const backend = createPostgresBackend(drizzle(sql), {
  // This client really does run every statement on one connection.
  serializedResource: { mode: "shared", resource: sql },
});
```

Two backends that name the **same** object are one serialized resource, exactly
as two wrappers over a detected client are. Naming a *different* object than the
one TypeGraph detected is refused with a `ConfigurationError`
(`details.reason: "serialized-resource-conflict"`) rather than silently
preferred: two wrappers over one connection given two different sentinels would
stop being seen as a pair, which is the failure the guard exists to prevent.
The refusal names each side by constructor (`details.declaredKind` /
`details.detectedKind`) instead of carrying the two handles, because `details`
is what `toLogString()` serializes and a driver handle there would log whatever
that driver stores — a `pg.Pool` keeps its `connectionString`.

The reverse declaration escapes a detection that is wrong for your topology:

```typescript
const backend = createSqliteBackend(db, {
  serializedResource: { mode: "independent" },
});
```

**Scope.** `{ mode: "independent" }` lifts the *shared-resource* refusal between
two distinct backend objects. It does not lift the object-identity refusal, under
which one SQLite backend exporting into **itself** is refused with
`INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT`. That one is a fact about a single
handle holding a single open snapshot transaction, not a claim about connection
topology, so no declaration can make it false — pass a second backend instead.
That surviving refusal is SQLite-only, so on PostgreSQL the declaration lifts
the refusal for one backend exporting into itself as well: a client that hands
out independent connections — which is exactly what the declaration claims —
runs the snapshot and the writes it contends with on different ones.

## Database roles & least privilege

`createStoreWithSchema()` and `createStore()` divide cleanly along DDL
privilege, so a production deployment can run its application under a
least-privilege, DML-only database role.

- **`createStoreWithSchema(graph, backend)` runs DDL.** It bootstraps the
  base tables on a fresh database, applies safe auto-migrations, and
  adopts release-added deployment-wide base storage on pre-provisioned
  databases, even when the persisted graph schema is unchanged. The first
  adoption creates or repairs the graph-template and edge match-identity
  storage, then stamps a version marker; a warm base-schema check is one
  `SELECT` with no base-adoption DDL. It also
  durably materializes strategy-owned runtime storage — both fulltext and
  each `embedding()` field's per-`(kind, field)` vector table, plus a
  durable marker for each. It also brings TypeGraph's own base-relation
  **system indexes** up to the running library version: bootstrap DDL only
  runs on the very first boot, so an index shipped in a newer version
  reaches an already-initialized database through this step (built with
  `CREATE INDEX CONCURRENTLY` on PostgreSQL; a database whose indexes all
  exist settles from the catalog with no DDL). Contribution and system-index
  preparation have their own catalog checks and may still issue DDL, so the
  role it runs under **must hold `CREATE` / DDL privileges**. Run it once at startup, outside request
  handlers and transactions. (`store.evolve()` likewise provisions any
  embedding field it introduces, so it too needs DDL privileges.)
  Deployments that never run `createStoreWithSchema` (manual-DDL boot with
  a plain `createStore` attach) adopt new system indexes by calling
  `store.materializeSystemIndexes()` once under a DDL-capable role after
  upgrading. To defer lazy materialization, pass `systemIndexes: "skip"` to
  `createStoreWithSchema` and materialize out of band the same way. This does
  not defer base-schema adoption: prebuild required version 5 and version 6
  indexes concurrently before upgrading a large PostgreSQL installation.

- **`createStore(graph, backend)` is a synchronous, zero-I/O attach.**
  It does not create tables, repair DDL, or record that runtime storage
  is materialized — it issues **no DDL ever**. Use it only to attach to a
  database a prior `createStoreWithSchema` boot already initialized. A
  fulltext operation or an **embedding write** against a database that was
  never initialized — a `create({ embedding })` or embedding update/delete
  — throws `StoreNotInitializedError` rather than silently emitting
  `CREATE TABLE` on the hot path. (Vector *reads* are not marker-gated:
  `store.search.vector`, `store.search.hybrid`, and a query-builder
  `.similarTo()` predicate compile to SQL against the per-field table
  directly, so on an un-provisioned database they surface the engine's own
  missing-relation error instead — `no such table: tg_vec_…` on SQLite,
  `relation … does not exist` on Postgres. Same cause, same fix; use
  `createVerifiedStore` to catch it at attach rather than at first query.)
  This is what lets a least-privilege role run vector ops: the table
  already exists. Graphs with no `searchable()` or `embedding()` fields
  are unaffected.
  The Store is also raw and unversioned: its writes do not participate in
  the schema-version fence. Direct backend writes have the same semantics.
  Quiesce those writers yourself before changing schemas.

- **`createVerifiedStore(graph, backend)` is the same zero-DDL attach
  with a verification gate.** It reads the active schema row, folds the
  persisted graph extension, and refuses to construct the Store unless
  the database is at the same schema version as the code graph. Throws
  `BaseSchemaMigrationError` when deployment-wide base storage is missing,
  stale, or newer than the library, `MigrationError` on graph-schema drift
  (safe or breaking), `ConfigurationError` when no graph schema has been
  initialized, and `StoreNotInitializedError`
  when the schema is current but runtime-contribution markers are
  missing. The runtime-side counterpart of `createStoreWithSchema` for
  least-privilege deployments. If you only need the gate without
  building a Store (e.g. a readiness probe), call `assertSchemaCurrent`. Both
  are exported from `@nicia-ai/typegraph/schema`.
  Its managed writes require a transactional backend with the schema-write
  fence; non-transactional and unsupported custom backends can attach for
  reads but fail closed on the first write.

The adapter equivalents (`createAdapterStoreWithSchema` and
`createVerifiedAdapterStore`) carry the same managed metadata. So does
`createAdapterStore(..., { reconciled })` with a cached reconciliation snapshot,
and Stores returned by `evolve()` or rebound from an already-managed Store.
Check `store.introspect().schemaVersion !== undefined` at runtime. Calling
`store.clear()` deletes the schema rows and resets that Store to raw semantics;
reopen it through a managed factory before resuming version-fenced writes.

- **`store.verifyContributions()` diagnoses contribution storage;
  `store.repairContributions()` repairs safe findings under a privileged
  role.**
  Every gate above trusts the marker row without probing the catalog, so
  a database whose strategy-owned tables were dropped out of band opens
  clean and fails at the first dependent read or write. This method compares each contribution
  currently expected by the active graph and backend strategies with its
  marker and the catalog. It does not audit retired marker rows, and a
  never-attempted contribution with neither marker nor table is omitted, so
  an empty result is not initialization proof. It is read-only (`SELECT`
  only, no DDL) so the least-privilege role can run it, and it is deliberately
  not part of any open path. For a readiness check, construct the Store with
  `createVerifiedStore()` first and then run this diagnostic; otherwise use
  it as an operator check. The repair method re-audits current declarations,
  preserves data while repairing `missing-marker` and
  `failed-materialization`, and reports `stale` or `orphaned-marker` as
  `requires-rebuild`. Run repair through the DDL-capable migration role, not
  the least-privilege runtime role. Follow the per-state table in
  [The store opens clean but a fulltext or vector read fails](/troubleshooting#the-store-opens-clean-but-a-fulltext-or-vector-read-fails)
  rather than applying one repair to every entry.

- **`store.probeContributions()` is the read-only readiness check;
  `store.rebuildContribution()` is the destructive last resort.**
  The two bracket `repairContributions()` into one escalation ladder:
  probe (writes nothing) → repair (non-destructive) → rebuild
  (destructive, but scoped to the calling graph). The probe reports one
  `ready` / `degraded` entry per
  search projection and is safe on a read path, on a replica, and under
  the least-privilege role — it shares the detection logic of the other
  two rather than reimplementing it, so it cannot disagree with the gate
  the hot path actually consults. The rebuild is the only repair for a
  `stale` contribution, whose table exists at a shape the current
  `createDdl` no longer produces; it deletes and refills only the calling
  graph's rows in the shared fulltext table, escalating to drop → recreate
  when that table holds no other graph's rows (under a database-scoped DDL
  advisory lock, since that DDL is database-global), and runs the whole
  sequence inside one transaction under the schema-write fence. It refuses
  with `ContributionRebuildUnsupportedError` for vector storage, whose
  embeddings exist only in the table it would drop
  (`reason: "vector-source-unavailable"`), and for a `stale` shape whose
  storage still holds other graphs' rows
  (`reason: "shared-storage-in-use"`, naming them in
  `details.otherGraphIds`). Run rebuilds through
  the DDL-capable migration role, in a maintenance window: the
  transaction is held for the whole refill, and on PostgreSQL a drop's
  `ACCESS EXCLUSIVE` lock blocks both searches and writes to any kind with
  `searchable()` fields until it commits. Reach it from a `createStore()`
  Store — the managed factory's boot step refuses to open while a
  contribution is `stale`. See
  [Contribution health: probe, repair, rebuild](/troubleshooting#contribution-health-probe-repair-rebuild).

  Strategy contributions declare an ownership `scope`: `"graph"` (the
  default for older custom strategies) provisions one physical contribution
  per graph, while `"deployment"` provisions shared physical storage once
  under TypeGraph's reserved deployment marker and records a separate
  graph-local activation marker. The built-in full-text strategies use
  deployment scope; vector slots remain graph-scoped. A subsequent graph open
  reads both attestations and performs no DDL, so it can run under a
  DML-only role without disabling full-text search. The reserved marker key is
  exported as `DEPLOYMENT_CONTRIBUTION_GRAPH_ID`; graph definitions must not
  use that id.

### Contribution capability parity

`backend.capabilities.contributions` declares how far up the ladder a
backend goes. Each rung is separate because a backend can genuinely stop
at any of them, and a rung a backend cannot serve refuses with a typed
error rather than returning something that looks like success.

| Backend | `supported` | `probe` | `rebuild` |
| --- | --- | --- | --- |
| SQLite (better-sqlite3, bun:sqlite, libSQL, Durable Objects) | ✅ | ✅ | ✅ |
| SQLite with `transactionMode: "none"` | ✅ | ✅ | ❌ no schema fence |
| PostgreSQL (`pg`, `postgres-js`, PGlite, `neon-serverless`) | ✅ | ✅ | ✅ |
| PostgreSQL over `neon-http` | ✅ | ✅ | ❌ no schema fence |
| Custom fulltext strategy without `dropDdl` | ✅ | ✅ | ❌ no teardown DDL |
| Fulltext disabled (`fulltext: false`) | ✅ | ✅ | ✅ with a schema fence |

`rebuild` requires two things at once: a fulltext strategy that declares
`dropDdl` on its contribution, and a transactional schema fence
(`schemaWriteTransaction`) to run the sequence under. The HTTP-only
PostgreSQL drivers cannot hold a session across statements, so they have
no fence — the same reason they already report
`capabilities.execution.interactiveTransactions === false`. A third-party strategy predating
`dropDdl` keeps working for every other operation and is reported as not
rebuildable rather than being dropped through a synthesized statement
TypeGraph guessed at. Vector contributions are never rebuildable on any
backend; that is a property of what TypeGraph stores, not of the engine. A
backend built with `fulltext: false` has no fulltext contribution at all, so
the first condition is vacuously satisfied and `rebuild` reduces to whether
the backend has the transactional schema fence — the same value it would
report if fulltext were still active on a driver with that fence.

**`fulltext: false` stops creating and maintaining the fulltext table; it
never drops one.** On a database that already carries fulltext rows,
disabling fulltext leaves them in place and unmaintained: a hard delete
performed while fulltext is off leaves an orphaned row behind in the
fulltext table, because `hardDeleteNode`'s cascade has no active strategy to
build a delete statement from. Re-enabling fulltext later therefore requires
the destructive contribution rebuild — `store.rebuildContribution("fulltext")`,
which drops and recreates the fulltext table — **not**
`store.search.rebuildFulltext()`: that method pages live nodes to recompute
their content, and a hard-deleted node has no row left in the node table for
it to page, so it never revisits, and therefore never clears, the orphan.

### Recommended deployment shape

Run schema/DDL changes as a **privileged, one-time migration step**, then
run the application under a **least-privilege runtime role** that holds
only `SELECT` / `INSERT` / `UPDATE` / `DELETE`:

```typescript
// 1. Migration step — privileged role with DDL/CREATE.
//
//    createStoreWithSchema is mandatory here: it bootstraps tables,
//    applies safe auto-migrations, commits the schema_versions row,
//    and writes the durable contribution markers. The runtime gate
//    checks all of those.
const [/* store */] = await createStoreWithSchema(graph, adminBackend);

//    Optional prerequisite if you manage DDL externally with
//    drizzle-kit. Generated SQL creates the tables but does NOT
//    initialize the schema row or contribution markers — still run
//    createStoreWithSchema afterwards (it skips bootstrap when tables
//    already exist and commits the row + markers):
//
//    import { generatePostgresMigrationSQL } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
//    await adminPool.query(generatePostgresMigrationSQL());
//    await createStoreWithSchema(graph, adminBackend);
```

```typescript
// 2. Runtime — least-privilege, DML-only role. Zero DDL.
// createVerifiedStore fails fast if the privileged migrator is behind.
import { createVerifiedStore } from "@nicia-ai/typegraph/schema";

const runtimePool = new Pool({ connectionString: process.env.APP_DATABASE_URL });
const backend = createPostgresBackend(drizzle(runtimePool));
const [store] = await createVerifiedStore(graph, backend);
```

If the runtime role has no DDL privileges and you boot it with
`createStoreWithSchema()` anyway, the first cold boot fails with a
permission error on the bootstrap or contribution-marker DDL — see
[Troubleshooting](/troubleshooting).

## Environment-Specific Setup

### Development

```typescript
// In-memory for fast tests
const { backend } = createLocalSqliteBackend();

// Or file-based for persistence during development
const { backend } = createLocalSqliteBackend({ path: "./dev.db" });
```

### Testing

```typescript
// Fresh in-memory database per test
beforeEach(() => {
  const { backend } = createLocalSqliteBackend();
  store = createStore(graph, backend);
});
```

### Production

Single-role setup — `createStoreWithSchema` bootstraps and migrates on
boot, so the role needs DDL privileges. To run the application under a
least-privilege, DML-only role instead, split the migration step out as
described in [Database roles & least privilege](#database-roles--least-privilege).

```typescript
// PostgreSQL with pooling
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  ssl: { rejectUnauthorized: false }, // For managed databases
});

const db = drizzle(pool);
const backend = createPostgresBackend(db);
const [store] = await createStoreWithSchema(graph, backend);
```

## Next Steps

- [Schemas & Types](/core-concepts) - Define your graph schema
- [Semantic Search](/semantic-search) - Vector embeddings and similarity search
- [Limitations](/limitations) - Backend-specific constraints
