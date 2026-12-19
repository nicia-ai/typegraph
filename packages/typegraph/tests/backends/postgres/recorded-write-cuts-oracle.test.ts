import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createStore } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { recordedInstantRevision } from "../../../src/core";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { propertyRuns } from "../../property/run-budget";
import {
  barrier,
  counterGraph,
  counterId,
  counterState,
  type CounterValue,
  counterValue,
  earlyExit,
  oraclePool,
  settle,
} from "./concurrent-write-oracle-fixture";

const databaseUrl = await provisionPostgresTestDatabase(import.meta.url);
const rollbackSignal = new Error("roll back the recorded reader's write");
const recordedPlans = fc.record({
  rollback: fc.boolean(),
  before: fc.integer({ min: 0, max: 9 }),
  update: fc.integer({ min: 10, max: 19 }),
  copyDelta: fc.integer({ min: 1, max: 9 }),
});

type RecordedPlan = Readonly<{
  rollback: boolean;
  before: number;
  update: number;
  copyDelta: number;
}>;

let graphNumber = 0;
const writerPool = oraclePool(databaseUrl);
const readerPool = oraclePool(databaseUrl);

async function recordedRun(plan: RecordedPlan): Promise<void> {
  const graph = counterGraph(`concurrent_recorded_${graphNumber++}`);
  const writer = createStore(
    graph,
    createPostgresBackend(drizzle(writerPool)),
    { history: true },
  );
  const reader = createStore(
    graph,
    createPostgresBackend(drizzle(readerPool)),
    { history: true },
  );
  await writer.nodes.Counter.bulkCreate([
    { id: "left", props: { value: plan.before } },
    { id: "right", props: { value: 0 } },
  ]);
  const initialAnchor = await writer.recordedNow();
  if (initialAnchor === undefined)
    throw new Error("The seed did not produce a recorded revision");

  const cut = barrier();
  const before = { value: plan.before, version: 1 };
  const changed = { value: plan.update, version: 2 };
  const copied = { value: plan.update + plan.copyDelta, version: 2 };
  const initial = { left: before, right: { value: 0, version: 1 } };
  const afterWriter = { ...initial, left: changed };
  const afterBoth = { ...afterWriter, right: copied };
  const observations: CounterValue[] = [];
  const pending = reader.transactionWithReceipt(
    async (tx) => {
      const firstRead = counterValue(
        await tx.nodes.Counter.getById(counterId("left")),
      );
      observations.push(firstRead);
      cut.arrived.open();
      await cut.resume.opened;
      const secondRead = counterValue(
        await tx.nodes.Counter.getById(counterId("left")),
      );
      observations.push(secondRead);
      const write = counterValue(
        await tx.nodes.Counter.update(counterId("right"), {
          value: secondRead.value + plan.copyDelta,
        }),
      );
      observations.push(write);
      const ownRead = counterValue(
        await tx.nodes.Counter.getById(counterId("right")),
      );
      observations.push(ownRead);
      if (plan.rollback) throw rollbackSignal;
      return { firstRead, secondRead, write, ownRead };
    },
    { isolationLevel: "read_committed" },
  );
  const readerOutcome = settle(pending);
  try {
    await Promise.race([cut.arrived.opened, earlyExit(pending)]);
    const committed = await writer.transactionWithReceipt(
      async (tx) =>
        counterValue(
          await tx.nodes.Counter.update(counterId("left"), {
            value: plan.update,
          }),
        ),
      { isolationLevel: "read_committed" },
    );
    expect(committed.result).toEqual(changed);
    expect(committed.receipt.writes.total).toBe(1);
    const writerAnchor = committed.receipt.recorded;
    if (writerAnchor === undefined)
      throw new Error("The first committed write has no history anchor");
    expect(recordedInstantRevision(writerAnchor)).toBe(
      recordedInstantRevision(initialAnchor) + 1,
    );
    expect(counterState(await writer.nodes.Counter.find())).toEqual(
      afterWriter,
    );
    cut.resume.open();
    const outcome = await readerOutcome;
    expect(observations).toEqual([before, changed, copied, copied]);
    const initialPage = await writer
      .asOfRecorded(initialAnchor)
      .nodes.Counter.scan();
    const writerPage = await reader
      .asOfRecorded(writerAnchor)
      .nodes.Counter.scan();
    expect(counterState(initialPage.data)).toEqual(initial);
    expect(counterState(writerPage.data)).toEqual(afterWriter);
    if (plan.rollback) {
      expect(outcome).toEqual({ status: "rejected", reason: rollbackSignal });
      expect(await reader.recordedNow()).toEqual(writerAnchor);
      expect(counterState(await reader.nodes.Counter.find())).toEqual(
        afterWriter,
      );
    } else {
      if (outcome.status === "rejected") throw outcome.reason;
      expect(outcome.value.result).toEqual({
        firstRead: before,
        secondRead: changed,
        write: copied,
        ownRead: copied,
      });
      expect(outcome.value.receipt.writes.total).toBe(1);
      const readerAnchor = outcome.value.receipt.recorded;
      if (readerAnchor === undefined)
        throw new Error("The second committed write has no history anchor");
      expect(recordedInstantRevision(readerAnchor)).toBe(
        recordedInstantRevision(writerAnchor) + 1,
      );
      expect(await writer.recordedNow()).toEqual(readerAnchor);
      const readerPage = await writer
        .asOfRecorded(readerAnchor)
        .nodes.Counter.scan();
      expect(counterState(readerPage.data)).toEqual(afterBoth);
      expect(counterState(await writer.nodes.Counter.find())).toEqual(
        afterBoth,
      );
    }
  } finally {
    cut.resume.open();
    await readerOutcome;
  }
}

describe.runIf(process.env["POSTGRES_URL"])(
  "recorded READ COMMITTED write oracle",
  () => {
    beforeAll(async () => {
      await writerPool.query(generatePostgresMigrationSQL());
    });

    afterAll(async () => {
      await Promise.all([writerPool.end(), readerPool.end()]);
    });

    it.each([false, true])(
      "observes the recorded statement cuts with rollback=%s",
      async (rollback) => {
        await recordedRun({ rollback, before: 2, update: 7, copyDelta: 3 });
      },
    );

    it("observes seeded commits and rollbacks at their statement cuts", async () => {
      await fc.assert(
        fc.asyncProperty(recordedPlans, async (plan) => {
          await recordedRun(plan);
        }),
        { seed: 51_071, numRuns: propertyRuns({ ci: 8, local: 8 }) },
      );
    });
  },
);
