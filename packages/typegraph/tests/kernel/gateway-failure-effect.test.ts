import { describe, expect, it } from "vitest";

import { deriveBackend } from "../../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import {
  bindGatewayCharge,
  deriveTransactionGateway,
  gatewayFailureCounted,
} from "../../src/backend/transaction-gateway";
import type { GraphBackend } from "../../src/backend/types";
import { resolveNativeTransactionState } from "../../src/store/native-transaction-state";
import { createTestBackend } from "../test-utils";

async function expectGatewayFailureReceipts(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction(async (transaction) => {
    const readError = new Error("read failed");
    const writeError = new Error("write failed");
    const synchronousError = new Error("synchronous write failed");
    const failing = deriveBackend(transaction, {
      getNode: () => Promise.reject(readError),
      insertNode: () => Promise.reject(writeError),
      deleteNode: () => {
        throw synchronousError;
      },
    });
    const gateway = deriveTransactionGateway(failing, {
      native: resolveNativeTransactionState(transaction),
      at: undefined,
    });
    let charges = 0;
    const binding = bindGatewayCharge(gateway, () => {
      charges += 1;
    });

    await expect(binding.getNode("graph", "Person", "missing")).rejects.toBe(
      readError,
    );
    expect(gatewayFailureCounted(readError)).toBe("uncounted");
    expect(charges).toBe(0);

    await expect(
      binding.insertNode({
        graphId: "graph",
        kind: "Person",
        id: "person",
        props: { name: "Ada" },
      }),
    ).rejects.toBe(writeError);
    expect(gatewayFailureCounted(writeError)).toBe("counted");
    expect(charges).toBe(1);

    expect(() =>
      binding.deleteNode({ graphId: "graph", kind: "Person", id: "person" }),
    ).toThrow(synchronousError);
    expect(gatewayFailureCounted(synchronousError)).toBe("counted");
    expect(charges).toBe(2);
  });
}

describe("gateway failure effect receipt", () => {
  it("records the read and effect decisions on SQLite", async () => {
    await expectGatewayFailureReceipts(createTestBackend());
  });

  it("records the read and effect decisions on PGlite", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectGatewayFailureReceipts(backend);
    } finally {
      await backend.close();
    }
  });
});
