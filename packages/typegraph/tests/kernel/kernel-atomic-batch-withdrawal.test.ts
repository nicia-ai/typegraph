/** KT-5(i-ab): every override table withdraws session atomic batch authority. */
import { describe, expect, it } from "vitest";

import { downgradeAtomicBatch } from "../../src/backend/capabilities/execution";
import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type {
  CaptureOverrideTable,
  OverrideTable,
} from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const READ: OverrideTable = { getNode: (next, ...args) => next(...args) };
const WRITE: OverrideTable = { insertNode: (next, ...args) => next(...args) };
const CAPTURE: CaptureOverrideTable = {
  insertNode: (next, ...args) => next(...args),
};

function setup() {
  const fake = createFakeBackend({ atomicBatch: "session" });
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  return { fake, kernel, session };
}

describe("KT-5(i-ab) atomic batch withdrawal", () => {
  // Mutant: a push downgrades only when it holds a write key.
  it("control keeps atomicBatch before any table is installed", async () => {
    const run = setup();
    const operation = run.kernel.startCall(run.session, CHARGE, "write");
    expect(operation.capabilities.execution.atomicBatch).toBe("session");
    const child = await run.kernel.openUnit(operation);
    expect(child.capabilities.execution.atomicBatch).toBe("session");
    await run.kernel.releaseUnit(child);
    run.kernel.endCall(operation, "ok", "no");
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual(["SAVEPOINT", "RELEASE"]);
  });

  // Mutants: restate returns base capabilities, or an empty/read table is ignored.
  it("operation pushes all withdraw session atomicBatch", () => {
    const run = setup();
    const operation = run.kernel.startCall(run.session, CHARGE, "write");
    const withdrawn = downgradeAtomicBatch(run.fake.backend.capabilities);
    expect(
      run.kernel.withOverrides(operation, READ, "restate").capabilities,
    ).toEqual(withdrawn);
    for (const [table, attestation] of [
      [READ, "restate"],
      [READ, "attenuate"],
      [{}, "restate"],
      [WRITE, "restate"],
    ] as const) {
      const overlaid = run.kernel.withOverrides(operation, table, attestation);
      expect(overlaid.capabilities.execution.atomicBatch).toBe("none");
    }
    expect(operation.capabilities.execution.atomicBatch).toBe("session");
    expect(run.fake.wire).toEqual([]);
  });

  // Mutant: operation-level withdrawal is restricted to write calls.
  it("withdraws atomicBatch when a read call pushes an override table", () => {
    const run = setup();
    const operation = run.kernel.startCall(run.session, CHARGE, "read");
    expect(operation.capabilities.execution.atomicBatch).toBe("session");
    const overlaid = run.kernel.withOverrides(operation, READ, "restate");
    expect(overlaid.capabilities.execution.atomicBatch).toBe("none");
    expect(operation.capabilities.execution.atomicBatch).toBe("session");
    expect(run.fake.wire).toEqual([]);
    run.kernel.endCall(operation, "ok", "no");
  });

  // Mutants: session/capture installs miss the downgrade or rewrite prior calls.
  for (const kind of ["read-restate", "read-attenuate", "capture"] as const) {
    it(`${kind} install downgrades new calls and their units only`, async () => {
      const run = setup();
      const prior = run.kernel.startCall(run.session, CHARGE, "write");
      expect(prior.capabilities.execution.atomicBatch).toBe("session");
      if (kind === "capture")
        run.kernel.installSessionCaptureOverrides(run.session, CAPTURE);
      else
        run.kernel.installSessionOverrides(
          run.session,
          READ,
          kind === "read-restate" ? "restate" : "attenuate",
        );
      expect(prior.capabilities.execution.atomicBatch).toBe("session");
      run.kernel.endCall(prior, "ok", "no");
      const current = run.kernel.startCall(run.session, CHARGE, "write");
      expect(current.capabilities.execution.atomicBatch).toBe("none");
      const child = await run.kernel.openUnit(current);
      expect(child.capabilities.execution.atomicBatch).toBe("none");
      await run.kernel.releaseUnit(child);
      run.kernel.endCall(current, "ok", "no");
    });
  }

  // Mutant: a surface handed out before install continues to claim session authority.
  it("builds after capture with none, and refuses both installs after build", async () => {
    const afterInstall = setup();
    afterInstall.kernel.installSessionCaptureOverrides(
      afterInstall.session,
      CAPTURE,
    );
    expect(
      afterInstall.kernel.sessionSurface(afterInstall.session).capabilities
        .execution.atomicBatch,
    ).toBe("none");

    const beforeInstall = setup();
    const surface = beforeInstall.kernel.sessionSurface(beforeInstall.session);
    expect(surface.capabilities.execution.atomicBatch).toBe("session");
    let overrideHits = 0;
    let captureHits = 0;
    const override: OverrideTable = {
      insertNode: (next, ...args) => {
        overrideHits += 1;
        return next(...args);
      },
    };
    const capture: CaptureOverrideTable = {
      insertNode: (next, ...args) => {
        captureHits += 1;
        return next(...args);
      },
    };
    const before = beforeInstall.kernel.view(beforeInstall.session);
    for (const install of [
      () => {
        beforeInstall.kernel.installSessionOverrides(
          beforeInstall.session,
          override,
          "restate",
        );
      },
      () => {
        beforeInstall.kernel.installSessionCaptureOverrides(
          beforeInstall.session,
          capture,
        );
      },
    ]) {
      let error: unknown;
      try {
        install();
      } catch (error_) {
        error = error_;
      }
      expect(kernelRefusalOf(error)?.code).toBe("SESSION_SURFACE_HANDED_OUT");
    }
    expect(beforeInstall.fake.wire).toEqual([]);
    expect(beforeInstall.kernel.view(beforeInstall.session)).toEqual(before);
    const operation = beforeInstall.kernel.startCall(
      beforeInstall.session,
      CHARGE,
      "write",
    );
    expect(operation.capabilities.execution.atomicBatch).toBe("session");
    await beforeInstall.kernel.dispatch(operation, "insertNode", {
      graphId: "g",
      kind: "Person",
      id: "p",
      props: {},
    });
    expect(overrideHits).toBe(0);
    expect(captureHits).toBe(0);
    expect(
      beforeInstall.fake.wire.filter((entry) => entry.key === "insertNode"),
    ).toHaveLength(2);
    expect(surface.capabilities.execution.atomicBatch).toBe("session");
    expect(beforeInstall.kernel.view(beforeInstall.session).doomed).toBe(false);
    const overlaid = beforeInstall.kernel.withOverrides(
      operation,
      READ,
      "restate",
    );
    expect(overlaid.capabilities.execution.atomicBatch).toBe("none");
    beforeInstall.kernel.endCall(operation, "ok", "yes");
    await beforeInstall.kernel.settle(beforeInstall.session, "returned");
    await beforeInstall.kernel.commit(beforeInstall.session);
    expect(
      beforeInstall.fake.wire.some(
        (entry) => entry.key === "COMMIT" && entry.phase === "start",
      ),
    ).toBe(true);
  });
});
