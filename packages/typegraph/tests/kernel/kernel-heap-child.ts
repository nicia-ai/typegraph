/** KT-7 child process: measure ended-call retention with an exposed GC. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { getHeapSpaceStatistics, writeHeapSnapshot } from "node:v8";

import { createKernel } from "../../src/backend/kernel";
import type { KernelOperation } from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const WARMUP = 20_000;
const TOTAL = 200_000;
const SAMPLE_EVERY = 20_000;
const PIN = 1024;

type Mode = "direct" | "query";
type Sample = Readonly<{ calls: number; bytes: number }>;
type Result = Readonly<{
  mode: Mode;
  slopeBytesPerThousand: number;
  controlSlopeBytesPerThousand: number;
  excessBytesPerThousand: number;
  firstCleared: boolean;
  elapsedMs: number;
  snapshots?: Readonly<{ warmup: string; end: string }>;
  samples: readonly Sample[];
  controlSamples: readonly Sample[];
}>;

async function retainedHeap(): Promise<number> {
  if (globalThis.gc === undefined) throw new Error("Run with --expose-gc");
  await setImmediate();
  await setImmediate();
  for (let pass = 0; pass < 5; pass += 1) {
    globalThis.gc();
    await setImmediate();
  }
  return getHeapSpaceStatistics()
    .filter(
      (space) =>
        space.space_name !== "code_space" &&
        space.space_name !== "code_large_object_space",
    )
    .reduce((sum, space) => sum + space.space_used_size, 0);
}

function slope(samples: readonly Sample[]): number {
  const n = samples.length;
  const meanCalls = samples.reduce((sum, sample) => sum + sample.calls, 0) / n;
  const meanBytes = samples.reduce((sum, sample) => sum + sample.bytes, 0) / n;
  const covariance = samples.reduce(
    (sum, sample) =>
      sum + (sample.calls - meanCalls) * (sample.bytes - meanBytes),
    0,
  );
  const variance = samples.reduce(
    (sum, sample) => sum + (sample.calls - meanCalls) ** 2,
    0,
  );
  return (covariance / variance) * 1000;
}

async function samplePath(
  mode: Mode,
  control: boolean,
): Promise<
  Readonly<{
    samples: readonly Sample[];
    firstCleared: boolean;
    elapsedMs: number;
    snapshotDirectory?: string;
  }>
> {
  const started = performance.now();
  const fake = createFakeBackend();
  const kernel = createKernel({});
  const session = kernel.rootSession(fake.backend);
  const samples: Sample[] = [];
  let first: WeakRef<KernelOperation> | undefined;
  const snapshotDirectory =
    control ? undefined : mkdtempSync(path.join(tmpdir(), `kt7-${mode}-`));
  for (let count = 1; count <= WARMUP + TOTAL; count += 1) {
    if (mode === "direct") {
      if (control) {
        // The no-op has the same loop and charge sink, without a kernel call.
        void CHARGE;
      } else {
        const operation = kernel.startCall(session, CHARGE, "read");
        if (count === WARMUP + 1) first = new WeakRef(operation);
        kernel.endCall(operation, "ok", "no");
      }
    } else {
      const callback = (operation?: KernelOperation) => {
        if (count === WARMUP + 1 && operation !== undefined)
          first = new WeakRef(operation);
        return Promise.resolve();
      };
      if (control) await callback();
      else await kernel.runQuery(session, CHARGE, callback);
    }
    if (count === WARMUP && snapshotDirectory !== undefined) {
      await retainedHeap();
      writeHeapSnapshot(path.join(snapshotDirectory, "warmup.heapsnapshot"));
    }
    if (count > WARMUP && (count - WARMUP) % SAMPLE_EVERY === 0)
      samples.push({ calls: count - WARMUP, bytes: await retainedHeap() });
  }
  if (snapshotDirectory !== undefined)
    writeHeapSnapshot(path.join(snapshotDirectory, "end.heapsnapshot"));
  return {
    samples,
    firstCleared: first?.deref() === undefined,
    elapsedMs: performance.now() - started,
    ...(snapshotDirectory === undefined ? {} : { snapshotDirectory }),
  };
}

async function measure(mode: Mode): Promise<Result> {
  const control = await samplePath(mode, true);
  const kernel = await samplePath(mode, false);
  const kernelSlope = slope(kernel.samples);
  const controlSlope = slope(control.samples);
  const excess = kernelSlope - controlSlope;
  const directory = kernel.snapshotDirectory;
  const snapshots =
    directory === undefined || excess < PIN ?
      undefined
    : {
        warmup: path.join(directory, "warmup.heapsnapshot"),
        end: path.join(directory, "end.heapsnapshot"),
      };
  if (directory !== undefined && snapshots === undefined)
    rmSync(directory, { recursive: true });
  return {
    mode,
    slopeBytesPerThousand: kernelSlope,
    controlSlopeBytesPerThousand: controlSlope,
    excessBytesPerThousand: excess,
    firstCleared: kernel.firstCleared,
    elapsedMs: kernel.elapsedMs + control.elapsedMs,
    ...(snapshots === undefined ? {} : { snapshots }),
    samples: kernel.samples,
    controlSamples: control.samples,
  };
}

const direct = await measure("direct");
const query = await measure("query");
process.stdout.write(`${JSON.stringify({ direct, query })}\n`);
