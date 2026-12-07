/**
 * Records real PostgreSQL transactions, run in-process on PGlite, and checks
 * each against specs/TransactionSession.tla under `Engine = "pg"`: a statement
 * error aborts the transaction unless the failing call holds an open
 * savepoint unit. The scenarios are the SQLite suite's
 * (transaction-session-conformance.test.ts), minus those that need SQLite
 * itself.
 *
 * A scenario listed in KNOWN_NONCONFORMANCE is a recorded defect: its check
 * must fail, so fixing the defect fails this test until the entry is removed.
 *
 * PGlite is one serial connection, so this certifies PostgreSQL's abort and
 * savepoint semantics for a single session, not contention between sessions.
 */
import { createLocalPgliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
import { pgliteTap } from "./session-taps";
import { SessionTrace } from "./session-trace";

const PG_SCENARIOS = SCENARIOS.filter(
  (scenario) => scenario.sqliteOnly === undefined,
);
const PG_FAULT_SWEEP = FAULT_SWEEP.filter(
  ({ call }) =>
    call !== "tx.nodes.Person.hardDelete" &&
    call !== "tx.nodes.Person.bulkHardDelete",
);

let engine: Awaited<ReturnType<typeof createLocalPgliteBackend>>;

beforeAll(async () => {
  engine = await createLocalPgliteBackend();
});

afterAll(async () => {
  await engine.backend.close();
});

async function runScenario(scenario: Scenario) {
  const tables = await engine.client.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' and table_name <> 'typegraph_base_schema_versions'",
  );
  await engine.client.exec(
    `TRUNCATE ${tables.rows.map((row) => `"${row.table_name.replaceAll('"', '""')}"`).join(", ")} CASCADE`,
  );
  const [store] = await createStoreWithSchema(graph, engine.backend);
  await seed(store);
  const trace = new SessionTrace(pgliteTap(engine.client), {
    ...(scenario.inject === undefined ? {} : { inject: scenario.inject }),
  });
  const outcome = await trace.run<Tx>(
    (fn) => store.transaction(fn),
    scenario.body,
  );
  return { trace, outcome, result: trace.check() };
}

describe("TransactionSession conformance (PostgreSQL, PGlite)", () => {
  it.each(PG_SCENARIOS)("$name", async (scenario) => {
    const { trace, result } = await runScenario(scenario);
    const { expected, actual } = verdicts(
      KNOWN_NONCONFORMANCE.pg,
      scenario,
      trace,
      result,
    );
    expect(actual).toEqual(expected);
  });

  for (const { call, run } of PG_FAULT_SWEEP) {
    it(`${call} survives a statement failure at each of its writes`, async () => {
      const expected: Verdict[] = [];
      const actual: Verdict[] = [];
      for (let nth = 1; nth <= MAX_SWEPT_WRITE; nth += 1) {
        const scenario = sweptScenario(call, run, nth);
        const { trace, result } = await runScenario(scenario);
        if (!trace.injected) break;
        const verdict = verdicts(
          KNOWN_NONCONFORMANCE.pg,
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
