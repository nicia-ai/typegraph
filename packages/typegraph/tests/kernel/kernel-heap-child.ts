/** KT-7 child process: measure ended-call retention with an exposed GC. */
import { setImmediate } from "node:timers/promises";

import { createKernel } from "../../src/backend/kernel";
import type { KernelOperation } from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const TOTAL = 20_000;
const SAMPLE_EVERY = 5000;

type Sample = Readonly<{ calls: number; bytes: number }>;
type Result = Readonly<{
  mode: "direct" | "query";
  slopeBytesPerThousand: number;
  firstCleared: boolean;
  samples: readonly Sample[];
}>;

async function retainedHeap(): Promise<number> {
  if (globalThis.gc === undefined) throw new Error("Run with --expose-gc");
  const readings: number[] = [];
  for (let pass = 0; pass < 5; pass += 1) {
    await setImmediate();
    globalThis.gc();
    readings.push(process.memoryUsage().heapUsed);
  }
  return Math.min(...readings);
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

async function measure(mode: "direct" | "query"): Promise<Result> {
  const fake = createFakeBackend();
  const kernel = createKernel({});
  const session = kernel.rootSession(fake.backend);
  const samples: Sample[] = [];
  let first: WeakRef<KernelOperation> | undefined;
  for (let count = 1; count <= TOTAL; count += 1) {
    if (mode === "direct") {
      const operation = kernel.startCall(session, CHARGE, "read");
      if (count === 1) first = new WeakRef(operation);
      kernel.endCall(operation, "ok", "no");
    } else {
      await kernel.runQuery(session, CHARGE, (operation) => {
        if (count === 1) first = new WeakRef(operation);
        return Promise.resolve();
      });
    }
    if (count % SAMPLE_EVERY === 0)
      samples.push({ calls: count, bytes: await retainedHeap() });
  }
  await retainedHeap();
  return {
    mode,
    slopeBytesPerThousand: slope(samples),
    firstCleared: first?.deref() === undefined,
    samples,
  };
}

const direct = await measure("direct");
const query = await measure("query");
process.stdout.write(`${JSON.stringify({ direct, query })}\n`);
