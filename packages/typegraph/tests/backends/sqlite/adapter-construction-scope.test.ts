/**
 * A SQLite execution adapter decides the transaction it dispatches for
 * before it probes its handle:
 *
 * - over a transaction handle with no transaction named, the adapter is
 *   refused before any statement (its construction probes used to run first,
 *   as the root execution on the transaction's connection);
 * - over a caller's transaction that is already doomed, building the adapter
 *   sends no probe, and its first statement is refused before the driver.
 *
 * The probes run only when the driver's Drizzle session is not one TypeGraph
 * recognizes and no `isSync` hint is given: a synchronous driver it has no
 * shortcut for (sql.js, a custom Drizzle driver). Reproduced here with a
 * better-sqlite3 transaction object seen through a session of another name.
 */
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { createSqliteExecutionAdapter } from "../../../src/backend/drizzle/execution/sqlite-execution";
import type { NativeHandle } from "../../../src/backend/native-transaction-handle";
import {
  CompilerInvariantError,
  TransactionDoomedError,
} from "../../../src/errors";
import {
  doomNativeTransaction,
  resolveNativeTransactionStateOfHandle,
} from "../../../src/store/native-transaction-state";
import { countedDatabase, insertText } from "./lent-adapter-fixture";

/**
 * `tx`, a Drizzle transaction object, seen through a session whose class
 * name TypeGraph does not recognize: every statement still runs on `tx`'s
 * own session and driver.
 */
function unrecognizedSession<T extends object>(tx: T): T {
  const session: unknown = Reflect.get(tx, "session");
  const renamed: unknown = Object.create(session as object, {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- a property descriptor
    constructor: { value: { name: "UnrecognizedSyncSession" } },
  });
  return Object.create(tx, { session: { value: renamed } }) as T;
}

/** The synchronous throw or eventual rejection of `send`, if any. */
async function outcomeOf(send: () => unknown): Promise<unknown> {
  try {
    await send();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("SQLite execution adapter construction over a transaction handle", () => {
  it("refuses an adapter that names no transaction before any statement", () => {
    const { db, sent } = countedDatabase();
    let refusal: unknown;
    let statementsSent: readonly string[] = [];
    try {
      db.transaction((tx) => {
        sent.length = 0;
        try {
          createSqliteExecutionAdapter(unrecognizedSession(tx));
        } catch (error) {
          refusal = error;
        }
        statementsSent = [...sent];
        throw new Error("roll the transaction back");
      });
    } catch {
      // Rolled back.
    }

    expect(refusal).toBeInstanceOf(CompilerInvariantError);
    expect(statementsSent).toEqual([]);
  });

  it("sends no probe while building an adapter over a doomed caller transaction, and refuses its first statement", async () => {
    const { db, sqlite, sent, durableIds } = countedDatabase();
    let statementsWhileBuilding: readonly string[] = [];
    let statementsOfFirst: readonly string[] = [];
    let first: Promise<unknown> = Promise.resolve();
    try {
      db.transaction((tx) => {
        const handle = unrecognizedSession(tx);
        // The transaction object names its one BEGIN, so a doom recorded on
        // it is the doom every adoption of it reads.
        const native: NativeHandle = {
          kind: "pinned",
          probe: "engine",
          handle,
          pinned: tx,
          isOpen: () => sqlite.inTransaction,
        };
        doomNativeTransaction(
          resolveNativeTransactionStateOfHandle(native),
          new Error("an earlier failure doomed the transaction"),
        );
        sent.length = 0;
        const adapter = createSqliteExecutionAdapter(handle, {
          scope: { kind: "caller-transaction", handle: native },
        });
        statementsWhileBuilding = [...sent];
        first = outcomeOf(() => adapter.execute(sql.raw(insertText("first"))));
        statementsOfFirst = sent.slice(statementsWhileBuilding.length);
        throw new Error("roll the transaction back");
      });
    } catch {
      // Rolled back.
    }

    expect(statementsWhileBuilding).toEqual([]);
    expect(await first).toBeInstanceOf(TransactionDoomedError);
    expect(statementsOfFirst).toEqual([]);
    expect(durableIds()).toEqual([]);
  });
});
