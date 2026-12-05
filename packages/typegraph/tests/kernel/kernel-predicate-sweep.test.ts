/** KT-3 opt-in public-predicate sweep through the KT-1 graph oracle. */
import { beforeAll, describe, it } from "vitest";

import { DEFAULT_KERNEL_PREDICATES } from "../../src/backend/kernel";
import type { KernelPredicates } from "../../src/backend/kernel/api";
import { exploreKernelGraph } from "./kernel-graph-driver";
import { PREDICATE_MUTANT_CASES } from "./predicate-mutants";
import { exploreSpecGraph, type SpecGraph } from "./spec-state-graph";

describe.skipIf(process.env["TYPEGRAPH_KT3_SWEEP"] !== "1")(
  "KT-3 public-predicate sweep",
  () => {
    for (const engine of ["sqlite", "pg"] as const) {
      let graph: SpecGraph;
      beforeAll(() => {
        graph = exploreSpecGraph(engine);
      });
      for (const [name, predicate, mutant] of PREDICATE_MUTANT_CASES) {
        it(`${engine} ${name}`, async () => {
          const predicates = {
            ...DEFAULT_KERNEL_PREDICATES,
            [predicate]: mutant,
          } as KernelPredicates;
          try {
            await exploreKernelGraph(engine, graph, predicates);
            console.log(JSON.stringify({ engine, name, killed: false }));
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            const trace = /O1\/O2 mismatch after (.*?): expected/u.exec(
              message,
            )?.[1];
            if (trace === undefined) throw error;
            console.log(
              JSON.stringify({
                engine,
                name,
                killed: true,
                firstFailure: trace,
              }),
            );
          }
        }, 45_000);
      }
    }
  },
);
