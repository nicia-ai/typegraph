/** KT-5(v): effects undone by recovery cannot doom a later step. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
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

async function insert(
  run: ReturnType<typeof setup>,
  operation: ReturnType<typeof setup>["operation"],
  id: string,
): Promise<void> {
  await run.kernel.dispatch(operation, "insertNode", {
    graphId: "g",
    kind: "Person",
    id,
    props: {},
  });
}

describe("KT-5(v) effect-mark rewind", () => {
  // Mutant: successful rollback leaves the old effect mark and later dooms.
  it("(v1) rewinds a recovered call and commits no undone effects", async () => {
    const run = setup();
    const m0 = run.kernel.effectMark(run.operation);
    const child = await run.kernel.openUnit(run.operation);
    await insert(run, child, "a");
    await insert(run, child, "b");
    expect(run.kernel.effectMark(child)).toBeGreaterThan(m0);
    const recovery = await run.kernel.rollbackUnit(child);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expect(run.kernel.effectMark(recovery.operation)).toBe(m0);
    const wireBefore = run.fake.wire.length;
    run.kernel.failStep(recovery.operation, m0);
    expect(run.fake.wire).toHaveLength(wireBefore);
    expect(run.kernel.view(run.session).doomed).toBe(false);
    await run.kernel.releaseUnit(recovery.operation);
    run.kernel.endCall(run.operation, "ok", "no");
    await run.kernel.settle(run.session, "returned");
    await run.kernel.commit(run.session);
    expect(run.fake.committed).toEqual([]);
  });

  // Mutant: a refused second recovery raises or lowers the effect mark.
  it("(v2) a second recovery refuses and preserves the latest mark", async () => {
    const run = setup();
    const child = await run.kernel.openUnit(run.operation);
    const m1 = run.kernel.effectMark(child);
    await insert(run, child, "a");
    const recovery = await run.kernel.rollbackUnit(child);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expect(run.kernel.effectMark(recovery.operation)).toBe(m1);
    await insert(run, recovery.operation, "b");
    const mark = run.kernel.effectMark(recovery.operation);
    expect(mark).toBe(m1 + 1);
    const wireBefore = run.fake.wire.length;
    let error: unknown;
    try {
      await run.kernel.rollbackUnit(recovery.operation);
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("UNIT_RECOVERED");
    expect(run.fake.wire).toHaveLength(wireBefore);
    expect(run.kernel.effectMark(recovery.operation)).toBe(mark);
  });

  // Mutant: a failed ROLLBACK TO rewinds the effect mark anyway.
  it("(v3) leaves the mark unchanged when recovery fails", async () => {
    const run = setup();
    const child = await run.kernel.openUnit(run.operation);
    await insert(run, child, "a");
    const mark = run.kernel.effectMark(child);
    const next = (run.fake.wire.at(-1)?.seq ?? 0) + 1;
    run.fake.scripts.set(next, "statement-error");
    const recovery = await run.kernel.rollbackUnit(child);
    expect(recovery.result).toBe("failed");
    expect(run.kernel.effectMark(child)).toBe(mark);
    expect(run.kernel.view(run.session).doomed).toBe(true);
  });
});
