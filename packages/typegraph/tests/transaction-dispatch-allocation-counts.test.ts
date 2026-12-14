import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

import type BetterSqlite3 from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
  type NodeId,
  type Store,
} from "../src";
import type * as PostgresExecution from "../src/backend/drizzle/execution/postgres-execution";
import type * as SqliteExecution from "../src/backend/drizzle/execution/sqlite-execution";
import type * as StatementQueue from "../src/backend/drizzle/execution/statement-queue";
import type * as ExecutionTypes from "../src/backend/drizzle/execution/types";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { requireDefined } from "../src/utils/presence";

/**
 * What one trusted write costs the execution layer: compiles, execution
 * adapter objects built, dispatch admissions, driver transaction-state probe
 * reads, and heap allocations sampled inside the gate and adapter modules.
 */
const counters = vi.hoisted(() => ({
  compiles: 0,
  adapters: 0,
  admissions: 0,
}));

vi.mock("../src/backend/drizzle/execution/types", async (importOriginal) => {
  const original = await importOriginal<typeof ExecutionTypes>();
  return {
    ...original,
    compileQueryWithDialect(
      ...args: Parameters<typeof original.compileQueryWithDialect>
    ) {
      counters.compiles += 1;
      return original.compileQueryWithDialect(...args);
    },
  };
});

vi.mock(
  "../src/backend/drizzle/execution/sqlite-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof SqliteExecution>();
    return {
      ...original,
      createSqliteExecutionAdapter(
        ...args: Parameters<typeof original.createSqliteExecutionAdapter>
      ) {
        counters.adapters += 1;
        return original.createSqliteExecutionAdapter(...args);
      },
    };
  },
);

vi.mock(
  "../src/backend/drizzle/execution/postgres-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof PostgresExecution>();
    return {
      ...original,
      createPostgresExecutionAdapter(
        ...args: Parameters<typeof original.createPostgresExecutionAdapter>
      ) {
        counters.adapters += 1;
        return original.createPostgresExecutionAdapter(...args);
      },
    };
  },
);

vi.mock(
  "../src/backend/drizzle/execution/statement-queue",
  async (importOriginal) => {
    const original = await importOriginal<typeof StatementQueue>();
    return {
      ...original,
      createSerialExecutionAdapter(
        ...args: Parameters<typeof original.createSerialExecutionAdapter>
      ) {
        counters.adapters += 1;
        return original.createSerialExecutionAdapter(...args);
      },
    };
  },
);

vi.mock("../src/backend/transaction-gate", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const counted: Record<string, unknown> = { ...original };
  // The adapter-facing admission entry points; each call on a bound slot is
  // one `admitDispatch`. Absent from a tree without dispatch admission.
  for (const name of [
    "admitCompiledDispatch",
    "admitQueryDispatch",
    "admitSlotDispatch",
  ]) {
    const admit = original[name];
    if (typeof admit !== "function") continue;
    counted[name] = (...args: unknown[]): unknown => {
      const slot = args[0] as
        | Readonly<{ dispatchNative?: unknown; dispatchClosed?: boolean }>
        | undefined;
      if (
        slot !== undefined &&
        (slot.dispatchNative !== undefined || slot.dispatchClosed === true)
      ) {
        counters.admissions += 1;
      }
      return Reflect.apply(admit, undefined, args) as unknown;
    };
  }
  return counted;
});

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "transaction_dispatch_allocation_counts",
  nodes: { Item: { type: Item } },
  edges: {},
});

type Counts = Readonly<{
  compiles: number;
  adapters: number;
  admissions: number;
  probeReads: number;
}>;

type CellCounts = Readonly<Record<string, Counts>>;

/** Measured by running this exact test against dff93bcc's unchanged src. */
const BASELINE_COUNTS: Readonly<Record<string, CellCounts>> = {
  sqlite: {
    "h0.rootCreate": { compiles: 1, adapters: 0, admissions: 0, probeReads: 0 },
    "h0.rootUpdate": { compiles: 5, adapters: 0, admissions: 0, probeReads: 7 },
    "h0.txCreate1": { compiles: 3, adapters: 0, admissions: 0, probeReads: 9 },
    "h0.txCreate3": { compiles: 5, adapters: 0, admissions: 0, probeReads: 9 },
    "h0.txUpdate1": { compiles: 5, adapters: 0, admissions: 0, probeReads: 9 },
    "h0.txUpdate3": { compiles: 9, adapters: 0, admissions: 0, probeReads: 9 },
    "h1.rootCreate": { compiles: 9, adapters: 0, admissions: 0, probeReads: 7 },
    "h1.rootUpdate": {
      compiles: 10,
      adapters: 0,
      admissions: 0,
      probeReads: 7,
    },
    "h1.txCreate1": { compiles: 9, adapters: 0, admissions: 0, probeReads: 9 },
    "h1.txCreate3": { compiles: 11, adapters: 0, admissions: 0, probeReads: 9 },
    "h1.txUpdate1": { compiles: 10, adapters: 0, admissions: 0, probeReads: 9 },
    "h1.txUpdate3": { compiles: 14, adapters: 0, admissions: 0, probeReads: 9 },
  },
  pglite: {
    "h0.rootCreate": { compiles: 1, adapters: 0, admissions: 0, probeReads: 0 },
    "h0.rootUpdate": { compiles: 3, adapters: 5, admissions: 0, probeReads: 0 },
    "h0.txCreate1": { compiles: 1, adapters: 5, admissions: 0, probeReads: 0 },
    "h0.txCreate3": { compiles: 3, adapters: 5, admissions: 0, probeReads: 0 },
    "h0.txUpdate1": { compiles: 3, adapters: 5, admissions: 0, probeReads: 0 },
    "h0.txUpdate3": { compiles: 7, adapters: 5, admissions: 0, probeReads: 0 },
    "h1.rootCreate": { compiles: 9, adapters: 5, admissions: 0, probeReads: 0 },
    "h1.rootUpdate": {
      compiles: 10,
      adapters: 5,
      admissions: 0,
      probeReads: 0,
    },
    "h1.txCreate1": { compiles: 9, adapters: 5, admissions: 0, probeReads: 0 },
    "h1.txCreate3": { compiles: 12, adapters: 5, admissions: 0, probeReads: 0 },
    "h1.txUpdate1": { compiles: 10, adapters: 5, admissions: 0, probeReads: 0 },
    "h1.txUpdate3": { compiles: 15, adapters: 5, admissions: 0, probeReads: 0 },
  },
};

const GATE_AND_ADAPTER_MODULE =
  /\/src\/backend\/(?:transaction-gate|lazy-backend|drizzle\/(?:sqlite|postgres)|drizzle\/execution\/[\w-]+)\.ts$/;

type SamplingNode = Readonly<{
  id: number;
  callFrame: Readonly<{ functionName: string; url: string }>;
  children: readonly SamplingNode[];
}>;

type SamplingProfile = Readonly<{
  head: SamplingNode;
  samples: readonly Readonly<{ nodeId: number }>[];
}>;

/**
 * Allocations sampled per allocating gate or adapter function, and in total
 * across every frame. Inlining can move an allocation between frames, so the
 * total is the comparison that does not depend on attribution.
 */
function sampledAllocations(profile: SamplingProfile): Readonly<{
  gateAndAdapter: Record<string, number>;
  byFrame: Record<string, number>;
  all: number;
}> {
  const frames = new Map<number, SamplingNode["callFrame"]>();
  const pending: SamplingNode[] = [profile.head];
  while (pending.length > 0) {
    const node = requireDefined(pending.pop());
    frames.set(node.id, node.callFrame);
    for (const child of node.children) pending.push(child);
  }
  const gateAndAdapter: Record<string, number> = {};
  const byFrame: Record<string, number> = {};
  for (const sample of profile.samples) {
    const frame = frames.get(sample.nodeId);
    if (frame === undefined) continue;
    const sourceIndex = frame.url.indexOf("/src/");
    const file =
      sourceIndex === -1 ?
        frame.url.slice(frame.url.lastIndexOf("/") + 1)
      : frame.url.slice(sourceIndex + 1);
    const key = `${file}:${frame.functionName === "" ? "(anonymous)" : frame.functionName}`;
    byFrame[key] = (byFrame[key] ?? 0) + 1;
    if (GATE_AND_ADAPTER_MODULE.test(frame.url)) {
      gateAndAdapter[key] = (gateAndAdapter[key] ?? 0) + 1;
    }
  }
  return { gateAndAdapter, byFrame, all: profile.samples.length };
}

type Cell = Readonly<{
  name: string;
  run: (iteration: number) => Promise<unknown>;
}>;

type Measured = Readonly<{
  counts: Counts;
  allocationTotal: number;
  allocations: Readonly<Record<string, number>>;
  allocationsByFrame: Readonly<Record<string, number>>;
}>;

const WARMUP_ITERATIONS = 30;
const MEASURED_ITERATIONS = 5;
// Sampling every allocation is slow; a loaded machine needs more than the default.
const HEAP_SAMPLING_TIMEOUT_MS = 180_000;

async function measureCell(
  cell: Cell,
  probeReads: () => number,
  session: Session,
): Promise<Measured> {
  for (let iteration = 0; iteration < WARMUP_ITERATIONS; iteration += 1) {
    await cell.run(iteration);
  }
  counters.compiles = 0;
  counters.adapters = 0;
  counters.admissions = 0;
  const probesBefore = probeReads();
  await cell.run(WARMUP_ITERATIONS);
  const counts: Counts = {
    compiles: counters.compiles,
    adapters: counters.adapters,
    admissions: counters.admissions,
    probeReads: probeReads() - probesBefore,
  };
  let fewest: ReturnType<typeof sampledAllocations> | undefined;
  for (let run = 0; run < MEASURED_ITERATIONS; run += 1) {
    await session.post("HeapProfiler.startSampling", {
      samplingInterval: 1,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });
    await cell.run(WARMUP_ITERATIONS + 1 + run);
    const { profile } = (await session.post(
      "HeapProfiler.stopSampling",
    )) as unknown as Readonly<{ profile: SamplingProfile }>;
    const sampled = sampledAllocations(profile);
    if (fewest === undefined || sampled.all < fewest.all) fewest = sampled;
  }
  const { gateAndAdapter, byFrame, all } = requireDefined(fewest);
  return {
    counts,
    allocationTotal: all,
    allocations: gateAndAdapter,
    allocationsByFrame: byFrame,
  };
}

function writeCells(
  store: Store<typeof graph>,
  prefix: string,
): readonly Cell[] {
  const updateTarget = `${prefix}-target` as NodeId<typeof Item>;
  return [
    {
      name: "rootCreate",
      run: (iteration) =>
        store.nodes.Item.create({ name: `${prefix}-root-${iteration}` }),
    },
    {
      name: "rootUpdate",
      run: (iteration) =>
        store.nodes.Item.update(updateTarget, { name: `root-${iteration}` }),
    },
    {
      name: "txCreate1",
      run: (iteration) =>
        store.transaction(async (tx) => {
          await tx.nodes.Item.create({ name: `${prefix}-tx1-${iteration}` });
        }),
    },
    {
      name: "txCreate3",
      run: (iteration) =>
        store.transaction(async (tx) => {
          for (let index = 0; index < 3; index += 1) {
            await tx.nodes.Item.create({
              name: `${prefix}-tx3-${iteration}-${index}`,
            });
          }
        }),
    },
    {
      name: "txUpdate1",
      run: (iteration) =>
        store.transaction(async (tx) => {
          await tx.nodes.Item.update(updateTarget, {
            name: `tx1-${iteration}`,
          });
        }),
    },
    {
      name: "txUpdate3",
      run: (iteration) =>
        store.transaction(async (tx) => {
          for (let index = 0; index < 3; index += 1) {
            await tx.nodes.Item.update(updateTarget, {
              name: `tx3-${iteration}-${index}`,
            });
          }
        }),
    },
  ];
}

async function measureBackend(
  root: GraphBackend,
  probeReads: () => number,
  session: Session,
): Promise<Readonly<Record<string, Measured>>> {
  const measured: Record<string, Measured> = {};
  for (const history of [false, true]) {
    const [store] = await createStoreWithSchema(graph, root, { history });
    const prefix = history ? "h1" : "h0";
    await store.nodes.Item.create(
      { name: "target" },
      { id: `${prefix}-target` },
    );
    for (const cell of writeCells(store, prefix)) {
      measured[`${prefix}.${cell.name}`] = await measureCell(
        cell,
        probeReads,
        session,
      );
    }
  }
  return measured;
}

it(
  "counts compiles, adapters, admissions, probe reads and allocations per trusted write",
  async () => {
    const session = new Session();
    session.connect();
    await session.post("HeapProfiler.enable");
    try {
      const sqlite = createLocalSqliteBackend();
      const client = (
        sqlite.db as unknown as { $client: BetterSqlite3.Database }
      ).$client;
      let probeReads = 0;
      Object.defineProperty(sqlite.db, "$client", {
        value: new Proxy(client, {
          get(target, property) {
            if (property === "inTransaction") probeReads += 1;
            return Reflect.get(target, property, target) as unknown;
          },
        }),
      });
      let sqliteMeasured: Readonly<Record<string, Measured>>;
      try {
        sqliteMeasured = await measureBackend(
          sqlite.backend,
          () => probeReads,
          session,
        );
      } finally {
        await sqlite.backend.close();
      }
      const pglite = await createLocalPgliteBackend();
      let pgliteMeasured: Readonly<Record<string, Measured>>;
      try {
        pgliteMeasured = await measureBackend(pglite.backend, () => 0, session);
      } finally {
        await pglite.backend.close();
      }
      const report = JSON.stringify({
        sqlite: sqliteMeasured,
        pglite: pgliteMeasured,
      });
      const reportPath = process.env["DISPATCH_ALLOCATION_COUNTS_FILE"];
      if (reportPath !== undefined) writeFileSync(reportPath, report);
      const summary: Record<string, string> = {};
      for (const [dialect, measured] of Object.entries({
        sqlite: sqliteMeasured,
        pglite: pgliteMeasured,
      })) {
        for (const [cell, { counts, allocationTotal }] of Object.entries(
          measured,
        )) {
          summary[`${dialect}.${cell}`] =
            `compiles=${counts.compiles} adapters=${counts.adapters} admissions=${counts.admissions} probeReads=${counts.probeReads} allocations=${allocationTotal}`;
        }
      }
      process.stdout.write(
        `DISPATCH_ALLOCATION_COUNTS ${JSON.stringify(summary, undefined, 1)}\n`,
      );
      for (const [dialect, measured] of Object.entries({
        sqlite: sqliteMeasured,
        pglite: pgliteMeasured,
      })) {
        const baselineCells = requireDefined(BASELINE_COUNTS[dialect]);
        for (const [cell, { counts }] of Object.entries(measured)) {
          const baseline = baselineCells[cell];
          expect(baseline, `${dialect}.${cell}`).toBeDefined();
          for (const field of ["compiles", "adapters"] as const) {
            expect(
              counts[field],
              `${dialect}.${cell}.${field}`,
            ).toBeLessThanOrEqual(baseline?.[field] ?? -1);
          }
        }
      }
    } finally {
      await session.post("HeapProfiler.disable");
      session.disconnect();
    }
  },
  HEAP_SAMPLING_TIMEOUT_MS,
);
