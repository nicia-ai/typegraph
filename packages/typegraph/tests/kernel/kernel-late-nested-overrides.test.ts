/** KT-6 K2: nested overrides must recheck a late inner `next`. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";
import coverage from "./late-resumption-coverage.json";

const CHARGE = { effect: () => 0 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runCase(
  engine: "sqlite" | "pg",
  gateIndex: 0 | 1,
  releasePoint: "pre" | "post",
): Promise<void> {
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
  const parked = deferred();
  const released = deferred();
  const startFailer = deferred();
  async function gate(index: number): Promise<void> {
    if (gateIndex !== index) return;
    parked.resolve();
    await released.promise;
  }
  const inner = kernel.withOverrides(
    operation,
    {
      getNode: async (next, ...args) => {
        await gate(0);
        await next(...args);
        await gate(1);
        return next(...args);
      },
    },
    "restate",
  );
  const outer = kernel.withOverrides(
    inner,
    { getNode: (next, ...args) => next(...args) },
    "restate",
  );
  const path = kernel.dispatch(outer, "getNode", "g", "Person", "p");
  const failer = async () => {
    await startFailer.promise;
    const next = (fake.wire.at(-1)?.seq ?? 0) + 1;
    fake.scripts.set(next, "after-effect");
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "failed",
      props: {},
    });
  };
  const group = Promise.all([path, failer()]);
  await parked.promise;
  expect(
    [...kernel.view(session).units.values()].every(
      (unit) => unit.pending === 0,
    ),
  ).toBe(true);
  startFailer.resolve();
  await expect(group).rejects.toThrow();
  kernel.endCall(operation, "failure", "yes");
  if (releasePoint === "post") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
  const boundary = fake.wire.length;
  released.resolve();
  let error: unknown;
  try {
    await path;
  } catch (error_) {
    error = error_;
  }
  expect(kernelRefusalOf(error)?.code).toBe(
    releasePoint === "pre" ? "CALL_ENDED" : "GENERATION_ENDED",
  );
  expect(
    fake.wire.slice(boundary).some((entry) => entry.key === "getNode"),
  ).toBe(false);
  expect(fake.committed).toEqual([]);
  if (releasePoint === "pre") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
}

describe("KT-6 K2 nested overrides", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K2.gates as readonly (0 | 1)[]) {
      for (const releasePoint of coverage.K2.releases as readonly (
        "pre" | "post"
      )[]) {
        // Mutant: the inner override's captured next bypasses the final gate.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
