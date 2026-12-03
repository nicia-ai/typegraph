/**
 * A lazy transaction backend pins nothing: the heap stays flat across
 * single writes and transactions, and a transaction's backend object is
 * collected once the transaction ends.
 *
 * Runs `tests/fixtures/lazy-backend-heap-probe.ts` in a child process with
 * `--expose-gc`, so every sample follows a full collection.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";

import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "..");
const PROBE = "tests/fixtures/lazy-backend-heap-probe.ts";

/**
 * Bytes of heap growth per 1000 operations the samples' trend may show. The
 * samples oscillate by a few hundred KB on main as well, which puts the trend
 * of a flat heap between -12 KB and +9 KB; one retained transaction backend
 * per operation would add several KB per operation.
 */
const MAX_SLOPE_BYTES_PER_THOUSAND_OPERATIONS = 32 * 1024;

type ProbeReport = Readonly<{
  samples: readonly Readonly<{ operations: number; heapUsed: number }>[];
  collected: readonly boolean[];
}>;

function runProbe(): ProbeReport {
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--import", "tsx", PROBE],
    { cwd: packageRoot, encoding: "utf8" },
  );
  const report = output.trim().split("\n").at(-1);
  if (report === undefined) throw new Error("the heap probe printed nothing");
  return JSON.parse(report) as ProbeReport;
}

/** Least-squares slope of heap bytes over operations, per 1000 operations. */
function slopePerThousandOperations(samples: ProbeReport["samples"]): number {
  const count = samples.length;
  const meanOperations =
    samples.reduce((sum, sample) => sum + sample.operations, 0) / count;
  const meanHeap =
    samples.reduce((sum, sample) => sum + sample.heapUsed, 0) / count;
  let covariance = 0;
  let variance = 0;
  for (const sample of samples) {
    covariance +=
      (sample.operations - meanOperations) * (sample.heapUsed - meanHeap);
    variance += (sample.operations - meanOperations) ** 2;
  }
  return (covariance / variance) * 1000;
}

describe("lazy backend heap", () => {
  it("keeps the heap flat and pins no transaction backend", () => {
    const report = runProbe();
    const slope = slopePerThousandOperations(report.samples);
    console.log(
      "heap samples (KB):",
      report.samples.map((sample) => Math.round(sample.heapUsed / 1024)),
    );
    console.log("slope (bytes per 1000 operations):", Math.round(slope));
    console.log("transaction backends collected:", report.collected);
    expect(slope).toBeLessThan(MAX_SLOPE_BYTES_PER_THOUSAND_OPERATIONS);
    expect(report.collected).toEqual([true, true]);
  }, 300_000);
});
