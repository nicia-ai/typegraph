import { describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { dispatch, fenceTargetOf } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import {
  enterOperation,
  isRootBackend,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  entryOperation,
  withBackendRead,
  withBackendWrite,
  withEntryOperation,
} from "../src/store/statements";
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
      openTransactionSession(transaction, "adopted"),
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

async function assertBackendEntries(backend: GraphBackend): Promise<void> {
  const calls: string[] = [];
  const recording = deriveBackend(backend, {
    execute: async <Row>(query: Parameters<GraphBackend["execute"]>[0]) => {
      calls.push("execute");
      return backend.execute<Row>(query);
    },
  });
  const query = asCompiledRowsSql(sql`SELECT 1 AS one`);
  const readOperation = await withBackendRead(recording, async (operation) => {
    await dispatch(operation, "execute", query);
    return operation;
  });
  const writeOperation = await withBackendWrite(
    recording,
    async (operation) => {
      await dispatch(operation, "execute", query);
      return operation;
    },
  );
  expect(calls).toEqual(["execute", "execute"]);
  expect(fenceTargetOf(readOperation)).toBe(recording);
  expect(fenceTargetOf(writeOperation)).toBe(recording);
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

  it("K2-O7 routes both SQLite backend entries through their backend", async () => {
    await assertBackendEntries(createTestBackend());
  });

  it("K2-O7 routes both PGlite backend entries through their backend", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    try {
      await assertBackendEntries(local.backend);
    } finally {
      await local.client.close();
    }
  });
});
