import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { check, conform, type Observation } from "everystate";
import fc from "fast-check";
import { expect, it } from "vitest";

import { createAdapterStoreWithSchema } from "../../src";
import { createSqliteBackend } from "../../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import { propertyRuns } from "../property/run-budget";
import { adoptionLifetimeModel } from "./adoption-lifetime-model";
import { graph } from "./session-scenarios";
import { sqliteTap } from "./session-taps";

const { root, modules, config } = adoptionLifetimeModel;

it("exhausts adoption entry and settlement on one observed interval", () => {
  expect(check({ root, modules, config }).result).toMatchObject({
    status: "ok",
    queue: 0,
  });
});

it.each([
  ["foreign-probe", "NoIdleUse"],
  ["skip-entry", "NoIdleUse"],
  ["skip-return", "NoFalseSuccess"],
  ["accept-replacement", "NoFalseSuccess"],
])("rejects %s", (mutant, name) => {
  const changed = config.replace('"none"', JSON.stringify(mutant));
  expect(check({ root, modules, config: changed }).result).toMatchObject({
    status: "invariant",
    name,
  });
});

type Route = "direct" | "callback" | "history";
type Schedule = Readonly<{
  route: Route;
  end: "idle" | "live" | "before-entry" | "in-body" | "replace";
  boundary: "COMMIT" | "ROLLBACK";
  alias: boolean;
  turns: number;
}>;

// A known gap must still be a mismatch. Remove it together with its fix.
const KNOWN_NONCONFORMANCE: Readonly<Record<string, string>> = {};

async function exercise(schedule: Schedule): Promise<void> {
  const { route, end, boundary, alias, turns } = schedule;
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  const handle = alias ? drizzle(client) : db;
  const trace: Observation[] = [];
  const stray: string[] = [];
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: route === "history",
    });
    // Observe the caller's own statements at the driver. The one root read
    // during replacement deliberately witnesses idle on the same resource.
    let witnessing = false;
    const detach = sqliteTap(client).attach((statement, execute) => {
      if (statement === "BEGIN") {
        const result = execute();
        trace.push({ action: trace.length === 0 ? "Begin" : "Replace" });
        return result;
      }
      if (statement === boundary) {
        const result = execute();
        trace.push({ action: "End" });
        return result;
      }
      if (!witnessing && (route !== "history" || !client.inTransaction)) {
        stray.push(statement);
      }
      return execute();
    });
    try {
      if (end !== "idle") client.exec("BEGIN");
      let failure: unknown;
      try {
        if (route === "direct") {
          if (!("withTransaction" in store))
            throw new Error("Expected a plain Store");
          store.withTransaction(handle);
          trace.push({ action: "Use" });
        } else {
          const pending = store.withRecordedTransaction(handle, async () => {
            trace.push({ action: "Use" });
            for (let turn = 0; turn < turns; turn++) await Promise.resolve();
            if (end === "in-body" || end === "replace") client.exec(boundary);
            if (end === "replace") {
              witnessing = true;
              try {
                await backend.getNode(graph.id, "Person", "observe-idle");
              } finally {
                witnessing = false;
              }
              client.exec("BEGIN");
            }
          });
          if (end === "before-entry") client.exec(boundary);
          await pending;
        }
      } catch (error) {
        failure = error;
      }
      trace.push({ action: "Report", params: [failure === undefined] });
      const result = conform({ root, modules, config, trace });
      const key = JSON.stringify(schedule);
      const gap = KNOWN_NONCONFORMANCE[key];
      if (gap !== undefined) {
        expect(result.status).toBe("mismatch");
        return;
      }
      if (result.status !== "conforms") {
        throw new Error(JSON.stringify({ schedule, trace, result }));
      }
      expect(result).toMatchObject({
        status: "conforms",
        matched: trace.length,
        ignored: 0,
      });
      expect(stray).toEqual([]);
      expect(client.inTransaction).toBe(end === "live" || end === "replace");
      if (end === "live") expect(failure).toBeUndefined();
      else
        expect(failure).toMatchObject({
          code: expect.stringMatching(
            /^TRANSACTION_(CLOSED|DOOMED)$/,
          ) as unknown,
        });
      if (end === "before-entry") {
        expect(trace.some((event) => event.action === "Use")).toBe(false);
      }
    } finally {
      detach();
    }
  } finally {
    if (client.inTransaction) client.exec("ROLLBACK");
    await backend.close();
  }
}

it.each([
  { flip: 2, options: {}, code: "TRANSACTION_DOOMED" },
  { flip: 1, options: {}, code: "CONFIGURATION_ERROR" },
  {
    flip: 1,
    options: { executionProfile: { isSync: false, transactionMode: "sql" } },
    code: "CONFIGURATION_ERROR",
  },
  {
    flip: "hide",
    options: { adoptionStatementCache: "per-adoption" },
    code: "CONFIGURATION_ERROR",
  },
  {
    flip: 1,
    options: { adoptionStatementCache: "per-adoption" },
    code: "CONFIGURATION_ERROR",
  },
] as const)(
  "cannot use an idle connection with a different client's open flag ($flip, $options)",
  async ({ flip, options, code }) => {
    const idle = new Database(":memory:");
    const other = new Database(":memory:");
    try {
      let armed = false;
      let reads = 0;
      const db = new Proxy(drizzle(idle), {
        get(target, property, receiver): unknown {
          // A second lookup used to supply the flag for the first client's identity.
          if (armed && property === "$client") {
            reads += 1;
            if (flip === "hide") return reads === 1 ? other : undefined;
            if (reads === flip) return other;
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const backend = createSqliteBackend(db, options);
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const trace: Observation[] = [];
      const sent: string[] = [];
      const detach = sqliteTap(idle).attach((statement, execute) => {
        sent.push(statement);
        return execute();
      });
      try {
        other.exec("BEGIN");
        expect(other.inTransaction).toBe(true);
        trace.push({ action: "ForeignBegin" });
        armed = true;
        let failure: unknown;
        try {
          const adopted = store.withTransaction(db);
          trace.push({ action: "Use" });
          await adopted.nodes.Person.create({ email: "foreign@example.org" });
        } catch (error) {
          failure = error;
        }
        trace.push({ action: "Report", params: [failure === undefined] });
        expect(conform({ root, modules, config, trace })).toMatchObject({
          status: "conforms",
          matched: trace.length,
          ignored: 0,
        });
        expect(failure).toMatchObject({ code });
        expect(sent).toEqual([]);
        expect(idle.inTransaction).toBe(false);
        expect(other.inTransaction).toBe(true);
      } finally {
        detach();
      }
    } finally {
      if (other.inTransaction) other.exec("ROLLBACK");
      other.close();
      idle.close();
    }
  },
);

it.each(["direct", "callback", "history"] as const)(
  "%s requires a live caller and leaves a valid transaction open",
  async (route) => {
    for (const end of ["idle", "live"] as const) {
      await exercise({
        route,
        end,
        boundary: "ROLLBACK",
        alias: false,
        turns: 0,
      });
    }
  },
);

it.each(["callback", "history"] as const)(
  "%s cannot succeed after the caller ends or replaces the transaction",
  async (route) => {
    for (const end of ["before-entry", "in-body", "replace"] as const) {
      for (const boundary of ["COMMIT", "ROLLBACK"] as const) {
        await exercise({ route, end, boundary, alias: false, turns: 0 });
      }
    }
  },
);

it("checks observed intervals through both the original handle and aliases", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.record({
        route: fc.constantFrom("callback", "history"),
        end: fc.constantFrom(
          "idle",
          "live",
          "before-entry",
          "in-body",
          "replace",
        ),
        boundary: fc.constantFrom("COMMIT", "ROLLBACK"),
        alias: fc.boolean(),
        turns: fc.integer({ min: 0, max: 4 }),
      }) satisfies fc.Arbitrary<Schedule>,
      async (schedule) => {
        await exercise(schedule);
      },
    ),
    { seed: 771_245, numRuns: propertyRuns({ ci: 16, local: 16 }) },
  );
});
