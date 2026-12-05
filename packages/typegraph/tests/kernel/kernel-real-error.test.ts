/** KT-5(h): dispatch preserves a real adapter's typed member error. */
import { afterAll, beforeAll, expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../src/backend/types";
import { ConfigurationError } from "../../src/errors";
import {
  setupSharedPgliteEngine,
  type SharedPgliteEngine,
} from "../backends/postgres/pglite-correctness-harness";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
let engine: SharedPgliteEngine;

beforeAll(async () => {
  engine = await setupSharedPgliteEngine();
});
afterAll(async () => {
  await engine.dispose();
});

// Mutant: dispatch wraps a member error in a kernel error.
it("KT-5(h) propagates the transaction catalog ConfigurationError unchanged", async () => {
  const backend = engine.makeBackend();
  const fake = createFakeBackend();
  const kernel = createKernel({});
  await backend.transaction(async (transaction) => {
    const session = kernel.openGeneration(
      transaction,
      "transaction",
      "caller",
      "adopted",
      fake.statements,
    );
    const operation = kernel.startCall(session, CHARGE, "write");
    let directError: unknown;
    let dispatchedError: unknown;
    try {
      await transaction.catalog?.dropInvalidIndex("kt_missing_index");
    } catch (error) {
      directError = error;
    }
    try {
      await kernel.dispatch(
        operation,
        "catalog.dropInvalidIndex",
        "kt_missing_index",
      );
    } catch (error) {
      dispatchedError = error;
    }
    expect(directError).toBeInstanceOf(ConfigurationError);
    expect(dispatchedError).toBeInstanceOf(ConfigurationError);
    expect(dispatchedError).toEqual(directError);
    expect((dispatchedError as ConfigurationError).details["code"]).toBe(
      "CATALOG_DROP_INVALID_INDEX_REQUIRES_ROOT_BACKEND",
    );
    kernel.endCall(operation, "failure", "no");
    await kernel.settle(session, "returned");
    await kernel.commit(session);
  });
});

// Mutant: kernel dispatch memoizes a callable member by key across transaction backend objects.
it("KT-5(d) refuses a closed SQLite transaction backend during N+1 through kernel dispatch", async () => {
  const { backend } = createLocalSqliteBackend();
  const fake = createFakeBackend();
  const kernel = createKernel({});
  let prior: TransactionBackend | undefined;
  try {
    await backend.transaction(async (transaction) => {
      prior = transaction;
      const first = kernel.openGeneration(
        transaction,
        "transaction",
        "caller",
        "adopted",
        fake.statements,
      );
      const firstOp = kernel.startCall(first, CHARGE, "read");
      await expect(
        kernel.dispatch(firstOp, "getNode", "g", "Person", "prior"),
      ).resolves.toBeUndefined();
      kernel.endCall(firstOp, "ok", "no");
      await kernel.settle(first, "returned");
      await kernel.commit(first);
    });
    await backend.transaction(async (current) => {
      const second = kernel.openGeneration(
        current,
        "transaction",
        "caller",
        "adopted",
        fake.statements,
      );
      const secondOp = kernel.startCall(second, CHARGE, "read");
      await expect(
        kernel.dispatch(secondOp, "getNode", "g", "Person", "current"),
      ).resolves.toBeUndefined();
      if (prior === undefined)
        throw new Error("Expected prior transaction backend");
      const stale = kernel.openGeneration(
        prior,
        "transaction",
        "caller",
        "adopted",
        fake.statements,
      );
      const staleOp = kernel.startCall(stale, CHARGE, "read");
      await expect(
        kernel.dispatch(staleOp, "getNode", "g", "Person", "orphan"),
      ).rejects.toMatchObject({
        code: "TRANSACTION_CLOSED",
      });
      kernel.endCall(staleOp, "failure", "no");
      await kernel.settle(stale, "threw");
      await kernel.reject(stale);
      kernel.endCall(secondOp, "ok", "no");
      await kernel.settle(second, "returned");
      await kernel.commit(second);
    });
  } finally {
    await backend.close();
  }
});
