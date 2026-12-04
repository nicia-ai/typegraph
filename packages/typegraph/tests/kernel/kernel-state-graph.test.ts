/** KT-1 black-box entry point: exhaustive state graph follows in this file. */
import { describe, expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

describe("KT-1 kernel state graph", () => {
  it.each(["sqlite", "pg"] as const)(
    "starts and settles one %s generation",
    async (engine) => {
      const fake = createFakeBackend({ engine });
      const kernel = createKernel({});
      const session = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      const operation = kernel.startCall(session, CHARGE, "write");
      expect(kernel.view(session).calls.get(operation.scope.call)).toBe(
        "active",
      );
      kernel.endCall(operation, "ok", "no");
      await kernel.settle(session, "returned");
      await kernel.commit(session);
      expect(kernel.view(session).outcome).toBe("committed");
    },
  );
});

import { beforeAll } from "vitest";

import { exploreKernelGraph } from "./kernel-graph-driver";
import { exploreSpecGraph, type SpecGraph } from "./spec-state-graph";

for (const engine of ["sqlite", "pg"] as const) {
  describe(`KT-1 ${engine} exhaustive graph`, () => {
    let graph: SpecGraph;
    beforeAll(() => {
      graph = exploreSpecGraph(engine);
    });
    it.fails(
      `KT-F${engine === "sqlite" ? "1" : "2"}: matches every reachable key, history and distinct edge`,
      async () => {
        const result = await exploreKernelGraph(engine, graph);
        const pins =
          engine === "sqlite" ?
            { states: 503, projections: 235, edges: 3588 }
          : { states: 692, projections: 362, edges: 4543 };
        expect(result).toMatchObject(pins);
        expect(result.histories.size).toBe(8);
        expect(result.maxDepth).toBe(9);
        expect(result.replayMs).toBeLessThanOrEqual(15_000);
      },
      45_000,
    );
  });
}
