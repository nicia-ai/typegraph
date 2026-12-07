import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import {
  assertRatchetCounts,
  loadRatchetBaselines,
  loadTransitionalLedger,
} from "../../tests/guards/ratchet-helper";
import {
  perfGateFails,
  perfGateMode,
  shouldRewriteDetails,
  storedMetricUpdateMode,
} from "./gate-decisions";
import { checkInstructions } from "./instructions";
import { assertPerfLedgerOwners } from "./ledger-owner";
import { writePerfDetails } from "./write-details";

type Metric = "calls" | "statements" | "awaits" | "allocatedBytes";
type Measurement = Readonly<
  Record<Metric, number> & {
    functions: Readonly<Record<string, number>>;
    shapes: Readonly<Record<string, number>>;
    byteBatches: readonly number[];
  }
>;
const METRICS: readonly Metric[] = [
  "calls",
  "statements",
  "awaits",
  "allocatedBytes",
];
const ROWS = [
  "claim-h0",
  "claim-h1",
  "node-create-h0",
  "node-create-h1",
  "node-update-h0",
  "node-update-h1",
] as const;
// Conservative ceiling from loaded-host runs at the seed tip, rounded upward
// from the widest observed spread. The ranges are recorded in the lane report.
const ALLOCATION_TOLERANCE = 0.018;
const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "../..");
const DETAIL_PATH = path.join(import.meta.dirname, "baseline-details.json");
const UPDATE_COMMAND =
  "TYPEGRAPH_RATCHET_UPDATE=1 pnpm --filter @nicia-ai/typegraph test:perf-counts";
const execFileAsync = promisify(execFile);

function topDeltas(
  actual: Readonly<Record<string, number>>,
  baseline: Readonly<Record<string, number>>,
): string[] {
  return [...new Set([...Object.keys(actual), ...Object.keys(baseline)])]
    .map((name) => ({
      name,
      delta: (actual[name] ?? 0) - (baseline[name] ?? 0),
    }))
    .filter(({ delta }) => delta !== 0)
    .toSorted((left, right) => Math.abs(right.delta) - Math.abs(left.delta))
    .slice(0, 15)
    .map(
      ({ name, delta }) =>
        `${name}: ${delta > 0 ? "+" : ""}${delta.toFixed(3)}`,
    );
}

async function readMeasurements(): Promise<
  Readonly<Record<string, Measurement>>
> {
  const pairs = await Promise.all(
    ROWS.map(async (row) => {
      const [operation, history] = row.split("-h") as [string, string];
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/perf-counts/measure.mts",
          operation,
          history,
        ],
        { cwd: PACKAGE_ROOT, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
      );
      const measurement = JSON.parse(stdout) as Measurement;
      console.log(
        `${row}: ${METRICS.map((metric) => `${metric}=${measurement[metric]}`).join(" ")}`,
      );
      return [row, measurement] as const;
    }),
  );
  return Object.fromEntries(pairs);
}

async function main(): Promise<void> {
  const mode = perfGateMode(process.env["TYPEGRAPH_PERF_GATE"]);
  const recordPath = process.env["TYPEGRAPH_PERF_RECORD"];
  const { stdout: shaOutput } = await execFileAsync(
    "git",
    ["rev-parse", "HEAD"],
    { cwd: REPO_ROOT },
  );
  const { stdout: statusOutput } = await execFileAsync(
    "git",
    ["status", "--porcelain"],
    { cwd: REPO_ROOT },
  );
  const record: {
    sha: string;
    dirty: boolean;
    timestamp: string;
    mode: typeof mode;
    cells: Record<string, { actual: number; baseline: number; delta: number }>;
    instructions: string;
    would_fail: boolean;
    reasons: string[];
    error?: string;
  } = {
    sha: shaOutput.trim(),
    dirty: statusOutput.trim().length > 0,
    timestamp: new Date().toISOString(),
    mode,
    cells: {},
    instructions: "unavailable",
    would_fail: false,
    reasons: [],
  };
  function writeRecord(): void {
    if (recordPath)
      fs.writeFileSync(recordPath, `${JSON.stringify(record, undefined, 2)}\n`);
  }
  try {
    assertPerfLedgerOwners(loadTransitionalLedger().rows);
    const [measurementResult, instructionResult] = await Promise.allSettled([
      readMeasurements(),
      checkInstructions(),
    ]);
    const failures: string[] = [];
    if (instructionResult.status === "rejected") {
      failures.push(`instructions: ${String(instructionResult.reason)}`);
      if (mode === "record") console.log("instructions: unavailable");
    } else if (process.env["TYPEGRAPH_PERF_INSTRUCTIONS"] === "1") {
      record.instructions = instructionResult.value ?? "passed";
      if (instructionResult.value !== undefined)
        failures.push(`instructions: ${instructionResult.value}`);
    }
    if (measurementResult.status === "rejected") {
      failures.push(`stored metrics: ${String(measurementResult.reason)}`);
      throw new Error(failures.join("\n\n"));
    }
    const measurements = measurementResult.value;
    const updateMode = storedMetricUpdateMode(
      process.env["TYPEGRAPH_RATCHET_UPDATE"] === "1",
      (
        instructionResult.status === "fulfilled" &&
          instructionResult.value === undefined
      ) ?
        "fulfilled"
      : "rejected",
    );
    const baselines = loadRatchetBaselines();
    const expectedFamilies = new Set(
      ROWS.flatMap((row) => METRICS.map((metric) => `perf:${row}:${metric}`)),
    );
    const unexpectedFamilies = Object.keys(baselines.families).filter(
      (family) => family.startsWith("perf:") && !expectedFamilies.has(family),
    );
    if (unexpectedFamilies.length > 0) {
      throw new Error(
        `Unexpected perf ratchet families: ${unexpectedFamilies.join(", ")}`,
      );
    }
    const details = JSON.parse(
      fs.readFileSync(DETAIL_PATH, "utf8"),
    ) as Readonly<Record<string, Measurement>>;
    if (
      instructionResult.status === "rejected" ||
      instructionResult.value !== undefined
    ) {
      for (const row of ROWS) {
        const actual = measurements[row];
        const previous = details[row];
        if (actual === undefined || previous === undefined) continue;
        for (const line of topDeltas(actual.functions, previous.functions))
          console.error(
            `${mode === "record" ? "RECORD-ONLY: " : ""}${row} call ${line}`,
          );
        for (const line of topDeltas(actual.shapes, previous.shapes))
          console.error(
            `${mode === "record" ? "RECORD-ONLY: " : ""}${row} statement ${line}`,
          );
      }
    }
    const measuredByFamily: Record<string, number> = {};
    const detailsByFamily: Record<string, readonly string[]> = {};
    for (const row of ROWS) {
      const actual = measurements[row];
      if (actual === undefined)
        throw new Error(`Missing measurement for ${row}`);
      const previous = details[row];
      if (previous === undefined)
        throw new Error(`Missing detail baseline for ${row}`);
      for (const metric of METRICS) {
        if (!Number.isFinite(actual[metric]) || actual[metric] <= 0) {
          throw new Error(`Invalid ${metric} measurement for ${row}`);
        }
        const family = `perf:${row}:${metric}`;
        const recorded = baselines.families[family];
        if (recorded === undefined)
          throw new Error(`Missing baseline ${family}`);
        const scaled =
          metric === "allocatedBytes" ?
            Math.round(actual[metric])
          : Math.round(actual[metric] * 1000);
        const tolerance =
          metric === "allocatedBytes" ?
            Math.floor(recorded.baseline * ALLOCATION_TOLERANCE)
          : 0;
        // Allocation profiles are sampled. Values within the published spread
        // are treated as unchanged; a larger decrease still tightens via G0.
        measuredByFamily[family] =
          Math.abs(scaled - recorded.baseline) <= tolerance ?
            recorded.baseline
          : scaled;
        record.cells[family] = {
          actual: scaled,
          baseline: recorded.baseline,
          delta: scaled - recorded.baseline,
        };
        console.log(
          `${family}: measured=${scaled} baseline=${recorded.baseline} delta=${scaled - recorded.baseline}`,
        );
        detailsByFamily[family] = [
          ...topDeltas(actual.functions, previous.functions).map(
            (line) => `call ${line}`,
          ),
          ...topDeltas(actual.shapes, previous.shapes).map(
            (line) => `statement ${line}`,
          ),
        ];
        if (
          metric === "allocatedBytes" &&
          Math.abs(scaled - recorded.baseline) > tolerance &&
          scaled < recorded.baseline &&
          !updateMode
        ) {
          failures.push(
            `${family}: sampled decrease requires ${UPDATE_COMMAND}`,
          );
        }
      }
    }
    try {
      assertRatchetCounts(measuredByFamily, {
        detailsByFamily,
        prefixes: ROWS.map((row) => `perf:${row}:`),
        updateMode,
      });
    } catch (error) {
      failures.push(
        (error instanceof Error ? error.message : String(error)).replaceAll(
          "pnpm --filter @nicia-ai/typegraph guards:update",
          UPDATE_COMMAND,
        ),
      );
    }
    record.reasons = failures;
    record.would_fail = failures.length > 0;
    if (mode === "record")
      for (const failure of failures)
        for (const line of failure.split("\n"))
          console.error(`RECORD-ONLY: ${line}`);
    writeRecord();
    if (perfGateFails(mode, failures)) throw new Error(failures.join("\n\n"));
    if (
      updateMode &&
      ROWS.some((row) => {
        const previous = details[row];
        const actual = measurements[row];
        if (previous === undefined || actual === undefined)
          throw new Error(`Missing detail measurement for ${row}`);
        return shouldRewriteDetails(
          previous,
          actual,
          measuredByFamily[`perf:${row}:allocatedBytes`] !==
            baselines.families[`perf:${row}:allocatedBytes`]?.baseline,
        );
      })
    )
      writePerfDetails(measurements, DETAIL_PATH);
  } catch (error) {
    if (record.reasons.length === 0) {
      record.error = error instanceof Error ? error.message : String(error);
      console.error(`PERF RECORD FAILED: ${record.error}`);
      writeRecord();
    }
    throw error;
  }
}

await main();
