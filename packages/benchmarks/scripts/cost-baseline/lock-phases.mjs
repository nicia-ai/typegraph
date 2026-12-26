/**
 * Where a write with history spends its transaction, under contention:
 *   node lock-phases.mjs <packageDirectory> <workload> <scenario> <clients> [seconds]
 * `workload`: create | update | create-10; append `-plain` for history off.
 * `scenario`:
 *   independent  clients write their own rows of one graph
 *   conflicting  clients write the same row of one graph (update only)
 *   graphs       clients write their own rows of their own graph
 * Prints one JSON line. Phases are seen from the client, so each includes the
 * network time of the message that starts it and of the answer that ends it.
 */
import { performance } from "node:perf_hooks";

import { startRelay } from "./relay.mjs";
import {
  defineCostGraph,
  loadPackage,
  quantile,
  userProps,
} from "./workloads.mjs";

const [directory, workload, scenario, clientsArgument, secondsArgument = "3"] =
  process.argv.slice(2);
const clients = Number(clientsArgument);
const seconds = Number(secondsArgument);
const ONE_WAY = Number(process.env.ONE_WAY_MILLISECONDS ?? 0);
const history = !workload.endsWith("-plain");
const operationName = workload.replace("-plain", "");
const BYTES = 256;
const WARMUP_MILLISECONDS = 700;

const loaded = await loadPackage(directory);
const { require, load, core } = loaded;
const pg = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { createPostgresBackend } = await load("./adapters/drizzle/postgres");

/** The role a statement plays in a write transaction. */
function classify(text) {
  const start = text.trimStart().slice(0, 12).toLowerCase();
  if (start.startsWith("begin")) return "begin";
  if (start.startsWith("commit")) return "commit";
  if (start.startsWith("rollback")) return "rollback";
  if (text.includes('"graph_write_lock"')) return "lock";
  if (/recorded_commit|recorded_clock|"typegraph_recorded_/.test(text))
    return "flush";
  return "write";
}

const transactions = [];
let measuring = false;
/** Times each statement of each connection, without changing what is sent. */
function observeDriver() {
  const { prototype } = pg.Client;
  const original = prototype.query;
  prototype.query = function (config, ...rest) {
    const text = typeof config === "string" ? config : config.text;
    const role = classify(text);
    if (role === "begin")
      this.costTransaction = { opened: performance.now(), sent: {}, done: {} };
    const transaction = this.costTransaction;
    if (transaction !== undefined) {
      const at = performance.now();
      if (role === "write") transaction.sent.firstWrite ??= at;
      else transaction.sent[role] ??= at;
    }
    const answered = () => {
      if (transaction === undefined) return;
      transaction.done[role] = performance.now();
      if (role !== "commit") return;
      this.costTransaction = undefined;
      if (measuring) transactions.push(transaction);
    };
    const callback = rest.find((argument) => typeof argument === "function");
    if (callback !== undefined)
      return original.call(
        this,
        config,
        ...rest.map((argument) =>
          argument === callback ?
            (...result) => {
              answered();
              return callback(...result);
            }
          : argument,
        ),
      );
    const result = original.call(this, config, ...rest);
    if (typeof result?.then === "function") result.then(answered, answered);
    return result;
  };
}

const admin = new pg.Client({ connectionString: process.env.POSTGRES_URL });
await admin.connect();
const database = `cost_lock_${process.pid}`;
let relay;
let pool;
try {
  await admin.query(`CREATE DATABASE ${database}`);
  relay = await startRelay(process.env.POSTGRES_URL, ONE_WAY);
  const url = new URL(relay.url);
  url.pathname = `/${database}`;
  pool = new pg.Pool({ connectionString: url.href, max: clients });
  pool.on("error", () => {});
  const backend = createPostgresBackend(drizzle(pool), { vector: false });
  await backend.bootstrapTables();
  const openGraph = async (id) => {
    const [store] = await core.createStoreWithSchema(
      core.defineGraph({ ...defineCostGraph(loaded), id }),
      backend,
      history ? { history: true } : {},
    );
    return store;
  };
  const shared = scenario === "graphs" ? undefined : await openGraph("cost");
  const sharedRow = await shared?.nodes.User.create(userProps(BYTES));
  const operations = [];
  for (let client = 0; client < clients; client += 1) {
    const store = shared ?? (await openGraph(`cost${client}`));
    const row =
      scenario === "conflicting" ? sharedRow : (
        await store.nodes.User.create(userProps(BYTES))
      );
    let serial = 0;
    const calls = {
      create: () => store.nodes.User.create(userProps(BYTES)),
      update: () => store.nodes.User.update(row.id, { city: `c${serial++}` }),
      "create-10": () =>
        store.transaction(async (tx) => {
          for (let write = 0; write < 10; write += 1)
            await tx.nodes.User.create(userProps(BYTES));
        }),
    };
    operations.push(calls[operationName]);
  }

  observeDriver();
  const latencies = [];
  const failures = {};
  let stopped = false;
  const running = operations.map(async (operation) => {
    while (!stopped) {
      const before = performance.now();
      try {
        await operation();
        if (measuring) latencies.push(performance.now() - before);
      } catch (error) {
        if (measuring)
          failures[error.constructor.name] =
            (failures[error.constructor.name] ?? 0) + 1;
      }
    }
  });
  await new Promise((resolve) => setTimeout(resolve, WARMUP_MILLISECONDS));
  measuring = true;
  const start = performance.now();
  const cpuBefore = process.cpuUsage();
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  const wall = performance.now() - start;
  const cpu = process.cpuUsage(cpuBefore);
  measuring = false;
  const completed = latencies.length;
  stopped = true;
  await Promise.all(running);

  latencies.sort((left, right) => left - right);
  const at = (fraction) => Number(quantile(latencies, fraction)?.toFixed(2));
  const mean = (phase) => {
    const values = transactions
      .map((transaction) => phase(transaction))
      .filter((value) => Number.isFinite(value));
    if (values.length === 0) return undefined;
    return Number(
      (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(
        2,
      ),
    );
  };
  console.log(
    JSON.stringify({
      workload,
      scenario,
      clients,
      oneWayMilliseconds: ONE_WAY,
      perSecond: Number(((completed / wall) * 1000).toFixed(1)),
      p50: at(0.5),
      p95: at(0.95),
      p99: at(0.99),
      clientCpuShare: Number(
        ((cpu.user + cpu.system) / 1000 / wall).toFixed(2),
      ),
      failures,
      phases: {
        begin: mean(({ opened, done }) => done.begin - opened),
        beforeLock: mean(({ sent, done }) => sent.lock - done.begin),
        lockRequest: mean(({ sent, done }) => done.lock - sent.lock),
        writes: mean(({ sent, done }) => done.write - sent.firstWrite),
        flush: mean(({ sent, done }) => done.flush - sent.flush),
        commit: mean(({ sent, done }) => done.commit - sent.commit),
        held: mean(({ done }) => done.commit - done.lock),
      },
    }),
  );
} finally {
  await pool?.end();
  relay?.stop();
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.end();
}
