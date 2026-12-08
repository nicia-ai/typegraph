import { expect, it, vi } from "vitest";

import type * as KernelBindingModule from "../src/store/kernel-binding";

const injection = vi.hoisted(() => ({
  failure: undefined as Error | undefined,
  calls: 0,
}));

vi.mock("../src/store/kernel-binding", async (importOriginal) => {
  const actual = await importOriginal<typeof KernelBindingModule>();
  return {
    ...actual,
    failStoreStep: (...args: Parameters<typeof actual.failStoreStep>) => {
      injection.calls += 1;
      if (injection.failure !== undefined) throw injection.failure;
      return actual.failStoreStep(...args);
    },
  };
});

import {
  enterOperation,
  kernelOperationOf,
  openTransactionSession,
  operationSession,
  withOpenerExtent,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

it("exits a settled call when boundary judgment throws its original error", async () => {
  const backend = createTestBackend();
  await backend.transaction(async (transaction) => {
    const root = enterOperation(openTransactionSession(transaction, "adopted"));
    const failure = new Error("boundary judgment failed");
    injection.failure = failure;
    injection.calls = 0;
    try {
      await expect(
        withOpenerExtent(root, async () => {
          kernelOperationOf(root);
          await root.backend.deleteNode({
            graphId: "settle-finally",
            kind: "Person",
            id: "missing",
          });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(injection.calls).toBe(1);
      expect(operationSession(root).native.calls.inFlight).toBe(0);
    } finally {
      injection.failure = undefined;
    }
  });
});
