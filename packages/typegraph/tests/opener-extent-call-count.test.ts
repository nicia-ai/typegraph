/**
 * KPERF-SOLO §3 / STOP 11 h1 call-count pin: an autocommit `edges.create`
 * claim write with `history: true` on SQLite stays at or below base + 43
 * (3932 + 43 = 3975) `packages/typegraph/src/` JS calls per write, with
 * exactly one kernel `startCall` and one `endCall` per write (site 2 A does
 * not start a kernel call on SQLite, while site 2 B starts one lazily on its
 * first flush statement).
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
const MAX_H1_SRC_CALLS_PER_WRITE = 3978;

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
  // Mutant: eager startCall in withOpenerExtent raises startCallsPerWrite /
  // endCallsPerWrite from 3 to 4.
  it("keeps h1 claim writes within 3978 src calls with three startCall and three endCall per write", async () => {
    const report = await runProbe();
    expect(report.totalCallsPerWrite).toBeLessThanOrEqual(
      MAX_H1_SRC_CALLS_PER_WRITE,
    );
    // Two withKernelStep step calls from createEdgeWithPlan's executeGraphCommand now run over the frame operation, plus the capture flush's lazy extent call.
    expect(report.startCallsPerWrite).toBe(3);
    expect(report.endCallsPerWrite).toBe(3);
  }, 60_000);
});
