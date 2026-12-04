/** KT-6 K1: a captured override `next` rechecks refusal on every base call. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";
import coverage from "./late-resumption-coverage.json";

const CHARGE = { effect: () => 0 };
const IDS = ["a", "b", "c"] as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function runCase(
  engine: "sqlite" | "pg",
  gateIndex: 0 | 1 | 2,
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
  const overlaid = kernel.withOverrides(
    operation,
    {
      lockNodes: async (next, graphId, kind, _ids, lock) => {
        for (const [index, id] of IDS.entries()) {
          if (index === gateIndex) {
            parked.resolve();
            await released.promise;
          }
          await next(graphId, kind, [id], lock);
        }
        return [];
      },
    },
    "restate",
  );
  const path = kernel.dispatch(
    overlaid,
    "lockNodes",
    "g",
    "Person",
    IDS,
    "update",
  );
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
    expect(
      fake.wire.some(
        (entry) => entry.key === "ROLLBACK" && entry.phase === "start",
      ),
    ).toBe(true);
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
    fake.wire.slice(boundary).some((entry) => entry.key === "lockNodes"),
  ).toBe(false);
  expect(fake.committed).toEqual([]);
  if (releasePoint === "pre") {
    await kernel.settle(session, "threw");
    await kernel.reject(session);
  }
}

describe("KT-6 K1 override fan-out", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const gateIndex of coverage.K1.gates as readonly (0 | 1 | 2)[]) {
      for (const releasePoint of coverage.K1.releases as readonly (
        "pre" | "post"
      )[]) {
        // Mutant: captured next checks only at initial dispatch entry.
        it(`${engine} gate ${gateIndex} ${releasePoint}`, async () => {
          await runCase(engine, gateIndex, releasePoint);
        });
      }
    }
  }
});
