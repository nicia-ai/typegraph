/**
 * KT-4 model checks. Every row names the invariant its spec mutation defeats.
 * The rollback-closes-unit mutation removes the epoch-1 retry witness.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check, conform } from "everystate";
import { describe, expect, it } from "vitest";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const MODULES = {
  TransactionSession: readFileSync(
    path.join(SPEC_DIR, "TransactionSession.tla"),
    "utf8",
  ),
  KernelGenerations: readFileSync(
    path.join(SPEC_DIR, "KernelGenerations.tla"),
    "utf8",
  ),
};
const MUTANTS = [
  ["skip-closed-check", "NoStatementAfterGenerationEnd"],
  ["evidence-generation-only", "NoStaleEvidence"],
  ["evidence-ignores-epoch", "NoStaleEvidence"],
  ["evidence-minting-unit-only", "NoStaleEvidence"],
  ["override-double-next", "BaseReachedOncePerDispatch"],
  ["override-skips-charge", "ChargeOncePerStatement"],
  ["rollback-spares-released", "NoStaleEvidence"],
  ["stale-op-dispatch", "NoStaleStatement"],
  ["second-recovery", "AtMostOneRecovery"],
  ["release-after-end", "NoUnitOpAfterGenerationEnd"],
  ["release-v-after-end", "NoUnitOpAfterGenerationEnd"],
  ["open-v-after-end", "NoUnitOpAfterGenerationEnd"],
  ["end-call-after-end", "NoUnitOpAfterGenerationEnd"],
] as const;

function configFor(engine: "sqlite" | "pg"): string {
  const name =
    engine === "sqlite" ? "KernelGenerations.cfg" : "KernelGenerationsPg.cfg";
  return readFileSync(path.join(SPEC_DIR, name), "utf8");
}

function checkGenerations(config: string) {
  return check({ root: "KernelGenerations", modules: MODULES, config }).result;
}

describe("KernelGenerations spec (KT-4)", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    it(`holds generation safety invariants on ${engine}`, () => {
      const result = checkGenerations(configFor(engine));
      expect(result.status).toBe("ok");
      expect(result.distinct).toBeGreaterThan(100);
    }, 45_000);

    for (const [mutant, invariant] of MUTANTS) {
      it(`${engine} ${mutant} violates ${invariant}`, () => {
        const config = configFor(engine).replace(
          'Mutant = "none"',
          `Mutant = "${mutant}"`,
        );
        const result = checkGenerations(config);
        expect({ status: result.status, name: result.name }).toEqual({
          status: "invariant",
          name: invariant,
        });
      });
    }

    it(`${engine} reaches EndCallHoldingUnit without a statement`, () => {
      const result = checkGenerations(
        `${configFor(engine)}\nINVARIANT HoldingUnitEndReachable\n`,
      );
      expect({ status: result.status, name: result.name }).toEqual({
        status: "invariant",
        name: "HoldingUnitEndReachable",
      });
    });

    it(`${engine} rollback-closes-unit removes the epoch-one retry witness`, () => {
      const witness = `${configFor(engine)}\nINVARIANT RetryReachable\n`;
      const normal = checkGenerations(witness);
      const mutant = checkGenerations(
        witness.replace('Mutant = "none"', 'Mutant = "rollback-closes-unit"'),
      );
      expect({ status: normal.status, name: normal.name }).toEqual({
        status: "invariant",
        name: "RetryReachable",
      });
      expect(mutant.status).toBe("ok");
    });
  }
});

describe("KernelGenerations named paths", () => {
  const config = configFor("sqlite");
  function stateAfter(
    actions: readonly string[],
  ): Readonly<Record<string, string>> {
    const verdict = conform({
      root: "KernelGenerations",
      modules: MODULES,
      config,
      trace: actions.map((action) => ({ action })),
      behavior: true,
    });
    expect(verdict.status).toBe("conforms");
    const state = verdict.behavior?.at(-1)?.state;
    if (state === undefined) throw new Error("No model successor state");
    return state;
  }

  it("refuses an old child operation after V advances its epoch", () => {
    const state = stateAfter([
      "KOpenUOperation",
      "KOpenV",
      "KOpenVOperation",
      "KRollbackV",
      "KDispatchStaleV",
    ]);
    expect(state).toMatchObject({ epochV: "1", opEpochV: "0", sent: "0" });
  });

  it("refuses an N operation while N+1 is live", () => {
    const state = stateAfter([
      "KEndGeneration",
      "KStartNextGeneration",
      "KDispatchOldGeneration",
    ]);
    expect(state).toMatchObject({
      generation: "2",
      opGeneration: "1",
      sent: "0",
    });
  });

  it("dooms a held unit on call end without sending a statement", () => {
    const state = stateAfter(["KOpenUOperation", "KEndCallHoldingUnit"]);
    expect(state).toMatchObject({
      u: '"failed"',
      unitDoomed: "TRUE",
      sent: "0",
    });
  });

  it("keeps one base hit and charge through session, capture and operation overlays", () => {
    const state = stateAfter([
      "KInstallSessionOverride",
      "KInstallCaptureOverride",
      "KInstallOperationOverride",
      "KUnoverlay",
      "KOpenUOperation",
      "KDispatchCurrent",
    ]);
    expect(state).toMatchObject({
      sent: "1",
      charged: "1",
      baseHits: "1",
      unoverlaid: "TRUE",
      overrideStack: '<<"session", "capture", "operation">>',
    });
  });
});
