/** KT-6 K4: owned recovery must stop after a sibling ends its call. */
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
  gateIndex: number,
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
  async function path(): Promise<void> {
    await gate(0);
    const child = await kernel.openUnit(operation);
    await gate(1);
    if (gateIndex > 1) {
      const firstStatement = (fake.wire.at(-1)?.seq ?? 0) + 1;
      fake.scripts.set(firstStatement, "after-effect");
    }
    try {
      await kernel.dispatch(child, "getNode", "g", "Person", "s1");
    } catch {
      // The recovery belongs to this path.
    }
    await gate(2);
    const recovery = await kernel.rollbackUnit(child);
    if (recovery.result !== "ok") throw new Error("Unit recovery failed");
    await gate(3);
    await kernel.dispatch(
      recovery.operation,
      "getNode",
      "g",
      "Person",
      "s1-retry",
    );
    await gate(4);
    await kernel.releaseUnit(recovery.operation);
  }
  const pathPromise = path();
  const failer = async () => {
    await startFailer.promise;
    const next = (fake.wire.at(-1)?.seq ?? 0) + 1;
    if (gateIndex !== 2) fake.scripts.set(next, "after-effect");
    try {
      await kernel.dispatch(operation, "insertNode", {
        graphId: "g",
        kind: "Person",
        id: "failed",
        props: {},
      });
    } catch (error) {
      if (gateIndex === 2) {
        expect(kernelRefusalOf(error)?.code).toBe("UNIT_FAILED");
        expect(fake.wire.some((entry) => entry.seq === next)).toBe(false);
        expect(fake.effects.some((entry) => entry.key === "insertNode")).toBe(
          false,
        );
      }
      throw error;
    }
  };
  const group = Promise.all([pathPromise, failer()]);
  await parked.promise;
  if (gateIndex !== 2)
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
    await pathPromise;
  } catch (error_) {
    error = error_;
  }
  expect(kernelRefusalOf(error)?.code).toBe(
    releasePoint === "pre" ? "CALL_ENDED" : "GENERATION_ENDED",
  );
  expect(
    fake.wire
      .slice(boundary)
      .some((entry) =>
        ["SAVEPOINT", "getNode", "ROLLBACK TO", "RELEASE"].includes(entry.key),
      ),
  ).toBe(false);
  if (releasePoint === "pre") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
  expect(fake.committed).toEqual([]);
}

describe("KT-6 K4 owned recovery", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K4.gates) {
      for (const releasePoint of coverage.K4.releases as readonly (
        "pre" | "post"
      )[]) {
        // Mutant: rollbackUnit is allowed after call or generation end.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
