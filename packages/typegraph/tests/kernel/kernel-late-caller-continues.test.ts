/** KT-6 K3c: a callback that catches a held-unit failure cannot commit. */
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

async function runCase(engine: "sqlite" | "pg", gateIndex: 1 | 2) {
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
  async function gate(index: number): Promise<void> {
    if (gateIndex !== index) return;
    parked.resolve();
    await released.promise;
  }
  async function path(): Promise<void> {
    const child = await kernel.openUnit(operation);
    await gate(1);
    await kernel.dispatch(child, "getNode", "g", "Person", "s1");
    await gate(2);
    await kernel.dispatch(child, "getNode", "g", "Person", "s2");
    await kernel.releaseUnit(child);
  }
  const pathPromise = path();
  const failer = async () => {
    await parked.promise;
    const next = (fake.wire.at(-1)?.seq ?? 0) + 1;
    fake.scripts.set(next, "after-effect");
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "failed",
      props: {},
    });
  };
  await expect(Promise.all([pathPromise, failer()])).rejects.toThrow();
  kernel.endCall(operation, "failure", "yes");
  expect(kernel.view(session).doomed).toBe(true);
  await kernel.settle(session, "returned");
  let commitError: unknown;
  try {
    await kernel.commit(session);
  } catch (error) {
    commitError = error;
  }
  expect(kernelRefusalOf(commitError)?.code).toBe("GENERATION_DOOMED");
  expect(kernel.view(session).outcome).toBe("open");
  expect(fake.wire.some((entry) => entry.key === "COMMIT")).toBe(false);
  await kernel.reject(session);
  expect(kernel.view(session).outcome).toBe("rejected");
  const boundary = fake.wire.length;
  released.resolve();
  let error: unknown;
  try {
    await pathPromise;
  } catch (error_) {
    error = error_;
  }
  expect(kernelRefusalOf(error)?.code).toBe("GENERATION_ENDED");
  expect(
    fake.wire
      .slice(boundary)
      .some((entry) => ["getNode", "RELEASE"].includes(entry.key)),
  ).toBe(false);
  expect(fake.committed).toEqual([]);
  const rollbackIndex = fake.wire.findIndex(
    (entry) => entry.key === "ROLLBACK" && entry.phase === "start",
  );
  expect(rollbackIndex).toBeGreaterThanOrEqual(0);
}

describe("KT-6 K3c caller continues after a held-unit failure", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K3c.gates as readonly (1 | 2)[]) {
      // Mutant: endCall with a held unit does not doom the generation.
      it(`${engine} gate ${gateIndex} post`, async () => {
        await runCase(engine, gateIndex);
      });
    }
  }
});
