/**
 * KT-4 model checks. Every row names the invariant its spec mutation defeats.
 * The rollback-closes-unit mutation removes the epoch-1 retry witness.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check } from "everystate";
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
    });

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
