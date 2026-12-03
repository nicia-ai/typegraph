/**
 * C1-spec §5 C1-I1 – C1-I4: the override stacks, the session surface and the
 * operation brand, against C1's own fake transport.
 */
import { describe, expect, it } from "vitest";

import type { OverrideTable } from "../../src/backend/kernel";
import { createKernel } from "../../src/backend/kernel";
import { fakeDispatch, NO_CHARGE, openFixture, refusalCode } from "./fixture";

type Next = (...args: unknown[]) => unknown;

function atomicBatchOf(capabilities: Readonly<{ execution: object }>): unknown {
  return Reflect.get(capabilities.execution, "atomicBatch");
}

/** A pass-through table over `insertNode` that logs each call it runs. */
function passThroughInsert(log: string[], label: string): OverrideTable {
  return {
    insertNode: (next: Next, ...args: unknown[]) => {
      log.push(label);
      return next(...args);
    },
  } as unknown as OverrideTable;
}

describe("C1-I1: every table push withdraws a session atomic batch", () => {
  // Mutant: capabilitiesAfter skips downgradeAtomicBatch.
  it("an operation with no table keeps atomicBatch: session", () => {
    const { start } = openFixture("session");
    expect(atomicBatchOf(start().capabilities)).toBe("session");
  });

  it.each(["restate", "attenuate"] as const)(
    "withOverrides(op, {insertNode}, %s) reports atomicBatch: none",
    (attestation) => {
      const { kernel, start } = openFixture("session");
      const overridden = kernel.withOverrides(
        start(),
        passThroughInsert([], "op"),
        attestation,
      );
      expect(atomicBatchOf(overridden.capabilities)).toBe("none");
    },
  );

  it("installSessionCaptureOverrides then a fresh startCall reports atomicBatch: none", () => {
    const { kernel, session, start } = openFixture("session");
    kernel.installSessionCaptureOverrides(session, {
      insertNode: (next, ...args) => next(...args),
    });
    expect(atomicBatchOf(start().capabilities)).toBe("none");
  });
});

describe("C1-I2: a session table reaches every later call", () => {
  // Mutant: only the first startCall after an install inherits the table.
  it("both calls started after the install dispatch through it; one started before does not", async () => {
    const { kernel, session, start } = openFixture();
    const log: string[] = [];
    const before = start();
    kernel.installSessionOverrides(
      session,
      passThroughInsert(log, "session"),
      "restate",
    );
    const first = start();
    const second = start();

    await fakeDispatch(kernel)(before, "insertNode", "before");
    await fakeDispatch(kernel)(first, "insertNode", "first");
    await fakeDispatch(kernel)(second, "insertNode", "second");

    expect(log).toEqual(["session", "session"]);
  });
});

describe("C1-I3: isKernelOperation is a module-private brand", () => {
  // Mutant: isOwnedBy answers `"scope" in value`.
  it("holds for this kernel's operation only, never for another kernel's or a copy", () => {
    const one = openFixture();
    const other = createKernel();
    const operation = one.start();

    expect(one.kernel.isKernelOperation(operation)).toBe(true);
    expect(other.isKernelOperation(operation)).toBe(false);
    expect(one.kernel.isKernelOperation({ ...operation })).toBe(false);
  });
});

describe("C1-I4: the surface snapshots its facts and closes session installs (N15)", () => {
  // Mutant: the installers skip the handed-out check.
  it("a surface built after a capture install reports atomicBatch: none", () => {
    const { kernel, session } = openFixture("session");
    kernel.installSessionCaptureOverrides(session, {
      insertNode: (next, ...args) => next(...args),
    });
    expect(atomicBatchOf(kernel.sessionSurface(session).capabilities)).toBe(
      "none",
    );
  });

  it("an install after the surface is built refuses SESSION_SURFACE_HANDED_OUT and installs nothing", async () => {
    const { kernel, session, start, transport } = openFixture("session");
    const surface = kernel.sessionSurface(session);
    const log: string[] = [];

    const code = refusalCode(() => {
      kernel.installSessionCaptureOverrides(session, {
        insertNode: (next, ...args) => {
          log.push("capture");
          return next(...args);
        },
      });
    });
    expect(code).toBe("SESSION_SURFACE_HANDED_OUT");

    const later = start();
    await fakeDispatch(kernel)(later, "insertNode", "later");
    expect(log).toEqual([]);
    expect(transport.calls).toEqual(["insertNode:later"]);
    expect(atomicBatchOf(surface.capabilities)).toBe("session");
    expect(atomicBatchOf(later.capabilities)).toBe("session");
  });

  it("withOverrides and startCall stay available once the surface is built", () => {
    const { kernel, session, start } = openFixture();
    kernel.sessionSurface(session);
    const overridden = kernel.withOverrides(
      start(),
      passThroughInsert([], "op"),
      "restate",
    );
    expect(kernel.isKernelOperation(overridden)).toBe(true);
    expect(kernel.startCall(session, NO_CHARGE, "read")).toBeDefined();
  });
});
