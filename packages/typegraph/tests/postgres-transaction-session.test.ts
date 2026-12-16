import { describe, expect, it } from "vitest";

import { type AnyPgDatabase } from "../src/backend/drizzle/execution/postgres-execution";
import { createPostgresTransactionSession } from "../src/backend/drizzle/execution/postgres-transaction-session";
import {
  mintBoundTransactionExecution,
  setAdapterExecution,
} from "../src/backend/drizzle/execution/transaction-execution";
import { admitDispatch } from "../src/backend/transaction-gate";
import { CompilerInvariantError, TransactionDoomedError } from "../src/errors";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import { requireDefined } from "../src/utils/presence";

/**
 * A Drizzle transaction over a postgres-js-shaped client. Every statement the
 * pinned client runs is logged with the name of the scope that ran it, and a
 * nested `transaction()` hands out a child scope named after its parent.
 */
function fakePostgresJsTransaction(
  name: string,
  log: string[],
  openerFailure?: () => Error | undefined,
): AnyPgDatabase {
  let children = 0;
  const client = Object.assign((): undefined => undefined, {
    unsafe: (sqlText: string): Promise<readonly unknown[]> => {
      log.push(`${name}: ${sqlText}`);
      return Promise.resolve([]);
    },
    savepoint: (): never => {
      throw new Error("The session must open scopes through Drizzle.");
    },
  });
  const transaction = {
    session: { client },
    execute: (): Promise<readonly unknown[]> => Promise.resolve([]),
    transaction: <T>(
      callback: (nested: AnyPgDatabase) => Promise<T>,
    ): Promise<T> => {
      children += 1;
      const failure = openerFailure?.();
      if (failure !== undefined) {
        log.push(`${name}: savepoint (rejected)`);
        return Promise.reject(failure);
      }
      log.push(`${name}: savepoint`);
      return callback(fakePostgresJsTransaction(`${name}.${children}`, log));
    },
  };
  return transaction as unknown as AnyPgDatabase;
}

function deferred(): Readonly<{ promise: Promise<void>; resolve: () => void }> {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve: requireDefined(resolve) };
}

function createRecordedSession(openerFailure?: () => Error | undefined) {
  const log: string[] = [];
  const session = createPostgresTransactionSession(
    fakePostgresJsTransaction("outer", log, openerFailure),
    undefined,
  );
  const native = resolveNativeTransactionState({});
  const execution = mintBoundTransactionExecution(native, undefined);
  setAdapterExecution(session.outerOperation, execution);
  setAdapterExecution(session.outerCompiled, execution);
  const executeCompiled = requireDefined(
    session.compiled.executeCompiled?.bind(session.compiled),
  );
  return {
    log,
    native,
    run: async (sqlText: string): Promise<void> => {
      await executeCompiled({ sql: sqlText, params: [] });
    },
    enterDriverScope: requireDefined(session.enterDriverScope),
  };
}

describe("PostgreSQL transaction session driver scopes", () => {
  it("routes statements through the innermost open driver scope and back out", async () => {
    const { log, run, enterDriverScope } = createRecordedSession();

    await run("before");
    await enterDriverScope(async () => {
      await run("in scope");
      await enterDriverScope(() => run("in nested scope"));
      await run("back in scope");
    });
    await run("after");

    expect(log).toEqual([
      "outer: before",
      "outer: savepoint",
      "outer.1: in scope",
      "outer.1: savepoint",
      "outer.1.1: in nested scope",
      "outer.1: back in scope",
      "outer: after",
    ]);
  });

  it("refuses overlapping driver scopes instead of routing statements outside or into an ended scope", async () => {
    const { log, run, enterDriverScope } = createRecordedSession();
    const firstGate = deferred();
    const secondGate = deferred();

    const first = enterDriverScope(() => firstGate.promise);
    const second = enterDriverScope(async () => {
      await run("in second");
      await secondGate.promise;
    });

    firstGate.resolve();
    const firstFailure = await first.catch((error: unknown) => error);
    expect(firstFailure).toBeInstanceOf(CompilerInvariantError);
    expect(firstFailure).toMatchObject({
      details: { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    });

    // The driver rolled back both savepoints, so the scope opened second no
    // longer protects anything: every route refuses, including a new scope.
    await expect(run("while second is open")).rejects.toMatchObject({
      details: { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    });
    await expect(
      enterDriverScope(() => run("in new scope")),
    ).rejects.toMatchObject({
      details: { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    });
    secondGate.resolve();
    await expect(second).rejects.toMatchObject({
      details: { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    });

    await expect(run("after both")).rejects.toMatchObject({
      details: { code: "OVERLAPPING_SAVEPOINT_SCOPES" },
    });
    expect(log).toEqual([
      "outer: savepoint",
      "outer.1: savepoint",
      "outer.1.1: in second",
    ]);
  });

  it("admits the driver scope opener on the transaction: a doomed transaction opens no driver scope", async () => {
    const { log, native, enterDriverScope } = createRecordedSession();
    const abort = Object.assign(new Error("sibling engine abort"), {
      code: "40P01",
    });
    admitDispatch(native, "read", false, undefined, undefined, {
      status: "rejected",
      error: abort,
    });
    let scopeRan = false;

    const failure = await enterDriverScope(() => {
      scopeRan = true;
      return Promise.resolve();
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransactionDoomedError);
    expect((failure as TransactionDoomedError).cause).toBe(abort);
    expect(scopeRan).toBe(false);
    expect(log).toEqual([]);
  });

  it("records a driver rejection of the driver scope opener on the transaction", async () => {
    const openerFailure = Object.assign(new Error("server aborted"), {
      code: "57P01",
    });
    let fail = true;
    const { log, run, enterDriverScope } = createRecordedSession(() =>
      fail ? openerFailure : undefined,
    );

    await expect(enterDriverScope(() => Promise.resolve())).rejects.toBe(
      openerFailure,
    );
    fail = false;
    const later = await run("after the failed opener").catch(
      (error: unknown) => error,
    );

    expect(later).toBeInstanceOf(TransactionDoomedError);
    expect((later as TransactionDoomedError).cause).toBe(openerFailure);
    expect(log).toEqual(["outer: savepoint (rejected)"]);
  });
});
