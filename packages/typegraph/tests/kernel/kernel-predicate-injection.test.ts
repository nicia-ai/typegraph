/** KT-3: public predicate-table injection, tripwires and snapshot isolation. */
import { describe, expect, it } from "vitest";

import {
  createKernel,
  DEFAULT_KERNEL_PREDICATES,
  kernelRefusalOf,
} from "../../src/backend/kernel";
import type { KernelPredicates } from "../../src/backend/kernel/api";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
type PredicateName = keyof KernelPredicates;
type MutablePredicates = {
  -readonly [Name in PredicateName]: KernelPredicates[Name];
};
const NAMES: readonly PredicateName[] = [
  "admissionRefusal",
  "statementRefusal",
  "unitOpenRefusal",
  "releaseRefusal",
  "recoveryFailureDooms",
  "observeStatementFailure",
  "doomOnCallEnd",
  "drainBeforeSettle",
  "evidenceRefusal",
];

function instrument() {
  const counts = new Map<PredicateName, number>();
  function hit(name: PredicateName): void {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const predicates: KernelPredicates = {
    admissionRefusal: (view) => {
      hit("admissionRefusal");
      return DEFAULT_KERNEL_PREDICATES.admissionRefusal(view);
    },
    statementRefusal: (view, path) => {
      hit("statementRefusal");
      return DEFAULT_KERNEL_PREDICATES.statementRefusal(view, path);
    },
    unitOpenRefusal: (view, call, parent) => {
      hit("unitOpenRefusal");
      return DEFAULT_KERNEL_PREDICATES.unitOpenRefusal(view, call, parent);
    },
    releaseRefusal: (view, unit) => {
      hit("releaseRefusal");
      return DEFAULT_KERNEL_PREDICATES.releaseRefusal(view, unit);
    },
    recoveryFailureDooms: (view, unit) => {
      hit("recoveryFailureDooms");
      return DEFAULT_KERNEL_PREDICATES.recoveryFailureDooms(view, unit);
    },
    observeStatementFailure: (view, unit, afterEffect) => {
      hit("observeStatementFailure");
      return DEFAULT_KERNEL_PREDICATES.observeStatementFailure(
        view,
        unit,
        afterEffect,
      );
    },
    doomOnCallEnd: (view, result, net) => {
      hit("doomOnCallEnd");
      return DEFAULT_KERNEL_PREDICATES.doomOnCallEnd(view, result, net);
    },
    drainBeforeSettle: (view) => {
      hit("drainBeforeSettle");
      return DEFAULT_KERNEL_PREDICATES.drainBeforeSettle(view);
    },
    evidenceRefusal: (view, evidence, presenting) => {
      hit("evidenceRefusal");
      return DEFAULT_KERNEL_PREDICATES.evidenceRefusal(
        view,
        evidence,
        presenting,
      );
    },
  };
  return { counts, predicates };
}

describe("KT-3 predicate injection", () => {
  // Mutant: a decision binds the default predicate lexically and skips injection.
  for (const name of NAMES) {
    it(`${name} calls the injected recorder`, async () => {
      const { counts, predicates } = instrument();
      const kernel = createKernel({ predicates });
      const fake = createFakeBackend();
      const session = kernel.openGeneration(
        fake.backend,
        "transaction",
        "typegraph",
        "begin",
        fake.statements,
      );
      const root = kernel.startCall(session, CHARGE, "write");
      await kernel.dispatch(root, "getNode", "g", "Person", "p");
      const evidence = kernel.mintEvidence(root, "g", "lock", {
        isolation: "read_committed",
        fenceRow: "advanced",
      });
      expect(kernel.checkEvidence(root, evidence, "g")).toBeUndefined();
      const unit = await kernel.openUnit(root);
      await kernel.releaseUnit(unit);
      const doomedUnit = await kernel.openUnit(root);
      const failedRollbackSequence = (fake.wire.at(-1)?.seq ?? 0) + 1;
      fake.scripts.set(failedRollbackSequence, "statement-error");
      await kernel.rollbackUnit(doomedUnit);
      kernel.endCall(root, "failure", "unknown");
      await kernel.settle(session, "threw");
      await kernel.reject(session);

      const fault = createFakeBackend();
      const faultSession = kernel.openGeneration(
        fault.backend,
        "transaction",
        "typegraph",
        "begin",
        fault.statements,
      );
      const faultCall = kernel.startCall(faultSession, CHARGE, "write");
      fault.scripts.set(1, "after-effect");
      await expect(
        kernel.dispatch(faultCall, "insertNode", {
          graphId: "g",
          kind: "Person",
          id: "p",
          props: {},
        }),
      ).rejects.toThrow();
      kernel.endCall(faultCall, "failure", "unknown");
      expect(counts.get(name) ?? 0).toBeGreaterThan(0);
    });
  }

  // Mutant: a module-global current table changes both kernels on mutation.
  it("keeps each kernel's table isolated and snapshots the supplied object", async () => {
    expect(Object.isFrozen(DEFAULT_KERNEL_PREDICATES)).toBe(true);
    const table: MutablePredicates = {
      ...DEFAULT_KERNEL_PREDICATES,
      admissionRefusal: () => ({
        code: "GENERATION_DOOMED" as const,
        key: undefined,
      }),
    };
    const first = createKernel({ predicates: table });
    const second = createKernel({});
    table.admissionRefusal = DEFAULT_KERNEL_PREDICATES.admissionRefusal;
    const firstFake = createFakeBackend();
    const secondFake = createFakeBackend();
    const firstSession = first.openGeneration(
      firstFake.backend,
      "transaction",
      "typegraph",
      "begin",
      firstFake.statements,
    );
    const secondSession = second.openGeneration(
      secondFake.backend,
      "transaction",
      "typegraph",
      "begin",
      secondFake.statements,
    );
    const refused = first.startCall(firstSession, CHARGE, "read");
    const active = second.startCall(secondSession, CHARGE, "read");
    let error: unknown;
    try {
      await first.dispatch(refused, "getNode", "g", "Person", "p");
    } catch (error_) {
      error = error_;
    }
    expect(kernelRefusalOf(error)?.code).toBe("GENERATION_DOOMED");
    expect(firstFake.wire).toHaveLength(0);
    await second.dispatch(active, "getNode", "g", "Person", "p");
    expect(secondFake.wire.at(-2)?.key).toBe("getNode");
    first.endCall(refused, "refused", "no");
    second.endCall(active, "ok", "no");
  });
});
