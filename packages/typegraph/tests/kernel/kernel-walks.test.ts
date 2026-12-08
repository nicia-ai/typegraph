/** KT-2: three-call, depth-40 random attempts checked against KernelCoverage. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { check, conform } from "everystate";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DEFAULT_KERNEL_PREDICATES } from "../../src/backend/kernel";
import type { KernelPredicates } from "../../src/backend/kernel/api";
import {
  apply,
  createRun,
  type Engine,
  type Slot,
} from "./kernel-graph-driver";
import { PREDICATE_MUTANT_CASES } from "./predicate-mutants";
import type { SpecAttempt } from "./spec-state-graph";

type Choice = Readonly<{
  slot: 0 | 1 | 2;
  action: number;
  variant: number;
}>;
const SLOTS = ["c1", "c2", "c3"] as const satisfies readonly Slot[];
const RESULTS = ["ok", "refusal", "failure", "refused"] as const;
const NETS = ["yes", "no", "unknown"] as const;
const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const MODULES = {
  TransactionSession: readFileSync(
    path.join(SPEC_DIR, "TransactionSession.tla"),
    "utf8",
  ),
  KernelCoverage: readFileSync(
    path.join(SPEC_DIR, "KernelCoverage.tla"),
    "utf8",
  ),
};
const RUNS = Number(process.env["TYPEGRAPH_KT2_RUNS"] ?? 300);
const SEED = 20_261_203;

function configFor(engine: Engine): string {
  const name =
    engine === "sqlite" ? "TransactionSession.cfg" : "TransactionSessionPg.cfg";
  return readFileSync(path.join(SPEC_DIR, name), "utf8").replace(
    "Calls = {c1, c2}",
    "Calls = {c1, c2, c3}",
  );
}

function attemptFor(choice: Choice): SpecAttempt {
  const slot = SLOTS[choice.slot];
  switch (choice.action) {
    case 0: {
      return { action: "CallStart", params: [slot] };
    }
    case 1: {
      return { action: "Read", params: [slot] };
    }
    case 2: {
      return { action: "Write", params: [slot] };
    }
    case 3: {
      return { action: "StatementError", params: [slot] };
    }
    case 4: {
      return { action: "StepFailedAfterEffect", params: [slot] };
    }
    case 5: {
      return { action: "SavepointOpen", params: [slot] };
    }
    case 6: {
      return { action: "RollbackTo", params: [slot] };
    }
    case 7: {
      return { action: "RollbackToFailed", params: [slot] };
    }
    case 8: {
      return { action: "Release", params: [slot] };
    }
    case 9: {
      const result =
        RESULTS[Math.floor(choice.variant / 3) % RESULTS.length] ?? "ok";
      const net = NETS[choice.variant % NETS.length] ?? "no";
      return { action: "CallEnd", params: [slot, result, net] };
    }
    case 10: {
      return { action: "EngineEnded" };
    }
    case 11: {
      return { action: "LockOrderLost" };
    }
    case 12: {
      return {
        action: "Settle",
        params: [choice.variant % 2 === 0 ? "returned" : "threw"],
      };
    }
    default: {
      return { action: choice.variant % 2 === 0 ? "EndCommit" : "EndReject" };
    }
  }
}

async function walk(
  engine: Engine,
  choices: readonly Choice[],
  predicates?: KernelPredicates,
): Promise<
  readonly Readonly<{
    action: string;
    params?: string[];
    state: Readonly<Record<string, string | boolean>>;
  }>[]
> {
  const run = createRun(engine, predicates);
  const observations: {
    action: string;
    params?: string[];
    state: Readonly<Record<string, string | boolean>>;
  }[] = [];
  for (const choice of choices) {
    const attempt = attemptFor(choice);
    const slot = SLOTS[choice.slot];
    const current = run.kernel.view(run.session);
    if (current.outcome !== "open") break;
    if (attempt.action === "CallStart" && run.slots[slot].call !== undefined)
      continue;
    if (
      [
        "Read",
        "Write",
        "StatementError",
        "StepFailedAfterEffect",
        "SavepointOpen",
        "RollbackTo",
        "RollbackToFailed",
        "Release",
        "CallEnd",
      ].includes(attempt.action) &&
      run.slots[slot].call === undefined
    )
      continue;
    if (attempt.action === "CallEnd" && run.slots[slot].parent !== undefined)
      continue;
    if (
      attempt.action === "SavepointOpen" &&
      run.slots[slot].parent !== undefined
    )
      continue;
    if (
      ["RollbackTo", "RollbackToFailed", "Release"].includes(attempt.action) &&
      run.slots[slot].parent === undefined
    )
      continue;
    if (attempt.action === "EngineEnded" && engine === "pg") continue;
    if (
      (attempt.action === "EndCommit" || attempt.action === "EndReject") &&
      (current.settle === "running" ||
        (attempt.action === "EndCommit" && current.settle !== "returned") ||
        current.calls.size > 0)
    )
      continue;
    const taken = await apply(run, attempt);
    await run.fake.idle();
    if (taken === undefined) continue;
    const view = run.kernel.view(run.session);
    observations.push({
      action: taken.action,
      ...(taken.params === undefined ? {} : { params: [...taken.params] }),
      state: {
        gen: view.gen,
        doomed: view.doomed,
        cb: view.settle,
        tx: view.outcome,
      },
    });
  }
  return observations;
}

describe("KT-2 three-call random walks", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    it(`KT-F${engine === "sqlite" ? "3" : "2"}: every ${engine} walk conforms`, async () => {
      const config = configFor(engine);
      expect(
        check({ root: "KernelCoverage", modules: MODULES, config }).result
          .status,
      ).toBe("ok");
      const choices = fc.array(
        fc.record({
          slot: fc.constantFrom(0, 1, 2),
          action: fc.integer({ min: 0, max: 13 }),
          variant: fc.integer({ min: 0, max: 11 }),
        }),
        { minLength: 40, maxLength: 40 },
      );
      const started = performance.now();
      console.log(`KT-2 ${engine} seed=${SEED} runs=${RUNS}`);
      await fc.assert(
        fc.asyncProperty(choices, async (steps) => {
          const trace = await walk(engine, steps);
          const verdict = conform({
            root: "KernelCoverage",
            modules: MODULES,
            config,
            trace: [...trace],
          });
          if (verdict.status !== "conforms")
            throw new Error(JSON.stringify({ verdict, trace }));
        }),
        { seed: SEED, numRuns: RUNS },
      );
      console.log(
        `KT-2 ${engine} elapsed=${(performance.now() - started).toFixed(1)}ms`,
      );
    }, 45_000);
  }
});

describe.skipIf(process.env["TYPEGRAPH_KT3_SWEEP"] !== "1")(
  "KT-3 mutant three-call walks",
  () => {
    for (const engine of ["sqlite", "pg"] as const) {
      const config = configFor(engine);
      for (const [name, predicate, mutant] of PREDICATE_MUTANT_CASES) {
        it(`${engine} ${name}`, async () => {
          const predicates = {
            ...DEFAULT_KERNEL_PREDICATES,
            [predicate]: mutant,
          } as KernelPredicates;
          const choices = fc.sample(
            fc.array(
              fc.record({
                slot: fc.constantFrom(0, 1, 2),
                action: fc.integer({ min: 0, max: 13 }),
                variant: fc.integer({ min: 0, max: 11 }),
              }),
              { minLength: 40, maxLength: 40 },
            ),
            { seed: SEED, numRuns: RUNS },
          );
          for (const [index, steps] of choices.entries()) {
            const trace = await walk(engine, steps, predicates);
            const verdict = conform({
              root: "KernelCoverage",
              modules: MODULES,
              config,
              trace: [...trace],
            });
            if (verdict.status !== "conforms") {
              console.log(
                JSON.stringify({
                  engine,
                  name,
                  killed: true,
                  run: index,
                  firstFailure: trace.map(({ action, params }) =>
                    params === undefined ? action : (
                      `${action}(${params.join(",")})`
                    ),
                  ),
                  verdict: verdict.status,
                }),
              );
              return;
            }
          }
          console.log(
            JSON.stringify({ engine, name, killed: false, runs: RUNS }),
          );
        }, 45_000);
      }
    }
  },
);
