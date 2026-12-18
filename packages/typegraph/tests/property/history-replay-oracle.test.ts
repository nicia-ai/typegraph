/** Public history reconstruction checked against live snapshots from the same
 * generated workload. Checkpoints are revisited after later writes have run.
 */
import { deepStrictEqual } from "node:assert";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import * as core from "../../src";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import {
  type RecordedInstant,
  recordedInstantWallTime,
} from "../../src/core/temporal";
import {
  materializeCommands,
  type Observation,
  type Oracle,
  readLiveWorkloadState,
  readRecordedWorkloadState,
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

type State = Observation["state"];
type Checkpoint = Readonly<{
  instant: RecordedInstant | undefined;
  live: State;
  valid: State | undefined;
}>;

function stateObservation(state: State): Observation {
  return { results: [], statements: [], state };
}

function shape(row: unknown): unknown {
  if (typeof row !== "object" || row === null)
    throw new Error("expected a public row");
  const { meta, ...fields } = row as Record<string, unknown>;
  if (typeof meta !== "object" || meta === null)
    throw new Error("expected public metadata");
  const version = (meta as Record<string, unknown>)["version"];
  return version === undefined ? fields : { ...fields, version };
}

function shapedRows(rows: readonly unknown[]): readonly unknown[] {
  return rows
    .map((row) => shape(row))
    .toSorted((left, right) =>
      JSON.stringify([
        (left as Record<string, unknown>)["kind"],
        (left as Record<string, unknown>)["id"],
      ]).localeCompare(
        JSON.stringify([
          (right as Record<string, unknown>)["kind"],
          (right as Record<string, unknown>)["id"],
        ]),
      ),
    );
}

function publicShape(state: State): State {
  return {
    nodes: shapedRows(state.nodes),
    edges: shapedRows(state.edges),
  };
}

const historyOracle: Oracle = (workload, current, replay) => {
  try {
    deepStrictEqual(replay.state, current.state);
  } catch (error) {
    if (error instanceof Error)
      error.message = `history replay: ${JSON.stringify(workload)}\n${error.message}`;
    throw error;
  }
};

async function checkWorkload(
  workload: Workload,
  changeReplay?: (state: State) => State,
): Promise<void> {
  const checkpoints: Checkpoint[] = [];
  const reference = runReferenceModel(workload);
  await runWorkload(runtime, workload, async (store, stepIndex) => {
    const instant = await store.recordedNow();
    const live = await readLiveWorkloadState(store);
    const valid =
      instant === undefined ? undefined : (
        await readLiveWorkloadState(store, recordedInstantWallTime(instant))
      );
    checkpoints.push({ instant, live, valid });
    if (stepIndex !== workload.steps.length - 1) return;

    for (const [index, checkpoint] of checkpoints.entries()) {
      if (checkpoint.instant === undefined) {
        expect(checkpoint.live.nodes).toEqual([]);
        expect(checkpoint.live.edges).toEqual([]);
        continue;
      }
      const replay = await readRecordedWorkloadState(store, checkpoint.instant);
      await historyOracle(
        workload,
        stateObservation(checkpoint.live),
        stateObservation(changeReplay?.(replay) ?? replay),
      );
      const valid = checkpoint.valid;
      if (valid === undefined) throw new Error(`missing valid cut ${index}`);
      const recordedValid = await readRecordedWorkloadState(
        store,
        checkpoint.instant,
        recordedInstantWallTime(checkpoint.instant),
      );
      try {
        deepStrictEqual(recordedValid, valid);
      } catch (error) {
        if (error instanceof Error)
          error.message = `valid-time checkpoint ${index}: ${JSON.stringify(workload)}\n${error.message}`;
        throw error;
      }
      const expected = reference.visibleAfterStep[index];
      if (expected === undefined) throw new Error(`missing model cut ${index}`);
      expect(
        publicShape(recordedValid),
        `reference checkpoint ${index}: ${JSON.stringify(workload)}`,
      ).toEqual(publicShape(expected));
    }
  });
}

describe.each(["sqlite", "pglite"] as const)(
  "history replay [%s]",
  (dialect) => {
    it(
      "reconstructs every public row at every recorded checkpoint",
      async () => {
        await fc.assert(
          fc.asyncProperty(workloadCommands(8, dialect), async (commands) => {
            await checkWorkload({
              dialect,
              history: true,
              steps: await materializeCommands(commands),
            });
          }),
          { numRuns: propertyRuns({ ci: 2, local: 2 }) },
        );
      },
      propertyTestTimeout(240_000),
    );
  },
);

it(
  "reports a shrunk workload when replay changes a recorded label",
  async () => {
    const result = await fc.check(
      fc.asyncProperty(workloadCommands(2, "sqlite"), async (commands) => {
        await checkWorkload(
          {
            dialect: "sqlite",
            history: true,
            steps: await materializeCommands(commands),
          },
          (state) => ({
            ...state,
            nodes: state.nodes.map((node, index) =>
              index === 0 && typeof node === "object" && node !== null ?
                { ...node, label: "corrupted history" }
              : node,
            ),
          }),
        );
      }),
      { numRuns: 1 },
    );
    expect(result.failed).toBe(true);
    expect(String(result.errorInstance)).toMatch(/label: 'corrupted history'/u);
    const sample = result.counterexample?.[0];
    expect(sample).toBeDefined();
    if (sample === undefined) return;
    const steps = await materializeCommands(sample);
    process.stdout.write(
      `history mutant shrunk workload: ${JSON.stringify(steps)}\n`,
    );
    expect(steps).toHaveLength(1);
  },
  propertyTestTimeout(240_000),
);
