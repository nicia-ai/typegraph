/** KT-5(g1–g3): epoch evidence and stale-operation path precedence. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { EvidenceRefusal, UnitId } from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const ACQUISITION = {
  isolation: "read_committed",
  fenceRow: "advanced",
} as const;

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

async function refusalOf(
  action: () => Promise<unknown>,
): Promise<string | undefined> {
  try {
    await action();
    return undefined;
  } catch (error_) {
    return kernelRefusalOf(error_)?.code;
  }
}

function expectEpochRefusal(
  refusal: EvidenceRefusal | undefined,
  unit: UnitId,
): void {
  expect(refusal).toEqual({ code: "EVIDENCE_EPOCH_ADVANCED", unit });
}

describe("KT-5(g) epoch evidence", () => {
  // Mutant: evidenceRefusal ignores a minting unit's advanced epoch.
  it("(g1) refuses e0 after U rollback, including after U retires", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const oldEvidence = run.kernel.mintEvidence(u, "g", "lock", ACQUISITION);
    expect(oldEvidence.path).toEqual([
      { unit: run.operation.scope.unit, epoch: 0 },
      { unit: u.scope.unit, epoch: 0 },
    ]);
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    const next = recovery.operation;
    expect(run.kernel.view(run.session).units.get(u.scope.unit)).toMatchObject({
      state: "open",
      epoch: 1,
      holder: run.operation.scope.call,
    });
    expectEpochRefusal(
      run.kernel.checkEvidence(next, oldEvidence, "g"),
      u.scope.unit,
    );
    expectEpochRefusal(
      run.kernel.checkEvidence(run.operation, oldEvidence, "g"),
      u.scope.unit,
    );
    const retryEvidence = run.kernel.mintEvidence(
      next,
      "g",
      "lock",
      ACQUISITION,
    );
    expect(retryEvidence.path.at(-1)).toEqual({ unit: u.scope.unit, epoch: 1 });
    expect(run.kernel.checkEvidence(next, retryEvidence, "g")).toBeUndefined();
    expect(
      run.kernel.checkEvidence(run.operation, retryEvidence, "g")?.code,
    ).toBe("EVIDENCE_NOT_ON_PATH");
    await run.kernel.releaseUnit(next);
    expect(
      run.kernel.checkEvidence(run.operation, retryEvidence, "g"),
    ).toBeUndefined();
    expectEpochRefusal(
      run.kernel.checkEvidence(run.operation, oldEvidence, "g"),
      u.scope.unit,
    );
    expect(run.kernel.view(run.session).retiredUnits.get(u.scope.unit)).toEqual(
      {
        state: "released",
        epoch: 1,
      },
    );
  });

  // Mutant: a released descendant's state decides before U's epoch.
  it("(g2) resolves an old V evidence path at U's advanced epoch", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v = await run.kernel.openUnit(u);
    const evidence = run.kernel.mintEvidence(v, "g", "lock", ACQUISITION);
    await run.kernel.releaseUnit(v);
    expect(run.kernel.checkEvidence(u, evidence, "g")).toBeUndefined();
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expect(run.kernel.view(run.session).units.get(v.scope.unit)?.state).toBe(
      "rolledBack",
    );
    const wireBefore = run.fake.wire.length;
    await run.kernel.dispatch(
      recovery.operation,
      "getNode",
      "g",
      "Person",
      "p",
    );
    expect(run.fake.wire.slice(wireBefore).map((entry) => entry.key)).toEqual([
      "getNode",
      "getNode",
    ]);
    expectEpochRefusal(
      run.kernel.checkEvidence(recovery.operation, evidence, "g"),
      u.scope.unit,
    );
    expectEpochRefusal(
      run.kernel.checkEvidence(run.operation, evidence, "g"),
      u.scope.unit,
    );
  });

  // Mutant: statementRefusal checks V's closed state before ancestor U's epoch.
  it("(g3) refuses an open V descendant invalidated by U rollback", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v = await run.kernel.openUnit(u);
    const evidence = run.kernel.mintEvidence(v, "g", "lock", ACQUISITION);
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expect(run.kernel.view(run.session).units.get(v.scope.unit)?.state).toBe(
      "rolledBack",
    );
    expectEpochRefusal(
      run.kernel.checkEvidence(recovery.operation, evidence, "g"),
      u.scope.unit,
    );
    const wireBefore = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(v, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_EPOCH_ADVANCED");
    expect(await refusalOf(() => run.kernel.releaseUnit(v))).toBe(
      "UNIT_EPOCH_ADVANCED",
    );
    expect(await refusalOf(() => run.kernel.rollbackUnit(v))).toBe(
      "UNIT_EPOCH_ADVANCED",
    );
    expect(run.fake.wire).toHaveLength(wireBefore);
  });
});
