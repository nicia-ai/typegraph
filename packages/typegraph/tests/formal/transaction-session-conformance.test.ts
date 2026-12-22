/**
 * Records real SQLite transactions and checks each against
 * specs/TransactionSession.tla. A scenario listed in KNOWN_NONCONFORMANCE is a
 * recorded defect: its check must fail, so fixing the defect fails this test
 * until the entry is removed. The PostgreSQL counterpart, over PGlite, is
 * transaction-session-conformance-pglite.test.ts.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type BetterSqlite3 from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

import { createAdapterStoreWithSchema, type GraphBackend } from "../../src";
import { createSqliteBackend } from "../../src/backend/drizzle/sqlite";
import { TransactionDoomedError } from "../../src/errors";
import { sql } from "../../src/query/sql-fragment";
import {
  asCompiledWriteRowsSql,
  asCompiledWriteStatementSql,
} from "../../src/query/sql-intent";
import { runEnteredCall } from "../../src/store/call-runner";
import { enterTransactionOperation } from "../../src/store/operation-scope";
import { requireDefined } from "../../src/utils/presence";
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
  it.each([
    ["member", "dispatch"],
    ["member", "settlement"],
    ["raw", "dispatch"],
    ["raw", "settlement"],
  ] as const)(
    "rolls back a failed %s insert when a sibling enters before %s",
    async (route, overlap) => {
      const { store, backend, database } = await openSession();
      const trace = new SessionTrace(sqliteTap(database));
      const failure = new Error("operation failed after insert");
      const dispatch = createGate();
      const release = createGate();
      type Calls = Readonly<{
        write: () => Promise<void>;
        sibling: () => Promise<void>;
      }>;
      try {
        database.exec("CREATE TABLE overlap_probe (marker TEXT)");
        const outcome = await trace.run<Calls>(
          (body) =>
            store.transaction(async (tx) =>
              body({
                write: () =>
                  runEnteredCall(
                    enterTransactionOperation(tx),
                    async (entry) => {
                      if (route === "raw") {
                        const { execute } = entry.backend;
                        if (overlap === "dispatch") await dispatch.opened;
                        await execute(
                          asCompiledWriteRowsSql(
                            sql.raw(
                              "INSERT INTO overlap_probe VALUES ('sent') RETURNING marker",
                            ),
                          ),
                        );
                      } else {
                        const insert = requireDefined(
                          entry.backend.insertNodeIfAbsent,
                        );
                        if (overlap === "dispatch") await dispatch.opened;
                        await insert({
                          graphId: graph.id,
                          kind: "Company",
                          id: "overlap",
                          props: { name: "issued first" },
                        });
                      }
                      throw failure;
                    },
                  ),
                sibling: () =>
                  runEnteredCall(
                    enterTransactionOperation(tx),
                    () => release.opened,
                  ),
              }),
            ),
          async (calls) => {
            const pending = calls.write();
            const sibling = calls.sibling();
            dispatch.open();
            try {
              await expect(pending).rejects.toBe(failure);
            } finally {
              release.open();
              await sibling;
            }
          },
        );
        // The driver digest measures the insert independently of the gate.
        expect(
          trace.observations.filter((step) => step.action === "CallEnd"),
        ).toMatchObject([
          { params: ["c1", "failure", "yes"] },
          { params: ["c2", "ok", "no"] },
        ]);
        expect(trace.check()).toMatchObject({ status: "conforms" });
        expect(outcome.error).toBeInstanceOf(TransactionDoomedError);
        expect(
          database.prepare("SELECT marker FROM overlap_probe").all(),
        ).toEqual([]);
        expect(
          await backend.getNode(graph.id, "Company", "overlap"),
        ).toBeUndefined();
      } finally {
        await backend.close();
      }
    },
  );

  it("checks transaction liveness on a warm caller-owned statement", async () => {
    const { backend: owner, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const prepare = vi.spyOn(database, "prepare");
    const backend = createSqliteBackend(db);
    const text = "INSERT INTO dispatch_probe VALUES ('warm')";
    function bindWrite() {
      const send = requireDefined(
        backend.adoptTransaction(db).executeStatement,
      );
      return () => send(asCompiledWriteStatementSql(sql.raw(text)));
    }
    try {
      database.exec("CREATE TABLE dispatch_probe (marker TEXT)");
      database.exec("BEGIN");
      await bindWrite()();
      database.exec("ROLLBACK");
      const trace = new SessionTrace(sqliteTap(database));
      const outcome = await trace.run<{ write: () => Promise<void> }>(
        async (body) => {
          database.exec("BEGIN");
          const send = bindWrite();
          return body({
            write: () => {
              database.exec("ROLLBACK");
              return send();
            },
          });
        },
        async (tx) => tx.write(),
      );
      expect(outcome.committed).toBe(false);
      expect(trace.observations.map((step) => step.action)).toEqual([
        "CallStart",
        "EngineEnded",
        "CallEnd",
        "Settle",
        "Reject",
      ]);
      expect(trace.check()).toMatchObject({ status: "conforms" });
      expect(database.prepare("SELECT * FROM dispatch_probe").all()).toEqual(
        [],
      );
      database.exec("BEGIN");
      await bindWrite()();
      database.exec("COMMIT");
      expect(
        prepare.mock.calls.filter(([source]) => source === text),
      ).toHaveLength(1);
      expect(database.prepare("SELECT * FROM dispatch_probe").all()).toEqual([
        { marker: "warm" },
      ]);
    } finally {
      prepare.mockRestore();
      if (database.inTransaction) database.exec("ROLLBACK");
      await backend.close();
      await owner.close();
    }
  });

  it("does not send a prepared write after the caller rolls back during preparation", async () => {
    const { backend: owner, db } = createLocalSqliteBackend();
    const database = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const trace = new SessionTrace(sqliteTap(database));
    const prepare = database.prepare.bind(database);
    const hook = vi.spyOn(database, "prepare");
    const backend = createSqliteBackend(db);
    let interrupted = false;
    try {
      database.exec("CREATE TABLE dispatch_probe (marker TEXT)");
      hook.mockImplementation((text) => {
        if (!interrupted && text.startsWith("INSERT INTO dispatch_probe")) {
          if (!database.inTransaction)
            throw new Error("Expected an open transaction");
          interrupted = true;
          database.exec("ROLLBACK");
        }
        return prepare(text);
      });
      const outcome = await trace.run<{ write: () => Promise<void> }>(
        async (body) => {
          database.exec("BEGIN");
          const { executeStatement } = backend.adoptTransaction(db);
          if (executeStatement === undefined)
            throw new Error("Missing SQLite statement execution");
          return body({
            write: () =>
              executeStatement(
                asCompiledWriteStatementSql(
                  sql.raw("INSERT INTO dispatch_probe VALUES ('stale')"),
                ),
              ),
          });
        },
        async (tx) => tx.write(),
      );
      expect(interrupted).toBe(true);
      expect(trace.observations.map((step) => step.action)).toEqual([
        "CallStart",
        "EngineEnded",
        "CallEnd",
        "Settle",
        "Reject",
      ]);
      expect(outcome.error).toBeInstanceOf(TransactionDoomedError);
      expect(database.prepare("SELECT * FROM dispatch_probe").all()).toEqual(
        [],
      );
      expect(trace.check()).toMatchObject({ status: "conforms" });
    } finally {
      hook.mockRestore();
      if (database.inTransaction) database.exec("ROLLBACK");
      await backend.close();
      await owner.close();
    }
  });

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
