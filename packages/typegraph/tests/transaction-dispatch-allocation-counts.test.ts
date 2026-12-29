import { readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

import type BetterSqlite3 from "better-sqlite3";
import { expect, inject, it, vi } from "vitest";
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
import type * as TransactionExecution from "../src/backend/drizzle/execution/transaction-execution";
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
  executions: 0,
  probeReads: 0,
}));

// Observe the native client from construction. Replacing db.$client later
// would leave the actual liveness probe attached to the unobserved client.
vi.mock("better-sqlite3", async (importOriginal) => {
  const original = await importOriginal<{ default: typeof BetterSqlite3 }>();
  return {
    default: new Proxy(original.default, {
      construct(target, args: ConstructorParameters<typeof BetterSqlite3>) {
        return new Proxy(new target(...args), {
          get(client, property) {
            if (property === "inTransaction") counters.probeReads += 1;
            return Reflect.get(client, property, client) as unknown;
          },
        });
      },
    }),
  };
});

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
      // The execution module's own construction on an execution it holds
      // (a transaction session's adapters, the commit-outcome evidence).
      createPostgresExecutionAdapterOn(
        ...args: Parameters<typeof original.createPostgresExecutionAdapterOn>
      ) {
        counters.adapters += 1;
        return original.createPostgresExecutionAdapterOn(...args);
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

// The execution module's admission entry points, each imported across the
// module boundary by the adapters and `handle-dispatch.ts`: every call on a
// transaction's execution is one admission of one physical dispatch (the
// module's own delegation between them, `admitThenDispatch` admitting
// through them, is not intercepted, so nothing is counted twice). One
// transaction execution record is minted per opened transaction.
vi.mock(
  "../src/backend/drizzle/execution/transaction-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof TransactionExecution>();
    const counted: Record<string, unknown> = { ...original };
    for (const name of [
      "admitThenDispatch",
      "admitExecutionDispatch",
      "admitNativeBatchDispatch",
      "admitCompiledDispatch",
      "admitQueryDispatch",
    ] as const) {
      const admit = original[name] as (...args: unknown[]) => unknown;
      counted[name] = (...args: unknown[]): unknown => {
        if (original.isTransactionExecution(args[0] as never)) {
          counters.admissions += 1;
        }
        return Reflect.apply(admit, undefined, args);
      };
    }
    counted["mintTransactionExecution"] = (
      ...args: Parameters<typeof original.mintTransactionExecution>
    ) => {
      counters.executions += 1;
      return original.mintTransactionExecution(...args);
    };
    return counted;
  },
);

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
  /** Absent from `base`, a tree without transaction execution records. */
  executions?: number;
}>;

/**
 * One cell's committed measurement: its counts, and its sampled allocations
 * in total, in the gate and execution-adapter modules, and in the profiler's
 * own frames.
 */
type FixtureCell = Readonly<{
  counts: Counts;
  /** Every sampled allocation outside the instrumentation's own frames. */
  allocationTotal: number;
  /** Gate and execution-adapter allocations, the SQL flatten excluded. */
  gateAndAdapterAllocations: number;
  /** The SQL text flatten `classifyDispatchSql` pays on first read. */
  dispatchFlattenAllocations: number;
  /** The profiler's and this counter's own wrappers' allocations. */
  instrumentationAllocations: number;
}>;

/**
 * How far one engine's sampled allocations move between runs of the same
 * unchanged tree: the control measurement of dff93bcc run four times.
 */
type ControlSpread = Readonly<{ gateAndAdapter: number; total: number }>;

type FixtureTree = Readonly<
  Record<string, Readonly<Record<string, FixtureCell>>>
>;

/**
 * The committed fixture, one section per Node.js major the CI runs this file
 * on (`node22`, `node24`): sampled allocations are a property of the runtime
 * as much as of the tree, since V8 and Node's own builtins allocate in every
 * write's frames, so a bound only holds against a base measured on the same
 * major. Within a section, `base` is this exact test run against dff93bcc's
 * unchanged `src` (the integration branch before dispatch admission), and
 * `head` is the same test run against this tree. To regenerate either half,
 * run this file on that major with `DISPATCH_ALLOCATION_COUNTS_FILE` naming
 * an output path, in that tree (for `base`, copy this file and the fixture
 * into a clean dff93bcc checkout's `packages/typegraph/tests`), and copy the
 * output's `fixture` object into the matching half of the section. `control`
 * is the largest per-cell difference between any two of four runs of
 * dff93bcc in the gate-and-adapter allocation sum and in the allocation
 * total, per engine; regenerate it by running the base four times on that
 * major and taking those maxima.
 *
 * The total's run-to-run movement is not confined to the profiler's own
 * frames: PGlite's emscripten file-system work and V8 inlining move tens of
 * samples between runs of the same tree (up to about a hundred on PGlite).
 * The gate-and-adapter sum, the modules dispatch admission changed, moves by
 * about a dozen samples at most.
 * Every total here excludes the instrumentation's own frames (the profiler
 * and this counter's wrappers, which allocate only on a tree they wrap).
 */
/**
 * How a runtime treats the gate-and-adapter sum: `"bounded"` holds every
 * cell to its gross-regression bound; `"report-only"` reports every cell's
 * sum and bounds none, for a runtime whose per-frame attribution moves
 * between processes of one tree. Totals, the flatten bound and the counters
 * are enforced either way.
 */
type GateAndAdapterPolicy = "bounded" | "report-only";

type RuntimeFixture = Readonly<{
  /**
   * Node 24 bounds the gate-and-adapter sum on every cell. Node 22 reports
   * it only: its per-frame attribution follows inlining and moves between
   * runs on different cells (the fixture's `note` records the measurements,
   * and why the SQLite root create measures 19 there). Counts stay exact on
   * every runtime.
   */
  gateAndAdapter: GateAndAdapterPolicy;
  base: FixtureTree;
  head: FixtureTree;
  control: Readonly<Record<string, ControlSpread>>;
}>;

const FIXTURES_BY_RUNTIME = JSON.parse(
  readFileSync(
    new URL("fixtures/transaction-dispatch-counts.json", import.meta.url),
    "utf8",
  ),
) as Readonly<Record<string, RuntimeFixture>>;

/** This process's Node.js major, the key of its fixture section. */
const RUNTIME_KEY = `node${process.versions.node.split(".")[0] ?? ""}`;

/**
 * Frames that belong to the measurement, not the measured write: the heap
 * profiler's own (the inspector session's `post`) and this counter's own
 * admission-counting wrappers, which exist only on a tree with dispatch
 * admission.
 */
function isInstrumentationFrame(url: string): boolean {
  return (
    url.startsWith("node:inspector") ||
    url.endsWith("/transaction-dispatch-allocation-counts.test.ts")
  );
}

/**
 * The frame where the first read of freshly concatenated SQL text flattens
 * it. Before dispatch admission the driver path paid the same flatten in a
 * builtin frame (the statement cache's `Map.get` on SQLite, a builtin on
 * PGlite); admission reads the text first, so the flatten moves here.
 */
const DISPATCH_FLATTEN_FRAME =
  "src/backend/transaction-gate.ts:classifyDispatchSql";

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
  instrumentation: number;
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
  let instrumentation = 0;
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
    if (isInstrumentationFrame(frame.url)) instrumentation += 1;
    if (GATE_AND_ADAPTER_MODULE.test(frame.url)) {
      gateAndAdapter[key] = (gateAndAdapter[key] ?? 0) + 1;
    }
  }
  return {
    gateAndAdapter,
    byFrame,
    instrumentation,
    all: profile.samples.length,
  };
}

type Cell = Readonly<{
  name: string;
  run: (iteration: number) => Promise<unknown>;
}>;

type Measured = Readonly<{
  counts: Counts;
  allocationTotal: number;
  instrumentationAllocations: number;
  allocations: Readonly<Record<string, number>>;
  allocationsByFrame: Readonly<Record<string, number>>;
}>;

/**
 * The share of a base cell's sampled allocations a run may exceed it by
 * before it counts as a regression: above sampling's run-to-run movement,
 * below what one more allocation per statement costs a multi-statement write.
 */
const GROSS_REGRESSION_FRACTION = 0.1;

/** The sampled-allocation bound for a cell measured at `base`. */
function grossRegressionBound(base: number, control: number): number {
  return base + Math.max(control, Math.ceil(base * GROSS_REGRESSION_FRACTION));
}

/**
 * The bounds on frame-attributed allocations a cell exceeds: the gate and
 * adapter sum over its gross-regression bound, on a runtime that bounds it,
 * and a flatten paid more often than once per admission, which is one frame
 * and bounded on every runtime.
 */
function frameAttributionViolations(
  measured: FixtureCell,
  base: FixtureCell,
  control: ControlSpread,
  policy: GateAndAdapterPolicy,
): readonly string[] {
  const violations: string[] = [];
  // Anything but an explicit "report-only" is bounded, so a section missing
  // the field cannot silently stop bounding.
  if (policy !== "report-only") {
    const gateAndAdapterBound = grossRegressionBound(
      base.gateAndAdapterAllocations,
      control.gateAndAdapter,
    );
    if (measured.gateAndAdapterAllocations > gateAndAdapterBound) {
      violations.push(
        `gateAndAdapterAllocations ${measured.gateAndAdapterAllocations} > ${gateAndAdapterBound}`,
      );
    }
  }
  if (measured.dispatchFlattenAllocations > measured.counts.admissions) {
    violations.push(
      `dispatchFlattenAllocations ${measured.dispatchFlattenAllocations} > admissions ${measured.counts.admissions}`,
    );
  }
  return violations;
}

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
  counters.executions = 0;
  const probesBefore = probeReads();
  await cell.run(WARMUP_ITERATIONS);
  const counts: Counts = {
    compiles: counters.compiles,
    adapters: counters.adapters,
    admissions: counters.admissions,
    probeReads: probeReads() - probesBefore,
    executions: counters.executions,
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
  const { gateAndAdapter, byFrame, instrumentation, all } =
    requireDefined(fewest);
  return {
    counts,
    allocationTotal: all,
    instrumentationAllocations: instrumentation,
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

// Coverage instruments every module it loads, so a covered run allocates
// counters and allocates in different frames: no bound measured on
// uninstrumented code holds there. The uninstrumented unit lanes run it.
it.skipIf(inject("coverageEnabled"))(
  "counts compiles, adapters, admissions, probe reads and allocations per trusted write",
  async () => {
    const runtimeFixture = FIXTURES_BY_RUNTIME[RUNTIME_KEY];
    if (runtimeFixture === undefined) {
      throw new Error(
        `No allocation baseline for ${RUNTIME_KEY} in transaction-dispatch-counts.json; measure base, control and head on this runtime (see FIXTURES_BY_RUNTIME).`,
      );
    }
    const session = new Session();
    session.connect();
    await session.post("HeapProfiler.enable");
    try {
      const sqlite = createLocalSqliteBackend();
      let sqliteMeasured: Readonly<Record<string, Measured>>;
      try {
        sqliteMeasured = await measureBackend(
          sqlite.backend,
          () => counters.probeReads,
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
      const live: Readonly<Record<string, Readonly<Record<string, Measured>>>> =
        { sqlite: sqliteMeasured, pglite: pgliteMeasured };
      const fixture: Record<string, Record<string, FixtureCell>> = {};
      for (const [dialect, measured] of Object.entries(live)) {
        const cells: Record<string, FixtureCell> = {};
        for (const [cell, value] of Object.entries(measured)) {
          const flatten = value.allocations[DISPATCH_FLATTEN_FRAME] ?? 0;
          cells[cell] = {
            counts: value.counts,
            allocationTotal:
              value.allocationTotal - value.instrumentationAllocations,
            gateAndAdapterAllocations:
              Object.values(value.allocations).reduce(
                (sum, count) => sum + count,
                0,
              ) - flatten,
            dispatchFlattenAllocations: flatten,
            instrumentationAllocations: value.instrumentationAllocations,
          };
        }
        fixture[dialect] = cells;
      }
      const reportPath = process.env["DISPATCH_ALLOCATION_COUNTS_FILE"];
      if (reportPath !== undefined)
        writeFileSync(reportPath, JSON.stringify({ fixture, measured: live }));
      process.stdout.write(
        `DISPATCH_ALLOCATION_COUNTS ${JSON.stringify(fixture, undefined, 1)}\n`,
      );
      for (const [dialect, cells] of Object.entries(fixture)) {
        const baseCells = requireDefined(runtimeFixture.base[dialect]);
        const headCells = requireDefined(runtimeFixture.head[dialect]);
        const control = requireDefined(runtimeFixture.control[dialect]);
        expect(Object.keys(cells).toSorted()).toEqual(
          Object.keys(baseCells).toSorted(),
        );
        for (const [cell, measured] of Object.entries(cells)) {
          const label = `${dialect}.${cell}`;
          // On PostgreSQL a history create or update commits itself in one
          // statement, as a create without history did when the fixtures were
          // recorded.
          const recordedAs =
            (
              dialect === "pglite" &&
              (cell === "h1.rootCreate" || cell === "h1.rootUpdate")
            ) ?
              "h0.rootCreate"
            : cell;
          const base = requireDefined(baseCells[cell]);
          const head = requireDefined(headCells[recordedAs]);
          // No new compile or execution adapter object per trusted write.
          expect(
            measured.counts.compiles,
            `${label}.compiles`,
          ).toBeLessThanOrEqual(base.counts.compiles);
          expect(
            measured.counts.adapters,
            `${label}.adapters`,
          ).toBeLessThanOrEqual(base.counts.adapters);
          // Each bound physical dispatch still pays exactly one admission.
          expect(measured.counts.admissions, `${label}.admissions`).toBe(
            head.counts.admissions,
          );
          // The historical fixtures resolved a live owner twice per close
          // (identity, then savepoint). canCloseNativeTransactionCalls reads
          // both facts from one observation. The driver closes each opened
          // transaction, and an explicit Store callback also seals its calls.
          // Keep both original fixtures and charge exactly that difference.
          const duplicateProbes =
            dialect === "sqlite" ?
              (head.counts.executions ?? 0) * (cell.includes(".tx") ? 2 : 1)
            : 0;
          // The old observer replaced $client after setup. That missed the
          // root queue's one preflight on its original client, including for
          // autocommit. Counting from construction sees it on both builds.
          const rootPreflight = dialect === "sqlite" ? 1 : 0;
          expect(measured.counts.probeReads, `${label}.probeReads`).toBe(
            head.counts.probeReads - duplicateProbes + rootPreflight,
          );
          // One transaction execution record per transaction the write
          // opens, none for a write that opens none (design §C: +1 record).
          expect(measured.counts.executions, `${label}.executions`).toBe(
            head.counts.executions,
          );
          expect(
            measured.counts.probeReads,
            `${label}.probeReads over base`,
          ).toBeGreaterThanOrEqual(base.counts.probeReads - duplicateProbes);
          // Sampled allocations are reported, and guarded only against a
          // gross regression: sampling moves a cell by more than the control
          // spread between runs of one tree (a dozen gate-and-adapter samples
          // on SQLite, a few hundred in a PGlite total), so a bound at the
          // control margin is not stably measurable. What this tree adds per
          // transaction is counted by construction above (`executions`).
          expect(
            frameAttributionViolations(
              measured,
              base,
              control,
              runtimeFixture.gateAndAdapter,
            ),
            `${label} frame-attributed bounds`,
          ).toEqual([]);
          expect(
            measured.allocationTotal,
            `${label}.allocationTotal`,
          ).toBeLessThanOrEqual(
            grossRegressionBound(base.allocationTotal, control.total),
          );
        }
      }
    } finally {
      await session.post("HeapProfiler.disable");
      session.disconnect();
    }
  },
  HEAP_SAMPLING_TIMEOUT_MS,
);
