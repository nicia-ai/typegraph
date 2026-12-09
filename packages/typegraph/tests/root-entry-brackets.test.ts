import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../src";
import {
  backendDerivationRoot,
  deriveBackend,
} from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  dispatch,
  fenceTargetOf,
  operationFacts,
  rootBackendCapabilityFacts,
  unoverlaid,
  withOverrides,
} from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import { STORE_KERNEL } from "../src/store/kernel-binding";
import {
  enterOperation,
  isRootBackend,
  kernelOperationOf,
  kernelViewOf,
  openTransactionSession,
  statementHandle,
} from "../src/store/operation-scope";
import { storeBackend } from "../src/store/runtime-port";
import {
  entryOperation,
  withBackendRead,
  withBackendWrite,
  withEntryOperation,
  withRootRead,
} from "../src/store/statements";
import { createTestBackend } from "./test-utils";

async function assertEntryIdentity(backend: GraphBackend): Promise<void> {
  expect(() => entryOperation(backend)).toThrow(CompilerInvariantError);
  expect(STORE_KERNEL.view(STORE_KERNEL.rootSession(backend)).calls.size).toBe(
    0,
  );
  expect(typeof rootBackendCapabilityFacts(backend).executeDdl).toBe("boolean");
  expect(STORE_KERNEL.view(STORE_KERNEL.rootSession(backend)).calls.size).toBe(
    0,
  );
  await withEntryOperation(backend, (entered) => {
    expect(entered).not.toBe(backend);
    expect(isRootBackend(entered)).toBe(true);
    expect(entryOperation(entered)).toBe(entered);
    expect(fenceTargetOf(entered)).toBe(backend);
    return Promise.resolve();
  });
  expect(STORE_KERNEL.view(STORE_KERNEL.rootSession(backend)).calls.size).toBe(
    0,
  );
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

async function assertRootCallLifecycle(backend: GraphBackend): Promise<void> {
  const session = STORE_KERNEL.rootSession(backend);
  await withBackendRead(backend, async (operation) => {
    const rootSlot = Object.getOwnPropertySymbols(operation).at(0);
    if (rootSlot === undefined) throw new Error("Root call has no slot");
    const slotValue = Reflect.get(operation, rootSlot) as object;
    expect(Object.isFrozen(operation)).toBe(true);
    expect(Object.isFrozen(slotValue)).toBe(true);
    expect(Reflect.set(operation, rootSlot, { backend })).toBe(false);
    expect(Reflect.set(slotValue, "backend", {})).toBe(false);
    expect(statementHandle(operation)).toBe(backend);
    await withBackendWrite(operation, (passedThrough) => {
      expect(passedThrough).toBe(operation);
      expect(kernelOperationOf(passedThrough)?.scope.kind).toBe("read");
      return Promise.resolve();
    });
    const second = await withBackendRead(backend, (sibling) => {
      expect(sibling).not.toBe(operation);
      expect(kernelOperationOf(sibling)).not.toBe(kernelOperationOf(operation));
      expect(fenceTargetOf(sibling)).toBe(backend);
      expect(STORE_KERNEL.view(session).calls.size).toBe(2);
      return Promise.resolve(sibling);
    });
    expect(STORE_KERNEL.view(session).calls.size).toBe(1);
    expect(kernelOperationOf(second)).toBeDefined();
    const overlay = withOverrides(operation, {}, "restate");
    expect(Object.isFrozen(overlay)).toBe(true);
    expect(fenceTargetOf(overlay)).not.toBe(backend);
    const overlayBackend = statementHandle(overlay);
    expect(fenceTargetOf(overlay)).toBe(overlayBackend);
    expect(operationFacts(overlay).capabilities).toBe(
      overlayBackend.capabilities,
    );
    expect(operationFacts(overlay).compileSql).toBe(overlayBackend.compileSql);
    expect(backendDerivationRoot(overlayBackend)).toBe(
      backendDerivationRoot(backend),
    );
    expect(fenceTargetOf(unoverlaid(overlay))).toBe(backend);
    expect(kernelOperationOf(overlay)).toBeDefined();
    expect(kernelViewOf(overlay)?.calls.size).toBe(1);
    await dispatch(
      operation,
      "execute",
      asCompiledRowsSql(sql`SELECT 1 AS one`),
    );
  });
  expect(STORE_KERNEL.view(session).calls.size).toBe(0);
  await expect(
    withBackendWrite(backend, () => Promise.reject(new Error("root rejected"))),
  ).rejects.toThrow("root rejected");
  expect(STORE_KERNEL.view(session).calls.size).toBe(0);
  await expect(
    withBackendWrite(backend, () => {
      throw new Error("root threw");
    }),
  ).rejects.toThrow("root threw");
  expect(STORE_KERNEL.view(session).calls.size).toBe(0);
  expect(() => entryOperation(backend)).toThrow(CompilerInvariantError);
  expect(STORE_KERNEL.view(session).calls.size).toBe(0);
}

async function assertOriginalFailureSurvivesSettlementFailure(
  backend: GraphBackend,
): Promise<void> {
  const original = new Error("body failure");
  await expect(
    withBackendRead(backend, (operation) => {
      const call = kernelOperationOf(operation);
      if (call === undefined) throw new Error("Root call is missing");
      STORE_KERNEL.endCallSettled(call, "returned", "no");
      return Promise.reject(original);
    }),
  ).rejects.toBe(original);
  expect(STORE_KERNEL.view(STORE_KERNEL.rootSession(backend)).calls.size).toBe(
    0,
  );
}

async function assertRootOverrideOnce(backend: GraphBackend): Promise<void> {
  await withBackendRead(backend, async (operation) => {
    let count = 0;
    const overlay = withOverrides(
      operation,
      {
        execute: (next, query) => {
          count += 1;
          return next(query);
        },
      },
      "restate",
    );
    expect(kernelOperationOf(overlay)?.scope.call).toBe(
      kernelOperationOf(operation)?.scope.call,
    );
    await dispatch(overlay, "execute", asCompiledRowsSql(sql`SELECT 1 AS one`));
    expect(count).toBe(1);
  });
}

const RootNode = defineNode("RootNode", { schema: z.object({}) });
const ROOT_GRAPH = defineGraph({
  id: "root_entry_brackets",
  nodes: { RootNode: { type: RootNode } },
  edges: {},
});

async function assertStoreRootCalls(backend: GraphBackend): Promise<void> {
  const store = createStore(ROOT_GRAPH, backend);
  const session = STORE_KERNEL.rootSession(storeBackend(store));
  await withRootRead(store, async (first) => {
    expect(STORE_KERNEL.view(session).calls.size).toBe(1);
    await withRootRead(store, (second) => {
      expect(first).not.toBe(second);
      expect(kernelOperationOf(first)).not.toBe(kernelOperationOf(second));
      expect(STORE_KERNEL.view(session).calls.size).toBe(2);
      return Promise.resolve();
    });
    expect(STORE_KERNEL.view(session).calls.size).toBe(1);
  });
  expect(STORE_KERNEL.view(session).calls.size).toBe(0);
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
  it("keeps the body error when settling the root call also throws", async () => {
    await assertOriginalFailureSurvivesSettlementFailure(createTestBackend());
  });

  it("keeps the body error when its cause getter throws during failed settlement", async () => {
    const backend = createTestBackend();
    const original = new Error("body failure");
    Object.defineProperty(original, "cause", {
      get: () => {
        throw new Error("cause getter failure");
      },
    });
    await expect(
      withBackendRead(backend, (operation) => {
        const call = kernelOperationOf(operation);
        if (call === undefined) throw new Error("Root call is missing");
        STORE_KERNEL.endCallSettled(call, "returned", "no");
        return Promise.reject(original);
      }),
    ).rejects.toBe(original);
    expect(
      STORE_KERNEL.view(STORE_KERNEL.rootSession(backend)).calls.size,
    ).toBe(0);
  });

  it("K2-O10 and K2-O11 keep SQLite sibling calls separate and settle them", async () => {
    const backend = createTestBackend();
    await assertRootCallLifecycle(backend);
    await assertRootOverrideOnce(backend);
    await assertStoreRootCalls(backend);
  });

  it("K2-O10 and K2-O11 keep PGlite sibling calls separate and settle them", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    try {
      await assertRootCallLifecycle(local.backend);
      await assertRootOverrideOnce(local.backend);
      await assertStoreRootCalls(local.backend);
    } finally {
      await local.client.close();
    }
  });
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
