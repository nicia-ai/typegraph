/** KT-5(h): dispatch preserves a real adapter's typed member error. */
import { afterAll, beforeAll, expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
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
