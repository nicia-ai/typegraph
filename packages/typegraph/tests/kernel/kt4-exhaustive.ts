/**
 * Opt-in depth-12 model-edge conformance, sharded across native workers.
 * Run from packages/typegraph:
 * TYPEGRAPH_KT4_EXHAUSTIVE=1 node --import tsx tests/kernel/kt4-exhaustive.ts sqlite
 * Repeat with pg. Concrete kernel replay is in kernel-generations-runtime.test.ts.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { conform } from "everystate";

const directory = path.dirname(fileURLToPath(import.meta.url));
const specDirectory = path.resolve(directory, "../../specs");
const tsxLoader = import.meta.resolve("tsx");
type Engine = "sqlite" | "pg";
type TraceRecord = Readonly<{ index: number; trace: string[] }>;
type Failure = TraceRecord & Readonly<{ status: string; message?: string }>;
type WorkerSummary = Readonly<{
  checked: number;
  mismatches: number;
  firstFailure?: Failure;
}>;
type CorpusCounts = Readonly<{
  nodes: number;
  rawEdges: number;
  transitions: number;
  reached: number;
  depth12: number;
  sample: number;
  seed: number;
}>;
const moduleSources = Object.fromEntries(
  ["TransactionSession", "KernelGenerations"].map((name) => [
    name,
    readFileSync(path.join(specDirectory, `${name}.tla`), "utf8"),
  ]),
);

async function worker(engine: Engine, shardPath: string): Promise<void> {
  const config = readFileSync(
    path.join(
      specDirectory,
      engine === "sqlite" ? "KernelGenerations.cfg" : "KernelGenerationsPg.cfg",
    ),
    "utf8",
  );
  let checked = 0;
  let mismatches = 0;
  let firstFailure: Failure | undefined;
  for await (const line of createInterface({
    input: createReadStream(shardPath),
  })) {
    const { index, trace } = JSON.parse(line) as TraceRecord;
    const verdict = conform({
      root: "KernelGenerations",
      modules: moduleSources,
      config,
      trace: trace.map((action) => ({ action })),
    });
    checked += 1;
    if (verdict.status !== "conforms") {
      mismatches += 1;
      firstFailure ??= {
        index,
        trace,
        status: verdict.status,
        ...("message" in verdict ? { message: verdict.message } : {}),
      };
    }
  }
  process.stdout.write(
    `${JSON.stringify({ checked, mismatches, firstFailure })}\n`,
  );
}

function runProcess(
  command: string,
  arguments_: readonly string[],
  cwd: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, arguments_, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${command} exited ${code}: ${stderr || stdout}`));
    });
  });
}

async function main(engine: string | undefined): Promise<void> {
  if (process.env["TYPEGRAPH_KT4_EXHAUSTIVE"] !== "1")
    throw new Error(
      "Set TYPEGRAPH_KT4_EXHAUSTIVE=1 to run the full depth-12 corpus",
    );
  if (engine !== "sqlite" && engine !== "pg")
    throw new Error("Usage: kt4-exhaustive.ts sqlite|pg");
  const workers = Number(
    process.env["TYPEGRAPH_KT4_WORKERS"] ??
      Math.min(12, Math.max(1, availableParallelism() - 2)),
  );
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 12)
    throw new Error("TYPEGRAPH_KT4_WORKERS must be 1–12");
  const scratch = mkdtempSync(path.join(tmpdir(), `typegraph-kt4-${engine}-`));
  const started = performance.now();
  try {
    for (const [name, source] of Object.entries(moduleSources))
      writeFileSync(path.join(scratch, `${name}.tla`), source);
    const configName =
      engine === "sqlite" ? "KernelGenerations.cfg" : "KernelGenerationsPg.cfg";
    writeFileSync(
      path.join(scratch, configName),
      readFileSync(path.join(specDirectory, configName)),
    );
    const launcher = path.join(
      path.dirname(fileURLToPath(import.meta.resolve("everystate"))),
      "../bin/everystate.mjs",
    );
    execFileSync(
      process.execPath,
      [
        launcher,
        "-config",
        configName,
        "-dump",
        "dot,actionlabels",
        "graph.dot",
        "KernelGenerations.tla",
      ],
      { cwd: scratch },
    );
    if (!existsSync(path.join(scratch, "graph.dot")))
      throw new Error("KT-4 needs everystate's native binary for -dump");
    const corpus = JSON.parse(
      await runProcess(
        process.execPath,
        [
          "--import",
          tsxLoader,
          path.join(directory, "kt4-corpus.ts"),
          path.join(scratch, "graph.dot"),
          scratch,
          String(workers),
        ],
        scratch,
      ),
    ) as CorpusCounts;
    if (
      corpus.nodes !== 332_754 ||
      corpus.rawEdges !== 1_119_795 ||
      corpus.transitions !== 406_170 ||
      corpus.reached !== 133_536 ||
      corpus.depth12 !== 127_672 ||
      corpus.sample !== 2000 ||
      corpus.seed !== 20_261_204
    )
      throw new Error(`KT-4 corpus drift: ${JSON.stringify(corpus)}`);
    const summaries = await Promise.all(
      Array.from({ length: workers }, (_, index) =>
        runProcess(
          process.execPath,
          [
            "--import",
            tsxLoader,
            fileURLToPath(import.meta.url),
            "--worker",
            engine,
            path.join(scratch, `shard-${index}.jsonl`),
          ],
          scratch,
        ).then((output) => JSON.parse(output) as WorkerSummary),
      ),
    );
    const checked = summaries.reduce((sum, result) => sum + result.checked, 0);
    const mismatches = summaries.reduce(
      (sum, result) => sum + result.mismatches,
      0,
    );
    const firstFailure = summaries
      .flatMap((result) =>
        result.firstFailure === undefined ? [] : [result.firstFailure],
      )
      .toSorted((left, right) => left.index - right.index)[0];
    const replayStarted = performance.now();
    const replayOutput = await runProcess(
      "pnpm",
      [
        "vitest",
        "run",
        "tests/kernel/kernel-generations-runtime.test.ts",
        "--reporter=dot",
        "-t",
        `${engine} (refuses|dooms|resolves)`,
      ],
      path.resolve(directory, "../.."),
    );
    if (!/Tests\s+7 passed/u.test(replayOutput))
      throw new Error(
        `KT-4 expected seven ${engine} kernel replays: ${replayOutput}`,
      );
    const replayWallSeconds = (performance.now() - replayStarted) / 1000;
    const result = {
      engine,
      workers,
      wallSeconds: (performance.now() - started) / 1000,
      kernelReplays: 7,
      replayWallSeconds,
      edgesCovered: checked,
      expectedEdges: corpus.transitions,
      mismatches,
      firstFailure,
      sampleSeed: corpus.seed,
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (checked !== corpus.transitions || mismatches > 0) process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") {
  const engine = process.argv[3];
  const shardPath = process.argv[4];
  if ((engine !== "sqlite" && engine !== "pg") || shardPath === undefined)
    throw new Error("KT-4 worker requires an engine and shard path");
  await worker(engine, shardPath);
} else await main(process.argv[2]);
