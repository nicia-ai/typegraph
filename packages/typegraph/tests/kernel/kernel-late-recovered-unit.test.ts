/** KT-6 K4u: an orphan from a failed unit attempt cannot enter the retry. */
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
  releasePoint: "mid" | "rel" | "post",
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
  const child = await kernel.openUnit(operation);
  const parked = deferred();
  const released = deferred();
  async function gate(index: number): Promise<void> {
    if (gateIndex !== index) return;
    parked.resolve();
    await released.promise;
  }
  async function path(): Promise<void> {
    await gate(0);
    await kernel.dispatch(child, "getNode", "g", "Person", "s1");
    await gate(1);
    await kernel.dispatch(child, "getNode", "g", "Person", "s2");
  }
  const pathPromise = path();
  const failer = async () => {
    await parked.promise;
    const next = (fake.wire.at(-1)?.seq ?? 0) + 1;
    fake.scripts.set(next, "after-effect");
    await kernel.dispatch(child, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "failed",
      props: {},
    });
  };
  await parked.promise;
  expect(
    [...kernel.view(session).units.values()].every(
      (unit) => unit.pending === 0,
    ),
  ).toBe(true);
  await expect(Promise.all([pathPromise, failer()])).rejects.toThrow();
  const recovery = await kernel.rollbackUnit(child);
  expect(recovery.result).toBe("ok");
  if (recovery.result !== "ok") throw new Error("Unit recovery failed");
  const recovered = recovery.operation;
  if (releasePoint !== "mid") await kernel.releaseUnit(recovered);
  if (releasePoint === "rel") {
    expect(kernel.view(session).units.has(child.scope.unit)).toBe(false);
    expect(kernel.view(session).retiredUnits.get(child.scope.unit)).toEqual({
      state: "released",
      epoch: 1,
    });
  }
  if (releasePoint === "post") {
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "follow-up",
      props: {},
    });
    kernel.endCall(operation, "ok", "yes");
    await kernel.settle(session, "returned");
    await kernel.commit(session);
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
    releasePoint === "post" ? "GENERATION_ENDED" : "UNIT_EPOCH_ADVANCED",
  );
  expect(
    fake.wire.slice(boundary).some((entry) => entry.key === "getNode"),
  ).toBe(false);
  if (releasePoint === "mid") await kernel.releaseUnit(recovered);
  if (releasePoint !== "post") {
    await kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "follow-up",
      props: {},
    });
    kernel.endCall(operation, "ok", "yes");
    await kernel.settle(session, "returned");
    await kernel.commit(session);
  }
  expect(fake.committed).toEqual([
    { key: "insertNode", args: [expect.objectContaining({ id: "follow-up" })] },
  ]);
}

describe("KT-6 K4u recovered unit orphan", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K4u.gates as readonly (0 | 1)[]) {
      for (const releasePoint of coverage.K4u.releases as readonly (
        "mid" | "rel" | "post"
      )[]) {
        // Mutant: dispatch ignores the operation's epoch path.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
