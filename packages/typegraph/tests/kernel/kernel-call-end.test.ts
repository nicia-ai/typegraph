/** KT-5(o/p): held-unit call end and exact ended-call refusals. */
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

describe("KT-5 call end", () => {
  // Mutants: endCall refuses a held unit, or leaves it open so COMMIT lands.
  it("(o) dooms and fails a held unit without a statement", async () => {
    const run = setup();
    const u = await run.kernel.openUnit(run.operation);
    await run.kernel.dispatch(u, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "p",
      props: {},
    });
    const before = run.fake.wire.length;
    run.kernel.endCall(run.operation, "failure", "yes");
    expect(run.fake.wire).toHaveLength(before);
    expect(run.kernel.view(run.session).doomed).toBe(true);
    expect(run.kernel.view(run.session).units.get(u.scope.unit)?.state).toBe(
      "failed",
    );
    expect(run.kernel.view(run.session).unitHolder).toBeUndefined();
    await run.kernel.settle(run.session, "returned");
    expect(await refusalOf(() => run.kernel.commit(run.session))).toBe(
      "GENERATION_DOOMED",
    );
    expect(run.kernel.view(run.session).outcome).toBe("open");
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual(["SAVEPOINT", "insertNode"]);
    expect(await refusalOf(() => run.kernel.releaseUnit(u))).toBe("CALL_ENDED");
    await run.kernel.reject(run.session);
    expect(run.kernel.view(run.session).outcome).toBe("rejected");
    expect(run.fake.wire.at(-2)?.key).toBe("ROLLBACK");
    expect(await refusalOf(() => run.kernel.releaseUnit(u))).toBe(
      "GENERATION_ENDED",
    );
  });

  it("(o2) commit after a thrown callback is owner misuse", async () => {
    const run = setup();
    await run.kernel.dispatch(run.operation, "getNode", "g", "Person", "p");
    run.kernel.endCall(run.operation, "ok", "no");
    await run.kernel.settle(run.session, "threw");
    const before = run.fake.wire.length;
    let error: unknown;
    try {
      await run.kernel.commit(run.session);
    } catch (error_) {
      error = error_;
    }
    expect(error?.constructor.name).toBe("CompilerInvariantError");
    expect(kernelRefusalOf(error)).toBeUndefined();
    expect(run.fake.wire).toHaveLength(before);
    expect(run.kernel.view(run.session).outcome).toBe("open");
    await run.kernel.reject(run.session);
    expect(run.fake.wire.at(-2)?.key).toBe("ROLLBACK");
    expect(run.kernel.view(run.session).outcome).toBe("rejected");
  });

  // Mutant: endCall is idempotent or a closed call may dispatch.
  it("(p) refuses a second end, a post-end dispatch, and a contradicted result", async () => {
    const run = setup();
    run.kernel.endCall(run.operation, "ok", "no");
    let error: unknown;
    try {
      run.kernel.endCall(run.operation, "ok", "no");
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("CALL_ENDED");
    const before = run.fake.wire.length;
    expect(
      await refusalOf(() =>
        run.kernel.dispatch(run.operation, "getNode", "g", "Person", "p"),
      ),
    ).toBe("CALL_ENDED");
    expect(run.fake.wire).toHaveLength(before);
    const next = run.kernel.startCall(run.session, CHARGE, "write");
    let contradicted: unknown;
    try {
      run.kernel.endCall(next, "refused", "no");
    } catch (error_) {
      contradicted = error_;
    }
    expect(kernelRefusalOf(contradicted)?.code).toBe(
      "CALL_RESULT_CONTRADICTED",
    );
    expect(run.kernel.view(run.session).calls.get(next.scope.call)).toBe(
      "active",
    );
    run.kernel.endCall(next, "ok", "no");
  });
});
