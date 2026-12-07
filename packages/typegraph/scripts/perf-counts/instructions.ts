import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { loadTransitionalLedger } from "../../tests/guards/ratchet-helper";
import { assertPositiveInstructionSample } from "./gate-decisions";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../../../..");
const WORKER = path.join(import.meta.dirname, "instructions-workload.mjs");
const COUNTER_SOURCE = path.join(import.meta.dirname, "instructions-counter.c");
const WINDOW_TIMEOUT_MS = 60_000;
const ROWS = [
  "claim-h0",
  "claim-h1",
  "node-create-h0",
  "node-create-h1",
  "node-update-h0",
  "node-update-h1",
] as const;
const REPEATS = 6;
const WRITES = 3500;

type Tree = Readonly<{ root: string; sha: string }>;

async function run(
  file: string,
  args: readonly string[],
  cwd: string,
): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 180_000,
  });
  return stdout.trim();
}

async function waitForWindow(): Promise<void> {
  const lock = process.env["TYPEGRAPH_PERF_WINDOW_LOCK"];
  if (!lock) return;
  const deadline = Date.now() + WINDOW_TIMEOUT_MS;
  while (fs.existsSync(lock)) {
    if (Date.now() >= deadline)
      throw new Error(
        `Timed out waiting for TYPEGRAPH_PERF_WINDOW_LOCK: ${lock}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function inspectTree(root: string, label: string): Promise<Tree> {
  const resolved = path.resolve(root);
  if (!fs.existsSync(path.join(resolved, "packages/typegraph/package.json")))
    throw new Error(`${label} tree is missing a package checkout: ${resolved}`);
  const status = await run("git", ["status", "--porcelain"], resolved);
  if (status.length > 0)
    throw new Error(`${label} tree is dirty: ${resolved}\n${status}`);
  const sha = await run("git", ["rev-parse", "HEAD"], resolved);
  return { root: fs.realpathSync(resolved), sha };
}

async function build(tree: Tree): Promise<void> {
  await waitForWindow();
  await run("pnpm", ["--filter", "@nicia-ai/typegraph", "build"], tree.root);
  if ((await run("git", ["rev-parse", "HEAD"], tree.root)) !== tree.sha)
    throw new Error(`Tree changed during build: ${tree.root}`);
  const status = await run("git", ["status", "--porcelain"], tree.root);
  if (status.length > 0)
    throw new Error(`Build dirtied tree: ${tree.root}\n${status}`);
}

async function count(
  counter: string,
  tree: Tree,
  row: string,
  writes: number,
): Promise<number> {
  await waitForWindow();
  const [operation, history] = row.split("-h");
  if (operation === undefined || history === undefined)
    throw new Error(`Invalid instruction row: ${row}`);
  const output = await run(
    counter,
    [process.execPath, WORKER, tree.root, operation, history, String(writes)],
    tree.root,
  );
  const match = /^ICOUNT (\d+)$/.exec(output);
  if (match === null)
    throw new Error(`Invalid instruction counter output: ${output}`);
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value))
    throw new Error(`Instruction count outside safe range: ${output}`);
  return value;
}

async function sample(
  counter: string,
  tree: Tree,
  row: string,
): Promise<number> {
  const zero = await count(counter, tree, row, 0);
  const full = await count(counter, tree, row, 500);
  const perWrite = (full - zero) / WRITES;
  assertPositiveInstructionSample(perWrite, row, tree.root);
  return perWrite;
}

function standardError(differences: readonly number[]): number {
  const mean =
    differences.reduce((sum, value) => sum + value, 0) / differences.length;
  const variance =
    differences.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    (differences.length - 1);
  return Math.sqrt(variance / differences.length);
}

async function measureRow(
  counter: string,
  base: Tree,
  current: Tree,
  row: string,
): Promise<string | undefined> {
  const baseSamples: number[] = [];
  const currentSamples: number[] = [];
  for (let index = 0; index < REPEATS; index++) {
    // Each round starts with A and ends with B; every sample has a fresh process.
    baseSamples.push(await sample(counter, base, row));
    currentSamples.push(await sample(counter, current, row));
  }
  const baseMean = baseSamples.reduce((sum, value) => sum + value, 0) / REPEATS;
  const currentMean =
    currentSamples.reduce((sum, value) => sum + value, 0) / REPEATS;
  const differences = baseSamples.map((value, index) => {
    const currentSample = currentSamples[index];
    if (currentSample === undefined) throw new Error(`Missing sample ${index}`);
    return currentSample - value;
  });
  const rise = currentMean - baseMean;
  const error = standardError(differences);
  const threshold = Math.max(baseMean * 0.01, 3 * error);
  const family = `perf:${row}:instructions`;
  console.log(
    `${family}: base=${baseMean.toFixed(1)} current=${currentMean.toFixed(1)} rise=${rise.toFixed(1)} SE=${error.toFixed(1)} threshold=${threshold.toFixed(1)}`,
  );
  if (rise <= threshold) return undefined;
  const covered = loadTransitionalLedger().rows.some(
    (entry) => entry.family === family && /^R[1-7]$/.test(entry.owner),
  );
  return covered ? undefined : (
      `${family}: unruled rise ${rise.toFixed(1)} > ${threshold.toFixed(1)}`
    );
}

export async function checkInstructions(): Promise<string | undefined> {
  if (process.env["TYPEGRAPH_PERF_INSTRUCTIONS"] !== "1") {
    console.log("instructions: skipped (unavailable)");
    return;
  }
  const basePath = process.env["TYPEGRAPH_PERF_BASE_TREE"];
  if (!basePath)
    throw new Error(
      "TYPEGRAPH_PERF_INSTRUCTIONS=1 requires TYPEGRAPH_PERF_BASE_TREE",
    );
  const current = await inspectTree(ROOT, "current");
  const base = await inspectTree(basePath, "base");
  if (base.root === current.root)
    throw new Error("TYPEGRAPH_PERF_BASE_TREE must be a separate checkout");
  console.log(`instructions trees: base=${base.sha} current=${current.sha}`);
  const cache = path.join(os.tmpdir(), "typegraph-perf-counts");
  fs.mkdirSync(cache, { recursive: true });
  const counter = path.join(cache, "instructions-counter");
  const temporaryCounter = path.join(
    cache,
    `instructions-counter-${process.pid}-${randomUUID()}`,
  );
  await waitForWindow();
  try {
    await run(
      "cc",
      ["-O2", "-Wall", "-Wextra", COUNTER_SOURCE, "-o", temporaryCounter],
      ROOT,
    );
    fs.renameSync(temporaryCounter, counter);
  } finally {
    if (fs.existsSync(temporaryCounter)) fs.unlinkSync(temporaryCounter);
  }
  await Promise.all([build(base), build(current)]);
  const results = await Promise.all(
    ROWS.map(async (row) => measureRow(counter, base, current, row)),
  );
  const failures = results.filter(
    (result): result is string => result !== undefined,
  );
  return failures.length > 0 ? failures.join("\n") : undefined;
}
