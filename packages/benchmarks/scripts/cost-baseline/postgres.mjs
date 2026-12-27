/**
 * One layer of one workload on server PostgreSQL, in a process of its own:
 *   node --expose-gc postgres.mjs <packageDirectory> <workload> <layer> <bytes>
 * Prints one JSON line. Needs `POSTGRES_URL` with a role that can create
 * databases, read server files and use pg_stat_statements (see README.md).
 */
import { performance } from "node:perf_hooks";

import { startRelay } from "./relay.mjs";
import {
  createIds,
  defineCostGraph,
  GRAPH_ID,
  loadPackage,
  quantile,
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
const ONE_WAY = Number(process.env.ONE_WAY_MILLISECONDS ?? 0);

const loaded = await loadPackage(directory);
const { require, load, core } = loaded;
const pg = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { createPostgresBackend } = await load("./adapters/drizzle/postgres");
const graph = defineCostGraph(loaded);

const scale = Math.max(1, rows / 10) * Math.max(1, bytes / 16_384);
const WARMUP = Math.max(20, Math.ceil(300 / scale));
const MEASURED = Math.max(20, Math.ceil(500 / scale));
const TOTAL = WARMUP + MEASURED + 1;

const admin = new pg.Client({ connectionString: process.env.POSTGRES_URL });
await admin.connect();
const seededName = `cost_${process.pid}`;
const copyName = `cost_${process.pid}_copy`;
const databaseUrl = (name, base = process.env.POSTGRES_URL) => {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.href;
};
const openPool = (url) => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  pool.on("error", () => {});
  return pool;
};
async function openStore(pool) {
  const backend = createPostgresBackend(drizzle(pool), { vector: false });
  await backend.bootstrapTables();
  const [store] = await core.createStoreWithSchema(
    graph,
    backend,
    history ? { history: true } : {},
  );
  return { backend, store };
}

function nativeSql(client) {
  const query = (name, text, values) => client.query({ name, text, values });
  const insertNode = async (kind, id, props, at) =>
    (
      await query(
        "insert_node",
        `INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at)
         VALUES ('${GRAPH_ID}', $1, $2, $3::jsonb, 1, $4::timestamptz, $4::timestamptz, $4::timestamptz) RETURNING *`,
        [kind, id, props, at],
      )
    ).rows[0];
  return {
    insertNode,
    insertNodes: async (ids, props, at) =>
      (
        await query(
          "insert_nodes",
          `INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at)
           SELECT '${GRAPH_ID}', 'User', input.id, input.props::jsonb, 1, $3::timestamptz, $3::timestamptz, $3::timestamptz
           FROM unnest($1::text[], $2::text[]) AS input(id, props) RETURNING *`,
          [ids, ids.map(() => props), at],
        )
      ).rows,
    insertClaimedNode: async (kind, id, props, at, key) =>
      (
        await query(
          "insert_claimed_node",
          `WITH claim AS (
             INSERT INTO typegraph_node_uniques (graph_id, node_kind, constraint_name, key, node_id, concrete_kind)
             VALUES ('${GRAPH_ID}', $1, 'email', $5, $2, $1)
           )
           INSERT INTO typegraph_nodes (graph_id, kind, id, props, version, valid_from, created_at, updated_at)
           VALUES ('${GRAPH_ID}', $1, $2, $3::jsonb, 1, $4::timestamptz, $4::timestamptz, $4::timestamptz) RETURNING *`,
          [kind, id, props, at, key],
        )
      ).rows[0],
    updateNode: async (id, props, at) =>
      (
        await query(
          "update_node",
          `UPDATE typegraph_nodes SET props = $1::jsonb, version = version + 1, updated_at = $2
           WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = $3 AND deleted_at IS NULL RETURNING *`,
          [props, at, id],
        )
      ).rows[0],
    compareAndSet: (id, expected, next, at) =>
      query(
        "compare_and_set",
        `UPDATE typegraph_nodes SET props = jsonb_set(props, '{city}', to_jsonb($1::text)), version = version + 1, updated_at = $2
         WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = $3 AND deleted_at IS NULL AND props ->> 'city' = $4`,
        [next, at, id, expected],
      ),
    deleteNode: (id, at) =>
      query(
        "delete_node",
        `UPDATE typegraph_nodes SET deleted_at = $1
         WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = $2 AND deleted_at IS NULL`,
        [at, id],
      ),
    insertEdge: async (id, from, to, props, at) =>
      (
        await query(
          "insert_edge",
          `INSERT INTO typegraph_edges (graph_id, id, kind, from_kind, from_id, to_kind, to_id, props, valid_from, created_at, updated_at)
           VALUES ('${GRAPH_ID}', $1, 'follows', 'User', $2, 'User', $3, $4::jsonb, $5::timestamptz, $5::timestamptz, $5::timestamptz) RETURNING *`,
          [id, from, to, props, at],
        )
      ).rows[0],
    deleteEdge: (id, at) =>
      query(
        "delete_edge",
        `UPDATE typegraph_edges SET deleted_at = $1 WHERE graph_id = '${GRAPH_ID}' AND id = $2 AND deleted_at IS NULL`,
        [at, id],
      ),
    getNode: async (id) =>
      (
        await query(
          "get_node",
          `SELECT * FROM typegraph_nodes WHERE graph_id = '${GRAPH_ID}' AND kind = 'User' AND id = $1 AND deleted_at IS NULL`,
          [id],
        )
      ).rows[0],
    edgesFrom: async (id) =>
      (
        await query(
          "edges_from",
          `SELECT * FROM typegraph_edges WHERE graph_id = '${GRAPH_ID}' AND from_kind = 'User' AND from_id = $1 AND kind = 'follows' AND deleted_at IS NULL`,
          [id],
        )
      ).rows,
    async transaction(run) {
      await client.query("BEGIN");
      await run();
      await client.query("COMMIT");
    },
  };
}

/**
 * Records what the Store hands the driver, and which answers had arrived when
 * it did, so that a replay sends together exactly what the Store sent together.
 */
function recordDriver() {
  const { prototype } = pg.Client;
  const original = prototype.query;
  let calls = [];
  let answered = 0;
  prototype.query = function (config, ...rest) {
    const callback = rest.find((argument) => typeof argument === "function");
    const values = rest.find((argument) => Array.isArray(argument));
    calls.push({
      config:
        typeof config === "string" ?
          { text: config, ...(values === undefined ? {} : { values }) }
        : {
            text: config.text,
            ...(config.name === undefined ? {} : { name: config.name }),
            ...((config.values ?? values) === undefined ?
              {}
            : { values: config.values ?? values }),
            ...(config.types === undefined ? {} : { types: config.types }),
            ...(config.rowMode === undefined ?
              {}
            : { rowMode: config.rowMode }),
          },
      after: answered,
    });
    const count = () => {
      answered += 1;
    };
    if (callback !== undefined)
      return original.apply(this, [
        config,
        ...rest.map((argument) =>
          argument === callback ?
            (...result) => {
              count();
              return callback(...result);
            }
          : argument,
        ),
      ]);
    const result = original.call(this, config, ...rest);
    if (typeof result?.then === "function") result.then(count, count);
    return result;
  };
  return {
    take() {
      const taken = calls;
      calls = [];
      answered = 0;
      return taken;
    },
    stop() {
      prototype.query = original;
    },
  };
}

const statementNames = new Map();
/**
 * With NAME_STATEMENTS=1 a replay names every parameterized statement the Store
 * sent unnamed, which shows what planning and parsing each one again costs.
 */
function withName(config) {
  if (
    process.env.NAME_STATEMENTS !== "1" ||
    config.name !== undefined ||
    config.values === undefined ||
    config.values.length === 0
  )
    return config;
  const name =
    statementNames.get(config.text) ?? `replay_${statementNames.size}`;
  statementNames.set(config.text, name);
  return { ...config, name };
}

async function replayOperation(client, calls) {
  const answers = [];
  for (const { config, after } of calls) {
    for (let index = 0; index < after; index += 1) await answers[index];
    answers.push(client.query(withName(config)));
  }
  await Promise.all(answers);
}

let relay;
try {
  await admin.query(`CREATE DATABASE ${seededName}`);
  {
    const pool = openPool(databaseUrl(seededName));
    const { store } = await openStore(pool);
    await seed(store, { bytes, consumed: TOTAL, workload });
    await pool.query("VACUUM ANALYZE");
    await pool.end();
  }

  const context = { bytes, id: createIds("new") };
  let operation;
  let pool;
  let client;
  relay = await startRelay(process.env.POSTGRES_URL, ONE_WAY);
  /** The bare layers speak to the server without a pool between. */
  const connectClient = async (name) => {
    client = new pg.Client({ connectionString: databaseUrl(name, relay.url) });
    // Dropping the databases after a failure ends this session; the failure
    // itself is what must be reported.
    client.on("error", () => {});
    await client.connect();
  };
  if (replays) {
    await admin.query(`CREATE DATABASE ${copyName} TEMPLATE ${seededName}`);
    const recordedPool = openPool(databaseUrl(seededName));
    Object.assign(context, await openStore(recordedPool));
    const recorder = recordDriver();
    const operations = [];
    for (let index = 0; index < TOTAL; index += 1) {
      await storeCall(context, index);
      operations.push(recorder.take());
    }
    recorder.stop();
    await recordedPool.end();
    await connectClient(copyName);
    context.statements = operations.at(-1).length;
    operation = (index) => replayOperation(client, operations[index]);
  } else if (layer === "native") {
    await connectClient(seededName);
    context.sql = nativeSql(client);
    operation = (index) => native(context, index);
  } else {
    pool = openPool(databaseUrl(seededName, relay.url));
    Object.assign(context, await openStore(pool));
    const call = layer === "backend" ? backendCall : storeCall;
    operation = (index) => call(context, index);
  }

  const measuredDatabase = replays ? copyName : seededName;
  const session = async () => {
    const { rows: backends } = await admin.query(
      `SELECT pid, pg_read_file('/proc/' || pid || '/schedstat') AS stat
       FROM pg_stat_activity WHERE datname = $1 AND backend_type = 'client backend'`,
      [measuredDatabase],
    );
    const { rows: totals } = await admin.query(
      `SELECT coalesce(sum(total_exec_time), 0)::float8 AS execution, coalesce(sum(total_plan_time), 0)::float8 AS planning
       FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = $1)`,
      [measuredDatabase],
    );
    return {
      cpu: backends.reduce(
        (sum, { stat }) => sum + Number(stat.split(" ")[0]) / 1e6,
        0,
      ),
      ...totals[0],
    };
  };

  let next = 0;
  await relay.counts();
  const coldBefore = performance.now();
  await operation(next++);
  const coldMilliseconds = performance.now() - coldBefore;
  const coldCounts = await relay.counts();
  for (let index = 0; index < WARMUP; index += 1) await operation(next++);

  globalThis.gc?.();
  await relay.counts();
  const serverBefore = await session();
  const cpuBefore = process.cpuUsage();
  const latencies = [];
  for (let index = 0; index < MEASURED; index += 1) {
    const before = performance.now();
    await operation(next++);
    latencies.push(performance.now() - before);
  }
  const cpu = process.cpuUsage(cpuBefore);
  const serverAfter = await session();
  const counts = await relay.counts();
  await pool?.end();
  await client?.end();

  latencies.sort((left, right) => left - right);
  const each = (total, digits = 3) =>
    Number((total / MEASURED).toFixed(digits));
  console.log(
    JSON.stringify({
      engine: "postgres",
      workload,
      layer,
      bytes,
      rows,
      oneWayMilliseconds: ONE_WAY,
      p50: Number(quantile(latencies, 0.5).toFixed(3)),
      p95: Number(quantile(latencies, 0.95).toFixed(3)),
      p99: Number(quantile(latencies, 0.99).toFixed(3)),
      exchanges: each(counts.exchanges, 2),
      sentBytes: each(counts.sent, 0),
      receivedBytes: each(counts.received, 0),
      clientCpuMilliseconds: each((cpu.user + cpu.system) / 1000),
      serverCpuMilliseconds: each(serverAfter.cpu - serverBefore.cpu),
      planningMilliseconds: each(serverAfter.planning - serverBefore.planning),
      executionMilliseconds: each(
        serverAfter.execution - serverBefore.execution,
      ),
      ...(context.statements === undefined ?
        {}
      : { statements: context.statements }),
      cold: {
        milliseconds: Number(coldMilliseconds.toFixed(3)),
        exchanges: coldCounts.exchanges,
      },
    }),
  );
} finally {
  relay?.stop();
  for (const name of [copyName, seededName])
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.end();
}
