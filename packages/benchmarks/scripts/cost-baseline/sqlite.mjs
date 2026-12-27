/**
 * One layer of one workload on in-memory SQLite, in a process of its own:
 *   node --expose-gc sqlite.mjs <packageDirectory> <workload> <layer> <bytes>
 * Prints one JSON line. `run.mjs` starts the whole matrix.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { PerformanceObserver, performance } from "node:perf_hooks";

import {
  createIds,
  defineCostGraph,
  GRAPH_ID,
  loadPackage,
  median,
  seed,
  WORKLOADS,
} from "./workloads.mjs";

const [directory, workload, layer, bytesArgument] = process.argv.slice(2);
const bytes = Number(bytesArgument);
const {
  store: storeCall,
  native,
  backend: backendCall,
  rows = 1,
} = WORKLOADS[workload];
const history = layer.startsWith("history");
const replays = layer.endsWith("equivalent");

const loaded = await loadPackage(directory);
const { require, load, core } = loaded;
const Database = require("better-sqlite3");
const { drizzle } = require("drizzle-orm/better-sqlite3");
const { createSqliteBackend } = await load("./adapters/drizzle/sqlite");
const graph = defineCostGraph(loaded);

let instructions = () => -1;
if (process.env.INSTRUCTIONS_ADDON !== undefined)
  instructions = createRequire(import.meta.url)(
    path.resolve(process.env.INSTRUCTIONS_ADDON),
  );

const scale = Math.max(1, rows) * Math.max(1, bytes / 4096);
const WINDOWS = 3;
const PER_WINDOW = Math.max(8, Math.ceil(1000 / scale));
const WARMUP = Math.max(20, Math.ceil(2000 / scale));
const MEMORY_OPERATIONS = Math.max(4, Math.ceil(200 / scale));
const TOTAL = WARMUP + WINDOWS * PER_WINDOW + 2 * MEMORY_OPERATIONS + 11;

async function openStore(sqlite) {
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite);
  const backend = createSqliteBackend(db);
  const [store] = await core.createStoreWithSchema(
    graph,
    backend,
    history ? { history: true } : {},
  );
  return { backend, store };
}

function nativeSql(sqlite) {
  const cache = new Map();
  const prepare = (text) => {
    let statement = cache.get(text);
    if (statement === undefined)
      cache.set(text, (statement = sqlite.prepare(text)));
    return statement;
  };
  const insertNode = (kind, id, props, at) =>
    prepare(
      `INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at)
       VALUES ('${GRAPH_ID}', ?, ?, ?, 1, ?, ?, ?) RETURNING *`,
    ).get(kind, id, props, at, at, at);
  const inTransaction = (run) => {
    prepare("BEGIN").run();
    const result = run();
    prepare("COMMIT").run();
    return result;
  };
  return {
    insertNode,
    insertNodes: (ids, props, at) =>
      inTransaction(() => ids.map((id) => insertNode("User", id, props, at))),
    insertClaimedNode: (kind, id, props, at, key) =>
      inTransaction(() => {
        prepare(
          `INSERT INTO typegraph_node_uniques (graph_id, node_kind, constraint_name, key, node_id, concrete_kind)
           VALUES ('${GRAPH_ID}', ?, 'email', ?, ?, ?)`,
        ).run(kind, key, id, kind);
        return insertNode(kind, id, props, at);
      }),
    updateNode: (id, props, at) =>
      prepare(
        `UPDATE typegraph_nodes SET props = ?, version = version + 1, updated_at = ?
         WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = ? AND deleted_at IS NULL RETURNING *`,
      ).get(props, at, id),
    compareAndSet: (id, expected, next, at) =>
      prepare(
        `UPDATE typegraph_nodes SET props = json_set(props, '$.city', ?), version = version + 1, updated_at = ?
         WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = ? AND deleted_at IS NULL AND props ->> '$.city' = ?`,
      ).run(next, at, id, expected),
    deleteNode: (id, at) =>
      prepare(
        `UPDATE typegraph_nodes SET deleted_at = ?
         WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = ? AND deleted_at IS NULL`,
      ).run(at, id),
    insertEdge: (id, from, to, props, at) =>
      prepare(
        `INSERT INTO typegraph_edges (graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, valid_from, created_at, updated_at)
         VALUES ('${GRAPH_ID}', ?, 'follows', 'User', ?, 'User', ?, ?, ?, ?, ?) RETURNING *`,
      ).get(id, from, to, props, at, at, at),
    deleteEdge: (id, at) =>
      prepare(
        `UPDATE typegraph_edges SET deleted_at = ? WHERE graph_id = '${GRAPH_ID}' AND id = ? AND deleted_at IS NULL`,
      ).run(at, id),
    getNode: (id) =>
      prepare(
        `SELECT * FROM typegraph_nodes WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = ? AND deleted_at IS NULL`,
      ).get(id),
    edgesFrom: (id) =>
      prepare(
        `SELECT * FROM typegraph_edges WHERE graph_id = '${GRAPH_ID}' AND from_kind = 'User' AND from_id = ? AND kind = 'follows' AND deleted_at IS NULL`,
      ).all(id),
    async transaction(run) {
      prepare("BEGIN").run();
      await run();
      prepare("COMMIT").run();
    },
  };
}

/**
 * Records every call into better-sqlite3, from its own prototypes, so that no
 * code of the Store's path is replaced by the recording.
 */
function recordDriver(sqlite) {
  const calls = [];
  const statementPrototype = Object.getPrototypeOf(sqlite.prepare("SELECT 1"));
  const restores = [];
  const modes = new WeakMap();
  const patch = (target, name, wrap) => {
    const original = target[name];
    target[name] = wrap(original);
    restores.push(() => {
      target[name] = original;
    });
  };
  for (const method of ["raw", "pluck", "expand", "safeIntegers"])
    patch(
      statementPrototype,
      method,
      (original) =>
        function (toggle = true) {
          modes.set(this, { ...modes.get(this), [method]: toggle });
          return original.call(this, toggle);
        },
    );
  for (const method of ["run", "get", "all"])
    patch(
      statementPrototype,
      method,
      (original) =>
        function (...parameters) {
          calls.push({
            method,
            text: this.source,
            modes: modes.get(this) ?? {},
            parameters,
          });
          return original.apply(this, parameters);
        },
    );
  patch(
    Object.getPrototypeOf(sqlite),
    "exec",
    (original) =>
      function (text) {
        calls.push({ method: "exec", text });
        return original.call(this, text);
      },
  );
  return {
    calls,
    stop: () => {
      for (const restore of restores) restore();
    },
  };
}

/** Turns recorded calls into bound functions on another copy of the database. */
function prepareReplay(sqlite, operations) {
  const statements = new Map();
  return operations.map((calls) =>
    calls.map((call) => {
      if (call.method === "exec") return () => sqlite.exec(call.text);
      const key = `${JSON.stringify(call.modes)}${call.text}`;
      let statement = statements.get(key);
      if (statement === undefined) {
        statement = sqlite.prepare(call.text);
        for (const [mode, toggle] of Object.entries(call.modes))
          statement[mode](toggle);
        statements.set(key, statement);
      }
      const { method, parameters } = call;
      return () => statement[method](...parameters);
    }),
  );
}

const source = new Database(":memory:");
{
  const { store } = await openStore(source);
  await seed(store, { bytes, consumed: TOTAL, workload });
}
const seeded = source.serialize();
source.close();

const context = { bytes, id: createIds("new") };
let next = 0;
let operation;
let cold;

const measureFirst = async () => {
  const costs = [];
  for (let index = 0; index < 11; index += 1) {
    const instructionsBefore = instructions();
    const before = performance.now();
    await operation(next++);
    costs.push({
      microseconds: (performance.now() - before) * 1000,
      kiloinstructions: (instructions() - instructionsBefore) / 1000,
    });
  }
  return { first: costs[0], tenth: costs[10] };
};

if (replays) {
  const sqlite = new Database(seeded);
  const { store, backend } = await openStore(sqlite);
  Object.assign(context, { store, backend });
  const recorded = WINDOWS * PER_WINDOW + 2 * MEMORY_OPERATIONS + 11;
  for (; next < WARMUP; next += 1) await storeCall(context, next);
  const start = sqlite.serialize();
  const operations = [];
  const recorder = recordDriver(sqlite);
  for (let index = 0; index < recorded; index += 1) {
    await storeCall(context, next + index);
    operations.push(recorder.calls.splice(0));
  }
  recorder.stop();
  // One whole replay warms the driver's code; the measured one starts afresh.
  for (const run of prepareReplay(new Database(start), operations))
    for (const call of run) call();
  const replay = prepareReplay(new Database(start), operations);
  next = 0;
  operation = (index) => {
    for (const call of replay[index]) call();
  };
  context.statements = operations[0].length;
} else {
  const sqlite = new Database(seeded);
  Object.assign(context, await openStore(sqlite), { sql: nativeSql(sqlite) });
  const call =
    layer === "native" ? native
    : layer === "backend" ? backendCall
    : storeCall;
  operation = (index) => call(context, index);
  cold = await measureFirst();
  for (let index = 0; index < WARMUP; index += 1) await operation(next++);
}

const windows = [];
for (let window = 0; window < WINDOWS; window += 1) {
  globalThis.gc();
  const cpuBefore = process.cpuUsage();
  const instructionsBefore = instructions();
  const before = performance.now();
  for (let index = 0; index < PER_WINDOW; index += 1) await operation(next++);
  const wall = performance.now() - before;
  const counted = instructions() - instructionsBefore;
  const cpu = process.cpuUsage(cpuBefore);
  windows.push({
    microseconds: (wall * 1000) / PER_WINDOW,
    cpuMicroseconds: (cpu.user + cpu.system) / PER_WINDOW,
    kiloinstructions: counted / 1000 / PER_WINDOW,
  });
}

// Allocation is the heap's growth across a stretch with no collection. The
// young generation is started large enough for that; a stretch that did
// collect reports nothing rather than an underestimate.
let collections = 0;
const observer = new PerformanceObserver((list) => {
  collections += list.getEntries().length;
});
observer.observe({ entryTypes: ["gc"] });
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
globalThis.gc();
await settle();
collections = 0;
const heapBefore = process.memoryUsage().heapUsed;
for (let index = 0; index < MEMORY_OPERATIONS; index += 1)
  await operation(next++);
const heapAfter = process.memoryUsage().heapUsed;
await settle();
const collected = collections > 0;
globalThis.gc();
const heapRetained = process.memoryUsage().heapUsed;

const of = (name) =>
  Number(median(windows.map((window) => window[name])).toFixed(2));
console.log(
  JSON.stringify({
    engine: "sqlite",
    workload,
    layer,
    bytes,
    rows,
    microseconds: of("microseconds"),
    cpuMicroseconds: of("cpuMicroseconds"),
    kiloinstructions: of("kiloinstructions"),
    allocatedBytes:
      collected ? undefined : (
        Math.round((heapAfter - heapBefore) / MEMORY_OPERATIONS)
      ),
    retainedBytes: Math.round((heapRetained - heapBefore) / MEMORY_OPERATIONS),
    ...(context.statements === undefined ?
      {}
    : { statements: context.statements }),
    ...(cold === undefined ? {} : { cold }),
  }),
);
