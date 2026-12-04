/** KT-6 K0/K0u: in-flight statements drain through terminal boundaries. */
import { describe, expect, it } from "vitest";

import { createKernel } from "../../src/backend/kernel";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function setup() {
  const fake = createFakeBackend();
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, CHARGE, "write");
  return { fake, kernel, session, operation };
}

describe("KT-6 in-flight drain controls", () => {
  // Mutants: drainBeforeSettle is false; settle waits for drain.
  it("K0 settles immediately, then rejects only after held s2 settles", async () => {
    const run = setup();
    await run.kernel.dispatch(run.operation, "getNode", "g", "Person", "s1");
    const heldSequence = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
    run.fake.scripts.set(heldSequence, "hold");
    const s2 = run.kernel.dispatch(
      run.operation,
      "getNode",
      "g",
      "Person",
      "s2",
    );
    await run.fake.idle();
    expect(run.fake.held.has(heldSequence)).toBe(true);
    run.kernel.endCall(run.operation, "failure", "unknown");
    await run.kernel.settle(run.session, "threw");
    expect(run.kernel.view(run.session).settle).toBe("threw");
    let rejected = false;
    const rejecting = run.kernel.reject(run.session).then(() => {
      rejected = true;
    });
    await run.fake.idle();
    expect(rejected).toBe(false);
    expect(run.fake.wire.some((entry) => entry.key === "ROLLBACK")).toBe(false);
    expect(
      [...run.kernel.view(run.session).units.values()].some(
        (unit) => unit.pending === 1,
      ),
    ).toBe(true);
    run.fake.held.get(heldSequence)?.();
    await s2;
    await rejecting;
    const settleIndex = run.fake.wire.findIndex(
      (entry) => entry.seq === heldSequence && entry.phase === "settle",
    );
    const rollbackIndex = run.fake.wire.findIndex(
      (entry) => entry.key === "ROLLBACK" && entry.phase === "start",
    );
    expect(settleIndex).toBeGreaterThanOrEqual(0);
    expect(rollbackIndex).toBeGreaterThan(settleIndex);
  });

  // Mutant: release removes U from units before its pending s2 settles.
  it.fails(
    "KT-F5: K0u retains a closing recovered unit until held s2 settles",
    async () => {
      const run = setup();
      const child = await run.kernel.openUnit(run.operation);
      const recovery = await run.kernel.rollbackUnit(child);
      expect(recovery.result).toBe("ok");
      if (recovery.result !== "ok")
        throw new Error("Recovery did not return operation");
      const recovered = recovery.operation;
      await run.kernel.dispatch(recovered, "getNode", "g", "Person", "s1");
      const heldSequence = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
      run.fake.scripts.set(heldSequence, "hold");
      const s2 = run.kernel.dispatch(recovered, "getNode", "g", "Person", "s2");
      await run.fake.idle();
      expect(run.fake.held.has(heldSequence)).toBe(true);
      const releasing = run.kernel.releaseUnit(recovered).then(
        () => ({ success: true as const }),
        (error: unknown) => ({ success: false as const, error }),
      );
      await run.fake.idle();
      const before = run.kernel.view(run.session);
      expect(before.units.get(recovered.scope.unit)?.pending).toBe(1);
      expect(before.retiredUnits.has(recovered.scope.unit)).toBe(false);
      run.fake.held.get(heldSequence)?.();
      await s2;
      const release = await releasing;
      expect(release).toEqual({ success: true });
      const after = run.kernel.view(run.session);
      expect(after.units.has(recovered.scope.unit)).toBe(false);
      expect(after.retiredUnits.get(recovered.scope.unit)).toEqual({
        state: "released",
        epoch: 1,
      });
      expect(
        run.fake.wire.some(
          (entry) => entry.seq === heldSequence && entry.phase === "settle",
        ),
      ).toBe(true);
    },
  );
});
