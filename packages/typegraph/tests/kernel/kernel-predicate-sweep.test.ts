/** KT-3 public-predicate sweep and KT-F9 engine-end killer check via KT-1. */
import { beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_KERNEL_PREDICATES } from "../../src/backend/kernel";
import type { KernelPredicates } from "../../src/backend/kernel/api";
import { type Engine, exploreKernelGraph } from "./kernel-graph-driver";
import { ignoreEngineEnd, PREDICATE_MUTANT_CASES } from "./predicate-mutants";
import { exploreSpecGraph, type SpecGraph } from "./spec-state-graph";

type PredicateMutantCase = (typeof PREDICATE_MUTANT_CASES)[number];
type PredicateMutantName = PredicateMutantCase[0];

const SWEEP_ENGINES: readonly Engine[] = ["sqlite", "pg"];

const REQUIRED_KILLERS = {
  "admit-when-doomed": ["sqlite", "pg"],
  "admit-after-settle": ["sqlite", "pg"],
  "ignore-engine-abort": ["pg"],
  "ignore-engine-end": ["sqlite", "pg"],
  "open-unit-beside-sibling": ["sqlite", "pg"],
  "ignore-recovery-failure": ["sqlite", "pg"],
  "ignore-partial-write": ["sqlite", "pg"],
  "ignore-late-failure": ["sqlite", "pg"],
  "doom-refusals": ["sqlite", "pg"],
  "skip-drain": ["sqlite", "pg"],
  "release-with-pending": ["sqlite", "pg"],
  "swallow-row-failure": ["sqlite", "pg"],
  "minimal-doom": ["sqlite", "pg"],
} as const satisfies Readonly<Record<PredicateMutantName, readonly Engine[]>>;

function predicatesWithMutant(entry: PredicateMutantCase): KernelPredicates {
  switch (entry[1]) {
    case "admissionRefusal": {
      return { ...DEFAULT_KERNEL_PREDICATES, admissionRefusal: entry[2] };
    }
    case "unitOpenRefusal": {
      return { ...DEFAULT_KERNEL_PREDICATES, unitOpenRefusal: entry[2] };
    }
    case "recoveryFailureDooms": {
      return { ...DEFAULT_KERNEL_PREDICATES, recoveryFailureDooms: entry[2] };
    }
    case "doomOnCallEnd": {
      return { ...DEFAULT_KERNEL_PREDICATES, doomOnCallEnd: entry[2] };
    }
    case "drainBeforeSettle": {
      return { ...DEFAULT_KERNEL_PREDICATES, drainBeforeSettle: entry[2] };
    }
    case "releaseRefusal": {
      return { ...DEFAULT_KERNEL_PREDICATES, releaseRefusal: entry[2] };
    }
    case "observeStatementFailure": {
      return {
        ...DEFAULT_KERNEL_PREDICATES,
        observeStatementFailure: entry[2],
      };
    }
  }
}

async function runPredicateMutant(
  engine: Engine,
  graph: SpecGraph,
  predicates: KernelPredicates,
): Promise<Readonly<{ killed: boolean; firstFailure?: string }>> {
  try {
    await exploreKernelGraph(engine, graph, predicates);
    return { killed: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const trace = /O1\/O2 mismatch after (.*?): expected/u.exec(message)?.[1];
    if (trace === undefined) throw error;
    return { killed: true, firstFailure: trace };
  }
}

describe("KT-3 engine-end killer (KT-F9)", () => {
  // Mutant: ignoreEngineEnd stops flipping admission on gen === "ended".
  it("kills ignore-engine-end on sqlite KT-1 in at most 4 actions", async () => {
    const graph = exploreSpecGraph("sqlite");
    const result = await runPredicateMutant("sqlite", graph, {
      ...DEFAULT_KERNEL_PREDICATES,
      admissionRefusal: ignoreEngineEnd,
    });
    expect(result.killed).toBe(true);
    const steps = result.firstFailure?.split(" -> ") ?? [];
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.length).toBeLessThanOrEqual(4);
  }, 45_000);
});

describe.skipIf(process.env["TYPEGRAPH_KT3_SWEEP"] !== "1")(
  "KT-3 public-predicate sweep",
  () => {
    const observedKillers = new Map<PredicateMutantName, Set<Engine>>();

    for (const engine of SWEEP_ENGINES) {
      let graph: SpecGraph;
      beforeAll(() => {
        graph = exploreSpecGraph(engine);
      });
      for (const entry of PREDICATE_MUTANT_CASES) {
        const [name] = entry;
        it(`${engine} ${name}`, async () => {
          const result = await runPredicateMutant(
            engine,
            graph,
            predicatesWithMutant(entry),
          );
          if (result.killed) {
            const killers = observedKillers.get(name) ?? new Set<Engine>();
            killers.add(engine);
            observedKillers.set(name, killers);
          }
          console.log(JSON.stringify({ engine, name, ...result }));
          const required: readonly Engine[] = REQUIRED_KILLERS[name];
          expect(result.killed).toBe(required.includes(engine));
        }, 45_000);
      }
    }

    // Mutant: remove "pg" from SWEEP_ENGINES -> ignore-engine-abort loses its required killer.
    it("kills every mutant on all required engines", () => {
      const missing: string[] = [];
      for (const [name] of PREDICATE_MUTANT_CASES) {
        const observed = observedKillers.get(name) ?? new Set<Engine>();
        for (const required of REQUIRED_KILLERS[name]) {
          if (!observed.has(required)) missing.push(`${name}:${required}`);
        }
      }
      expect(missing).toEqual([]);
    });
  },
);
