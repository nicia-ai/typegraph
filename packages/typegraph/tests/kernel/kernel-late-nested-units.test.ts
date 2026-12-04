/** KT-6 K5: nested savepoints cannot resume after call or generation end. */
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
  gateIndex: 0 | 1 | 2 | 3 | 4,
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
    const u1 = await kernel.openUnit(operation);
    await gate(1);
    const u2 = await kernel.openUnit(u1);
    await gate(2);
    await kernel.dispatch(u2, "getNode", "g", "Person", "s");
    await gate(3);
    await kernel.releaseUnit(u2);
    await gate(4);
    await kernel.releaseUnit(u1);
  }
  const pathPromise = path();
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
  const group = Promise.all([pathPromise, failer()]);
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
      .some((entry) => ["SAVEPOINT", "getNode", "RELEASE"].includes(entry.key)),
  ).toBe(false);
  expect(fake.committed).toEqual([]);
  if (releasePoint === "pre") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
}

describe("KT-6 K5 nested units", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K5.gates as readonly (
      0 | 1 | 2 | 3 | 4
    )[]) {
      for (const releasePoint of coverage.K5.releases as readonly (
        "pre" | "post"
      )[]) {
        // Mutant: late unit entries ignore the ended call or generation.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
