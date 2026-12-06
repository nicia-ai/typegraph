/**
 * V8 precise-coverage call-count probe for `tests/opener-extent-call-count.test.ts`.
 * Run with `node --import tsx`; prints one JSON line matching
 * `call-count.mts` with `hist=1` (500 warm writes, 500 counted writes, files
 * under `packages/typegraph/src/` only).
 */
import { Session } from "node:inspector/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type * as zodModule from "zod";

import type * as sqliteTablesModule from "../../src/backend/drizzle/schema/sqlite";
import type * as sqliteLocalModule from "../../src/backend/sqlite/local";
import type * as typegraphModule from "../../src/index";

const WRITE_COUNT = 500;
const SRC_MARKER = "/packages/typegraph/src/";
const packageRoot = path.resolve(import.meta.dirname, "../..");

type CoverageRange = Readonly<{
  startOffset: number;
  count: number;
}>;

type FunctionCoverage = Readonly<{
  functionName: string;
  ranges: readonly CoverageRange[];
}>;

type ScriptCoverage = Readonly<{
  url: string;
  functions: readonly FunctionCoverage[];
}>;

type TakePreciseCoverageResponse = Readonly<{
  result: readonly ScriptCoverage[];
}>;

function importFromPackage<T>(relativePath: string): Promise<T> {
  return import(
    pathToFileURL(path.join(packageRoot, relativePath)).href
  ) as Promise<T>;
}

async function takeSourceCounts(
  session: Session,
): Promise<Map<string, number>> {
  const response = (await session.post(
    "Profiler.takePreciseCoverage",
  )) as TakePreciseCoverageResponse;
  const counts = new Map<string, number>();
  for (const script of response.result) {
    if (!script.url.includes(SRC_MARKER)) continue;
    const file = script.url.split(SRC_MARKER)[1];
    if (file === undefined) continue;
    for (const entry of script.functions) {
      const rootRange = entry.ranges[0];
      if (rootRange === undefined || rootRange.count === 0) continue;
      const name = entry.functionName === "" ? "(anon)" : entry.functionName;
      counts.set(`${file}:${name}@${rootRange.startOffset}`, rootRange.count);
    }
  }
  return counts;
}

const inspector = new Session();
inspector.connect();
await inspector.post("Profiler.enable");
await inspector.post("Profiler.startPreciseCoverage", {
  callCount: true,
  detailed: false,
});

const library = await importFromPackage<typeof typegraphModule>("src/index.ts");
const sqlite = await importFromPackage<typeof sqliteLocalModule>(
  "src/backend/sqlite/local.ts",
);
const tables = await importFromPackage<typeof sqliteTablesModule>(
  "src/backend/drizzle/schema/sqlite.ts",
);
const { z } = await importFromPackage<typeof zodModule>(
  "node_modules/zod/index.js",
);

const { backend } = sqlite.createLocalSqliteBackend({
  tables: tables.createSqliteTables({}),
});

try {
  const ClaimPerfPerson = library.defineNode("ClaimPerfPerson", {
    schema: z.object({ name: z.string() }),
  });
  const claimPerfKnows = library.defineEdge("claimPerfKnows");
  const graph = library.defineGraph({
    id: "b1a_claim_perf",
    nodes: { ClaimPerfPerson: { type: ClaimPerfPerson } },
    edges: {
      claimPerfKnows: {
        type: claimPerfKnows,
        from: [ClaimPerfPerson],
        to: [ClaimPerfPerson],
        cardinality: "one",
      },
    },
  });
  const store = library.createStore(graph, backend, { history: true });
  const ids = Array.from(
    { length: 2 * WRITE_COUNT + 2 },
    (_unused, index) => `x-n${index}`,
  );
  await store.nodes.ClaimPerfPerson.bulkInsert(
    ids.map((id) => ({ id, props: { name: id } })),
  );

  async function runBatch(offset: number): Promise<void> {
    for (let index = 0; index < WRITE_COUNT; index += 1) {
      const fromId = ids[offset + index];
      const toId = ids[offset + index + 1];
      if (fromId === undefined || toId === undefined) {
        throw new Error("Missing claim perf node id.");
      }
      await store.edges.claimPerfKnows.create(
        { kind: "ClaimPerfPerson", id: fromId },
        { kind: "ClaimPerfPerson", id: toId },
        {},
      );
    }
  }

  // Warm: 500 writes.
  await runBatch(WRITE_COUNT + 1);
  // Reset V8 precise coverage counters before the counted batch.
  await takeSourceCounts(inspector);
  // Counted: 500 writes.
  await runBatch(0);
  const measured = await takeSourceCounts(inspector);

  let totalCalls = 0;
  let startCalls = 0;
  let endCalls = 0;
  let endCallSettledCalls = 0;
  for (const [key, count] of measured) {
    totalCalls += count;
    if (key.startsWith("backend/kernel/calls.ts:startCall@")) {
      startCalls += count;
    } else if (key.startsWith("backend/kernel/calls.ts:endCall@")) {
      endCalls += count;
    } else if (key.startsWith("backend/kernel/calls.ts:endCallSettled@")) {
      endCallSettledCalls += count;
    }
  }

  console.log(
    JSON.stringify({
      totalCallsPerWrite: totalCalls / WRITE_COUNT,
      startCallsPerWrite: startCalls / WRITE_COUNT,
      endCallsPerWrite: endCalls / WRITE_COUNT,
      endCallSettledPerWrite: endCallSettledCalls / WRITE_COUNT,
    }),
  );
} finally {
  await backend.close();
  await inspector.post("Profiler.stopPreciseCoverage");
  inspector.disconnect();
}
