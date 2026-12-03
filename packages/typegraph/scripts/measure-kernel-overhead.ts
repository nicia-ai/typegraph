/**
 * The kernel's own cost per operation (C1-spec §6, H5): C6's baseline for
 * the ≤3 µs end-to-end budget. Not a test and not in CI.
 *
 * Run: node --import tsx packages/typegraph/scripts/measure-kernel-overhead.ts
 *
 * Method: per row, 3 rounds of 2 warm-up samples then 11 measured samples of
 * 5000 operations each; a row reports the median across rounds of each
 * round's fastest sample, in µs/op. The fixture's members return an
 * already-resolved promise and its statements resolve immediately, so the
 * rows measure the kernel and the promise settlement it awaits, nothing else.
 */
import { performance } from "node:perf_hooks";

import {
  createKernel,
  type GenerationStatements,
  type Kernel,
  type KernelOperation,
  type OverrideTable,
} from "../src/backend/kernel";
import {
  SQLITE_CAPABILITIES,
  type TransactionBackend,
} from "../src/backend/types";

const OPERATIONS_PER_SAMPLE = 5000;
const WARM_UP_SAMPLES = 2;
const MEASURED_SAMPLES = 11;
const ROUNDS = 3;
const MICROSECONDS_PER_MILLISECOND = 1000;
/** A row over this multiple of its target is STOP 3 (C1-spec §8). */
const STOP_MULTIPLE = 2;

const RESOLVED_ROW = Promise.resolve({ id: "node" });

function createMeasuredBackend(): TransactionBackend {
  return {
    capabilities: SQLITE_CAPABILITIES,
    getNode: () => RESOLVED_ROW,
  } as unknown as TransactionBackend;
}

const RESOLVED = Promise.resolve();
const MEASURED_STATEMENTS: GenerationStatements = {
  savepoint: () => RESOLVED,
  release: () => RESOLVED,
  rollbackTo: () => RESOLVED,
  commit: () => RESOLVED,
  rollback: () => RESOLVED,
  classifyFailure: () => ({
    abort: "none",
    effect: "none",
    engineEnded: false,
  }),
};

const NO_CHARGE = Object.freeze({
  effect: () => {
    // The measurement reads no receipt.
  },
});

type MeasuredDispatch = (
  operation: KernelOperation,
  key: "getNode",
  graphId: string,
) => Promise<unknown>;

type Row = Readonly<{
  label: string;
  measures: string;
  targetMicroseconds: number | undefined;
  /** Runs `count` operations of the row; resolves when the last settled. */
  run: (count: number) => Promise<void>;
}>;

function openBegin(kernel: Kernel, backend: TransactionBackend) {
  return kernel.openGeneration(
    backend,
    "transaction",
    "typegraph",
    "begin",
    MEASURED_STATEMENTS,
  );
}

function rootBracketRow(): Row {
  const kernel = createKernel();
  const backend = createMeasuredBackend();
  return {
    label: "(a)",
    measures: "rootSession + startCall + endCall",
    targetMicroseconds: 0.5,
    run: (count) => {
      for (let index = 0; index < count; index += 1) {
        const operation = kernel.startCall(
          kernel.rootSession(backend),
          NO_CHARGE,
          "write",
        );
        kernel.endCall(operation, "ok", "no");
      }
      return Promise.resolve();
    },
  };
}

function dispatchRow(withSessionTable: boolean): Row {
  const kernel = createKernel();
  const session = openBegin(kernel, createMeasuredBackend());
  if (withSessionTable) {
    kernel.installSessionOverrides(
      session,
      {
        getNode: (next: (...args: unknown[]) => unknown, ...args: unknown[]) =>
          next(...args),
      } as unknown as OverrideTable,
      "restate",
    );
  }
  const operation = kernel.startCall(session, NO_CHARGE, "read");
  const dispatch = kernel.dispatch as unknown as MeasuredDispatch;
  return withSessionTable ?
      {
        label: "(c)",
        measures: "(b) with one pass-through session table",
        targetMicroseconds: 0.45,
        run: async (count) => {
          for (let index = 0; index < count; index += 1) {
            await dispatch(operation, "getNode", "graph");
          }
        },
      }
    : {
        label: "(b)",
        measures: 'dispatch(op, "getNode", …) with no overrides',
        targetMicroseconds: 0.3,
        run: async (count) => {
          for (let index = 0; index < count; index += 1) {
            await dispatch(operation, "getNode", "graph");
          }
        },
      };
}

function generationRow(): Row {
  const kernel = createKernel();
  const backend = createMeasuredBackend();
  const dispatch = kernel.dispatch as unknown as MeasuredDispatch;
  return {
    label: "(d)",
    measures:
      "openGeneration + startCall + dispatch + endCall + settle + commit",
    targetMicroseconds: 1.5,
    run: async (count) => {
      for (let index = 0; index < count; index += 1) {
        const session = openBegin(kernel, backend);
        const operation = kernel.startCall(session, NO_CHARGE, "write");
        await dispatch(operation, "getNode", "graph");
        kernel.endCall(operation, "ok", "no");
        await kernel.settle(session, "returned");
        await kernel.commit(session);
      }
    },
  };
}

function unitRow(): Row {
  const kernel = createKernel();
  const session = openBegin(kernel, createMeasuredBackend());
  const operation = kernel.startCall(session, NO_CHARGE, "write");
  return {
    label: "(e)",
    measures: "openUnit + releaseUnit",
    targetMicroseconds: undefined,
    run: async (count) => {
      for (let index = 0; index < count; index += 1) {
        await kernel.releaseUnit(await kernel.openUnit(operation));
      }
    },
  };
}

async function sampleMicroseconds(row: Row): Promise<number> {
  const started = performance.now();
  await row.run(OPERATIONS_PER_SAMPLE);
  const elapsed = performance.now() - started;
  return (elapsed * MICROSECONDS_PER_MILLISECOND) / OPERATIONS_PER_SAMPLE;
}

async function roundMinimum(row: Row): Promise<number> {
  for (let sample = 0; sample < WARM_UP_SAMPLES; sample += 1) {
    await sampleMicroseconds(row);
  }
  let fastest = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < MEASURED_SAMPLES; sample += 1) {
    fastest = Math.min(fastest, await sampleMicroseconds(row));
  }
  return fastest;
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ?
      (sorted[middle] ?? Number.NaN)
    : ((sorted[middle - 1] ?? Number.NaN) + (sorted[middle] ?? Number.NaN)) / 2;
}

function verdict(measured: number, target: number | undefined): string {
  if (target === undefined) return "informational";
  if (measured > target * STOP_MULTIPLE) return "OVER 2x TARGET (STOP 3)";
  return measured > target ? "over target" : "within target";
}

async function main(): Promise<void> {
  const rows = [
    rootBracketRow(),
    dispatchRow(false),
    dispatchRow(true),
    generationRow(),
    unitRow(),
  ];
  console.log(
    `Kernel overhead: median of ${ROUNDS} round minimums, ${MEASURED_SAMPLES} samples x ${OPERATIONS_PER_SAMPLE} ops after ${WARM_UP_SAMPLES} warm-ups (node ${process.version})`,
  );
  console.log("| row | measures | µs/op | target | verdict |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const row of rows) {
    const minimums: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      minimums.push(await roundMinimum(row));
    }
    const measured = median(minimums);
    const target =
      row.targetMicroseconds === undefined ?
        "—"
      : `≤ ${row.targetMicroseconds}`;
    console.log(
      `| ${row.label} | ${row.measures} | ${measured.toFixed(3)} | ${target} | ${verdict(measured, row.targetMicroseconds)} |`,
    );
  }
}

await main();
