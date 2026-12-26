import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { type TransactionBackend } from "../src/backend/types";
import {
  TransactionCallRefusedError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../src/errors";
import { sql as fragment } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import {
  admitBindingStatement,
  dispatchBindingStatement,
} from "../src/store/root-savepoint-units";
import { requireDefined } from "../src/utils/presence";

type Local = ReturnType<typeof createLocalSqliteBackend>;

/** An adopted statement a synchronous driver finishes before it returns. */
describe("dispatchBindingStatement", () => {
  let local: Local;
  let client: Database.Database;
  let adopted: TransactionBackend;

  beforeEach(() => {
    local = createLocalSqliteBackend();
    client = (local.db as unknown as { $client: Database.Database }).$client;
    client.exec("BEGIN IMMEDIATE");
    adopted = requireDefined(local.backend.adoptTransaction)(local.db);
  });

  afterEach(async () => {
    if (client.inTransaction) client.exec("ROLLBACK");
    await local.backend.close();
  });

  function running(): number {
    return resolveNativeTransactionState(adopted).bindingStatementsInFlight
      .length;
  }

  it("is running for exactly the call, whether it returns or throws", () => {
    const during = dispatchBindingStatement(adopted, () => running());
    expect(during).toBe(1);
    expect(running()).toBe(0);

    const failure = new Error("driver");
    expect(() =>
      dispatchBindingStatement(adopted, () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(running()).toBe(0);
  });

  it("makes the start decision of the asynchronous admission", async () => {
    const state = resolveNativeTransactionState(adopted);
    state.engineSavepointLevels.push(local.db);
    let sent = 0;
    const send = () => (sent += 1);
    expect(() => dispatchBindingStatement(adopted, send)).toThrow(
      TransactionCallRefusedError,
    );
    await expect(
      admitBindingStatement(adopted, () => Promise.resolve(send())),
    ).rejects.toThrow(TransactionCallRefusedError);
    expect(sent).toBe(0);
    state.engineSavepointLevels.pop();
    expect(dispatchBindingStatement(adopted, send)).toBe(1);
  });

  it("sends an adopted statement before the member returns, and none once ended", async () => {
    const query = asCompiledRowsSql(fragment`SELECT 1 AS one`);
    const prototype = Object.getPrototypeOf(client.prepare("SELECT 1")) as {
      all: (...args: readonly unknown[]) => unknown;
    };
    const original = prototype.all;
    const heldWhenSent: number[] = [];
    prototype.all = function (this: unknown, ...args) {
      heldWhenSent.push(running());
      return Reflect.apply(original, this, args);
    };
    try {
      const pending = adopted.execute(query);
      // The member's own hold, and the statement's.
      expect(heldWhenSent).toEqual([2]);
      expect(await pending).toEqual([{ one: 1 }]);
      expect(running()).toBe(0);
      client.exec("COMMIT");
      // The first statement to observe the end dooms the binding.
      await expect(adopted.execute(query)).rejects.toThrow(
        TransactionDoomedError,
      );
      await expect(adopted.execute(query)).rejects.toThrow(
        TransactionClosedError,
      );
      expect(heldWhenSent).toHaveLength(1);
    } finally {
      prototype.all = original;
    }
  });
});
