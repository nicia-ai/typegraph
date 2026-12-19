/** The published release is an oracle for JSON-safe public-API workloads.
 * fast-check shrinks the initial examples and random commands. Each exact
 * difference in KNOWN_DIVERGENCES must still occur or the test fails.
 */
import { spawn } from "node:child_process";
import { existsSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";

import * as core from "../../src";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import {
  materializeCommands,
  type Observation,
  type Oracle,
  runWorkload,
  type Workload,
  workloadCommands,
} from "../oracles/workload";
import { propertyRuns, propertyTestTimeout } from "./run-budget";

type Difference = Readonly<{
  path: string;
  previous: unknown;
  current: unknown;
}>;
type LedgerEntry = Difference &
  Readonly<{
    reason:
      | Readonly<{ changeset: `.changeset/${string}.md` }>
      | Readonly<{ defect: string }>;
  }>;

/** Exact observations, each justified by a changeset or described as a defect.
 * Only the top-level step index is wildcarded. Nested positions stay exact.
 */
const KNOWN_DIVERGENCES: readonly LedgerEntry[] = [];

function compare(
  previous: unknown,
  current: unknown,
  path: string,
): readonly Difference[] {
  if (isDeepStrictEqual(previous, current)) return [];
  if (Array.isArray(previous) && Array.isArray(current)) {
    return Array.from(
      { length: Math.max(previous.length, current.length) },
      (_value, index) =>
        compare(previous[index], current[index], `${path}[${index}]`),
    ).flat();
  }
  if (
    typeof previous === "object" &&
    previous !== null &&
    !Array.isArray(previous) &&
    typeof current === "object" &&
    current !== null &&
    !Array.isArray(current)
  ) {
    const left = previous as Record<string, unknown>;
    const right = current as Record<string, unknown>;
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap(
      (key) => compare(left[key], right[key], `${path}.${key}`),
    );
  }
  return [{ path, previous, current }];
}

function differences(
  workload: Workload,
  previous: Observation,
  current: Observation,
): readonly Difference[] {
  return [
    ...compare(
      previous.results.length,
      current.results.length,
      "results.length",
    ),
    ...Array.from(
      { length: Math.max(previous.results.length, current.results.length) },
      (_value, index) =>
        compare(
          previous.results[index],
          current.results[index],
          `steps[*:${workload.steps[index]?.kind}].result`,
        ),
    ).flat(),
    ...compare(previous.state, current.state, "state"),
  ];
}

async function runPrevious(workload: Workload): Promise<Observation> {
  const childPath = fileURLToPath(
    new URL("../oracles/workload/previous-child.ts", import.meta.url),
  );
  const child = spawn(process.execPath, ["--import", "tsx", childPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const output: Buffer[] = [];
  const errors: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
  child.stdin.end(JSON.stringify(workload));
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      resolve(code);
    });
  });
  if (exit !== 0)
    throw new Error(
      `previous release process exited ${exit}: ${Buffer.concat(errors).toString("utf8")}`,
    );
  return JSON.parse(Buffer.concat(output).toString("utf8")) as Observation;
}

const runtime = {
  core,
  sqlite: createLocalSqliteBackend,
  pglite: createLocalPgliteBackend,
};
const counts = new Map<
  string,
  { operations: number; previous: number; current: number }
>();
const observedLedger = new Set<number>();

function recordCounts(
  workload: Workload,
  previous: Observation,
  current: Observation,
): void {
  for (const [index, step] of workload.steps.entries()) {
    const operation = step.kind === "transaction" ? step.outcome : step.kind;
    const key = `${workload.dialect}/${workload.history ? "history" : "live"}/${operation}`;
    const row = counts.get(key) ?? { operations: 0, previous: 0, current: 0 };
    row.operations += 1;
    row.previous += previous.statements[index] ?? 0;
    row.current += current.statements[index] ?? 0;
    counts.set(key, row);
  }
}

const previousReleaseOracle: Oracle = (workload, current, previous) => {
  recordCounts(workload, previous, current);
  const found = differences(workload, previous, current);
  const unknown = found.filter((difference) => {
    const index = KNOWN_DIVERGENCES.findIndex(
      (entry) =>
        entry.path === difference.path &&
        isDeepStrictEqual(entry.previous, difference.previous) &&
        isDeepStrictEqual(entry.current, difference.current),
    );
    if (index !== -1) observedLedger.add(index);
    return index === -1;
  });
  expect(unknown, `workload: ${JSON.stringify(workload)}`).toEqual([]);
};

afterAll(() => {
  const lines = [
    "previous-release statement counts (report only; statements per operation)",
    "dialect/mode/command | operations | previous | current",
  ];
  for (const [key, row] of [...counts].toSorted(([left], [right]) =>
    left.localeCompare(right),
  ))
    lines.push(
      `${key} | ${row.operations} | ${(row.previous / row.operations).toFixed(1)} | ${(row.current / row.operations).toFixed(1)}`,
    );
  writeSync(1, `${lines.join("\n")}\n`);
});

describe.each(["sqlite", "pglite"] as const)(
  "previous release oracle [%s]",
  (dialect) => {
    it.each([false, true])(
      "matches history=%s",
      async (history) => {
        await fc.assert(
          fc.asyncProperty(
            workloadCommands(8, dialect, "previous"),
            async (commands) => {
              const workload: Workload = {
                dialect,
                history,
                steps: await materializeCommands(commands),
              };
              const [previous, current] = await Promise.all([
                runPrevious(workload),
                runWorkload(runtime, workload),
              ]);
              await previousReleaseOracle(workload, current, previous);
            },
          ),
          { numRuns: propertyRuns({ ci: 3, local: 3 }) },
        );
      },
      propertyTestTimeout(240_000),
    );
  },
);

it("has no stale divergence ledger entries", () => {
  const unjustified = KNOWN_DIVERGENCES.filter(({ reason }) => {
    if ("defect" in reason) return reason.defect.trim() === "";
    return (
      !/^\.changeset\/[^/]+\.md$/u.test(reason.changeset) ||
      !existsSync(new URL(`../../../../${reason.changeset}`, import.meta.url))
    );
  });
  expect(unjustified).toEqual([]);
  const stale = KNOWN_DIVERGENCES.filter(
    (_entry, index) => !observedLedger.has(index),
  );
  expect(stale, "stale previous-release divergence ledger entries").toEqual([]);
});
