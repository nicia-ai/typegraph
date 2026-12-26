/**
 * Runs the baseline and appends one JSON line per measurement:
 *   node run.mjs --package-dir=<dir> --output=<file> [--parts=sqlite,postgres,locks]
 *                [--rounds=3] [--workloads=a,b] [--bytes=256,4096,65536]
 * Every measurement is a process of its own, so that no layer inherits another
 * one's compiled code. Rounds repeat the whole part, so drift reaches every
 * layer alike.
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { hasLayer, LAYERS, WORKLOADS } from "./workloads.mjs";

const { values: options } = parseArgs({
  options: {
    "package-dir": { type: "string" },
    output: { type: "string" },
    parts: { type: "string", default: "sqlite,postgres,locks" },
    rounds: { type: "string", default: "3" },
    workloads: { type: "string", default: Object.keys(WORKLOADS).join(",") },
    bytes: { type: "string", default: "256,4096,65536" },
    "one-way": { type: "string", default: "0,0.5,2.5" },
  },
});
if (options["package-dir"] === undefined || options.output === undefined)
  throw new Error("--package-dir and --output are required.");
const directory = path.resolve(options["package-dir"]);
const numbers = (list) => list.split(",").map(Number);
const PROCESS_LIMIT_MILLISECONDS = 240_000;
/** Lanes leave most cores idle, so that lanes do not slow each other. */
const LANES = Math.max(1, Math.floor(os.availableParallelism() / 3));

function run(script, parameters, environment = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--expose-gc",
        "--min-semi-space-size=256",
        "--max-semi-space-size=256",
        path.join(import.meta.dirname, script),
        directory,
        ...parameters.map(String),
      ],
      {
        env: { ...process.env, ...environment },
        timeout: PROCESS_LIMIT_MILLISECONDS,
      },
    );
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.on("close", (code) => {
      const line =
        code === 0 ?
          JSON.parse(output)
        : { failed: [script, ...parameters], code, error: errors.slice(-600) };
      appendFileSync(
        options.output,
        `${JSON.stringify({ part: script.replace(".mjs", ""), ...line })}\n`,
      );
      if (code !== 0) console.error(script, ...parameters, "failed", code);
      resolve();
    });
  });
}

async function inLanes(lanes, jobs) {
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (let job = queue.shift(); job !== undefined; job = queue.shift())
        await job();
    }),
  );
}

/** Large batches of large documents measure memory copies and little else. */
const isMeasured = (workload, bytes) =>
  (WORKLOADS[workload].rows ?? 1) * bytes <= 8 * 1024 * 1024;

function layerJobs(script, environments) {
  return options.workloads.split(",").flatMap((workload) =>
    numbers(options.bytes)
      .filter((bytes) => isMeasured(workload, bytes))
      .flatMap((bytes) =>
        LAYERS.filter((layer) => hasLayer(workload, layer)).flatMap((layer) =>
          environments.map(
            (environment) => () =>
              run(script, [workload, layer, bytes], environment),
          ),
        ),
      ),
  );
}

function lockJobs() {
  const cases = [
    ["create", ["independent", "graphs"]],
    ["update", ["independent", "conflicting", "graphs"]],
    ["create-10", ["independent", "graphs"]],
    ["create-plain", ["independent"]],
    ["update-plain", ["independent", "conflicting"]],
  ];
  return cases.flatMap(([workload, scenarios]) =>
    scenarios.flatMap((scenario) =>
      numbers(options["one-way"]).flatMap((oneWay) =>
        [1, 8, 32].map(
          (clients) => () =>
            run("lock-phases.mjs", [workload, scenario, clients, 3], {
              ONE_WAY_MILLISECONDS: String(oneWay),
            }),
        ),
      ),
    ),
  );
}

appendFileSync(
  options.output,
  `${JSON.stringify({
    part: "environment",
    node: process.version,
    cpu: os.cpus()[0]?.model,
    cores: os.availableParallelism(),
    kernel: os.release(),
    startedAt: new Date().toISOString(),
  })}\n`,
);
const parts = options.parts.split(",");
for (let round = 0; round < Number(options.rounds); round += 1) {
  if (parts.includes("sqlite"))
    await inLanes(LANES, layerJobs("sqlite.mjs", [{}]));
  if (parts.includes("postgres"))
    await inLanes(Math.min(2, LANES), layerJobs("postgres.mjs", [{}]));
  if (parts.includes("locks")) await inLanes(1, lockJobs());
  console.error(`round ${round + 1} done`);
}
