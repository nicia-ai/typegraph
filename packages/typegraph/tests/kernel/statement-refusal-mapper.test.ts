import { describe, expect, it } from "vitest";

import type { KernelRefusalCode } from "../../src/backend/kernel/api";
import { refuse } from "../../src/backend/kernel/refusals";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { GraphBackend } from "../../src/backend/types";
import { TransactionDoomedError } from "../../src/errors";
import {
  kernelDriftCounts,
  storeStatementError,
} from "../../src/store/kernel-binding";
import { doomNativeTransaction } from "../../src/store/native-transaction-state";
import {
  enterOperation,
  openTransactionSession,
} from "../../src/store/operation-scope";
import { createTestBackend } from "../test-utils";

function kernelError(code: KernelRefusalCode): Error {
  try {
    refuse({ code, key: "getNode" });
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
}

async function expectNativeDoomMapped(backend: GraphBackend): Promise<void> {
  try {
    await backend.transaction((transaction) => {
      const session = openTransactionSession(transaction, "adopted");
      const operation = enterOperation(session);
      const cause = new Error("native transaction doomed");
      doomNativeTransaction(session.native, cause);
      const mapped = storeStatementError(
        kernelError("GENERATION_DOOMED"),
        operation,
        "getNode",
        [],
      );
      expect(mapped).toBeInstanceOf(TransactionDoomedError);
      expect(mapped.cause).toBe(cause);
      return Promise.resolve();
    });
  } catch (error) {
    if (!(error instanceof TransactionDoomedError)) throw error;
  }
}

async function expectKernelOnlyDriftKeepsError(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction((transaction) => {
    const operation = enterOperation(
      openTransactionSession(transaction, "adopted"),
    );
    const refusal = kernelError("GENERATION_DOOMED");
    const before = kernelDriftCounts().kernelOnly;
    expect(storeStatementError(refusal, operation, "getNode", [])).toBe(
      refusal,
    );
    expect(kernelDriftCounts().kernelOnly).toBe(before + 1);
    return Promise.resolve();
    const unmapped = kernelError("CALL_ENDED");
    expect(storeStatementError(unmapped, operation, "getNode", [])).toBe(
      unmapped,
    );
    expect(kernelDriftCounts().kernelOnly).toBe(before + 1);
  });
}

describe("Store statement refusal mapper", () => {
  it("maps a SQLite kernel doom to the native error and cause", async () => {
    await expectNativeDoomMapped(createTestBackend());
  });

  it("maps a PGlite kernel doom to the native error and cause", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectNativeDoomMapped(backend);
    } finally {
      await backend.close();
    }
  });

  it("keeps the original SQLite kernel error when no native owner refuses", async () => {
    await expectKernelOnlyDriftKeepsError(createTestBackend());
  });

  it("keeps the original PGlite kernel error when no native owner refuses", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectKernelOnlyDriftKeepsError(backend);
    } finally {
      await backend.close();
    }
  });
});
