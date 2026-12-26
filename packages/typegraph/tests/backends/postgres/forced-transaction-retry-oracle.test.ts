import { isDeepStrictEqual } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TransactionConflictError } from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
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
const markerIds = ["attempt-1", "attempt-2"] as const;
const guardId = counterId("guard");
let graphNumber = 0;
const actorPool = oraclePool(databaseUrl);
const competitorPool = oraclePool(databaseUrl);

function assertReplayState(actual: CounterState, success: boolean): void {
  const expected =
    success ?
      {
        guard: { value: 12, version: 3 },
        "attempt-2": { value: 2, version: 1 },
        winner: { value: 12, version: 1 },
      }
    : { guard: { value: 3, version: 3 } };
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `Unexpected replay state: ${JSON.stringify({ expected, actual })}`,
    );
  }
}

async function runReplay(success: boolean): Promise<void> {
  const graph = counterGraph(`forced_transaction_retry_${graphNumber++}`);
  const actor = oracleStore(graph, actorPool);
  const competitor = oracleStore(graph, competitorPool);
  await competitor.nodes.Counter.create({ value: 1 }, { id: guardId });
  const attempts = markerIds.map((markerId) => ({ markerId, cut: barrier() }));
  const reads: CounterValue[] = [];
  const staged: string[] = [];
  const failures: unknown[] = [];
  const pending = actor.transactionWithReceipt(
    async (tx) => {
      const attempt = attempts[reads.length];
      if (attempt === undefined)
        throw new Error("The transaction exceeded its replay budget");
      const before = counterValue(await tx.nodes.Counter.getById(guardId));
      reads.push(before);
      attempt.cut.arrived.open();
      await attempt.cut.resume.opened;
      await tx.nodes.Counter.create(
        { value: before.value },
        { id: attempt.markerId },
      );
      staged.push(attempt.markerId);
      try {
        const updated = counterValue(
          await tx.nodes.Counter.update(guardId, { value: before.value + 10 }),
        );
        await tx.nodes.Counter.create(
          { value: updated.value },
          { id: "winner" },
        );
        return { before, updated };
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
    { isolationLevel: "serializable", retry: { attempts: 2 } },
  );
  const completion = settle(pending);
  try {
    for (const [index, attempt] of attempts.entries()) {
      await Promise.race([attempt.cut.arrived.opened, earlyExit(pending)]);
      // A different native session commits a new row version after the actor
      // established its snapshot. The old-snapshot UPDATE must get SQLSTATE 40001.
      if (index === 0 || !success) {
        await competitor.nodes.Counter.update(guardId, { value: index + 2 });
      }
      attempt.cut.resume.open();
    }
    const outcome = await completion;
    expect(reads).toEqual([
      { value: 1, version: 1 },
      { value: 2, version: 2 },
    ]);
    expect(staged).toEqual(markerIds);
    expect(failures).toHaveLength(success ? 1 : 2);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      if (!(failure instanceof Error)) throw failure;
      const codes =
        "code" in failure ?
          [failure.code, ...causeCodes(failure)]
        : causeCodes(failure);
      expect(codes).toContain("40001");
      expect(codes).not.toContain("40P01");
    }
    if (success) {
      if (outcome.status === "rejected") throw outcome.reason;
      expect(outcome.value.result).toEqual({
        before: { value: 2, version: 2 },
        updated: { value: 12, version: 3 },
      });
      expect(outcome.value.receipt.writes.total).toBe(3);
      expect(outcome.value.receipt.recorded).toBeUndefined();
    } else {
      if (
        outcome.status !== "rejected" ||
        !(outcome.reason instanceof TransactionConflictError)
      ) {
        throw new Error(
          "Expected an exhausted TypeGraph transaction conflict",
          { cause: outcome },
        );
      }
      expect(outcome.reason.details.attempts).toBe(2);
      expect(causeCodes(outcome.reason)).toContain("40001");
      expect(causeCodes(outcome.reason)).not.toContain("40P01");
      expect(outcome.reason.cause).toBeDefined();
    }
    const final = counterState(await competitor.nodes.Counter.find());
    assertReplayState(final, success);
  } finally {
    for (const attempt of attempts) attempt.cut.resume.open();
    await completion;
  }
}

describe.runIf(process.env["POSTGRES_URL"])(
  "forced PostgreSQL transaction retry oracle",
  () => {
    beforeAll(async () => {
      await actorPool.query(generatePostgresMigrationSQL());
    });

    afterAll(async () => {
      await Promise.all([actorPool.end(), competitorPool.end()]);
    });

    it("replays a forced serialization failure and commits only the successful attempt", async () => {
      await runReplay(true);
    });

    it("exhausts both attempts, preserves the serialization cause, and commits neither", async () => {
      await runReplay(false);
    });
  },
);

it("rejects residue from a duplicate replay even when the winner is correct", () => {
  const final = {
    guard: { value: 12, version: 3 },
    "attempt-2": { value: 2, version: 1 },
    winner: { value: 12, version: 1 },
  };
  assertReplayState(final, true);
  expect(() => {
    assertReplayState(
      { ...final, "attempt-1": { value: 1, version: 1 } },
      true,
    );
  }).toThrow("Unexpected replay state");
});
