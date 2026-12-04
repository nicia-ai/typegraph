/** KT-5(g1–g3): epoch evidence and stale-operation path precedence. */
import { describe, expect, it } from "vitest";

import {
  createKernel,
  DEFAULT_KERNEL_PREDICATES,
  kernelRefusalOf,
} from "../../src/backend/kernel";
import type {
  EvidenceRefusal,
  KernelPredicates,
  UnitId,
} from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const ACQUISITION = {
  isolation: "read_committed",
  fenceRow: "advanced",
} as const;

function setup(predicates?: KernelPredicates) {
  const fake = createFakeBackend();
  const kernel = createKernel(predicates === undefined ? {} : { predicates });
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

  // Mutant: a child opened in U's new epoch loses its reachable evidence.
  it("(g4) accepts evidence from a descendant opened after recovery", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    const next = recovery.operation;
    const w = await run.kernel.openUnit(next);
    const evidence = run.kernel.mintEvidence(w, "g", "lock", ACQUISITION);
    expect(evidence.path).toEqual([
      { unit: run.operation.scope.unit, epoch: 0 },
      { unit: u.scope.unit, epoch: 1 },
      { unit: w.scope.unit, epoch: 0 },
    ]);
    await run.kernel.releaseUnit(w);
    expect(run.kernel.checkEvidence(next, evidence, "g")).toBeUndefined();
    await run.kernel.releaseUnit(next);
    expect(
      run.kernel.checkEvidence(run.operation, evidence, "g"),
    ).toBeUndefined();
  });

  // Mutant: evidence from V's old epoch is accepted after V rollback.
  it("(g5) refuses old evidence when V itself recovers", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v = await run.kernel.openUnit(u);
    const evidence = run.kernel.mintEvidence(v, "g", "lock", ACQUISITION);
    const recovery = await run.kernel.rollbackUnit(v);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expectEpochRefusal(
      run.kernel.checkEvidence(recovery.operation, evidence, "g"),
      v.scope.unit,
    );
    expectEpochRefusal(
      run.kernel.checkEvidence(u, evidence, "g"),
      v.scope.unit,
    );
  });

  // Mutant: a failed rollback leaves V's old evidence usable.
  it("(g6) marks failed V evidence rolled back", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v = await run.kernel.openUnit(u);
    const evidence = run.kernel.mintEvidence(v, "g", "lock", ACQUISITION);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const recovery = await run.kernel.rollbackUnit(v);
    expect(recovery.result).toBe("failed");
    expect(run.kernel.view(run.session).units.get(v.scope.unit)?.state).toBe(
      "failed",
    );
    expect(run.kernel.view(run.session).doomed).toBe(true);
    expect(run.kernel.checkEvidence(u, evidence, "g")).toEqual({
      code: "EVIDENCE_UNIT_ROLLED_BACK",
      unit: v.scope.unit,
    });
  });

  // Mutant: graph is checked before generation, or ended evidence is accepted.
  it("(g7) checks generation before graph and rejects ended evidence", async () => {
    const run = setup();
    const evidence = run.kernel.mintEvidence(
      run.operation,
      "g",
      "lock",
      ACQUISITION,
    );
    expect(
      run.kernel.checkEvidence(run.operation, evidence, "other")?.code,
    ).toBe("EVIDENCE_OTHER_GRAPH");
    run.kernel.endCall(run.operation, "ok", "no");
    await run.kernel.settle(run.session, "returned");
    await run.kernel.commit(run.session);
    expect(run.kernel.checkEvidence(run.operation, evidence, "g")?.code).toBe(
      "EVIDENCE_GENERATION_ENDED",
    );
    const nextSession = run.kernel.openGeneration(
      run.fake.backend,
      "transaction",
      "typegraph",
      "begin",
      run.fake.statements,
    );
    const next = run.kernel.startCall(nextSession, CHARGE, "read");
    expect(run.kernel.checkEvidence(next, evidence, "g")?.code).toBe(
      "EVIDENCE_OTHER_GENERATION",
    );
    const otherGraph = run.kernel.mintEvidence(
      next,
      "other",
      "lock",
      ACQUISITION,
    );
    expect(run.kernel.checkEvidence(run.operation, otherGraph, "g")?.code).toBe(
      "EVIDENCE_OTHER_GENERATION",
    );
  });

  // Mutant: second recovery is permitted or a sibling unit opens beside V.
  it("(g8) permits only one U recovery and no unit beside an open child", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    await run.kernel.openUnit(u);
    const beforeSibling = run.fake.wire.length;
    expect(await refusalOf(() => run.kernel.openUnit(u))).toBe(
      "UNIT_BESIDE_SIBLING",
    );
    expect(run.fake.wire).toHaveLength(beforeSibling);
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    const before = run.kernel.view(run.session);
    const wireBefore = run.fake.wire.length;
    expect(
      await refusalOf(() => run.kernel.rollbackUnit(recovery.operation)),
    ).toBe("UNIT_RECOVERED");
    expect(run.fake.wire).toHaveLength(wireBefore);
    expect(run.kernel.view(run.session)).toEqual(before);
  });

  // Mutant: dispatch ignores the stale path on the pre-rollback child.
  it("(g9) refuses a pre-rollback operation but dispatches its replacement", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    const wireBefore = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(u, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_EPOCH_ADVANCED");
    expect(run.fake.wire).toHaveLength(wireBefore);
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
  });

  // Mutant: an absent cleanly released unit is treated as current.
  it("(g10) refuses closed child operations after both units leave the view", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v = await run.kernel.openUnit(u);
    await run.kernel.releaseUnit(v);
    const before = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(v, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_CLOSED");
    expect(run.fake.wire).toHaveLength(before);
    await run.kernel.releaseUnit(u);
    expect(run.kernel.view(run.session).units.has(u.scope.unit)).toBe(false);
    expect(run.kernel.view(run.session).units.has(v.scope.unit)).toBe(false);
    expect(run.kernel.view(run.session).retiredUnits.size).toBe(0);
    const afterRelease = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(u, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_CLOSED");
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(v, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_CLOSED");
    expect(run.fake.wire).toHaveLength(afterRelease);
    await run.kernel.dispatch(run.operation, "getNode", "g", "Person", "p");
    expect(run.fake.wire.slice(afterRelease).map((entry) => entry.key)).toEqual(
      ["getNode", "getNode"],
    );
  });

  // Mutant: retiredUnits omits a failed unit that never advanced its epoch.
  it("(g11) remembers a failed unit after release without a statement", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const evidence = run.kernel.mintEvidence(u, "g", "lock", ACQUISITION);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("failed");
    expect(run.kernel.view(run.session).doomed).toBe(true);
    const before = run.fake.wire.length;
    await run.kernel.releaseUnit(u);
    expect(run.fake.wire).toHaveLength(before);
    expect(run.kernel.view(run.session).units.has(u.scope.unit)).toBe(false);
    expect([...run.kernel.view(run.session).retiredUnits]).toEqual([
      [u.scope.unit, { state: "failed", epoch: 0 }],
    ]);
    expect(run.kernel.checkEvidence(run.operation, evidence, "g")).toEqual({
      code: "EVIDENCE_UNIT_ROLLED_BACK",
      unit: u.scope.unit,
    });
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(run.operation, "getNode", "g", "Person", "p"),
      ),
    ).toBe("GENERATION_DOOMED");
    expect(run.fake.wire).toHaveLength(before);
  });

  // Mutants: retired U is dropped or its rolledBack state rewritten.
  it("(g12) retains a recovered rolled-back child after its parent retires", async () => {
    const run = setup();
    const x = await run.kernel.openUnit(run.operation);
    const u = await run.kernel.openUnit(x);
    const childRecovery = await run.kernel.rollbackUnit(u);
    expect(childRecovery.result).toBe("ok");
    if (childRecovery.result !== "ok")
      throw new Error("Child recovery did not return operation");
    const child = childRecovery.operation;
    const evidence = run.kernel.mintEvidence(child, "g", "lock", ACQUISITION);
    expect(evidence.path).toEqual([
      { unit: run.operation.scope.unit, epoch: 0 },
      { unit: x.scope.unit, epoch: 0 },
      { unit: u.scope.unit, epoch: 1 },
    ]);
    const parentRecovery = await run.kernel.rollbackUnit(x);
    expect(parentRecovery.result).toBe("ok");
    if (parentRecovery.result !== "ok")
      throw new Error("Parent recovery did not return operation");
    expect(run.kernel.view(run.session).units.get(x.scope.unit)).toMatchObject({
      state: "open",
      epoch: 1,
    });
    expect(run.kernel.view(run.session).units.get(u.scope.unit)).toMatchObject({
      state: "rolledBack",
      epoch: 1,
      parent: x.scope.unit,
    });
    await run.kernel.releaseUnit(parentRecovery.operation);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual([
      "SAVEPOINT",
      "SAVEPOINT",
      "ROLLBACK TO",
      "ROLLBACK TO",
      "RELEASE",
    ]);
    expect(run.kernel.view(run.session).units.has(x.scope.unit)).toBe(false);
    expect(run.kernel.view(run.session).units.has(u.scope.unit)).toBe(false);
    expect(run.kernel.view(run.session).retiredUnits.size).toBe(2);
    expect(run.kernel.view(run.session).retiredUnits.get(x.scope.unit)).toEqual(
      {
        state: "released",
        epoch: 1,
      },
    );
    expect(run.kernel.view(run.session).retiredUnits.get(u.scope.unit)).toEqual(
      {
        state: "rolledBack",
        epoch: 1,
      },
    );
    expectEpochRefusal(
      run.kernel.checkEvidence(run.operation, evidence, "g"),
      x.scope.unit,
    );
    const before = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(child, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_EPOCH_ADVANCED");
    expect(run.fake.wire).toHaveLength(before);
  });

  // Mutants: open descendants remain open, closed ones fail, or path currency is skipped.
  it("(g13) fails only open descendants after U's failed recovery", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    const v1 = await run.kernel.openUnit(u);
    const evidence = run.kernel.mintEvidence(v1, "g", "lock", ACQUISITION);
    await run.kernel.releaseUnit(v1);
    const v2 = await run.kernel.openUnit(u);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("failed");
    const before = run.kernel.view(run.session);
    expect(before.doomed).toBe(true);
    expect(before.units.get(u.scope.unit)?.state).toBe("failed");
    expect(before.units.get(v2.scope.unit)?.state).toBe("failed");
    expect(before.units.get(v1.scope.unit)?.state).toBe("released");
    expect(run.kernel.checkEvidence(run.operation, evidence, "g")).toEqual({
      code: "EVIDENCE_UNIT_ROLLED_BACK",
      unit: u.scope.unit,
    });
    const wireBefore = run.fake.wire.length;
    expect(await refusalOf(() => run.kernel.releaseUnit(v2))).toBe(
      "UNIT_CLOSED",
    );
    expect(run.fake.wire).toHaveLength(wireBefore);
    expect(run.kernel.view(run.session)).toEqual(before);
    await run.kernel.releaseUnit(u);
    const after = run.kernel.view(run.session);
    expect(after.units.has(u.scope.unit)).toBe(false);
    expect(after.units.has(v1.scope.unit)).toBe(false);
    expect(after.units.has(v2.scope.unit)).toBe(false);
    expect(after.retiredUnits.size).toBe(2);
    expect(after.retiredUnits.get(u.scope.unit)).toEqual({
      state: "failed",
      epoch: 0,
    });
    expect(after.retiredUnits.get(v2.scope.unit)).toEqual({
      state: "failed",
      epoch: 0,
    });
    expect(after.retiredUnits.has(v1.scope.unit)).toBe(false);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual([
      "SAVEPOINT",
      "SAVEPOINT",
      "RELEASE",
      "SAVEPOINT",
      "ROLLBACK TO",
    ]);
    const afterRelease = run.kernel.view(run.session);
    expect(await refusalOf(() => run.kernel.releaseUnit(v2))).toBe(
      "UNIT_CLOSED",
    );
    expect(run.kernel.view(run.session)).toEqual(afterRelease);
    expect(run.fake.wire).toHaveLength(wireBefore);
  });

  // Mutant: only epoch >= 1 counts as a completed recovery.
  it("(g14) refuses a second rollback after the first failed", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const first = await run.kernel.rollbackUnit(u);
    expect(first.result).toBe("failed");
    expect(run.kernel.view(run.session).doomed).toBe(true);
    const before = run.kernel.view(run.session);
    const wireBefore = run.fake.wire.length;
    expect(await refusalOf(() => run.kernel.rollbackUnit(u))).toBe(
      "UNIT_RECOVERED",
    );
    expect(run.kernel.view(run.session)).toEqual(before);
    expect(run.fake.wire).toHaveLength(wireBefore);
  });

  // Mutant: the failed own-unit exemption also admits a dispatch.
  it("(g15) refuses statements from an own failed unit without doom", async () => {
    const run = setup({
      ...DEFAULT_KERNEL_PREDICATES,
      recoveryFailureDooms: () => false,
    });
    const u = await run.kernel.openUnit(run.operation);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const recovery = await run.kernel.rollbackUnit(u);
    expect(recovery.result).toBe("failed");
    expect(run.kernel.view(run.session).doomed).toBe(false);
    const wireBefore = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(u, "getNode", "g", "Person", "p"),
      ),
    ).toBe("UNIT_CLOSED");
    expect(run.fake.wire).toHaveLength(wireBefore);
  });

  // Mutant: a closed failed child remains in units under an open parent.
  it("(g16) retires a failed child immediately and admits a sibling", async () => {
    const run = setup({
      ...DEFAULT_KERNEL_PREDICATES,
      recoveryFailureDooms: () => false,
    });
    const x = await run.kernel.openUnit(run.operation);
    const w = await run.kernel.openUnit(x);
    run.fake.scripts.set(
      (run.fake.wire.at(-1)?.seq ?? 0) + 1,
      "statement-error",
    );
    const recovery = await run.kernel.rollbackUnit(w);
    expect(recovery.result).toBe("failed");
    expect(run.kernel.view(run.session).doomed).toBe(false);
    const wireBefore = run.fake.wire.length;
    await run.kernel.releaseUnit(w);
    expect(run.fake.wire).toHaveLength(wireBefore);
    expect(run.kernel.view(run.session).units.has(w.scope.unit)).toBe(false);
    expect(run.kernel.view(run.session).retiredUnits.size).toBe(1);
    expect(run.kernel.view(run.session).retiredUnits.get(w.scope.unit)).toEqual(
      { state: "failed", epoch: 0 },
    );
    expect(run.kernel.view(run.session).units.get(x.scope.unit)).toMatchObject({
      state: "open",
      epoch: 0,
    });
    await run.kernel.openUnit(x);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual(["SAVEPOINT", "SAVEPOINT", "ROLLBACK TO", "SAVEPOINT"]);
  });
});
