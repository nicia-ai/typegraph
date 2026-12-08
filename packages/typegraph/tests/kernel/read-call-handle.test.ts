import { describe, expect, it } from "vitest";

import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { GraphBackend } from "../../src/backend/types";
import {
  runQueryExecution,
  withQueryOperationSource,
} from "../../src/query/builder/query-operation";
import {
  enterOperation,
  enterReadCall,
  exitReadCall,
  kernelViewOf,
  openTransactionSession,
  type ReadCall,
} from "../../src/store/operation-scope";
import { requireDefined } from "../../src/utils/presence";
import { createTestBackend } from "../test-utils";

function gate(): Readonly<{ promise: Promise<void>; release: () => void }> {
  let resolveGate: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });
  return {
    promise,
    release: () => {
      if (resolveGate === undefined) throw new Error("Gate not ready.");
      resolveGate();
    },
  };
}

async function expectIndependentReadHandles(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction((transaction) => {
    const session = openTransactionSession(transaction, "adopted");
    const observer = enterOperation(session);
    const first = enterReadCall(session);
    const second = enterReadCall(session);
    const before = requireDefined(kernelViewOf(observer));
    const [firstId, secondId] = [...before.calls.keys()];
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();
    expect(before.calls.size).toBe(2);
    expect(session.native.calls.inFlight).toBe(2);

    exitReadCall(first);
    const afterFirst = requireDefined(kernelViewOf(observer));
    expect(afterFirst.calls.has(requireDefined(firstId))).toBe(false);
    expect(afterFirst.calls.get(requireDefined(secondId))).toBe("active");
    expect(session.native.calls.inFlight).toBe(1);

    exitReadCall(first);
    expect(session.native.calls.inFlight).toBe(1);
    exitReadCall(second);
    expect(requireDefined(kernelViewOf(observer)).calls.size).toBe(0);
    expect(session.native.calls.inFlight).toBe(0);
    return Promise.resolve();
  });
}

async function expectIndependentQueryExecutions(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction(async (transaction) => {
    const session = openTransactionSession(transaction, "adopted");
    const observer = enterOperation(session);
    const firstGate = gate();
    const secondGate = gate();
    const admitted: ReadCall[] = [];
    const config = withQueryOperationSource(
      { backend: transaction },
      {
        enter: () => {
          const read = enterReadCall(session);
          admitted.push(read);
          return { backend: read.backend, read };
        },
        exit: (read) => {
          exitReadCall(read);
        },
      },
    );
    const first = runQueryExecution(config, async () => {
      await firstGate.promise;
    });
    const second = runQueryExecution(config, async () => {
      await secondGate.promise;
    });
    const [firstId, secondId] = [
      ...requireDefined(kernelViewOf(observer)).calls.keys(),
    ];
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();

    firstGate.release();
    await first;
    try {
      const afterFirst = requireDefined(kernelViewOf(observer));
      expect(afterFirst.calls.has(requireDefined(firstId))).toBe(false);
      expect(afterFirst.calls.get(requireDefined(secondId))).toBe("active");
    } finally {
      secondGate.release();
      await second;
      for (const read of admitted) exitReadCall(read);
    }
    expect(requireDefined(kernelViewOf(observer)).calls.size).toBe(0);
  });
}

describe("keyed read call exit", () => {
  it("ends the matching SQLite read when concurrent reads settle out of order", async () => {
    await expectIndependentReadHandles(createTestBackend());
  });

  it("ends the matching PGlite read when concurrent reads settle out of order", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectIndependentReadHandles(backend);
    } finally {
      await backend.close();
    }
  });

  it("threads each SQLite query execution's own handle to its exit", async () => {
    await expectIndependentQueryExecutions(createTestBackend());
  });

  it("threads each PGlite query execution's own handle to its exit", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectIndependentQueryExecutions(backend);
    } finally {
      await backend.close();
    }
  });
});
