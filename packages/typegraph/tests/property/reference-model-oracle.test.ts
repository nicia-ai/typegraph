/** The shared public workload is checked against an independent state model.
 * Recorded checkpoints are read back after the entire workload, so later
 * writes must not rewrite what an earlier checkpoint observes.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import * as core from "../../src";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import type { RecordedInstant } from "../../src/core/temporal";
import {
  materializeCommands,
  type Observation,
  type Oracle,
  publicState,
  publicVerdict,
  runReferenceModel,
  runWorkload,
  type Workload,
  workloadCommands,
} from "../oracles/workload";
import { propertyRuns, propertyTestTimeout } from "./run-budget";

const runtime = {
  core,
  sqlite: createLocalSqliteBackend,
  pglite: createLocalPgliteBackend,
};

function projectedRows(rows: readonly unknown[]): readonly unknown[] {
  return rows
    .map((row) => {
      if (typeof row !== "object" || row === null)
        throw new Error("expected row");
      const { meta, ...fields } = row as Record<string, unknown>;
      if (typeof meta !== "object" || meta === null)
        throw new Error("expected row metadata");
      const version = (meta as Record<string, unknown>)["version"];
      return version === undefined ? fields : { ...fields, version };
    })
    .toSorted((left, right) =>
      JSON.stringify([left["kind"], left["id"]]).localeCompare(
        JSON.stringify([right["kind"], right["id"]]),
      ),
    );
}

function projectedState(state: Observation["state"]): Observation["state"] {
  return {
    nodes: projectedRows(state.nodes),
    edges: projectedRows(state.edges),
  };
}

const referenceOracle: Oracle = (workload, current, reference) => {
  expect(
    current.results.map((result) => publicVerdict(result)),
    `returned values: ${JSON.stringify(workload)}`,
  ).toEqual(reference.results.map((result) => publicVerdict(result)));
  expect(
    publicState(current.state),
    `final public state: ${JSON.stringify(workload)}`,
  ).toEqual(publicState(reference.state));
};

async function checkWorkload(workload: Workload): Promise<void> {
  const model = runReferenceModel(workload);
  const anchors: (RecordedInstant | undefined)[] = [];
  const current = await runWorkload(runtime, workload, async (store, index) => {
    if (!workload.history) return;
    anchors.push(await store.recordedNow());
    if (index !== workload.steps.length - 1) return;
    for (const [stepIndex, anchor] of anchors.entries()) {
      const expected = model.visibleAfterStep[stepIndex];
      if (anchor === undefined || expected === undefined) continue;
      const view = store.asOfRecorded(anchor);
      const userPage = await view.nodes.User.scan();
      const articlePage = await view.nodes.Article.scan();
      const authoredPage = await view.edges.authored.scan();
      const relatedPage = await view.edges.related.scan();
      const actual: Observation["state"] = {
        nodes: [...userPage.data, ...articlePage.data],
        edges: [...authoredPage.data, ...relatedPage.data],
      };
      expect(
        projectedState(actual),
        `recorded checkpoint ${stepIndex}: ${JSON.stringify(workload)}`,
      ).toEqual(projectedState(expected));
    }
  });
  await referenceOracle(workload, current, model.observation);
  if (!workload.history) expect(model.historyRows).toEqual([]);
}

describe.each(["sqlite", "pglite"] as const)(
  "reference model [%s]",
  (dialect) => {
    it.each([false, true])(
      "matches public writes and history=%s",
      async (history) => {
        await fc.assert(
          fc.asyncProperty(workloadCommands(8, dialect), async (commands) => {
            await checkWorkload({
              dialect,
              history,
              steps: await materializeCommands(commands),
            });
          }),
          { numRuns: propertyRuns({ ci: 2, local: 2 }) },
        );
      },
      propertyTestTimeout(240_000),
    );
    it.each([false, true])(
      "checks key release, guarded writes, resurrection, and rollback with history=%s",
      async (history) => {
        await checkWorkload({
          dialect,
          history,
          steps: [
            {
              kind: "createNode",
              node: "User",
              id: "user-0",
              key: "shared",
              label: "alpha",
            },
            {
              kind: "createNode",
              node: "Article",
              id: "article-0",
              key: "shared",
              label: "alpha",
            },
            {
              kind: "updateNode",
              node: "User",
              id: "user-0",
              key: "new",
              label: "alpha",
            },
            {
              kind: "createNode",
              node: "User",
              id: "user-1",
              key: "shared",
              label: "alpha",
            },
            {
              kind: "updateNode",
              node: "User",
              id: "user-1",
              label: "beta",
              expectedLabel: "gamma",
            },
            {
              kind: "updateNode",
              node: "User",
              id: "user-1",
              key: "other",
              label: "beta",
              expectedLabel: "alpha",
            },
            { kind: "deleteNode", node: "User", id: "user-0" },
            {
              kind: "createNode",
              node: "User",
              id: "user-0",
              key: "shared",
              label: "gamma",
            },
            {
              kind: "transaction",
              outcome: "rollback",
              steps: [
                {
                  kind: "createNode",
                  node: "User",
                  id: "user-2",
                  key: "third",
                  label: "alpha",
                },
                {
                  kind: "updateNode",
                  node: "User",
                  id: "user-1",
                  label: "gamma",
                  expectedLabel: "beta",
                },
              ],
            },
          ],
        });
      },
      propertyTestTimeout(120_000),
    );
  },
);

it(
  "reports a shrunk workload when a model update omits the version advance",
  async () => {
    const result = await fc.check(
      fc.asyncProperty(workloadCommands(2, "sqlite"), async (commands) => {
        const workload: Workload = {
          dialect: "sqlite",
          history: true,
          steps: await materializeCommands(commands),
        };
        const current = await runWorkload(runtime, workload);
        const mutant = runReferenceModel(workload, {
          skipVersionAdvance: true,
        });
        await referenceOracle(workload, current, mutant.observation);
      }),
      { numRuns: 1 },
    );
    expect(result.failed).toBe(true);
    const sample = result.counterexample?.[0];
    expect(sample).toBeDefined();
    if (sample === undefined) return;
    const steps = await materializeCommands(sample);
    process.stdout.write(
      `model mutant shrunk workload: ${JSON.stringify(steps)}\n`,
    );
    expect(steps.length).toBeLessThan(13);
    expect(
      steps.some(
        (step) =>
          step.kind === "updateNode" ||
          (step.kind === "transaction" &&
            step.steps.some((member) => member.kind === "updateNode")),
      ),
    ).toBe(true);
  },
  propertyTestTimeout(240_000),
);
