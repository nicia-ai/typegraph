/**
 * KPERF-SOLO §3 / STOP 11 h1 call-count pin: an autocommit `edges.create`
 * claim write with `history: true` on SQLite records the F3 intermediate
 * source-call count and two kernel call brackets per write. One bracket is
 * the new root call; site 2 B starts the other lazily on its first flush.
 * Stream A R6 owns the one-bracket end state.
 *
 * Re-based on the integrated feat tip per K2A-PIN-INTEGRATED: the base was
 * 3861 on K2a's old base; the +71 since then is R-b1 +25, B1a +4 and
 * E-core +42.
 *
 * Runs `tests/fixtures/h1-claim-call-count-probe.ts` in a child process via
 * `execFile` so V8 precise coverage matches `call-count.mts` verbatim and
 * cannot collide with Vitest's own inspector or transforms.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const runFile = promisify(execFile);
const packageRoot = path.resolve(import.meta.dirname, "..");
const PROBE = "tests/fixtures/h1-claim-call-count-probe.ts";

/**
 * Integrated feat base (3932, measured without K2a using this probe) + K2a's
 * 1.5 us/write share at 35 ns/call (+43) = 3975.
 * R-a2 re-base (K2A-PIN-INTEGRATED): R-a2's booked h1 +3 gives 3978.
 */
// F3 root call bracket: measured intermediate count. Stream A R6 owns the
// one-bracket end state and will restore the single-call pin.
const MAX_H1_SRC_CALLS_PER_WRITE = 4145.348;

type CallCountReport = Readonly<{
  totalCallsPerWrite: number;
  startCallsPerWrite: number;
  endCallsPerWrite: number;
  endCallSettledPerWrite: number;
}>;

async function runProbe(): Promise<CallCountReport> {
  const { stdout } = await runFile(
    process.execPath,
    ["--import", "tsx", PROBE],
    { cwd: packageRoot, encoding: "utf8", timeout: 60_000 },
  );
  const line = stdout.trim().split("\n").at(-1);
  if (line === undefined) {
    throw new Error("the h1 call-count probe printed nothing");
  }
  return JSON.parse(line) as CallCountReport;
}

describe("opener extent h1 claim call-count pin", () => {
  // Mutant: eager startCall in withOpenerExtent raises totalCallsPerWrite
  // by ~29 and startCallsPerWrite / endCallsPerWrite from 2 to 3.
  it("keeps the F3 h1 claim count at two settled kernel calls per write", async () => {
    const report = await runProbe();
    expect(report.totalCallsPerWrite).toBeLessThanOrEqual(
      MAX_H1_SRC_CALLS_PER_WRITE,
    );
    expect(report.startCallsPerWrite).toBe(2);
    expect(report.endCallsPerWrite).toBe(2);
  }, 60_000);
});
