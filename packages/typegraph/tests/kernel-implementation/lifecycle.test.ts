/**
 * The kernel's generation, call and unit lifecycle against C1's own fake
 * transport: epochs, view retention, refusal precedence, drain, doom and
 * evidence. Each test names the mutant it was shown to fail.
 */
import { describe, expect, it } from "vitest";

import {
  createKernel,
  DEFAULT_KERNEL_PREDICATES,
} from "../../src/backend/kernel";
import type { GraphWriteFenceAcquisition } from "../../src/backend/types";
import {
  asyncRefusalCode,
  createFakeTransport,
  fakeDispatch,
  NO_CHARGE,
  openFixture,
  recoveredOperation,
  refusalCode,
} from "./fixture";

const ACQUISITION = {
  isolation: "serializable",
} as unknown as GraphWriteFenceAcquisition;

describe("savepoint epochs (§15 ruling 9, N1/N3)", () => {
  // Mutant: rollBackTree leaves the epoch where it was.
  it("a successful rollback keeps the unit open at epoch + 1 and stales the old child", async () => {
    const { kernel, session, start, transport } = openFixture();
    const call = start();
    const child = await kernel.openUnit(call);
    const recovered = recoveredOperation(await kernel.rollbackUnit(child));

    const unit = kernel.view(session).units.get(child.scope.unit);
    expect(unit).toMatchObject({ state: "open", epoch: 1 });
    expect(refusalCode(() => fakeDispatch(kernel)(child, "getNode", "x"))).toBe(
      "UNIT_EPOCH_ADVANCED",
    );
    expect(await asyncRefusalCode(() => kernel.rollbackUnit(recovered))).toBe(
      "UNIT_RECOVERED",
    );
    expect(
      transport.statementsIssued.filter((s) => s.startsWith("ROLLBACK TO")),
    ).toHaveLength(1);
  });

  // Mutant: closeDescendants on rollback skips released descendants.
  it("rolls back every descendant, released ones included", async () => {
    const { kernel, session, start } = openFixture();
    const outer = await kernel.openUnit(start());
    const inner = await kernel.openUnit(outer);
    await kernel.releaseUnit(inner);
    expect(kernel.view(session).units.get(inner.scope.unit)?.state).toBe(
      "released",
    );

    await kernel.rollbackUnit(outer);
    expect(kernel.view(session).units.get(inner.scope.unit)?.state).toBe(
      "rolledBack",
    );
  });
});

describe("GenerationView unit retention (S1–S9 amendment)", () => {
  // Mutant: releaseTree keeps a unit closed into the root in `units`.
  it("a top-level unit's full cycle returns the view to the state it started from", async () => {
    const { kernel, session, start } = openFixture();
    const call = start();
    const initial = kernel.view(session);
    const child = await kernel.openUnit(call);
    await kernel.releaseUnit(child);
    kernel.endCall(call, "ok", "no");

    const after = kernel.view(session);
    expect([...after.units.keys()]).toEqual([...initial.units.keys()]);
    expect(after.unitHolder).toBeUndefined();
  });
});

describe("N16: retired units keep their final epoch", () => {
  // Mutant: retire never records a recovered unit in retiredUnits.
  it("an operation from before a recovery stays stale after the recovered unit closes into the root", async () => {
    const { kernel, session, start } = openFixture();
    const child = await kernel.openUnit(start());
    const recovered = recoveredOperation(await kernel.rollbackUnit(child));
    await kernel.releaseUnit(recovered);

    const view = kernel.view(session);
    expect(view.units.has(child.scope.unit)).toBe(false);
    expect(view.retiredUnits.get(child.scope.unit)).toEqual({
      state: "released",
      epoch: 1,
    });
    expect(refusalCode(() => fakeDispatch(kernel)(child, "getNode", "x"))).toBe(
      "UNIT_EPOCH_ADVANCED",
    );
    expect(
      refusalCode(() => fakeDispatch(kernel)(recovered, "getNode", "y")),
    ).toBe("UNIT_CLOSED");
  });

  // Mutant: a unit found in neither map is stale as closed.
  it("evidence from a unit released into the root at epoch 0 stays live; from a recovered one it is stale", async () => {
    const { kernel, start } = openFixture();
    const call = start();
    const clean = await kernel.openUnit(call);
    const cleanEvidence = kernel.mintEvidence(
      clean,
      "graph",
      "fence",
      ACQUISITION,
    );
    await kernel.releaseUnit(clean);
    expect(kernel.checkEvidence(call, cleanEvidence, "graph")).toBeUndefined();

    const recoveredUnit = await kernel.openUnit(call);
    const staleEvidence = kernel.mintEvidence(
      recoveredUnit,
      "graph",
      "fence",
      ACQUISITION,
    );
    await kernel.releaseUnit(
      recoveredOperation(await kernel.rollbackUnit(recoveredUnit)),
    );
    expect(kernel.checkEvidence(call, staleEvidence, "graph")).toMatchObject({
      code: "EVIDENCE_EPOCH_ADVANCED",
      unit: recoveredUnit.scope.unit,
    });
  });
});

describe("S13: a failed chain closes from its top", () => {
  // Mutant: releaseUnit skips path currency.
  it("an open unit under a failed one refuses UNIT_CLOSED; the failed top closes the chain as failed", async () => {
    const { kernel, session, start, transport } = openFixture();
    const outer = await kernel.openUnit(start());
    const inner = await kernel.openUnit(outer);
    const evidence = kernel.mintEvidence(inner, "graph", "fence", ACQUISITION);
    transport.failNextRollback();
    const recovery = await kernel.rollbackUnit(outer);
    expect(recovery.result).toBe("failed");
    const failedView = kernel.view(session);
    expect(failedView.units.get(inner.scope.unit)?.state).toBe("failed");
    const issued = transport.statementsIssued.length;

    expect(await asyncRefusalCode(() => kernel.releaseUnit(inner))).toBe(
      "UNIT_CLOSED",
    );
    expect(transport.statementsIssued).toHaveLength(issued);
    expect(kernel.view(session).units).toEqual(failedView.units);

    await kernel.releaseUnit(outer);
    const closed = kernel.view(session);
    expect(transport.statementsIssued).toHaveLength(issued);
    expect(closed.retiredUnits.get(outer.scope.unit)).toEqual({
      state: "failed",
      epoch: 0,
    });
    expect(closed.retiredUnits.get(inner.scope.unit)).toEqual({
      state: "failed",
      epoch: 0,
    });
    expect(kernel.checkEvidence(start(), evidence, "graph")?.code).toBe(
      "EVIDENCE_UNIT_ROLLED_BACK",
    );
  });
});

/** A kernel whose failed recoveries do not doom, so unit-level refusals decide. */
function openUndoomedFixture() {
  return openFixture("session", {
    predicates: {
      ...DEFAULT_KERNEL_PREDICATES,
      recoveryFailureDooms: () => false,
    },
  });
}

describe("S15: a failed recovery", () => {
  // Mutant: rollbackUnit admits a unit whose own ROLLBACK TO failed.
  it("a second rollback after a failed one refuses UNIT_RECOVERED with no statement", async () => {
    const { kernel, start, transport } = openUndoomedFixture();
    const child = await kernel.openUnit(start());
    transport.failNextRollback();
    const recovery = await kernel.rollbackUnit(child);
    expect(recovery.result).toBe("failed");
    const issued = transport.statementsIssued.length;

    expect(await asyncRefusalCode(() => kernel.rollbackUnit(child))).toBe(
      "UNIT_RECOVERED",
    );
    expect(transport.statementsIssued).toHaveLength(issued);
  });

  // Mutant: statementRefusal admits a statement on the operation's own failed unit.
  it("dispatch on the operation's own failed unit refuses UNIT_CLOSED", async () => {
    const { kernel, session, start, transport } = openUndoomedFixture();
    const child = await kernel.openUnit(start());
    transport.failNextRollback();
    await kernel.rollbackUnit(child);
    expect(kernel.view(session).doomed).toBe(false);

    expect(refusalCode(() => fakeDispatch(kernel)(child, "getNode", "x"))).toBe(
      "UNIT_CLOSED",
    );
    expect(transport.calls).toEqual([]);
  });

  // Mutant: a closed failed unit stays in units under a still-open non-root parent.
  it("a closed failed child leaves units at once and does not block a sibling", async () => {
    const { kernel, session, start, transport } = openUndoomedFixture();
    const outer = await kernel.openUnit(start());
    const failedChild = await kernel.openUnit(outer);
    transport.failNextRollback();
    await kernel.rollbackUnit(failedChild);
    await kernel.releaseUnit(failedChild);

    const view = kernel.view(session);
    expect(view.units.has(failedChild.scope.unit)).toBe(false);
    expect(view.retiredUnits.get(failedChild.scope.unit)).toEqual({
      state: "failed",
      epoch: 0,
    });
    const sibling = await kernel.openUnit(outer);
    expect(kernel.view(session).units.get(sibling.scope.unit)?.state).toBe(
      "open",
    );
  });
});

describe("S10: effect marks across a recovery", () => {
  // Mutant: rollbackUnit leaves the call's effect mark where it was.
  it("a successful rollback lowers the mark to its value when the unit opened", async () => {
    const { kernel, start } = openFixture();
    const call = start();
    await fakeDispatch(kernel)(call, "insertNode", "before");
    const opened = kernel.effectMark(call);
    const child = await kernel.openUnit(call);
    await fakeDispatch(kernel)(child, "insertNode", "inside");
    expect(kernel.effectMark(call)).toBeGreaterThan(opened);

    await kernel.rollbackUnit(child);
    expect(kernel.effectMark(call)).toBe(opened);
  });
});

describe("refusal precedence", () => {
  // Mutant: operationRefusal consults statementRefusal before a refusing call's admission code.
  it("a refusing call keeps the admission code it started with", async () => {
    const { kernel, session, start } = openFixture();
    const holder = start();
    await kernel.openUnit(holder);
    const refusing = start();
    expect(kernel.view(session).calls.get(refusing.scope.call)).toBe(
      "refusing",
    );

    kernel.engineEnded(session, "ended");
    expect(
      refusalCode(() => fakeDispatch(kernel)(refusing, "getNode", "x")),
    ).toBe("UNIT_BESIDE_SIBLING");
  });

  // Mutant: dispatch on an ended call answers CALL_ENDED before the generation's end.
  it("an ended call refuses CALL_ENDED on a live generation, GENERATION_ENDED once it committed", async () => {
    const { kernel, session, start } = openFixture();
    const call = start();
    kernel.endCall(call, "ok", "no");
    expect(refusalCode(() => fakeDispatch(kernel)(call, "getNode", "x"))).toBe(
      "CALL_ENDED",
    );
    await kernel.settle(session, "returned");
    await kernel.commit(session);
    expect(refusalCode(() => fakeDispatch(kernel)(call, "getNode", "x"))).toBe(
      "GENERATION_ENDED",
    );
  });

  // Mutant: endCall skips the N7 contradiction check.
  it("an active call on a live generation cannot end refused", () => {
    const { kernel, session, start } = openFixture();
    const call = start();
    expect(
      refusalCode(() => {
        kernel.endCall(call, "refused", "no");
      }),
    ).toBe("CALL_RESULT_CONTRADICTED");
    expect(kernel.view(session).calls.has(call.scope.call)).toBe(true);
  });
});

describe("statement failures (N5)", () => {
  // Mutant: statementAborted aborts the generation even inside an open unit.
  it("an aborted savepoint blocks every statement until its rollback", async () => {
    const { kernel, session, start, transport } = openFixture();
    const child = await kernel.openUnit(start());
    transport.failNext("insertNode", {
      abort: "unit",
      effect: "none",
      engineEnded: false,
    });
    await expect(
      fakeDispatch(kernel)(child, "insertNode", "x"),
    ).rejects.toThrow("fake statement failure");

    expect(kernel.view(session).gen).toBe("live");
    expect(kernel.view(session).units.get(child.scope.unit)?.state).toBe(
      "aborted",
    );
    expect(refusalCode(() => fakeDispatch(kernel)(child, "getNode", "y"))).toBe(
      "UNIT_FAILED",
    );
    const recovered = recoveredOperation(await kernel.rollbackUnit(child));
    await expect(
      fakeDispatch(kernel)(recovered, "getNode", "z"),
    ).resolves.toBeDefined();
  });

  // Mutant: endCall lets a call that holds a unit end without dooming.
  it("a call that ends while holding a unit dooms the generation and fails the unit", async () => {
    const { kernel, session, start } = openFixture();
    const call = start();
    const child = await kernel.openUnit(call);
    kernel.endCall(call, "ok", "no");

    const view = kernel.view(session);
    expect(view.doomed).toBe(true);
    expect(view.units.get(child.scope.unit)?.state).toBe("failed");
    expect(view.unitHolder).toBeUndefined();
  });

  // Mutant: endCall applies doomOnCallEnd to an autocommit generation.
  it("nothing dooms an autocommit generation", () => {
    const kernel = createKernel();
    const { backend } = createFakeTransport();
    const root = kernel.rootSession(backend);
    expect(kernel.rootSession(backend)).toBe(root);
    const call = kernel.startCall(root, NO_CHARGE, "write");
    kernel.endCall(call, "failure", "yes");
    expect(kernel.view(root).doomed).toBe(false);
  });
});

describe("drain (S1)", () => {
  // Mutant: commit does not wait for drainBeforeSettle.
  it("settle records at once; commit waits for the base invocation in flight", async () => {
    const { kernel, session, start, transport } = openFixture();
    const call = start();
    const hold = transport.holdReads();
    const read = fakeDispatch(kernel)(call, "getNode", "x");
    kernel.endCall(call, "ok", "no");

    await kernel.settle(session, "returned");
    expect(kernel.view(session).settle).toBe("returned");
    const committed = kernel.commit(session);
    await Promise.resolve();
    expect(transport.statementsIssued).not.toContain("COMMIT");

    hold.release();
    await read;
    await committed;
    expect(transport.statementsIssued).toContain("COMMIT");
    expect(kernel.view(session).outcome).toBe("committed");
  });
});

describe("epoch-path evidence (§15.8)", () => {
  // Mutant: evidenceReaches does not follow released units into their parents.
  it("evidence minted in a unit released into its parent stays live there", async () => {
    const { kernel, start } = openFixture();
    const outer = await kernel.openUnit(start());
    const inner = await kernel.openUnit(outer);
    const evidence = kernel.mintEvidence(inner, "graph", "fence", ACQUISITION);
    await kernel.releaseUnit(inner);

    expect(kernel.checkEvidence(outer, evidence, "graph")).toBeUndefined();
    expect(kernel.checkEvidence(outer, evidence, "other")?.code).toBe(
      "EVIDENCE_OTHER_GRAPH",
    );
  });

  // Mutant: pathCurrency skips the epoch comparison.
  it("evidence minted before its unit's rollback is stale", async () => {
    const { kernel, start } = openFixture();
    const child = await kernel.openUnit(start());
    const evidence = kernel.mintEvidence(child, "graph", "fence", ACQUISITION);
    const recovered = recoveredOperation(await kernel.rollbackUnit(child));
    expect(kernel.checkEvidence(recovered, evidence, "graph")).toMatchObject({
      code: "EVIDENCE_EPOCH_ADVANCED",
      unit: child.scope.unit,
    });
  });
});

describe("fence decisions (S5)", () => {
  // Mutant: answersFenceQuestion selects the other owner for each question.
  it("answers each question through its own owner over the acquisition", () => {
    const { kernel, start } = openFixture();
    const operation = start();
    const acquisition = {
      isolation: "serializable",
      fenceRow: "advanced",
    } as unknown as GraphWriteFenceAcquisition;
    const evidence = kernel.mintEvidence(
      operation,
      "graph",
      "fence",
      acquisition,
    );

    expect(
      kernel.presentFenceEvidence(
        operation,
        evidence,
        "graph",
        "post-fence-commits",
      ).decision,
    ).toBe("admitted");
    expect(
      kernel.presentFenceEvidence(
        operation,
        evidence,
        "graph",
        "every-earlier-holder",
      ).decision,
    ).toBe("stale-snapshot");
  });
});

describe("the query bracket (§15 ruling 10)", () => {
  // Mutant: runQuery ends a thrown call "refused" on a live generation.
  it("a read that throws on a live generation ends as a failure and rethrows the original error", async () => {
    const { kernel, session } = openFixture();
    const original = new Error("read failed");
    await expect(
      kernel.runQuery(session, NO_CHARGE, () => Promise.reject(original)),
    ).rejects.toBe(original);
    const view = kernel.view(session);
    expect(view.calls.size).toBe(0);
    expect(view.doomed).toBe(false);
  });
});
