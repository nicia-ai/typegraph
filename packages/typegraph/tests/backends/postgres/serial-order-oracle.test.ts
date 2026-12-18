/** Serial-order and rollback oracle over two pinned server PostgreSQL sessions. */
import { isDeepStrictEqual } from "node:util";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "@nicia-ai/typegraph";
import { createPostgresBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres";
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createGate } from "../../concurrency-utils";
import {
  type AtomicStep,
  materializeCommands,
  normalizePublicValue,
  type Observation,
  publicState,
  runAtomic,
  runReferenceModel,
  type Step,
  type Workload,
  workloadCommands,
} from "../../oracles/workload";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { propertyRuns, propertyTestTimeout } from "../../property/run-budget";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);
const props = z.object({ key: z.string(), label: z.string() });
const User = defineNode("User", { schema: props });
const Article = defineNode("Article", { schema: props });
const authored = defineEdge("authored", {
  schema: z.object({ label: z.string() }),
});
const related = defineEdge("related", {
  schema: z.object({ label: z.string() }),
});
const unique = [
  { name: "oracle_key", fields: ["key"], scope: "kind", collation: "binary" },
] as const;
const seed: AtomicStep = {
  kind: "createNode",
  node: "User",
  id: "user-0",
  key: "seed",
  label: "alpha",
};
function guarded(label: string): AtomicStep {
  return {
    kind: "updateNode",
    node: "User",
    id: "user-0",
    label,
    expectedLabel: "alpha",
  };
}
const errorCounts = new Map<string, number>();
let graphNumber = 0;
let overlapRuns = 0;
let lockWaitRuns = 0;
let attemptedRuns = 0;
let retryAttempts = 0;
let pools: readonly Pool[] = [];

function graphForRun() {
  graphNumber += 1;
  return defineGraph({
    id: `serial_order_oracle_${graphNumber}`,
    nodes: { User: { type: User, unique }, Article: { type: Article, unique } },
    edges: {
      authored: { type: authored, from: [User], to: [Article] },
      related: { type: related, from: [Article], to: [Article] },
    },
  });
}

function atomicSteps(steps: readonly Step[]): readonly AtomicStep[] {
  return steps.flatMap((step) =>
    step.kind === "transaction" ?
      step.steps.flatMap((member) =>
        member.kind === "outer" || member.kind === "outerTransaction" ?
          [member.step]
        : [member],
      )
    : [step],
  );
}

function permutations<T>(values: readonly T[]): readonly (readonly T[])[] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, other) => other !== index)).map((tail) => [
      value,
      ...tail,
    ]),
  );
}

type Committed = Readonly<{
  index: number;
  steps: readonly AtomicStep[];
  values: readonly unknown[];
}>;

/** A failed transaction is absent from every candidate serial history. */
function serialExplanation(
  history: boolean,
  committed: readonly Committed[],
  actual: Observation["state"],
): ReturnType<typeof runReferenceModel> {
  for (const order of permutations(committed)) {
    const workload: Workload = {
      dialect: "pglite",
      history,
      steps: [
        seed,
        ...order.map((transaction) => ({
          kind: "transaction" as const,
          outcome: "commit" as const,
          steps: transaction.steps,
        })),
      ],
    };
    const model = runReferenceModel(workload);
    if (
      !isDeepStrictEqual(
        publicState(actual),
        publicState(model.observation.state),
      )
    )
      continue;
    if (
      order.every((transaction, index) => {
        const verdict = model.observation.results[index + 1];
        return (
          verdict !== undefined &&
          "value" in verdict &&
          isDeepStrictEqual(transaction.values, verdict.value)
        );
      })
    )
      return model;
  }
  throw new Error(
    `no serial order explains outcome: ${JSON.stringify({ committed, actual })}`,
  );
}

function projectedRows(values: readonly unknown[]): readonly unknown[] {
  return values
    .map((value) => {
      if (typeof value !== "object" || value === null)
        throw new Error("expected row");
      const { meta, ...fields } = value as Record<string, unknown>;
      if (typeof meta !== "object" || meta === null)
        throw new Error("expected metadata");
      const version = (meta as Record<string, unknown>)["version"];
      return version === undefined ? fields : { ...fields, version };
    })
    .toSorted((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right)),
    );
}

function projected(state: Observation["state"]): Observation["state"] {
  return {
    nodes: projectedRows(state.nodes),
    edges: projectedRows(state.edges),
  };
}

function countError(error: unknown): void {
  const name = error instanceof Error ? error.name : typeof error;
  errorCounts.set(name, (errorCounts.get(name) ?? 0) + 1);
}

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const first = new Pool({
    connectionString: databaseUrl,
    max: 1,
    application_name: "serial_oracle_first",
  });
  const second = new Pool({
    connectionString: databaseUrl,
    max: 1,
    application_name: "serial_oracle_second",
  });
  const observer = new Pool({ connectionString: databaseUrl, max: 1 });
  pools = [first, second, observer];
  await observer.query(generatePostgresMigrationSQL());
});

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  if (attemptedRuns > 0) {
    process.stdout.write(
      `serial oracle: runs=${attemptedRuns} overlap=${overlapRuns} lockWait=${lockWaitRuns} retries=${retryAttempts} errors=${JSON.stringify(Object.fromEntries(errorCounts))}\n`,
    );
  }
});

async function checkRun(
  history: boolean,
  extras: readonly AtomicStep[],
): Promise<void> {
  const [firstPool, secondPool, observer] = pools;
  if (
    firstPool === undefined ||
    secondPool === undefined ||
    observer === undefined
  )
    throw new Error("PostgreSQL pools are unavailable");
  const graph = graphForRun();
  const firstClient = await firstPool.connect();
  const secondClient = await secondPool.connect();
  const releaseHolder = createGate();
  const firstWritten = createGate();
  const start = createGate();
  let arrived = 0;
  let open = 0;
  let overlapped = false;
  const attempts: [number, number] = [0, 0];
  const bodies = [
    [guarded("beta"), ...extras.filter((_, index) => index % 2 === 0)],
    [guarded("gamma"), ...extras.filter((_, index) => index % 2 === 1)],
  ] as const;
  try {
    const firstBackend = createPostgresBackend(drizzle(firstClient));
    const secondBackend = createPostgresBackend(drizzle(secondClient));
    const [firstStore] = await createStoreWithSchema(graph, firstBackend, {
      history,
    });
    const [secondStore] = await createStoreWithSchema(graph, secondBackend, {
      history,
    });
    await runAtomic(firstStore, seed);
    const seedAnchor = history ? await firstStore.recordedNow() : undefined;
    const pidResult = await secondClient.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    const secondPid = pidResult.rows[0]?.pid;
    if (secondPid === undefined) throw new Error("missing session pid");
    attemptedRuns += 1;
    const stores = [firstStore, secondStore] as const;
    const execute = async (index: 0 | 1) => {
      try {
        const values = await stores[index].transaction(async (transaction) => {
          attempts[index] += 1;
          const attempt = attempts[index];
          open += 1;
          if (open === 2) overlapped = true;
          try {
            if (attempt === 1) {
              arrived += 1;
              if (arrived === 2) start.open();
              await start.opened;
            }
            if (index === 1 && attempt === 1) await firstWritten.opened;
            const output: unknown[] = [];
            for (const [stepIndex, step] of bodies[index].entries()) {
              output.push(
                normalizePublicValue(await runAtomic(transaction, step)),
              );
              if (index === 0 && stepIndex === 0 && attempt === 1) {
                firstWritten.open();
                await releaseHolder.opened;
              }
            }
            return output;
          } finally {
            open -= 1;
          }
        });
        return { index, steps: bodies[index], values } satisfies Committed;
      } catch (error) {
        countError(error);
        return;
      }
    };
    const firstOperation = execute(0);
    const secondOperation = execute(1);
    let sawWait = false;
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const result = await observer.query<{ waiting: boolean }>(
          "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
          [secondPid],
        );
        if (result.rows[0]?.waiting === true) {
          sawWait = true;
          break;
        }
      }
    } finally {
      releaseHolder.open();
    }
    expect(
      sawWait,
      "the second session should wait for the first writer's row lock",
    ).toBe(true);
    const settled = await Promise.all([firstOperation, secondOperation]);
    expect(overlapped, "both transaction callbacks opened together").toBe(true);
    overlapRuns += 1;
    lockWaitRuns += 1;
    retryAttempts += attempts.reduce(
      (sum, count) => sum + Math.max(0, count - 1),
      0,
    );
    const committed = settled.filter((entry) => entry !== undefined);
    // A deliberate rollback also proves that a successful write before failure is absent.
    const rollbackId = `rolled-back-${graphNumber}`;
    try {
      await firstStore.transaction(async (transaction) => {
        await transaction.nodes.User.create(
          { key: rollbackId, label: "alpha" },
          { id: rollbackId },
        );
        throw new Error("deliberate rollback");
      });
      throw new Error("rollback unexpectedly committed");
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "deliberate rollback")
        throw error;
      countError(error);
    }
    expect(
      await firstStore.nodes.User.getById(rollbackId as never),
    ).toBeUndefined();
    const actual: Observation["state"] = normalizePublicValue({
      nodes: [
        ...(await firstStore.nodes.User.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await firstStore.nodes.Article.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ],
      edges: [
        ...(await firstStore.edges.authored.find(undefined, {
          temporalMode: "includeTombstones",
        })),
        ...(await firstStore.edges.related.find(undefined, {
          temporalMode: "includeTombstones",
        })),
      ],
    }) as Observation["state"];
    const model = serialExplanation(history, committed, actual);
    if (history) {
      if (seedAnchor === undefined)
        throw new Error("missing seed history anchor");
      const finalAnchor = await firstStore.recordedNow();
      if (finalAnchor === undefined)
        throw new Error("missing final history anchor");
      for (const [anchor, expected] of [
        [
          seedAnchor,
          runReferenceModel({ dialect: "pglite", history, steps: [seed] })
            .visibleAfterStep[0],
        ],
        [finalAnchor, model.visibleAfterStep.at(-1)],
      ] as const) {
        if (expected === undefined)
          throw new Error("missing expected history state");
        const view = firstStore.asOfRecorded(anchor);
        const userPage = await view.nodes.User.scan();
        const articlePage = await view.nodes.Article.scan();
        const authoredPage = await view.edges.authored.scan();
        const relatedPage = await view.edges.related.scan();
        const publicRead: Observation["state"] = {
          nodes: [...userPage.data, ...articlePage.data],
          edges: [...authoredPage.data, ...relatedPage.data],
        };
        expect(projected(publicRead)).toEqual(projected(expected));
      }
    }
  } finally {
    releaseHolder.open();
    firstClient.release();
    secondClient.release();
  }
}

describe.runIf(process.env["POSTGRES_URL"])(
  "serial-order oracle on server PostgreSQL",
  () => {
    it("serializes minimal guarded updates", async () => {
      await checkRun(false, []);
    });

    it("rolls back a transaction refused on a shared unique key", async () => {
      await checkRun(false, [
        {
          kind: "createNode",
          node: "User",
          id: "user-1",
          key: "contested",
          label: "alpha",
        },
        {
          kind: "createNode",
          node: "User",
          id: "user-2",
          key: "contested",
          label: "beta",
        },
      ]);
    });

    it.each([false, true])(
      "checks generated transactions and history=%s",
      async (history) => {
        await fc.assert(
          fc.asyncProperty(workloadCommands(4, "pglite"), async (commands) => {
            const steps = await materializeCommands([commands[0], []]);
            await checkRun(history, atomicSteps(steps));
          }),
          { numRuns: propertyRuns({ ci: 3, local: 3 }) },
        );
      },
      propertyTestTimeout(240_000),
    );

    it("rejects a synthetic lost guarded update", () => {
      const baseline = runReferenceModel({
        dialect: "pglite",
        history: false,
        steps: [seed],
      });
      const corrupted: Observation["state"] = {
        ...baseline.observation.state,
        nodes: baseline.observation.state.nodes.map((node) => {
          if (typeof node !== "object" || node === null)
            throw new Error("expected node");
          return { ...node, label: "lost" };
        }),
      };
      expect(() =>
        serialExplanation(
          false,
          [
            { index: 0, steps: [guarded("beta")], values: [true] },
            { index: 1, steps: [guarded("gamma")], values: [true] },
          ],
          corrupted,
        ),
      ).toThrow(/no serial order explains outcome/u);
    });
  },
);
