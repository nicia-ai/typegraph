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
const PROBE_RUNS = 3;

/**
 * Retaining one backend per operation grew the fitted heap by at least
 * 28,646,540 bytes per 1000 operations across Node 22 and 24. This 64 KiB
 * bound is less than 1/400 of that leak signal, so smaller per-operation
 * leaks fail too, while leaving about twice the highest clean Node 22 slope
 * seen (33,372 on CI). Three independent runs make one noisy fit unable to
 * decide the result alone.
 */
const MAX_SLOPE_BYTES_PER_THOUSAND_OPERATIONS = 64 * 1024;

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
    const reports = Array.from({ length: PROBE_RUNS }, () => runProbe());
    const slopes = reports.map((report) =>
      slopePerThousandOperations(report.samples),
    );
    const medianSlope = slopes.toSorted((left, right) => left - right)[1];
    if (medianSlope === undefined) throw new Error("missing median heap slope");
    console.log(
      "slopes (bytes per 1000 operations):",
      slopes.map((slope) => Math.round(slope)),
    );
    console.log(
      "median slope (bytes per 1000 operations):",
      Math.round(medianSlope),
    );
    expect(medianSlope).toBeLessThan(MAX_SLOPE_BYTES_PER_THOUSAND_OPERATIONS);
    for (const report of reports) {
      expect(report.collected).toEqual([true, true]);
    }
  }, 300_000);
});
