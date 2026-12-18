/** The shared public workload is checked against an independent state model.
 * Recorded checkpoints are read back after the entire workload, so later
 * writes must not rewrite what an earlier checkpoint observes.
 */
import { deepStrictEqual } from "node:assert";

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
  type ReferenceResult,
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
  // Keep the field diff in the exception message that fast-check captures.
  try {
    deepStrictEqual(
      current.results.map((result) => publicVerdict(result)),
      reference.results.map((result) => publicVerdict(result)),
    );
  } catch (error) {
    if (error instanceof Error)
      error.message = `returned values: ${JSON.stringify(workload)}\n${error.message}`;
    throw error;
  }
  expect(
    publicState(current.state),
    `final public state: ${JSON.stringify(workload)}`,
  ).toEqual(publicState(reference.state));
};

async function checkWorkload(workload: Workload): Promise<void> {
  const model: ReferenceResult = runReferenceModel(workload);
  const anchors: (RecordedInstant | undefined)[] = [];
  const current = await runWorkload(runtime, workload, async (store, index) => {
    if (!workload.history) {
      if (index === workload.steps.length - 1)
        await expect(store.recordedNow()).rejects.toMatchObject({
          name: "ConfigurationError",
          code: "CONFIGURATION_ERROR",
          details: { code: "RECORDED_NOW_REQUIRES_HISTORY" },
        });
      return;
    }
    anchors.push(await store.recordedNow());
    if (index !== workload.steps.length - 1) return;
    for (const [stepIndex, anchor] of anchors.entries()) {
      const expected = model.visibleAfterStep[stepIndex];
      if (
        model.firstRecordedStep === undefined ||
        stepIndex < model.firstRecordedStep
      ) {
        expect(anchor).toBeUndefined();
        continue;
      }
      if (anchor === undefined || expected === undefined)
        throw new Error(
          `Missing recorded checkpoint ${stepIndex}: ${JSON.stringify(workload)}`,
        );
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
              kind: "createEdge",
              edge: "authored",
              id: "edge-0",
              from: "user-0",
              to: "article-0",
              label: "alpha",
            },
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
              id: "user-3",
              key: "new",
              label: "alpha",
            },
            {
              kind: "updateNode",
              node: "User",
              id: "user-3",
              key: "other",
              label: "beta",
            },
            {
              kind: "createNode",
              node: "User",
              id: "user-0",
              key: "shared",
              label: "gamma",
            },
            {
              kind: "createEdge",
              edge: "authored",
              id: "edge-1",
              from: "user-0",
              to: "article-0",
              label: "alpha",
            },
            { kind: "deleteNode", node: "User", id: "user-0" },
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
    expect(String(result.errorInstance)).toMatch(/version/u);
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
