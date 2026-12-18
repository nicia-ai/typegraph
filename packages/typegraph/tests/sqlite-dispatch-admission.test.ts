/**
 * Every SQLite execution entry point admits each physical statement on the
 * transaction binding it carries: a closed or engine-ended transaction is
 * refused before the driver runs, and a synchronous driver failure that ended
 * the engine is recorded in the driver's own turn.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import {
  createSqliteExecutionAdapter,
  type SqliteExecutionAdapter,
} from "../src/backend/drizzle/execution/sqlite-execution";
import {
  adapterExecution,
  admitThenDispatch,
  closeTransactionExecution,
  mintBoundTransactionExecution,
  noteCompiledCleanupGrant,
  setAdapterExecution,
} from "../src/backend/drizzle/execution/transaction-execution";
import { nativeTransactionRegistry } from "../src/backend/native-transaction-registry";
import { markGateSavepointCleanup } from "../src/backend/transaction-gate";
import { TransactionClosedError, TransactionDoomedError } from "../src/errors";
import {
  doomNativeTransaction,
  markNativeTransactionEngineEnded,
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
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

describe("SQLite execution adapter dispatch admission", () => {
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
    });
  }

  it("refuses a closed and doomed execution as closed", async () => {
    const { adapter, storedIds } = createAdapter("drizzle");
    const native = resolveNativeTransactionState({});
    doomNativeTransaction(native, new Error("transaction failure"));
    bind(adapter, native, { closed: true });

    const outcome = await outcomeOf(() =>
      adapter.execute(insertReturning("a")),
    );

    expect(outcome).toBeInstanceOf(TransactionClosedError);
    expect(storedIds()).toEqual([]);
  });

  it.each([
    ["ROLLBACK TO SAVEPOINT own", true, "compiled"],
    ["SELECT 1", false, "compiled"],
    ["INSERT INTO admission_rows (id) VALUES ('a')", false, "compiled"],
    ["SELECT 1", false, "query"],
  ] as const)(
    "honors an owned cleanup grant only for control SQL: %s (%s)",
    (sqlText, allowed, shape) => {
      const native = resolveNativeTransactionState({});
      const execution = mintBoundTransactionExecution(native, undefined);
      const query = {};
      const compiled = { sql: sqlText };
      markGateSavepointCleanup(query, "rollback", native);
      noteCompiledCleanupGrant(execution, query, compiled);
      doomNativeTransaction(native, new Error("savepoint failure"));

      const statement = shape === "query" ? { query, sqlText } : compiled;
      const dispatch = () =>
        admitThenDispatch(execution, statement, () => "sent");
      let outcome: unknown;
      try {
        outcome = dispatch();
      } catch (error) {
        outcome = error;
      }
      expect(outcome === "sent").toBe(allowed);
      expect(outcome instanceof TransactionDoomedError).toBe(!allowed);
    },
  );
});
