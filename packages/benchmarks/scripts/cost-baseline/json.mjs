/**
 * How often one Store operation serializes and parses JSON, and how many
 * characters pass through, on in-memory SQLite and on PostgreSQL:
 *   node json.mjs <packageDirectory> <sqlite|postgres> <bytes> [--callers]
 * `perDocument` divides the characters by the size of the documents the
 * operation handles, so 1.0 is one pass over each document.
 */
import path from "node:path";

import {
  createIds,
  defineCostGraph,
  loadPackage,
  seed,
  userProps,
  WORKLOADS,
} from "./workloads.mjs";

const [directory, engine, bytesArgument, flag] = process.argv.slice(2);
const bytes = Number(bytesArgument);
const { stringify, parse } = JSON;
const totals = { stringify: [0, 0], parse: [0, 0] };
let callers = new Map();
let counting = false;
function count(kind, text) {
  if (!counting) return;
  const size = text?.length ?? 0;
  totals[kind][0] += 1;
  totals[kind][1] += size;
  if (flag !== "--callers") return;
  const frames = new Error("caller").stack
    .split("\n")
    .slice(3, 9)
    .map((line) => {
      const [, name = "?"] = /at (?:async )?(\S+) \(/.exec(line) ?? [];
      return name === "?" ? path.basename(line.trim()) : name;
    });
  const key = `${kind} ${frames.join(" < ")}`;
  const [calls, characters] = callers.get(key) ?? [0, 0];
  callers.set(key, [calls + 1, characters + size]);
}

// Installed before the package and its drivers load: a driver may keep its own
// reference to `JSON.parse`.
JSON.stringify = (...args) => {
  const text = stringify(...args);
  count("stringify", text);
  return text;
};
JSON.parse = (...args) => {
  count("parse", args[0]);
  return parse(...args);
};

const loaded = await loadPackage(directory);
const { require, load, core } = loaded;
const OPERATIONS = 20;
const document = JSON.stringify(userProps(bytes)).length;

async function openDatabase() {
  if (engine === "sqlite") {
    const Database = require("better-sqlite3");
    const { drizzle } = require("drizzle-orm/better-sqlite3");
    const { createSqliteBackend } = await load("./adapters/drizzle/sqlite");
    const sqlite = new Database(":memory:");
    return {
      backend: createSqliteBackend(drizzle(sqlite)),
      close: () => sqlite.close(),
    };
  }
  const pg = require("pg");
  const { drizzle } = require("drizzle-orm/node-postgres");
  const { createPostgresBackend } = await load("./adapters/drizzle/postgres");
  const name = `cost_json_${process.pid}`;
  const url = new URL(process.env.POSTGRES_URL);
  const admin = new pg.Client(url.href);
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.href, max: 2 });
  return {
    backend: createPostgresBackend(drizzle(pool)),
    close: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}

for (const history of [false, true])
  for (const [workload, { store: call, rows = 1 }] of Object.entries(
    WORKLOADS,
  )) {
    if (rows > 100 || (flag === "--callers" && rows > 1)) continue;
    const { backend, close } = await openDatabase();
    const [store] = await core.createStoreWithSchema(
      defineCostGraph(loaded),
      backend,
      history ? { history: true } : {},
    );
    await seed(store, { bytes, consumed: 2 * OPERATIONS, workload });
    const context = { store, bytes, id: createIds() };
    for (let index = 0; index < OPERATIONS; index += 1)
      await call(context, index);
    for (const total of Object.values(totals)) total.fill(0);
    callers = new Map();
    counting = true;
    for (let index = 0; index < OPERATIONS; index += 1)
      await call(context, OPERATIONS + index);
    counting = false;
    const perOperation = (kind) => {
      const [calls, characters] = totals[kind];
      return {
        calls: calls / OPERATIONS,
        perDocument: Number(
          (characters / OPERATIONS / Math.max(1, rows) / document).toFixed(2),
        ),
      };
    };
    console.log(
      stringify({
        part: "json",
        engine,
        workload,
        history,
        bytes,
        stringify: perOperation("stringify"),
        parse: perOperation("parse"),
      }),
    );
    for (const [key, [calls, characters]] of [...callers].sort(
      (left, right) => right[1][1] - left[1][1],
    ))
      console.log(
        `    ${calls / OPERATIONS}x ${Math.round(characters / OPERATIONS)}ch ${key}`,
      );
    await close();
  }
