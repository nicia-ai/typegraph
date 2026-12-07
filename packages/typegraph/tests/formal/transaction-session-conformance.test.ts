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

import { createStoreWithSchema } from "../../src";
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
  const [store] = await createStoreWithSchema(graph, backend);
  const database = (db as unknown as { $client: BetterSqlite3.Database })
    .$client;
  return { store, database };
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
