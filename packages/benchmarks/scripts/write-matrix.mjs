import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const PACKAGE = "@nicia-ai/typegraph";
const SQLITE = "./adapters/drizzle/sqlite/local";
const POSTGRES = "./adapters/drizzle/postgres";
const PGLITE = "./adapters/drizzle/postgres/pglite";
const ENGINES = ["sqlite-memory", "sqlite-file", "pglite", "postgres"];
const BIO = "x".repeat(1024);
const PATCH = { city: "San Francisco" };
const ORIGINAL_CITY = "New York";

const WORKLOADS = [
  { name: "root-create", scope: "root", operation: "create", batch: 1 },
  { name: "root-update", scope: "root", operation: "update", batch: 1 },
  {
    name: "root-guarded-update",
    scope: "root",
    operation: "guarded-update",
    batch: 1,
  },
  { name: "root-guard-miss", scope: "root", operation: "guard-miss", batch: 1 },
  { name: "owned-empty", scope: "owned", operation: "empty", batch: 1 },
  { name: "owned-create-1", scope: "owned", operation: "create", batch: 1 },
  { name: "owned-create-10", scope: "owned", operation: "create", batch: 10 },
  { name: "owned-update-1", scope: "owned", operation: "update", batch: 1 },
  { name: "owned-update-10", scope: "owned", operation: "update", batch: 10 },
  { name: "adopted-empty", scope: "adopted", operation: "empty", batch: 1 },
  { name: "adopted-create-1", scope: "adopted", operation: "create", batch: 1 },
  {
    name: "adopted-create-10",
    scope: "adopted",
    operation: "create",
    batch: 10,
  },
  { name: "adopted-update-1", scope: "adopted", operation: "update", batch: 1 },
  {
    name: "adopted-update-10",
    scope: "adopted",
    operation: "update",
    batch: 10,
  },
  {
    name: "adopted-guarded-update-1",
    scope: "adopted",
    operation: "guarded-update",
    batch: 1,
  },
  { name: "edge-batch-1", scope: "root", operation: "edges", batch: 1 },
  { name: "edge-batch-10", scope: "root", operation: "edges", batch: 10 },
  { name: "edge-batch-50", scope: "root", operation: "edges", batch: 50 },
  { name: "edge-batch-500", scope: "root", operation: "edges", batch: 500 },
];

function select(raw, supported, option) {
  const selected = raw === "all" ? supported : raw.split(",");
  assert(
    selected.every((value) => supported.includes(value)),
    `Invalid --${option} value ${raw}`,
  );
  assert.equal(
    new Set(selected).size,
    selected.length,
    `Repeated --${option} value`,
  );
  return selected;
}

function integer(raw, minimum, option) {
  const value = Number(raw);
  assert(
    Number.isSafeInteger(value) && value >= minimum,
    `Invalid --${option} value ${raw}`,
  );
  return value;
}

const { values } = parseArgs({
  options: {
    "package-dir": { type: "string" },
    revision: { type: "string" },
    engines: { type: "string", default: "sqlite-memory" },
    workloads: { type: "string", default: "all" },
    history: { type: "string", default: "all" },
    operations: { type: "string", default: "500" },
    warmups: { type: "string", default: "3" },
    samples: { type: "string", default: "7" },
    latency: { type: "boolean", default: false },
    "sql-counts": { type: "boolean", default: false },
    "negative-control": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  console.log(`node write-matrix.mjs [--package-dir=path] [--revision=sha]
  [--engines=${ENGINES.join(",")}|all] [--history=off,on|all]
  [--workloads=${WORKLOADS.map(({ name }) => name).join(",")}|all]
  [--operations=500] [--warmups=3] [--samples=7] [--latency] [--sql-counts]
  [--negative-control]
PostgreSQL uses POSTGRES_URL. Each selected case emits one timing row per sample.
--latency adds invocation percentiles. --sql-counts emits a separate untimed pass.`);
  process.exit(0);
}

const engines = select(values.engines, ENGINES, "engines");
const workloadNames = select(
  values.workloads,
  WORKLOADS.map(({ name }) => name),
  "workloads",
);
const histories = select(values.history, ["off", "on"], "history");
const operations = integer(values.operations, 1, "operations");
const warmups = integer(values.warmups, 0, "warmups");
const samples = integer(values.samples, 1, "samples");
const pgUrl = process.env.POSTGRES_URL;
assert(
  !engines.includes("postgres") || pgUrl,
  "--engines=postgres requires POSTGRES_URL",
);
assert(
  !values["negative-control"] ||
    workloadNames.some(
      (name) =>
        WORKLOADS.find((row) => row.name === name).operation !== "empty",
    ),
  "The negative control requires a write workload",
);

const packageManifest =
  values["package-dir"] === undefined ?
    undefined
  : resolve(values["package-dir"], "package.json");
const manifest =
  packageManifest === undefined ? undefined : (
    JSON.parse(await readFile(packageManifest, "utf8"))
  );
const require = createRequire(packageManifest ?? import.meta.url);
const { z } = require("zod");

function observeMethod(target, method, before) {
  const original = target[method];
  assert.equal(typeof original, "function", `Driver hook missing: ${method}`);
  const descriptor = Object.getOwnPropertyDescriptor(target, method);
  target[method] = function (...args) {
    before(this, args[0]);
    return original.apply(this, args);
  };
  return () => {
    if (descriptor === undefined) delete target[method];
    else Object.defineProperty(target, method, descriptor);
  };
}

function transactionControl(sql) {
  const words = sql.slice(0, 64).trimStart().toUpperCase().split(/\s+|;/, 4);
  switch (words[0]) {
    case "BEGIN":
      return "begin";
    case "START":
      return words[1] === "TRANSACTION" ? "begin" : undefined;
    case "COMMIT":
    case "END":
      return "commit";
    case "ROLLBACK":
      return words.includes("TO") ? "rollbackTo" : "rollback";
    case "SAVEPOINT":
      return "savepoint";
    case "RELEASE":
      return "release";
    case "SET":
      return words[1] === "TRANSACTION" ? "setTransaction" : undefined;
    default:
      return undefined;
  }
}

function createSqlCounter() {
  let counts;
  return {
    start() {
      counts = { total: 0, byDispatch: {}, transactionControl: {} };
    },
    stop() {
      const result = counts;
      counts = undefined;
      return result;
    },
    record(dispatch, control) {
      if (counts === undefined) return;
      counts.total++;
      counts.byDispatch[dispatch] = (counts.byDispatch[dispatch] ?? 0) + 1;
      if (control !== undefined)
        counts.transactionControl[control] =
          (counts.transactionControl[control] ?? 0) + 1;
    },
  };
}

function tapSqlite(client, counter) {
  const prototype = Object.getPrototypeOf(client.prepare("SELECT 1"));
  const restore = [];
  try {
    for (const method of ["run", "get", "all", "iterate"]) {
      restore.push(
        observeMethod(prototype, method, (statement) => {
          if (statement.database === client)
            counter.record(
              `statement.${method}`,
              transactionControl(statement.source),
            );
        }),
      );
    }
    restore.push(
      observeMethod(client, "exec", (_client, sql) => {
        counter.record("exec", transactionControl(sql));
      }),
    );
  } catch (error) {
    for (const detach of restore) detach();
    throw error;
  }
  return () => {
    for (const detach of restore) detach();
  };
}

function tapPglite(client, counter) {
  let parsedControl;
  // Observe the PostgreSQL messages sent into WASM, including commands
  // generated internally by PGlite's transaction callback.
  return observeMethod(client, "execProtocolRawSync", (_client, message) => {
    const type = message[0];
    if (type === 0x45) {
      counter.record("execute", parsedControl);
    } else if (type === 0x51) {
      counter.record("query", protocolTransactionControl(message, 5));
    } else if (type === 0x50) {
      assert.equal(
        message.indexOf(0, 5),
        5,
        "Expected PGlite to use unnamed statements",
      );
      parsedControl = protocolTransactionControl(message, 6);
    }
  });
}

function protocolTransactionControl(message, start) {
  const end = message.indexOf(0, start);
  const prefix = Buffer.from(
    message.subarray(start, Math.min(end, start + 64)),
  );
  return transactionControl(prefix.toString("utf8"));
}

function tapPostgres(pool, counter) {
  // A pool's connect event fires before the connection is checked out.
  pool.on("connect", ({ connection }) => {
    observeMethod(connection, "query", (_connection, sql) => {
      counter.record("query", transactionControl(sql));
    });
    observeMethod(connection, "execute", () => {
      counter.record("execute");
    });
  });
}

async function adapter(entry) {
  if (manifest === undefined)
    return import(entry === "." ? PACKAGE : `${PACKAGE}${entry.slice(1)}`);
  const target = manifest.exports[entry].import;
  assert.equal(typeof target, "string", `Missing ESM package export ${entry}`);
  return import(pathToFileURL(resolve(values["package-dir"], target)).href);
}

const core = await adapter(".");
const User = core.defineNode("User", {
  schema: z.object({ name: z.string(), city: z.string(), bio: z.string() }),
});
const follows = core.defineEdge("follows");
const graph = core.defineGraph({
  id: "release_write_comparison",
  nodes: { User: { type: User } },
  edges: { follows: { type: follows, from: [User], to: [User] } },
});

async function openSqlite(engine, counter) {
  const { createLocalSqliteBackend } = await adapter(SQLITE);
  const dir =
    engine === "sqlite-file" ?
      await mkdtemp(join(tmpdir(), "typegraph-write-"))
    : undefined;
  try {
    const { backend, db } = createLocalSqliteBackend(
      dir === undefined ? {} : { path: join(dir, "bench.db") },
    );
    const client = db.$client;
    const detach =
      counter === undefined ? undefined : tapSqlite(client, counter);
    return {
      backend,
      adoption: "caller-owned BEGIN IMMEDIATE",
      async external(run) {
        client.exec("BEGIN IMMEDIATE");
        try {
          const value = await run(db);
          client.exec("COMMIT");
          return value;
        } catch (error) {
          if (client.inTransaction) client.exec("ROLLBACK");
          throw error;
        }
      },
      async close() {
        try {
          detach?.();
          await backend.close();
        } finally {
          if (dir !== undefined) await rm(dir, { recursive: true });
        }
      },
    };
  } catch (error) {
    if (dir !== undefined) await rm(dir, { recursive: true });
    throw error;
  }
}

async function openPglite(counter) {
  const { createLocalPgliteBackend } = await adapter(PGLITE);
  const { backend, db, client } = await createLocalPgliteBackend({
    vector: false,
  });
  const detach = counter === undefined ? undefined : tapPglite(client, counter);
  return {
    backend,
    adoption: "caller-owned Drizzle transaction",
    external: (run) => db.transaction(run),
    close() {
      detach?.();
      return backend.close();
    },
  };
}

async function openPostgres(counter) {
  const { Pool } = require("pg");
  const { drizzle } = require("drizzle-orm/node-postgres");
  const { createPostgresBackend } = await adapter(POSTGRES);
  const schema = `tg_write_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: pgUrl, max: 1 });
  let pool;
  let created = false;
  async function close() {
    try {
      await pool?.end();
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  }
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    pool = new Pool({
      connectionString: pgUrl,
      max: 2,
      options: `-c search_path=${schema},public`,
    });
    if (counter !== undefined) tapPostgres(pool, counter);
    const backend = createPostgresBackend(drizzle(pool), { vector: false });
    await backend.bootstrapTables();
    return {
      backend,
      adoption: "backend-witnessed transactionWithNative",
      external: (run) =>
        backend.transactionWithNative((_target, native) => run(native)),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function openBackend(engine, counter) {
  switch (engine) {
    case "sqlite-memory":
    case "sqlite-file":
      return openSqlite(engine, counter);
    case "pglite":
      return openPglite(counter);
    case "postgres":
      return openPostgres(counter);
    default:
      throw new Error(`Unsupported engine ${engine}`);
  }
}

function props(name) {
  return { name, city: ORIGINAL_CITY, bio: BIO };
}

async function runSequence(target, rows, operation) {
  const collection = target.nodes.User;
  const output = [];
  for (const row of rows) {
    switch (operation) {
      case "create":
        output.push(await collection.create(row));
        break;
      case "update":
        output.push(await collection.update(row, PATCH));
        break;
      case "guarded-update":
      case "guard-miss":
        output.push(
          await collection.compareAndSet(row, {
            expected: {
              city: operation === "guard-miss" ? "Chicago" : ORIGINAL_CITY,
            },
            patch: PATCH,
          }),
        );
        break;
      default:
        assert.equal(operation, "empty");
        output.push(undefined);
    }
  }
  return output;
}

async function prepare(store, workload, rows, window) {
  const { operation, batch } = workload;
  if (operation === "empty")
    return Array.from({ length: rows }, () => [undefined]);
  const inputs = Array.from({ length: rows }, (_, index) =>
    props(`window-${window}-user-${index}`),
  );
  let entries;
  switch (operation) {
    case "create":
      entries = inputs;
      break;
    case "edges": {
      const [source, ...targets] = await store.nodes.User.bulkCreate([
        { props: props(`window-${window}-source`) },
        ...inputs.map((input) => ({ props: input })),
      ]);
      entries = targets.map((target) => ({
        from: { kind: "User", id: source.id },
        to: { kind: "User", id: target.id },
        props: {},
      }));
      break;
    }
    default: {
      const seeded = await store.nodes.User.bulkCreate(
        inputs.map((input) => ({ props: input })),
      );
      entries = seeded.map(({ id }) => id);
    }
  }
  return Array.from({ length: rows / batch }, (_, index) =>
    entries.slice(index * batch, (index + 1) * batch),
  );
}

async function invoke(resources, store, history, workload, batch) {
  const work = (target) =>
    workload.operation === "edges" ?
      target.edges.follows.bulkCreate(batch)
    : runSequence(target, batch, workload.operation);
  switch (workload.scope) {
    case "root":
      return work(store);
    case "owned":
      return store.transaction(work);
    case "adopted":
      return resources.external(async (native) => {
        if (!history) return work(store.withTransaction(native));
        const outcome = await store.withRecordedTransaction(native, work);
        return outcome.result;
      });
    default:
      throw new Error(`Unsupported scope ${workload.scope}`);
  }
}

async function assertHistory(store) {
  const { id } = await store.nodes.User.create(props("history-check"));
  const before = await store.recordedNow();
  await store.nodes.User.update(id, PATCH);
  const after = await store.recordedNow();
  assert(
    before !== undefined && after !== undefined && before !== after,
    "History verification write must publish a recorded revision",
  );
  assert.equal(
    (await store.asOfRecorded(before).nodes.User.getById(id)).city,
    ORIGINAL_CITY,
  );
  assert.equal(
    (await store.asOfRecorded(after).nodes.User.getById(id)).city,
    PATCH.city,
  );
}

async function verifyWindow(
  store,
  workload,
  rows,
  expectedCount,
  history,
  before,
  resultCount,
  lastInput,
  lastOutput,
) {
  const { operation } = workload;
  assert.equal(
    resultCount,
    rows,
    `Incomplete workload ${workload.name}: observed ${resultCount} of ${rows} results`,
  );
  const edges = operation === "edges";
  const collection = edges ? store.edges.follows : store.nodes.User;
  assert.equal(
    await collection.count(),
    expectedCount,
    `${workload.name} final row count`,
  );
  const writes = operation !== "empty" && operation !== "guard-miss";
  const after = history ? await store.recordedNow() : undefined;
  if (history) {
    if (writes)
      assert(
        after !== undefined && after !== before,
        `${workload.name} did not advance recorded history`,
      );
    else
      assert.equal(
        after,
        before,
        `${workload.name} unexpectedly advanced recorded history`,
      );
  }
  if (operation === "empty") return;
  const creates = operation === "create" || edges;
  const id = creates ? lastOutput.id : lastInput;
  const latest = await collection.getById(id);
  assert(latest !== undefined, `${workload.name} final row absent`);
  if (!edges) {
    const city =
      operation === "create" || operation === "guard-miss" ?
        ORIGINAL_CITY
      : PATCH.city;
    assert.equal(latest.city, city, `${workload.name} current city`);
    if (operation === "guarded-update" || operation === "guard-miss")
      assert.equal(lastOutput, writes);
  }
  if (history) {
    const getAt = (anchor) => {
      const view = store.asOfRecorded(anchor);
      return edges ?
          view.edges.follows.getById(id)
        : view.nodes.User.getById(id);
    };
    const old = await getAt(before);
    if (creates)
      assert.equal(
        old,
        undefined,
        `${workload.name} row appeared before commit`,
      );
    else assert.equal(old?.city, ORIGINAL_CITY);
    const recorded = await getAt(after);
    assert(recorded !== undefined, `${workload.name} recorded row absent`);
    if (!edges)
      assert.equal(
        recorded.city,
        latest.city,
        `${workload.name} recorded city`,
      );
  }
}

const gcEntries = [];
const gcObserver = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) gcEntries.push(entry);
});
gcObserver.observe({ entryTypes: ["gc"] });
const readCpu =
  process.threadCpuUsage?.bind(process) ?? process.cpuUsage.bind(process);
const cpuScope =
  process.threadCpuUsage === undefined ? "process" : "main-thread";
let negativePending = values["negative-control"];

function summarizeLatency(milliseconds) {
  milliseconds.sort((left, right) => left - right);
  const at = (fraction) =>
    milliseconds[Math.ceil(milliseconds.length * fraction) - 1];
  return {
    count: milliseconds.length,
    min: milliseconds[0],
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: milliseconds.at(-1),
  };
}

async function run(engine, workload, history, countSql) {
  const counter = countSql ? createSqlCounter() : undefined;
  const resources = await openBackend(engine, counter);
  const rows = Math.ceil(operations / workload.batch) * workload.batch;
  const options = {
    ...(history ? { history: true } : {}),
    queryDefaults: { traversalExpansion: "none" },
  };
  try {
    let store;
    if (workload.operation === "edges") {
      [store] = await core.createStoreWithSchema(
        graph,
        resources.backend,
        options,
      );
    } else {
      const factory =
        workload.scope === "adopted" ?
          core.createAdapterStore
        : core.createStore;
      store = factory(graph, resources.backend, options);
    }
    if (history) await assertHistory(store);
    for (let window = -warmups; window < samples; window++) {
      const groups = await prepare(store, workload, rows, window);
      const before = history ? await store.recordedNow() : undefined;
      const beforeCount = await (
        workload.operation === "edges" ?
          store.edges.follows
        : store.nodes.User).count();
      const expectedCount =
        beforeCount +
        (["create", "edges"].includes(workload.operation) ? rows : 0);
      const skip = negativePending && workload.operation !== "empty";
      negativePending &&= !skip;
      const work = skip ? groups.slice(0, -1) : groups;
      if (!countSql) {
        await setImmediate();
        gcEntries.length = 0;
      }
      let lastOutput;
      let resultCount = 0;
      const latency =
        !countSql && values.latency && window >= 0 ? [] : undefined;
      if (window >= 0) counter?.start();
      const started = countSql ? undefined : performance.now();
      const startedCpu = countSql ? undefined : readCpu();
      if (latency === undefined) {
        for (const group of work) {
          const output = await invoke(
            resources,
            store,
            history,
            workload,
            group,
          );
          resultCount += output.length;
          lastOutput = output.at(-1);
        }
      } else {
        for (const group of work) {
          const invokedAt = performance.now();
          const output = await invoke(
            resources,
            store,
            history,
            workload,
            group,
          );
          latency.push(performance.now() - invokedAt);
          resultCount += output.length;
          lastOutput = output.at(-1);
        }
      }
      const cpu = countSql ? undefined : readCpu(startedCpu);
      const ended = countSql ? undefined : performance.now();
      const sqlCounts = counter?.stop();
      if (!countSql) {
        await setImmediate();
        await setImmediate();
      }
      const measuredGc = gcEntries.filter(
        ({ startTime }) => startTime >= started && startTime < ended,
      );
      const gcKinds = {};
      for (const entry of measuredGc) {
        const kind = entry.detail.kind;
        gcKinds[kind] = (gcKinds[kind] ?? 0) + 1;
      }
      await verifyWindow(
        store,
        workload,
        rows,
        expectedCount,
        history,
        before,
        resultCount,
        groups.at(-1).at(-1),
        lastOutput,
      );
      if (window >= 0) {
        console.log(
          JSON.stringify({
            revision: values.revision,
            package: manifest?.version,
            node: process.versions.node,
            engine,
            workload: workload.name,
            adoption:
              workload.scope === "adopted" ? resources.adoption : undefined,
            history,
            window,
            rows,
            invocations: groups.length,
            batch: workload.batch,
            cpuScope: countSql ? undefined : cpuScope,
            cpu,
            elapsedMilliseconds: countSql ? undefined : ended - started,
            invocationLatencyMilliseconds:
              latency === undefined ? undefined : summarizeLatency(latency),
            sqlCounts,
            gc:
              countSql ? undefined : (
                {
                  count: measuredGc.length,
                  milliseconds: measuredGc.reduce(
                    (total, entry) => total + entry.duration,
                    0,
                  ),
                  kinds: gcKinds,
                }
              ),
          }),
        );
      }
    }
  } finally {
    await resources.close();
  }
}

async function runMatrix(countSql) {
  for (const engine of engines) {
    for (const name of workloadNames) {
      const workload = WORKLOADS.find((row) => row.name === name);
      for (const history of histories)
        await run(engine, workload, history === "on", countSql);
    }
  }
}

try {
  await runMatrix(false);
} finally {
  gcObserver.disconnect();
  gcEntries.length = 0;
}
if (values["sql-counts"]) await runMatrix(true);
