/** Serial-order and rollback oracle over two pinned server PostgreSQL sessions. */
import { setImmediate } from "node:timers/promises";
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
import { type DatabaseError, Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import {
  type RecordedInstant,
  recordedInstantRevision,
} from "../../../src/core/temporal";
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
} from "../../oracles/workload";
import {
  atomic,
  SEED_STEPS,
  workloadTail,
} from "../../oracles/workload/commands";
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
let graphNumber = 0;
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
  anchor?: RecordedInstant | undefined;
  snapshot?: Observation["state"];
}>;

/** A failed transaction is absent from every candidate serial history. */
function serialExplanation(
  history: boolean,
  committed: readonly Committed[],
  actual: Observation["state"],
  setup: readonly AtomicStep[] = [seed],
): ReturnType<typeof runReferenceModel> {
  for (const order of permutations(committed)) {
    const workload: Workload = {
      dialect: "pglite",
      history,
      steps: [
        ...setup,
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
    // Every generated opener writes a row. A receipt must describe its
    // transaction's own prefix of this same serial explanation.
    if (
      history &&
      !order.every(({ anchor, snapshot }, index) => {
        const previous = order[index - 1]?.anchor;
        const expected = model.visibleAfterStep[setup.length + index];
        return (
          anchor !== undefined &&
          expected !== undefined &&
          (previous === undefined ||
            recordedInstantRevision(previous) <
              recordedInstantRevision(anchor)) &&
          isDeepStrictEqual(snapshot, projected(expected))
        );
      })
    )
      continue;
    if (
      order.every((transaction, index) => {
        const verdict = model.observation.results[index + setup.length];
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
      JSON.stringify([left["kind"], left["id"]]).localeCompare(
        JSON.stringify([right["kind"], right["id"]]),
      ),
    );
}

function projected(state: Observation["state"]): Observation["state"] {
  return {
    nodes: projectedRows(state.nodes),
    edges: projectedRows(state.edges),
  };
}

type Race = "snapshot" | "generated" | "guard" | "unique" | "retry" | "cycle";
type Failure = Readonly<{ transaction: number; name: string; code?: string }>;
type ServerError = Readonly<{
  transaction: number;
  attempt: number;
  code: string;
  detail?: string | undefined;
  message: string;
}>;
type Report = Readonly<{
  race: Race;
  history: boolean;
  committed: number;
  failures: readonly Failure[];
  attempts: readonly number[];
  overlapping: readonly number[];
  completed: readonly number[];
  waits: number;
  serverErrors: readonly ServerError[];
}>;
const reports: Report[] = [];

function failure(transaction: number, error: unknown): Failure {
  if (!(error instanceof Error)) return { transaction, name: typeof error };
  return {
    transaction,
    name: error.name,
    ...("code" in error && typeof error.code === "string" ?
      { code: error.code }
    : {}),
  };
}

async function backendPid(client: PoolClient) {
  const result = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  return result.rows[0]?.pid;
}

type Wait = Readonly<{
  pid: number;
  blocker: number;
  query: string;
  blocking_query: string;
  locktype: string;
  mode: string;
  transactionid: string;
}>;
async function observe(
  observer: Pool,
  pids: readonly number[],
  done: () => boolean,
  release: () => void,
  waits: Wait[],
) {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) {
    const result = await observer.query<Wait>(
      `
   SELECT a.pid, b.pid AS blocker, a.query, b.query AS blocking_query, l.locktype, l.mode, l.transactionid
   FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid AND NOT l.granted
   JOIN pg_stat_activity b ON b.pid=ANY(pg_blocking_pids(a.pid))
   WHERE a.pid=ANY($1) AND b.pid=ANY($1) AND a.wait_event_type='Lock'`,
      [pids],
    );
    for (const row of result.rows) {
      if (!waits.some((wait) => isDeepStrictEqual(wait, row))) waits.push(row);
      if (row.pid === pids[1]) release();
    }
    await setImmediate();
  }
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
  if (reports.length === 0) return;
  const histogram = [0, 1, 2].map(
    (count) => reports.filter((report) => report.committed === count).length,
  );
  const codes = reports.flatMap((report) =>
    report.serverErrors.map((error) => error.code),
  );
  process.stdout.write(
    `serial summary ${JSON.stringify({
      runs: reports.length,
      histogram,
      vacuous: (histogram[0] ?? 0) / reports.length,
      deadlocks: codes.filter((code) => code === "40P01").length,
      unavailable: codes.filter((code) => code === "55P03").length,
      serialization: codes.filter((code) => code === "40001").length,
      conflicts: reports
        .flatMap((report) => report.failures)
        .filter((error) => error.name === "TransactionConflictError").length,
      deliberateRollbacks: reports.length,
    })}\n`,
  );
});

async function checkRun(
  history: boolean,
  extras: readonly AtomicStep[],
  race: Race,
  setup: readonly AtomicStep[] = [seed],
) {
  const [firstPool, secondPool, observer] = pools;
  if (
    firstPool === undefined ||
    secondPool === undefined ||
    observer === undefined
  )
    throw new Error("PostgreSQL pools are unavailable");
  const graph = graphForRun();
  const firstClient = await firstPool.connect();
  const secondClient = await secondPool.connect().catch((error: unknown) => {
    firstClient.release();
    throw error;
  });
  const releaseHolder = createGate();
  const secondSettled = createGate();
  const firstWritten = createGate();
  const start = createGate();
  const open = new Set<number>();
  const attempts: [number, number] = [0, 0];
  const overlapping: [number, number] = [0, 0];
  const completed: [number, number] = [0, 0];
  const failures: Failure[] = [];
  const serverErrors: ServerError[] = [];
  const waits: Wait[] = [];
  const generated = race === "generated";
  const bodies =
    race === "cycle" ?
      ([
        extras.filter((_, index) => index % 2 === 0),
        extras.filter((_, index) => index % 2 === 1),
      ] as const)
    : ([
        [...extras.filter((_, index) => index % 2 === 0), guarded("beta")],
        [...extras.filter((_, index) => index % 2 === 1), guarded("gamma")],
      ] as const);
  // Observe the wire before the store translates or retries a server error.
  function listen(index: 0 | 1) {
    return ({ code, detail, message }: DatabaseError) => {
      if (code)
        serverErrors.push({
          transaction: index + 1,
          attempt: attempts[index],
          code,
          detail,
          message,
        });
    };
  }
  const firstListener = listen(0);
  const secondListener = listen(1);
  firstClient.connection.on("errorMessage", firstListener);
  secondClient.connection.on("errorMessage", secondListener);
  try {
    const firstBackend = createPostgresBackend(drizzle(firstClient));
    const secondBackend = createPostgresBackend(drizzle(secondClient));
    const [firstStore] = await createStoreWithSchema(graph, firstBackend, {
      history,
    });
    const [secondStore] = await createStoreWithSchema(graph, secondBackend, {
      history,
    });
    for (const step of setup) await runAtomic(firstStore, step);
    const seedAnchor = history ? await firstStore.recordedNow() : undefined;
    const pids = await Promise.all([
      backendPid(firstClient),
      backendPid(secondClient),
    ]);
    const [firstPid, secondPid] = pids;
    if (
      firstPid === undefined ||
      secondPid === undefined ||
      firstPid === secondPid
    )
      throw new Error("expected two pinned sessions");
    const stores = [firstStore, secondStore] as const;
    const execute = async (index: 0 | 1): Promise<Committed | undefined> => {
      try {
        const steps = bodies[index];
        const { result, receipt } = await stores[index].transactionWithReceipt(
          async (transaction) => {
            attempts[index] += 1;
            const initial = attempts[index] === 1;
            open.add(index);
            // Only the first attempts rendezvous. Replay the immutable body
            // into fresh output and retain only what the store commits.
            try {
              if (initial) {
                if (open.size === 2) start.open();
                await start.opened;
                if (!generated && index === 1) await firstWritten.opened;
              }
              const output: unknown[] = [];
              for (const [position, step] of steps.entries()) {
                const measured =
                  generated &&
                  initial &&
                  position < steps.length - 1 &&
                  open.size === 2;
                if (measured) overlapping[index] += 1;
                output.push(
                  normalizePublicValue(await runAtomic(transaction, step)),
                );
                if (measured && open.has(1 - index)) completed[index] += 1;
                if (!generated && initial && index === 0 && position === 0) {
                  firstWritten.open();
                  if (race === "snapshot") await secondSettled.opened;
                  else await releaseHolder.opened;
                }
              }
              return output;
            } finally {
              open.delete(index);
              if (index === 0) firstWritten.open();
            }
          },
          {
            retry: { attempts: 3 },
            isolationLevel:
              race === "retry" ? "repeatable_read" : "read_committed",
          },
        );
        return { index, steps, values: result, anchor: receipt.recorded };
      } catch (error) {
        failures.push(failure(index + 1, error));
        return undefined;
      } finally {
        if (index === 1) secondSettled.open();
        start.open();
        firstWritten.open();
        releaseHolder.open();
      }
    };
    let done = false;
    const operations = Promise.all([execute(0), execute(1)]).finally(() => {
      done = true;
    });
    try {
      await observe(
        observer,
        [firstPid, secondPid],
        () => done,
        releaseHolder.open,
        waits,
      );
    } finally {
      releaseHolder.open();
      await operations;
    }
    const settled = await operations;
    const committed = settled.filter((entry) => entry !== undefined);
    const report = {
      race,
      history,
      committed: committed.length,
      failures,
      attempts,
      overlapping,
      completed,
      waits: waits.length,
      serverErrors,
    };
    reports.push(report);
    process.stdout.write(`serial run ${JSON.stringify(report)}\n`);
    if (
      serverErrors.some(
        (error) => error.code === "40P01" || error.code === "55P03",
      )
    ) {
      // Neither identity enablement nor edge batches exist in this workload.
      process.stdout.write(
        `UNMODELED ${JSON.stringify({ setup, bodies, pids, waits, serverErrors })}\n`,
      );
    }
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
    async function readAt(anchor: RecordedInstant) {
      const view = firstStore.asOfRecorded(anchor);
      const userPage = await view.nodes.User.scan();
      const articlePage = await view.nodes.Article.scan();
      const authoredPage = await view.edges.authored.scan();
      const relatedPage = await view.edges.related.scan();
      return projected({
        nodes: [...userPage.data, ...articlePage.data],
        edges: [...authoredPage.data, ...relatedPage.data],
      });
    }
    const observed: Committed[] = [];
    for (const entry of committed) {
      observed.push(
        entry.anchor === undefined ?
          entry
        : { ...entry, snapshot: await readAt(entry.anchor) },
      );
    }
    const model = serialExplanation(history, observed, actual, setup);
    if (history) {
      const finalAnchor = await firstStore.recordedNow();
      if (seedAnchor === undefined || finalAnchor === undefined)
        throw new Error("missing history anchor");
      for (const [anchor, expected] of [
        [seedAnchor, model.visibleAfterStep[setup.length - 1]],
        [finalAnchor, model.visibleAfterStep.at(-1)],
      ] as const) {
        if (!expected) throw new Error("missing model state");
        expect(await readAt(anchor)).toEqual(projected(expected));
      }
    }
    if (!generated && race !== "snapshot")
      expect(waits.some((wait) => wait.pid === secondPid)).toBe(true);
    return report;
  } finally {
    firstClient.connection.off("errorMessage", firstListener);
    secondClient.connection.off("errorMessage", secondListener);
    firstClient.release();
    secondClient.release();
  }
}

// Give both writers a generated first operation even when the random
// command tail shrinks away. Race distinct ids for one key, or update
// two live rows so either writer can reach the final guard first.
const create = atomic.filter((step) => step.kind === "createNode");
const update = atomic.filter(
  (step) => step.kind === "updateNode" && step.expectedLabel === undefined,
);
const openers = fc.oneof(
  fc.tuple(create, create).map(([left, right]) => [
    { ...left, id: "user-2", node: "User" as const },
    { ...right, id: "user-3", node: "User" as const, key: left.key },
  ]),
  fc.tuple(update, update).map(([left, right]) => [
    { ...left, node: "User" as const, id: "user-1" },
    { ...right, node: "Article" as const, id: "article-1" },
  ]),
);

function createUser(id: string, key: string): AtomicStep {
  return { kind: "createNode", node: "User", id, key, label: "alpha" };
}

describe.runIf(process.env["POSTGRES_URL"])(
  "serial-order oracle on server PostgreSQL",
  () => {
    // READ COMMITTED lets the two guards observe opposite sides of one commit.
    it.skip("explains both guard results across a concurrent commit", async () => {
      await checkRun(
        false,
        [
          {
            kind: "updateNode",
            node: "User",
            id: "user-0",
            label: "beta",
            expectedLabel: "gamma",
          },
        ],
        "snapshot",
      );
    });

    // A node insert can hold the id while waiting for the other writer’s unique key.
    it.skip("avoids a deadlock between a node id and a unique claim", async () => {
      const report = await checkRun(
        false,
        [
          createUser("user-3", "beta"),
          createUser("user-2", "beta"),
          createUser("user-2", "gamma"),
        ],
        "cycle",
        [],
      );
      expect(report.serverErrors.map((error) => error.code)).not.toContain(
        "40P01",
      );
    });
    it("serializes minimal guarded updates", async () => {
      const report = await checkRun(false, [], "guard");
      expect(report.committed).toBe(2);
    });

    it("rolls back a transaction refused on a shared unique key", async () => {
      const report = await checkRun(
        false,
        [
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
        ],
        "unique",
      );
      expect(report.committed).toBe(1);
      expect(report.failures).toMatchObject([{ name: "UniquenessError" }]);
    });
    it("replays the waiting writer after a repeatable-read serialization failure", async () => {
      const report = await checkRun(false, [], "retry");
      expect(report.serverErrors).toContainEqual(
        expect.objectContaining({ transaction: 2, code: "40001" }),
      );
      expect(report.attempts).toEqual([1, 2]);
      expect(report.committed).toBe(2);
    });

    it.each([false, true])(
      "checks generated transactions and history=%s",
      async (history) => {
        const runs: Report[] = [];
        // The pglite command vocabulary excludes reentrant root calls.
        // All transactions here execute against the server.
        await fc.assert(
          fc.asyncProperty(
            workloadTail(4, "pglite"),
            openers,
            async (commands, pair) => {
              const setup = SEED_STEPS.filter(
                (step): step is AtomicStep =>
                  (step.kind === "createNode" && step.id !== "user-2") ||
                  step.kind === "createEdge",
              );
              const steps = await materializeCommands([commands, []]);
              runs.push(
                await checkRun(
                  history,
                  [...pair, ...atomicSteps(steps)],
                  "generated",
                  setup,
                ),
              );
            },
          ),
          { numRuns: propertyRuns({ ci: 40, local: 40 }) },
        );
        expect(
          runs.some(
            (run) =>
              run.overlapping.every((count) => count > 0) &&
              run.completed.some((count) => count > 0),
          ),
        ).toBe(true);
        expect(runs.some((run) => run.committed === 2)).toBe(true);
      },
      propertyTestTimeout(240_000),
    );
  },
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

it("rejects impossible returns even when gamma at version two is serializable", () => {
  const state = runReferenceModel({
    dialect: "pglite",
    history: false,
    steps: [seed, guarded("gamma")],
  }).observation.state;
  const first = { index: 0, steps: [guarded("beta")], values: [false] };
  const second = { index: 1, steps: [guarded("gamma")], values: [true] };
  expect(() => serialExplanation(false, [first, second], state)).not.toThrow();
  expect(() =>
    serialExplanation(false, [{ ...first, values: [true] }, second], state),
  ).toThrow(/no serial order explains outcome/u);
});
