/** KT-5(m/n/s): capture, evidence decision and backend derivation boundaries. */
import { describe, expect, it } from "vitest";

import { backendKeys, projectBackend } from "../../src/backend/derive-backend";
import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { CaptureOverrideTable } from "../../src/backend/kernel/api";
import type { TransactionBackend } from "../../src/backend/types";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };

function setup(engine: "sqlite" | "pg" = "sqlite") {
  const fake = createFakeBackend({ engine });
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

describe("KT-5 session boundaries", () => {
  // Mutant: runtime capture installer accepts a non-capture key.
  it("(m) rejects a broad capture table before changing the session", () => {
    const run = setup();
    const before = run.kernel.view(run.session);
    const broad = { lockNodes: () => Promise.resolve([]) };
    let error: unknown;
    try {
      run.kernel.installSessionCaptureOverrides(
        run.session,
        broad as unknown as CaptureOverrideTable,
      );
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)).toEqual({
      code: "CAPTURE_TABLE_KEY",
      key: "lockNodes",
    });
    expect(run.fake.wire).toEqual([]);
    expect(run.kernel.view(run.session)).toEqual(before);
  });

  // Mutant: fence decision uses requested rather than acquired isolation.
  it("(n) uses the minted acquisition and refuses stale-epoch evidence", async () => {
    const run = setup("pg");
    const operation = run.kernel.startCall(run.session, CHARGE, "write");
    const staleSnapshot = run.kernel.mintEvidence(operation, "g", "fence", {
      isolation: "repeatable_read",
      fenceRow: "none",
    });
    expect(
      run.kernel.presentFenceEvidence(
        operation,
        staleSnapshot,
        "g",
        "post-fence-commits",
      ).decision,
    ).toBe("stale-snapshot");
    const advanced = run.kernel.mintEvidence(operation, "g", "fence", {
      isolation: "repeatable_read",
      fenceRow: "advanced",
    });
    expect(
      run.kernel.presentFenceEvidence(
        operation,
        advanced,
        "g",
        "post-fence-commits",
      ).decision,
    ).toBe("admitted");
    const child = await run.kernel.openUnit(operation);
    const old = run.kernel.mintEvidence(child, "g", "fence", {
      isolation: "repeatable_read",
      fenceRow: "advanced",
    });
    const recovery = await run.kernel.rollbackUnit(child);
    expect(recovery.result).toBe("ok");
    if (recovery.result !== "ok")
      throw new Error("Recovery did not return operation");
    expect(
      run.kernel.presentFenceEvidence(
        recovery.operation,
        old,
        "g",
        "post-fence-commits",
      ),
    ).toMatchObject({
      decision: "evidence-refused",
      refusal: { code: "EVIDENCE_EPOCH_ADVANCED", unit: child.scope.unit },
    });
  });

  // Mutant: narrowSessionBackend drops the isBackendDerivedFrom check.
  it("(s) accepts a registered projection but refuses a spread copy", () => {
    const run = setup();
    const projection = projectBackend(
      run.fake.backend,
      backendKeys(run.fake.backend) as (keyof TransactionBackend)[],
    );
    run.kernel.narrowSessionBackend(run.session, projection);
    const next = run.kernel.startCall(run.session, CHARGE, "read");
    expect(next.scope.backend).toBe(projection);
    run.kernel.endCall(next, "ok", "no");
    // eslint-disable-next-line no-restricted-syntax -- KT-5(s) deliberately probes a forbidden backend copy.
    const copy = { ...run.fake.backend };
    let error: unknown;
    try {
      run.kernel.narrowSessionBackend(run.session, copy);
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("SESSION_BACKEND_NOT_DERIVED");
  });
});
