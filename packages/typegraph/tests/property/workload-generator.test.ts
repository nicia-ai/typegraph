import fc from "fast-check";
import { expect, it } from "vitest";

import * as core from "../../src";
import { createLocalPgliteBackend as pglite } from "../../src/backend/postgres/pglite";
import { createLocalSqliteBackend as sqlite } from "../../src/backend/sqlite/local";
import {
  materializeCommands,
  runWorkload,
  workloadCommands,
} from "../oracles/workload";

it.each([
  { dialect: "sqlite", seed: 42, numRuns: 100 },
  // This seed reaches all three outcomes in one PGlite database.
  { dialect: "pglite", seed: 318, numRuns: 1 },
] as const)(
  "reaches successful random edge writes and deliberate rollbacks on $dialect",
  async ({ dialect, seed, numRuns }) => {
    const reached = new Set<string>();
    // Exclude the mandatory prefix from coverage. Exercise actual store outcomes.
    for (const sample of fc.sample(workloadCommands(8, dialect, "previous"), {
      seed,
      numRuns,
    })) {
      const steps = await materializeCommands(sample);
      const { results } = await runWorkload(
        { core, sqlite, pglite },
        { steps, dialect, history: true },
      );
      for (const [index, step] of steps.entries()) {
        if (index < sample[1].length) continue;
        const result = results[index];
        if (!result) continue;
        if (step.kind === "createEdge" && "value" in result)
          reached.add("createEdge");
        if (step.kind !== "transaction") continue;
        if (
          step.outcome === "commit" &&
          "value" in result &&
          step.steps.some((nested) => nested.kind === "createEdge")
        )
          reached.add("committed createEdge");
        if (
          step.outcome === "rollback" &&
          "error" in result &&
          result.error.message === "oracle rollback"
        )
          reached.add("deliberate rollback");
      }
      if (reached.size === 3) break;
    }
    expect(reached).toEqual(
      new Set(["createEdge", "committed createEdge", "deliberate rollback"]),
    );
  },
);
