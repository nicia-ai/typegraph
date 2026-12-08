/* eslint-disable @typescript-eslint/consistent-type-imports -- scratch source imports need module types */
import { createHook } from "node:async_hooks";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { z } from "zod";

const [row, historyFlag] = process.argv.slice(2);
if (
  !["claim", "node-create", "node-update"].includes(row ?? "") ||
  !["0", "1"].includes(historyFlag ?? "")
) {
  throw new Error("Usage: measure.mts <claim|node-create|node-update> <0|1>");
}
const WRITES = 500;
const statementShapes = new Map<string, number>();
let countStatements = false;
function shape(sql: string): string {
  const normalized = sql.replaceAll(/\s+/g, " ").trim();
  const verb = /^(\w+)/.exec(normalized)?.[1]?.toUpperCase() ?? "?";
  if (/^(SAVEPOINT|RELEASE|ROLLBACK|BEGIN|COMMIT|END|PRAGMA)/i.test(normalized))
    return /^ROLLBACK TO/i.test(normalized) ? "ROLLBACK TO" : verb;
  const table =
    /\b(?:FROM|INTO|UPDATE|JOIN)\s+["`]?([\w$]+)/i.exec(normalized)?.[1] ?? "";
  return `${verb} ${table}`.trim();
}
function tally(sql: string): void {
  if (!countStatements) return;
  const key = shape(sql);
  statementShapes.set(key, (statementShapes.get(key) ?? 0) + 1);
}
type StatementTap = Record<
  "run" | "get" | "all" | "iterate",
  (this: unknown, ...parameters: unknown[]) => unknown
>;
interface DriverTap {
  prepare: (this: unknown, sql: string) => StatementTap;
  exec: (this: unknown, sql: string) => unknown;
}
const prototype = Database.prototype as unknown as DriverTap;
const originalPrepare = prototype.prepare;
prototype.prepare = function (this: unknown, sql: string) {
  const statement = originalPrepare.call(this, sql);
  for (const method of ["run", "get", "all", "iterate"] as const) {
    const original = statement[method];
    if (typeof original === "function")
      statement[method] = function (this: unknown, ...parameters: unknown[]) {
        tally(sql);
        return original.apply(this, parameters);
      };
  }
  return statement;
};
const originalExec = prototype.exec;
prototype.exec = function (this: unknown, sql: string) {
  tally(sql);
  return originalExec.call(this, sql);
};

let promiseCount = 0;
const promiseHook = createHook({
  init(_id, type) {
    if (type === "PROMISE") promiseCount += 1;
  },
});
const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.startPreciseCoverage", {
  callCount: true,
  detailed: false,
});

const sourceRoot = path.resolve(
  process.env["TYPEGRAPH_PERF_SOURCE_ROOT"] ??
    path.resolve(import.meta.dirname, "../../src"),
);
function sourceUrl(relativePath: string): string {
  return pathToFileURL(path.join(sourceRoot, relativePath)).href;
}
const { createStore, defineEdge, defineGraph, defineNode } = (await import(
  sourceUrl("index.ts")
)) as typeof import("../../src/index");
const { createLocalSqliteBackend } = (await import(
  sourceUrl("backend/sqlite/local.ts")
)) as typeof import("../../src/backend/sqlite/local");
const { createSqliteTables } = (await import(
  sourceUrl("backend/drizzle/schema/sqlite.ts")
)) as typeof import("../../src/backend/drizzle/schema/sqlite");

const { backend } = createLocalSqliteBackend({
  tables: createSqliteTables({}),
});
const Person = defineNode("ClaimPerfPerson", {
  schema: z.object({ name: z.string() }),
});
const knows = defineEdge("claimPerfKnows");
const graph = defineGraph({
  id: "phase0_perf",
  nodes: { ClaimPerfPerson: { type: Person } },
  edges: {
    claimPerfKnows: {
      type: knows,
      from: [Person],
      to: [Person],
      cardinality: "one",
    },
  },
});
const store = createStore(
  graph,
  backend,
  historyFlag === "1" ? { history: true } : undefined,
);
const ids = Array.from(
  { length: 8 * WRITES + 8 },
  (_, index) => `perf-${index}`,
);
await store.nodes.ClaimPerfPerson.bulkInsert(
  ids.map((id) => ({ id, props: { name: id } })),
);
function idAt(index: number): string {
  const id = ids[index];
  if (id === undefined) throw new Error(`Missing prepared node ${index}`);
  return id;
}

async function run(offset: number): Promise<void> {
  for (let index = 0; index < WRITES; index += 1) {
    if (row === "claim")
      await store.edges.claimPerfKnows.create(
        { kind: "ClaimPerfPerson", id: idAt(offset + index) },
        { kind: "ClaimPerfPerson", id: idAt(offset + index + 1) },
        {},
      );
    else if (row === "node-create")
      await store.nodes.ClaimPerfPerson.create({
        name: `create-${offset}-${index}`,
      });
    else
      await store.nodes.ClaimPerfPerson.update(
        idAt(offset + index) as Parameters<
          typeof store.nodes.ClaimPerfPerson.update
        >[0],
        {
          name: `update-${offset}-${index}`,
        },
      );
  }
}

async function takeCalls(): Promise<Readonly<Record<string, number>>> {
  const { result } = await session.post("Profiler.takePreciseCoverage");
  const counts: Record<string, number> = {};
  for (const script of result) {
    const marker = `${sourceRoot}/`;
    if (!script.url.includes(marker)) continue;
    const file = script.url.split(marker)[1];
    for (const entry of script.functions) {
      // tsx emits __name helper frames; they are loader artifacts, not source calls.
      if (entry.functionName === "__name") continue;
      const count = entry.ranges[0]?.count ?? 0;
      if (count > 0)
        counts[
          `${file}:${entry.functionName || "(anon)"}@${entry.ranges[0]?.startOffset ?? 0}`
        ] = count;
    }
  }
  return counts;
}

await run(WRITES + 1);
await new Promise((done) => setTimeout(done, 2000));
await takeCalls();
promiseCount = 0;
statementShapes.clear();
countStatements = true;
promiseHook.enable();
await run(0);
promiseHook.disable();
countStatements = false;
const functions = await takeCalls();
await session.post("Profiler.stopPreciseCoverage");
await session.post("HeapProfiler.enable");
const byteBatches: number[] = [];
for (const offset of [
  2 * WRITES + 2,
  3 * WRITES + 3,
  4 * WRITES + 4,
  5 * WRITES + 5,
  6 * WRITES + 6,
]) {
  await session.post("HeapProfiler.startSampling", {
    samplingInterval: 256,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  await run(offset);
  const { profile } = await session.post("HeapProfiler.stopSampling");
  function sumBytes(node: typeof profile.head): number {
    return (
      node.selfSize +
      node.children.reduce((total, child) => total + sumBytes(child), 0)
    );
  }
  byteBatches.push(sumBytes(profile.head) / WRITES);
}
byteBatches.sort((left, right) => left - right);
const perWriteFunctions = Object.fromEntries(
  Object.entries(functions).map(([name, count]) => [name, count / WRITES]),
);
const perWriteShapes = Object.fromEntries(
  [...statementShapes].map(([name, count]) => [name, count / WRITES]),
);
console.log(
  JSON.stringify({
    calls:
      Object.values(functions).reduce((sum, count) => sum + count, 0) / WRITES,
    statements:
      [...statementShapes.values()].reduce((sum, count) => sum + count, 0) /
      WRITES,
    awaits: promiseCount / WRITES,
    allocatedBytes: Math.round(byteBatches[2] ?? 0),
    functions: perWriteFunctions,
    shapes: perWriteShapes,
    byteBatches,
  }),
);
session.disconnect();
