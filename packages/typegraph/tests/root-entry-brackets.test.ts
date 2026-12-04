import { describe, expect, it } from "vitest";

import { isBundledRootAutocommitEligible } from "../src/backend/capabilities/autocommit-single-statement";
import { deriveBackend } from "../src/backend/derive-backend";
import { dispatch, fenceTargetOf } from "../src/backend/statements";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  entryOperation,
  withBackendRead,
  withBackendWrite,
  withEntryOperation,
} from "../src/store/statements";
import { createTestBackend } from "./test-utils";

describe("root entries", () => {
  it("keeps root and session identity through the entry mint", async () => {
    const root = createTestBackend();
    expect(entryOperation(root)).toBe(root);
    expect(fenceTargetOf(entryOperation(root))).toBe(root);
    expect(isBundledRootAutocommitEligible(root)).toBe(true);
    await withEntryOperation(root, (operation) => {
      expect(operation).toBe(root);
      return Promise.resolve();
    });

    await root.transaction(async (transaction) => {
      const session = enterOperation(openTransactionSession(transaction));
      expect(entryOperation(session)).toBe(session);
      await withEntryOperation(session, (operation) => {
        expect(operation).toBe(session);
        return Promise.resolve();
      });
    });
  });

  it("hands both backend entries the same backend that executes statements", async () => {
    const calls: string[] = [];
    const base = createTestBackend();
    const backend = deriveBackend(base, {
      getActiveSchema: (graphId) => {
        calls.push(graphId);
        return Promise.resolve(undefined);
      },
    });

    await withBackendRead(backend, async (operation) => {
      expect(fenceTargetOf(operation)).toBe(backend);
      await dispatch(operation, "getActiveSchema", "read");
    });
    await withBackendWrite(backend, async (operation) => {
      expect(fenceTargetOf(operation)).toBe(backend);
      await dispatch(operation, "getActiveSchema", "write");
    });
    expect(calls).toEqual(["read", "write"]);
  });
});
