import { isDeepStrictEqual } from "node:util";

import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TransactionConflictError } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { propertyRuns } from "../../property/run-budget";
import {
  barrier,
  causeCodes,
  counterGraph,
  counterId,
  type CounterState,
  counterState,
  type CounterValue,
  counterValue,
  earlyExit,
  oraclePool,
  oracleStore,
  settle,
} from "./concurrent-write-oracle-fixture";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);
const rollbackSignal = new Error("roll back the chosen oracle actor");
const actors = ["left", "right"] as const;

type Actor = (typeof actors)[number];
type ActorResult = Readonly<{
  before: CounterValue;
  written: CounterValue;
  ownRead: CounterValue;
}>;
type SerialPlan = Readonly<{
  first: Actor;
  crosses: boolean;
  rollbackFirst: boolean;
  initial: Readonly<Record<Actor, number>>;
  increments: Readonly<Record<Actor, number>>;
}>;
type Commit = Readonly<{ actor: Actor; result: ActorResult }>;

function other(actor: Actor): Actor {
  return actor === "left" ? "right" : "left";
}

function readTarget(plan: SerialPlan, actor: Actor): Actor {
  return plan.crosses ? other(actor) : actor;
}

/** Return values and final state must agree with the same transaction order. */
function assertSerialExplanation(
  plan: SerialPlan,
  commits: readonly Commit[],
  actual: CounterState,
): void {
  const orders =
    commits.length === 2 ? [commits, commits.toReversed()] : [commits];
  for (const order of orders) {
    const state = {
      left: { value: plan.initial.left, version: 1 },
      right: { value: plan.initial.right, version: 1 },
    };
    const agrees = order.every(({ actor, result }) => {
      const before = state[readTarget(plan, actor)];
      const written = {
        value: before.value + plan.increments[actor],
        version: state[actor].version + 1,
      };
      state[actor] = written;
      return isDeepStrictEqual(result, { before, written, ownRead: written });
    });
    if (agrees && isDeepStrictEqual(state, actual)) return;
  }
  throw new Error(
    `No serial order explains ${JSON.stringify({ plan, commits, actual })}`,
  );
}

let graphNumber = 0;
const pools = { left: oraclePool(databaseUrl), right: oraclePool(databaseUrl) };

async function serialRun(plan: SerialPlan, readBoth = false) {
  const graph = counterGraph(`concurrent_serial_${graphNumber++}`);
  const stores = {
    left: oracleStore(graph, pools.left),
    right: oracleStore(graph, pools.right),
  };
  await stores.left.nodes.Counter.bulkCreate(
    actors.map((actor) => ({
      id: actor,
      props: { value: plan.initial[actor] },
    })),
  );
  const barriers = { left: barrier(), right: barrier() };
  async function runActor(actor: Actor): Promise<ActorResult> {
    return stores[actor].transaction(
      async (tx) => {
        const before = counterValue(
          await tx.nodes.Counter.getById(counterId(readTarget(plan, actor))),
        );
        // Force overlapping predicate reads in the retained seed fixture.
        if (readBoth) await tx.nodes.Counter.find();
        barriers[actor].arrived.open();
        await barriers[actor].resume.opened;
        const written = counterValue(
          await tx.nodes.Counter.update(counterId(actor), {
            value: before.value + plan.increments[actor],
          }),
        );
        const ownRead = counterValue(
          await tx.nodes.Counter.getById(counterId(actor)),
        );
        if (actor === plan.first && plan.rollbackFirst) throw rollbackSignal;
        return { before, written, ownRead };
      },
      { isolationLevel: "serializable" },
    );
  }
  const jobs = { left: runActor("left"), right: runActor("right") };
  const settled = { left: settle(jobs.left), right: settle(jobs.right) };
  const first = plan.first;
  const second = other(first);
  try {
    await Promise.race([
      Promise.all(actors.map((actor) => barriers[actor].arrived.opened)),
      earlyExit(jobs.left),
      earlyExit(jobs.right),
    ]);
    barriers[first].resume.open();
    const firstResult = await settled[first];
    barriers[second].resume.open();
    const secondResult = await settled[second];

    const commits: Commit[] = [];
    if (plan.rollbackFirst) {
      expect(firstResult).toEqual({
        status: "rejected",
        reason: rollbackSignal,
      });
    } else {
      if (firstResult.status === "rejected") throw firstResult.reason;
      commits.push({ actor: first, result: firstResult.value });
    }
    const mustAbort = plan.crosses && !plan.rollbackFirst;
    if (secondResult.status === "rejected") {
      const failure: unknown = secondResult.reason;
      if (!(failure instanceof TransactionConflictError)) throw failure;
      const codes = causeCodes(failure);
      if (!codes.includes("40001") || codes.includes("40P01")) throw failure;
      if (failure.details.attempts !== 1) throw failure;
      if (!mustAbort) {
        // Predicate locks can span several rows or the entire relation.
        // PostgreSQL can reject logically disjoint updates. The first actor
        // has settled, so restart the whole second transaction exactly once.
        const result = await runActor(second);
        commits.push({ actor: second, result });
        console.info("Serializable replay", {
          seed: 51_070,
          plan,
          actor: second,
          codes,
          attempts: 2,
          result,
        });
      }
    } else {
      if (mustAbort) {
        throw new Error("The write-skew schedule committed both transactions", {
          cause: secondResult,
        });
      }
      commits.push({ actor: second, result: secondResult.value });
    }

    const final = counterState(await stores.left.nodes.Counter.find());
    assertSerialExplanation(plan, commits, final);
    return secondResult.status === "rejected" && !mustAbort ? 2 : 1;
  } finally {
    for (const actor of actors) barriers[actor].resume.open();
    await Promise.all([settled.left, settled.right]);
  }
}

const normalPlan = {
  first: "left",
  crosses: false,
  rollbackFirst: false,
  initial: { left: 3, right: 7 },
  increments: { left: 2, right: 4 },
} satisfies SerialPlan;

const serialPlans = fc.record({
  first: fc.constantFrom(...actors),
  crosses: fc.boolean(),
  rollbackFirst: fc.boolean(),
  initial: fc.record({
    left: fc.integer({ min: 0, max: 9 }),
    right: fc.integer({ min: 0, max: 9 }),
  }),
  increments: fc.record({
    left: fc.integer({ min: 1, max: 9 }),
    right: fc.integer({ min: 1, max: 9 }),
  }),
});

describe.runIf(process.env["POSTGRES_URL"])(
  "SERIALIZABLE PostgreSQL write oracle",
  () => {
    beforeAll(async () => {
      await pools.left.query(generatePostgresMigrationSQL());
    });

    afterAll(async () => {
      await Promise.all([pools.left.end(), pools.right.end()]);
    });

    it("explains two independent commits, write skew refusal, and explicit rollback", async () => {
      await serialRun(normalPlan);
      await serialRun({ ...normalPlan, crosses: true });
      await serialRun({
        ...normalPlan,
        first: "right",
        crosses: true,
        rollbackFirst: true,
      });
    });

    it("replays a disjoint update after overlapping predicate reads (seed 51070, case 90)", async () => {
      const attempts = await serialRun(
        {
          first: "left",
          crosses: false,
          rollbackFirst: false,
          initial: { left: 0, right: 0 },
          increments: { left: 1, right: 1 },
        },
        true,
      );
      expect(attempts).toBe(2);
    });

    it("explains seeded serial schedules", async () => {
      await fc.assert(
        fc.asyncProperty(serialPlans, async (plan) => {
          await serialRun(plan);
        }),
        { seed: 51_070, numRuns: propertyRuns({ ci: 10, local: 10 }) },
      );
    });
  },
);

it("rejects an impossible read despite an unchanged final state", () => {
  const before = { value: 3, version: 1 };
  const written = { value: 5, version: 2 };
  const final = { left: written, right: { value: 7, version: 1 } };
  assertSerialExplanation(
    normalPlan,
    [{ actor: "left", result: { before, written, ownRead: written } }],
    final,
  );
  const impossible = [
    {
      actor: "left",
      result: { before: { ...before, value: -1 }, written, ownRead: written },
    },
  ] as const;
  expect(() => {
    assertSerialExplanation(normalPlan, impossible, final);
  }).toThrow("No serial order explains");
});
