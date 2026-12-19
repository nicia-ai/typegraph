/**
 * Records real SQLite transactions and checks each against
 * specs/TransactionSession.tla. A scenario listed in KNOWN_NONCONFORMANCE is a
 * recorded defect: its check must fail, so fixing the defect fails this test
 * until the entry is removed. The PostgreSQL counterpart, over PGlite, is
 * transaction-session-conformance-pglite.test.ts.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it } from "vitest";

import { createAdapterStoreWithSchema, type GraphBackend } from "../../src";
import { createSqliteBackend } from "../../src/backend/drizzle/sqlite";
import { createGate } from "../concurrency-utils";
import {
  FAULT_SWEEP,
  graph,
  KNOWN_NONCONFORMANCE,
  MAX_SWEPT_WRITE,
  type Scenario,
  SCENARIOS,
  seed,
  sweptScenario,
  type Tx,
  type Verdict,
  verdicts,
} from "./session-scenarios";
import { sqliteTap } from "./session-taps";
import { SessionTrace } from "./session-trace";

async function openSession() {
  const { backend, db } = createLocalSqliteBackend();
  const [store] = await createAdapterStoreWithSchema(graph, backend);
  const database = (db as unknown as { $client: BetterSqlite3.Database })
    .$client;
  return { store, backend, database };
}

async function runScenario(scenario: Scenario) {
  const { store, database } = await openSession();
  await seed(store);
  if (scenario.sqliteOnly !== undefined) {
    database.exec(scenario.sqliteOnly.setup);
  }
  const trace = new SessionTrace(sqliteTap(database), {
    ...(scenario.inject === undefined ? {} : { inject: scenario.inject }),
  });
  const outcome = await trace.run<Tx>(
    (fn) => store.transaction(fn),
    scenario.body,
  );
  return { trace, outcome, result: trace.check() };
}

describe("TransactionSession conformance (SQLite)", () => {
  it("refuses a new built-backend call after callback return while a prior adoption drains", async () => {
    const { store, backend, database } = await openSession();
    await seed(store);
    const trace = new SessionTrace(sqliteTap(database), {});
    const release = createGate();
    const admitted = createGate();
    const returned = createGate();
    let held: Promise<unknown> | undefined;
    let late: (() => Promise<unknown>) | undefined;
    type Calls = Readonly<{
      built: GraphBackend;
      hold: () => Promise<unknown>;
    }>;
    const result = trace.run<Calls>(
      (body) =>
        backend.transactionWithNative((_target, native) =>
          body({
            built: createSqliteBackend(native),
            hold: () =>
              store.withRecordedTransaction(native, async () => {
                admitted.open();
                await release.opened;
              }),
          }),
        ),
      async (calls) => {
        await calls.built.getNode(graph.id, "Person", "p1");
        held = calls.hold();
        await Promise.race([held, admitted.opened]);
        late = () => calls.built.getNode(graph.id, "Person", "p2");
        returned.open();
      },
    );
    try {
      await Promise.race([returned.opened, result]);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      if (late === undefined)
        throw new Error("The callback did not open the adoption");
      expect(database.inTransaction).toBe(true);
      await expect(late()).rejects.toMatchObject({
        code: "TRANSACTION_CLOSED",
      });
    } finally {
      release.open();
      await held;
    }
    expect(await result).toMatchObject({ committed: true });
    expect(trace.check()).toMatchObject({ status: "conforms" });
  });

  it.each(SCENARIOS)("$name", async (scenario) => {
    const { trace, result } = await runScenario(scenario);
    const { expected, actual } = verdicts(
      KNOWN_NONCONFORMANCE.sqlite,
      scenario,
      trace,
      result,
    );
    expect(actual).toEqual(expected);
  });

  for (const { call, run } of FAULT_SWEEP) {
    it(`${call} survives a statement failure at each of its writes`, async () => {
      const expected: Verdict[] = [];
      const actual: Verdict[] = [];
      for (let nth = 1; nth <= MAX_SWEPT_WRITE; nth += 1) {
        const scenario = sweptScenario(call, run, nth);
        const { trace, result } = await runScenario(scenario);
        if (!trace.injected) break;
        const verdict = verdicts(
          KNOWN_NONCONFORMANCE.sqlite,
          scenario,
          trace,
          result,
        );
        expected.push(verdict.expected);
        actual.push(verdict.actual);
      }
      expect(actual.length).toBeGreaterThan(0);
      expect(actual).toEqual(expected);
    });
  }
});
