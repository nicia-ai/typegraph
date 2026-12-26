/**
 * Where one Store workload spends its CPU time on in-memory SQLite, by package
 * and by function:
 *   node attribute.mjs <packageDirectory> <workload> [--history] [--top=12]
 * Only the measured calls are profiled, after a warm-up.
 */
import { Session } from "node:inspector/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  createIds,
  defineCostGraph,
  loadPackage,
  seed,
  WORKLOADS,
} from "./workloads.mjs";

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    history: { type: "boolean", default: false },
    top: { type: "string", default: "12" },
  },
});
const [directory, workload] = positionals;
const loaded = await loadPackage(directory);
const { require, load, core } = loaded;
const Database = require("better-sqlite3");
const { drizzle } = require("drizzle-orm/better-sqlite3");
const { createSqliteBackend } = await load("./adapters/drizzle/sqlite");
const { store: call, rows = 1 } = WORKLOADS[workload];
const calls = Math.max(20, Math.ceil(4000 / Math.max(1, rows)));
const bytes = 256;

const sqlite = new Database(":memory:");
const [store] = await core.createStoreWithSchema(
  defineCostGraph(loaded),
  createSqliteBackend(drizzle(sqlite)),
  options.history ? { history: true } : {},
);
await seed(store, { bytes, consumed: 2 * calls, workload });
const context = { store, bytes, id: createIds() };
for (let index = 0; index < calls; index += 1) await call(context, index);

const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.setSamplingInterval", { interval: 200 });
await session.post("Profiler.start");
for (let index = calls; index < 2 * calls; index += 1)
  await call(context, index);
const { profile } = await session.post("Profiler.stop");
sqlite.close();

function owner({ url, functionName }) {
  if (functionName === "(garbage collector)") return "garbage collection";
  const [, module] = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url) ?? [];
  if (module !== undefined) return module;
  if (url.startsWith("node:") || url === "") return "Node.js runtime";
  return url.includes(path.resolve(directory)) ? "typegraph" : "harness";
}

const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const parents = new Map(
  profile.nodes.flatMap((node) =>
    (node.children ?? []).map((child) => [child, node.id]),
  ),
);
const add = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);
const byOwner = new Map();
const inclusive = new Map();
let total = 0;
for (const [index, id] of profile.samples.entries()) {
  const time = profile.timeDeltas[index];
  const { callFrame } = nodes.get(id);
  if (callFrame.functionName === "(idle)") continue;
  total += time;
  add(byOwner, owner(callFrame), time);
  const seen = new Set();
  for (let at = id; at !== undefined; at = parents.get(at)) {
    const frame = nodes.get(at).callFrame;
    const from = owner(frame);
    if (frame.functionName === "" || !["typegraph", "zod"].includes(from))
      continue;
    const name = `${from}: ${frame.functionName}`;
    if (seen.has(name)) continue;
    seen.add(name);
    add(inclusive, name, time);
  }
}
const ranked = (map, limit) =>
  Object.fromEntries(
    [...map]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, limit)
      .map(([name, time]) => [name, Number(((100 * time) / total).toFixed(1))]),
  );
console.log(
  JSON.stringify({
    part: "attribution",
    workload,
    history: options.history,
    microseconds: Number((total / calls).toFixed(1)),
    percentByPackage: ranked(byOwner, 10),
    percentIncludingCallees: ranked(inclusive, Number(options.top)),
  }),
);
