import { expect, it, vi } from "vitest";

import type * as KernelBindingModule from "../src/store/kernel-binding";

const boundaryFailure = vi.hoisted(() => new Error("boundary judgment failed"));

vi.mock("../src/store/kernel-binding", async (importOriginal) => {
  const actual = await importOriginal<typeof KernelBindingModule>();
  return {
    ...actual,
    failStoreStep: () => {
      throw boundaryFailure;
    },
  };
});

import {
  enterCall,
  enterOperation,
  openTransactionSession,
  operationSession,
  runSettledCall,
} from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

it("rethrows the work failure when boundary judgment also fails", async () => {
  const workFailure = new Error("work failed");
  const backend = createTestBackend();
  await backend.transaction(async (transaction) => {
    const call = enterCall(
      enterOperation(openTransactionSession(transaction, "adopted")),
    );
    await expect(
      runSettledCall(call, () => Promise.reject(workFailure)),
    ).rejects.toBe(workFailure);
    expect(workFailure.cause).toBe(boundaryFailure);
    expect(operationSession(call).native.calls.inFlight).toBe(0);
  });
});
