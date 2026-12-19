/**
 * Every SQLite execution entry point admits each physical statement on the
 * transaction binding it carries: a closed or engine-ended transaction is
 * refused before the driver runs, including when a prepare hook ended it, and
 * a synchronous driver failure is recorded in the driver's own turn.
 */
import type BetterSqlite3 from "better-sqlite3";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";

import {
  createSqliteExecutionAdapter,
  type SqliteExecutionAdapter,
} from "../src/backend/drizzle/execution/sqlite-execution";
import {
  adapterExecution,
  closeTransactionExecution,
  mintBoundTransactionExecution,
  setAdapterExecution,
} from "../src/backend/drizzle/execution/transaction-execution";
import { nativeTransactionRegistry } from "../src/backend/native-transaction-registry";
import {
  TransactionClosedError,
  TransactionDoomedError,
  UnsupportedBackendCapabilityError,
} from "../src/errors";
import {
  markCallerHeldTransaction,
  markNativeTransactionEngineEnded,
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import { sqliteTap } from "./formal/session-taps";
import { createTestDatabase } from "./test-utils";

type EntryPoint = Readonly<{
  name: string;
  driver: "compiled" | "drizzle";
  dispatch: (adapter: SqliteExecutionAdapter, id: string) => unknown;
}>;

function requireMember<T>(member: T | undefined, name: string): T {
  if (member === undefined) throw new Error(`Adapter has no ${name}`);
  return member;
}

function insertReturning(id: string) {
  return sql`INSERT INTO admission_rows (id) VALUES (${id}) RETURNING id`;
}

function insertPlain(id: string) {
  return sql`INSERT INTO admission_rows (id) VALUES (${id})`;
}

const ENTRY_POINTS: readonly EntryPoint[] = [
  {
    name: "compiled execute",
    driver: "compiled",
    dispatch: (adapter, id) => adapter.execute(insertReturning(id)),
  },
  {
    name: "executeCompiled",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiled?.bind(adapter),
        "executeCompiled",
      )(adapter.compile(insertReturning(id))),
  },
  {
    name: "executeCompiledGetSync",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiledGetSync?.bind(adapter),
        "executeCompiledGetSync",
      )(adapter.compile(insertReturning(id))),
  },
  {
    name: "executeCompiledGet",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiledGet?.bind(adapter),
        "executeCompiledGet",
      )(adapter.compile(insertReturning(id))),
  },
  {
    name: "executeCompiledRun",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiledRun?.bind(adapter),
        "executeCompiledRun",
      )(adapter.compile(insertPlain(id))),
  },
  {
    name: "executeCompiledRun on a reader",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.executeCompiledRun?.bind(adapter),
        "executeCompiledRun",
      )(adapter.compile(insertReturning(id))),
  },
  {
    name: "executePreparedRunBatch",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(adapter.executePreparedRunBatch, "executePreparedRunBatch")(
        // The transaction backend the batch's binding is kept on.
        {
          [nativeTransactionRegistry.transactionExecutionKey]:
            adapterExecution(adapter),
        },
        "INSERT INTO admission_rows (id) VALUES (?)",
        [[id]],
      ),
  },
  {
    name: "prepared statement",
    driver: "compiled",
    dispatch: (adapter, id) =>
      requireMember(
        adapter.prepare?.bind(adapter),
        "prepare",
      )("INSERT INTO admission_rows (id) VALUES (?) RETURNING id").execute([
        id,
      ]),
  },
  {
    name: "execute",
    driver: "drizzle",
    dispatch: (adapter, id) => adapter.execute(insertReturning(id)),
  },
  {
    name: "runDrizzle",
    driver: "drizzle",
    dispatch: (adapter, id) => adapter.runDrizzle(insertPlain(id)),
  },
  {
    name: "handle.run",
    driver: "drizzle",
    dispatch: (adapter, id) => adapter.handle.run(insertPlain(id)),
  },
  {
    name: "handle.all",
    driver: "drizzle",
    dispatch: (adapter, id) => adapter.handle.all(insertReturning(id)),
  },
];

function createAdapter(driver: EntryPoint["driver"]) {
  const db = createTestDatabase();
  db.run(sql`CREATE TABLE admission_rows (id TEXT PRIMARY KEY)`);
  const adapter = createSqliteExecutionAdapter(
    db,
    driver === "drizzle" ? { profileHints: { isSync: false } } : {},
  );
  expect(adapter.profile.supportsCompiledExecution).toBe(driver === "compiled");
  function storedIds(): readonly string[] {
    return db
      .all<{ id: string }>(sql`SELECT id FROM admission_rows ORDER BY id`)
      .map((row) => row.id);
  }
  return { adapter, db, storedIds };
}

function bind(
  adapter: SqliteExecutionAdapter,
  native: NativeTransactionState | undefined,
  options: Readonly<{ closed?: boolean; engineEndsInDispatch?: boolean }> = {},
): void {
  // An engine that ends in the dispatch still reads open when the statement is
  // admitted, so only the driver failure's own settlement can record the end.
  let engineReads = 0;
  const execution = mintBoundTransactionExecution(
    native ?? resolveNativeTransactionState({}),
    () =>
      options.engineEndsInDispatch !== true ||
      // D2′: only a transaction an untrusted path ran on reads the engine
      // at admission; a trusted one reads it first in the failure's turn.
      (native?.untrustedRan === true && engineReads++ === 0),
  );
  if (options.closed === true) closeTransactionExecution(execution);
  // The execution adapter's execution is the one mutable member.
  setAdapterExecution(adapter, execution);
}

/** The dispatch's synchronous throw or eventual rejection, if any. */
async function outcomeOf(dispatch: () => unknown): Promise<unknown> {
  try {
    await dispatch();
    return undefined;
  } catch (error) {
    return error;
  }
}

async function observePreparedSends(
  entry: EntryPoint,
  rollbackOnPrepare: boolean,
  callerHeld = true,
) {
  const { adapter, db, storedIds } = createAdapter(entry.driver);
  const sqlite = (db as unknown as { $client: BetterSqlite3.Database }).$client;
  const native = resolveNativeTransactionState({});
  if (callerHeld) markCallerHeldTransaction(native);
  sqlite.exec("BEGIN");
  setAdapterExecution(
    adapter,
    mintBoundTransactionExecution(native, () => sqlite.inTransaction),
  );

  const prepares: string[] = [];
  const sends: string[] = [];
  const outcomes: unknown[] = [];
  const detach = sqliteTap(sqlite).attach((statement, execute) => {
    sends.push(statement);
    return execute();
  });
  const prepare = sqlite.prepare.bind(sqlite);
  const prepareHook = vi.spyOn(sqlite, "prepare").mockImplementation((text) => {
    const prepared = prepare(text);
    prepares.push(text);
    if (rollbackOnPrepare) {
      expect(sqlite.inTransaction).toBe(true);
      sqlite.exec("ROLLBACK");
    }
    return prepared;
  });
  try {
    outcomes.push(await outcomeOf(() => entry.dispatch(adapter, "first")));
    if (!rollbackOnPrepare) {
      outcomes.push(await outcomeOf(() => entry.dispatch(adapter, "second")));
    }
  } finally {
    prepareHook.mockRestore();
    detach();
    if (sqlite.inTransaction) {
      sqlite.exec(rollbackOnPrepare ? "ROLLBACK" : "COMMIT");
    }
  }
  return { outcomes, prepares, sends, stored: storedIds() };
}

describe("SQLite execution adapter dispatch admission", () => {
  it("keeps the driver receiver and checks after Drizzle logs the prepared statement", async () => {
    const { db, storedIds } = createAdapter("drizzle");
    const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
      .$client;
    const logged: unknown[][] = [];
    const handle = drizzle(sqlite, {
      logger: {
        logQuery(_text, params) {
          logged.push(params);
          if (params[0] === "cancel") sqlite.exec("ROLLBACK");
        },
      },
    });
    const adapter = createSqliteExecutionAdapter(handle, {
      profileHints: { isSync: false },
    });
    sqlite.exec("BEGIN");
    setAdapterExecution(
      adapter,
      mintBoundTransactionExecution(
        resolveNativeTransactionState({}),
        () => sqlite.inTransaction,
      ),
    );
    const prepare = sqlite.prepare.bind(sqlite);
    const hook = vi.spyOn(sqlite, "prepare").mockImplementation((text) => {
      const statement = prepare(text);
      // A decorator can legitimately freeze a bound driver method.
      return Object.freeze(
        Object.create(statement, {
          run: { value: statement.run.bind(statement) },
        }),
      ) as typeof statement;
    });
    try {
      await adapter.handle.run(insertPlain("first"));
      expect(sqlite.inTransaction).toBe(true);
      await expect(
        adapter.handle.run(insertPlain("cancel")),
      ).rejects.toBeInstanceOf(TransactionDoomedError);
      expect(logged).toEqual([["first"], ["cancel"]]);
      expect(sqlite.inTransaction).toBe(false);
    } finally {
      hook.mockRestore();
      if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
    }
    expect(storedIds()).toEqual([]);
  });

  it.each(["run", "all"] as const)(
    "refuses a bound %s before it can bypass the session",
    async (method) => {
      const { adapter, db, storedIds } = createAdapter("drizzle");
      const sqlite = (db as unknown as { $client: BetterSqlite3.Database })
        .$client;
      const native = resolveNativeTransactionState({});
      markCallerHeldTransaction(native);
      sqlite.exec("BEGIN");
      setAdapterExecution(
        adapter,
        mintBoundTransactionExecution(native, () => sqlite.inTransaction),
      );
      const bound = db[method].bind(db);
      Object.defineProperty(db, method, { value: bound, configurable: true });
      const prepare = sqlite.prepare.bind(sqlite);
      const hook = vi.spyOn(sqlite, "prepare").mockImplementation((text) => {
        const statement = prepare(text);
        sqlite.exec("ROLLBACK");
        return statement;
      });
      try {
        const outcome = await outcomeOf(() =>
          method === "run" ?
            adapter.handle.run(insertPlain("bad"))
          : adapter.handle.all(insertReturning("bad")),
        );
        expect(outcome).toBeInstanceOf(UnsupportedBackendCapabilityError);
        expect(hook).not.toHaveBeenCalled();
        expect(sqlite.inTransaction).toBe(true);
      } finally {
        hook.mockRestore();
        Reflect.deleteProperty(db, method);
        if (sqlite.inTransaction) sqlite.exec("ROLLBACK");
      }
      expect(storedIds()).toEqual([]);
    },
  );

  for (const entry of ENTRY_POINTS) {
    describe(`${entry.name} entry point`, () => {
      it("refuses a closed transaction before the driver runs", async () => {
        const { adapter, storedIds } = createAdapter(entry.driver);
        bind(adapter, undefined, { closed: true });

        const outcome = await outcomeOf(() => entry.dispatch(adapter, "a"));

        expect(outcome).toBeInstanceOf(TransactionClosedError);
        expect(storedIds()).toEqual([]);
      });

      it("refuses a transaction whose engine ended before the driver runs", async () => {
        const { adapter, storedIds } = createAdapter(entry.driver);
        const native = resolveNativeTransactionState({});
        markNativeTransactionEngineEnded(native, new Error("engine ended"));
        bind(adapter, native);

        const outcome = await outcomeOf(() => entry.dispatch(adapter, "a"));

        expect(outcome).toBeInstanceOf(TransactionDoomedError);
        expect(storedIds()).toEqual([]);
      });

      it("records an engine end in the turn the driver throws", async () => {
        const { adapter, storedIds } = createAdapter(entry.driver);
        const native = resolveNativeTransactionState({});
        bind(adapter, native);
        await entry.dispatch(adapter, "a");
        bind(adapter, native, { engineEndsInDispatch: true });

        let pending: unknown;
        let thrown: unknown;
        try {
          pending = entry.dispatch(adapter, "a");
        } catch (error) {
          thrown = error;
        }
        const statusInDriverTurn = native.engine.status;
        const outcome = thrown ?? (await outcomeOf(() => pending));

        expect(outcome).toBeInstanceOf(Error);
        expect(statusInDriverTurn).toBe("ended");
        expect(storedIds()).toEqual(["a"]);
      });

      it("refuses the send when the prepare hook rolls back the caller's transaction", async () => {
        expect(await observePreparedSends(entry, true)).toEqual({
          outcomes: [expect.any(TransactionDoomedError)],
          prepares: [expect.stringMatching(/^INSERT INTO admission_rows/u)],
          sends: ["ROLLBACK"],
          stored: [],
        });
      });

      it("refuses a prepared send even when the Store owns the transaction", async () => {
        const { outcomes, sends, stored } = await observePreparedSends(
          entry,
          true,
          false,
        );
        expect(outcomes).toEqual([expect.any(TransactionDoomedError)]);
        expect(sends).toEqual(["ROLLBACK"]);
        expect(stored).toEqual([]);
      });

      it("preserves driver preparation and sends twice in an open transaction", async () => {
        const { outcomes, prepares, sends, stored } =
          await observePreparedSends(entry, false);

        expect(outcomes).toEqual([undefined, undefined]);
        expect(prepares).toHaveLength(entry.driver === "compiled" ? 1 : 2);
        expect(prepares[0]).toMatch(/^INSERT INTO admission_rows/u);
        expect(sends).toEqual([prepares[0], prepares[0]]);
        expect(stored).toEqual(["first", "second"]);
      });
    });
  }
});
