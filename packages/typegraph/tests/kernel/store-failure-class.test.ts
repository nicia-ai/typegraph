import { describe, expect, it } from "vitest";

import { deriveBackend } from "../../src/backend/derive-backend";
import { mintNoChangeReceipt } from "../../src/backend/no-change-receipt";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import {
  bindGatewayCharge,
  gatewayFailureCounted,
} from "../../src/backend/transaction-gateway";
import type { GraphBackend } from "../../src/backend/types";
import {
  classifyStoreFailure,
  kernelDriftCounts,
  recordProbedAbort,
  STORE_KERNEL,
} from "../../src/store/kernel-binding";
import {
  enterOperation,
  openTransactionSession,
  sessionBackendForNarrowing,
  withKernelStep,
} from "../../src/store/operation-scope";
import { createTestBackend } from "../test-utils";

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("The test statement unexpectedly succeeded.");
}

async function expectGatewayClassification(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction(async (transaction) => {
    const readError = new Error("read failed");
    const writeError = new Error("effect failed");
    const noChangeError = new Error("atomic update changed nothing");
    function noChangeUpdate(
      params: Parameters<GraphBackend["updateNode"]>[0],
    ): Promise<never> {
      mintNoChangeReceipt({
        subject: noChangeError,
        branch: "node-update.no-row",
        attempt: { member: noChangeUpdate, params: [params] },
      });
      return Promise.reject(noChangeError);
    }
    const failing = deriveBackend(transaction, {
      getNode: () => Promise.reject(readError),
      insertNode: () => Promise.reject(writeError),
      updateNode: noChangeUpdate,
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- D2 requires a primitive thrown value.
      deleteNode: () => Promise.reject("primitive failure"),
    });
    const session = openTransactionSession(failing, "adopted");
    const gateway = sessionBackendForNarrowing(session);
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });
    const before = kernelDriftCounts();

    const read = await failureOf(() =>
      binding.getNode("graph", "Person", "missing"),
    );
    expect(read).toBe(readError);
    const readClass = classifyStoreFailure(session, read);
    expect(kernelDriftCounts().failureUnreceipted).toBe(
      before.failureUnreceipted,
    );
    expect(readClass).toEqual({
      abort: "none",
      effect: "none",
      engineEnded: false,
    });
    expect(gatewayFailureCounted(read)).toBe("uncounted");

    const kernelRead = await failureOf(() =>
      withKernelStep(enterOperation(session), (_source, operation) => {
        if (operation === undefined) {
          throw new Error("The transaction read has no kernel operation.");
        }
        return STORE_KERNEL.dispatch(
          operation,
          "getNode",
          "graph",
          "Person",
          "missing",
        );
      }),
    );
    expect(kernelRead).toBe(readError);
    expect(kernelDriftCounts()).toEqual(before);

    const write = await failureOf(() =>
      binding.insertNode({
        graphId: "graph",
        kind: "Person",
        id: "person",
        props: { name: "Ada" },
      }),
    );
    expect(write).toBe(writeError);
    const writeClass = classifyStoreFailure(session, write);
    expect(kernelDriftCounts().failureUnreceipted).toBe(
      before.failureUnreceipted,
    );
    expect(writeClass).toEqual({
      abort: "none",
      effect: "possible",
      engineEnded: false,
    });
    expect(gatewayFailureCounted(write)).toBe("counted");
    expect(charges).toBe(1);

    const noChange = await failureOf(() =>
      binding.updateNode({
        graphId: "graph",
        kind: "Person",
        id: "person",
        props: { name: "Ada" },
      }),
    );
    expect(noChange).toBe(noChangeError);
    expect(gatewayFailureCounted(noChange)).toBe("uncounted");
    expect(classifyStoreFailure(session, noChange).effect).toBe("none");
    expect(charges).toBe(1);

    const primitive = await failureOf(() =>
      binding.deleteNode({ graphId: "graph", kind: "Person", id: "person" }),
    );
    expect(primitive).toBe("primitive failure");
    expect(gatewayFailureCounted(primitive)).toBe("not-an-object");
    expect(classifyStoreFailure(session, primitive).effect).toBe("possible");
    expect(kernelDriftCounts()).toEqual(before);

    const unreceipted = new Error("not dispatched by the gateway");
    expect(gatewayFailureCounted(unreceipted)).toBe("unrecorded");
    expect(classifyStoreFailure(session, unreceipted).effect).toBe("possible");
    expect(kernelDriftCounts().failureUnreceipted).toBe(
      before.failureUnreceipted + 1,
    );

    recordProbedAbort(session, write);
    expect(classifyStoreFailure(session, write)).toEqual({
      abort: "transaction",
      effect: "possible",
      engineEnded: true,
    });
  });
}

describe("Store failure classification from gateway receipts", () => {
  it("keeps read and effect decisions distinct on SQLite", async () => {
    await expectGatewayClassification(createTestBackend());
  });

  it("keeps read and effect decisions distinct on PGlite", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectGatewayClassification(backend);
    } finally {
      await backend.close();
    }
  });
});
