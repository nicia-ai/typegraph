/** KT-7: child-process heap slope and weak lifetime of first operations. */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { beforeAll, expect, it } from "vitest";

const run = promisify(execFile);
type Result = Readonly<{
  mode: "direct" | "query";
  slopeBytesPerThousand: number;
  controlSlopeBytesPerThousand: number;
  excessBytesPerThousand: number;
  firstCleared: boolean;
  elapsedMs: number;
  snapshots?: Readonly<{ warmup: string; end: string }>;
  samples: readonly Readonly<{ calls: number; bytes: number }>[];
  controlSamples: readonly Readonly<{ calls: number; bytes: number }>[];
}>;

let measured: Readonly<{ direct: Result; query: Result }>;

beforeAll(async () => {
  const script = path.join(import.meta.dirname, "kernel-heap-child.ts");
  const { stdout } = await run(
    process.execPath,
    ["--expose-gc", "--import", "tsx", script],
    { cwd: path.resolve(import.meta.dirname, "../.."), timeout: 90_000 },
  );
  measured = JSON.parse(stdout) as Readonly<{
    direct: Result;
    query: Result;
  }>;
  console.log(`KT-7 ${JSON.stringify(measured)}`);
}, 100_000);

// Mutant: the kernel retains an ended id or operation per call.
it("both 200k-call excess slopes stay below 1 KB per 1k", () => {
  for (const result of [measured.direct, measured.query]) {
    expect(result.samples).toHaveLength(10);
    expect(result.controlSamples).toHaveLength(10);
    expect
      .soft(
        result.excessBytesPerThousand,
        `KT-7 ${result.mode} snapshots ${JSON.stringify(result.snapshots)}`,
      )
      .toBeLessThan(1024);
  }
});

it("KT-7 releases the first operation in each path", () => {
  expect(measured.direct.firstCleared).toBe(true);
  expect(measured.query.firstCleared).toBe(true);
});
