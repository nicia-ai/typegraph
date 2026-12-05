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

// Mutant: LZ memoizes a callable member across transaction backend objects.
it("KT-5(d) refuses a closed SQLite transaction backend during N+1", async () => {
  const { backend } = createLocalSqliteBackend();
  let prior: TransactionBackend | undefined;
  try {
    await backend.transaction(async (transaction) => {
      prior = transaction;
      await transaction.getNode("g", "Person", "prior");
    });
    await backend.transaction(async (current) => {
      await current.getNode("g", "Person", "current");
      await expect(
        prior?.getNode("g", "Person", "orphan"),
      ).rejects.toMatchObject({
        code: "TRANSACTION_CLOSED",
      });
    });
  } finally {
    await backend.close();
  }
});
