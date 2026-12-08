import { describe, expect, it } from "vitest";

import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { GraphBackend } from "../../src/backend/types";
import { recordProbedAbort } from "../../src/store/kernel-binding";
import {
  enterOperation,
  kernelViewOf,
  openTransactionSession,
} from "../../src/store/operation-scope";
import { requireDefined } from "../../src/utils/presence";
import { createTestBackend } from "../test-utils";

async function expectProbeEndsBothGenerations(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction((transaction) => {
    const session = openTransactionSession(transaction, "adopted");
    const operation = enterOperation(session);
    const cause = new Error("probe confirmed an aborted transaction");

    recordProbedAbort(session, cause);
    expect(session.native.generation.end).toEqual({ state: "aborted", cause });
    expect(requireDefined(kernelViewOf(operation)).gen).toBe("aborted");

    recordProbedAbort(session, new Error("later probe"));
    expect(session.native.generation.end?.cause).toBe(cause);
    expect(requireDefined(kernelViewOf(operation)).gen).toBe("aborted");
    return Promise.resolve();
  });
}

describe("confirmed abort probe", () => {
  it("ends SQLite's native and kernel generations together", async () => {
    await expectProbeEndsBothGenerations(createTestBackend());
  });

  it("ends PGlite's native and kernel generations together", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectProbeEndsBothGenerations(backend);
    } finally {
      await backend.close();
    }
  });
});
