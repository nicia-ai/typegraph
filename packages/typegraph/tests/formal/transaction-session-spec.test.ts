/**
 * Model-checks specs/TransactionSession.tla, then proves each invariant is
 * load-bearing: every mutant weakens one rule of the contract, and the
 * checker must find the invariant that rule protects violated.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check } from "everystate";
import { describe, expect, it } from "vitest";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_MODULES = {
  TransactionSession: readFileSync(
    path.join(SPEC_DIR, "TransactionSession.tla"),
    "utf8",
  ),
};
const ENGINE_CONFIGS = {
  sqlite: "TransactionSession.cfg",
  pg: "TransactionSessionPg.cfg",
} as const;

function readConfig(engine: keyof typeof ENGINE_CONFIGS): string {
  return readFileSync(path.join(SPEC_DIR, ENGINE_CONFIGS[engine]), "utf8");
}

function withMutant(config: string, mutant: string): string {
  return config.replace(/Mutant = "none"/, `Mutant = "${mutant}"`);
}

function checkSpec(config: string) {
  return check({ root: "TransactionSession", modules: SPEC_MODULES, config })
    .result;
}

type MutantExpectation = Readonly<{
  mutant: string;
  violates: Readonly<Record<keyof typeof ENGINE_CONFIGS, string>>;
}>;

function both(invariant: string): MutantExpectation["violates"] {
  return { sqlite: invariant, pg: invariant };
}

const MUTANTS: readonly MutantExpectation[] = [
  { mutant: "admit-when-doomed", violates: both("NoMisadmission") },
  { mutant: "admit-after-settle", violates: both("NoMisadmission") },
  { mutant: "ignore-engine-abort", violates: both("NoMisadmission") },
  {
    mutant: "open-unit-beside-sibling",
    violates: both("NoUnitBesideSibling"),
  },
  {
    mutant: "ignore-recovery-failure",
    violates: both("NoCommitAfterFailedRecovery"),
  },
  { mutant: "lose-overlapping-effect", violates: both("NoPartialCommit") },
  { mutant: "ignore-partial-write", violates: both("NoPartialCommit") },
  { mutant: "ignore-late-failure", violates: both("NoCommitAfterLateFailure") },
  { mutant: "doom-refusals", violates: both("NoNeedlessDoom") },
  { mutant: "skip-drain", violates: both("DrainBeforeSettle") },
  { mutant: "release-with-pending", violates: both("NoStrayCommit") },
  { mutant: "swallow-row-failure", violates: both("NoStrayCommit") },
];

describe("TransactionSession spec", () => {
  it("refuses to send after SQLite ends a transaction during preparation", () => {
    const result = checkSpec(
      withMutant(readConfig("sqlite"), "send-after-end"),
    );
    expect(result).toMatchObject({
      status: "invariant",
      name: "NoStatementOnDeadGeneration",
    });
  });

  for (const engine of Object.keys(
    ENGINE_CONFIGS,
  ) as (keyof typeof ENGINE_CONFIGS)[]) {
    it(`holds every invariant on ${engine}`, () => {
      const result = checkSpec(readConfig(engine));
      expect(result).toMatchObject({
        status: "ok",
        queue: 0,
      });
      expect(result.distinct).toBeGreaterThan(100);
    });

    for (const { mutant, violates } of MUTANTS) {
      it(`catches mutant ${mutant} on ${engine} with ${violates[engine]}`, () => {
        const result = checkSpec(withMutant(readConfig(engine), mutant));
        expect({ status: result.status, name: result.name }).toEqual({
          status: "invariant",
          name: violates[engine],
        });
      });
    }
  }
});
