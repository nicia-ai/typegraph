import { describe, expect, it } from "vitest";

import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { fenceTargetOf } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import {
  enterOperation,
  isRootBackend,
  openTransactionSession,
} from "../src/store/operation-scope";
import { entryOperation, withEntryOperation } from "../src/store/statements";
import { createTestBackend } from "./test-utils";

async function assertEntryIdentity(backend: GraphBackend): Promise<void> {
  const operation = entryOperation(backend);
  expect(operation).toBe(backend);
  expect(fenceTargetOf(operation)).toBe(backend);
  await withEntryOperation(backend, (entered) => {
    expect(entered).toBe(backend);
    expect(fenceTargetOf(entered)).toBe(backend);
    return Promise.resolve();
  });
  await backend.transaction(async (transaction) => {
    const sessionOperation = enterOperation(
      openTransactionSession(transaction),
    );
    if (isRootBackend(sessionOperation))
      throw new Error("A transaction unexpectedly entered a root operation");
    expect(entryOperation(sessionOperation)).toBe(sessionOperation);
    await withEntryOperation(sessionOperation, (entered) => {
      expect(entered).toBe(sessionOperation);
      return Promise.resolve();
    });
  });
}

describe("root entry brackets", () => {
  it("K2-O6 keeps SQLite root identity through both entry paths", async () => {
    await assertEntryIdentity(createTestBackend());
  });

  it("K2-O6 keeps PGlite root identity through both entry paths", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    try {
      await assertEntryIdentity(local.backend);
    } finally {
      await local.client.close();
    }
  });
});
