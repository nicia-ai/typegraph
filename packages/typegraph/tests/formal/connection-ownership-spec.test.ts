/**
 * Model-checks specs/ConnectionOwnership.tla under both accepted designs,
 * then proves each invariant is load-bearing: every mutant weakens one rule
 * of the contract, and the checker must find each invariant that rule
 * protects violated when it is the only one checked.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check } from "everystate";
import { describe, expect, it } from "vitest";

import {
  OWNERSHIP_INVARIANTS,
  selectInvariants,
} from "./connection-ownership-trace";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_MODULES = {
  ConnectionOwnership: readFileSync(
    path.join(SPEC_DIR, "ConnectionOwnership.tla"),
    "utf8",
  ),
};
const DESIGN_CONFIGS = {
  wait: "ConnectionOwnership.cfg",
  refuse: "ConnectionOwnershipRefuse.cfg",
} as const;
type Design = keyof typeof DESIGN_CONFIGS;
const DESIGNS = Object.keys(DESIGN_CONFIGS) as Design[];

function readConfig(design: Design): string {
  return readFileSync(path.join(SPEC_DIR, DESIGN_CONFIGS[design]), "utf8");
}

function withMutant(config: string, mutant: string): string {
  return config.replace(/Mutant = "none"/, `Mutant = "${mutant}"`);
}

function checkSpec(config: string) {
  return check({ root: "ConnectionOwnership", modules: SPEC_MODULES, config })
    .result;
}

/** What a frame that does not hold its connection lets a sibling do. */
const UNHELD_FRAME = [
  "NoForeignStatement",
  "NoNestedBegin",
  "KnownOutcome",
  "OwnOutcome",
  "Atomic",
] as const;

type MutantExpectation = Readonly<{
  mutant: string;
  designs: readonly Design[];
  violates: readonly string[];
}>;

const MUTANTS: readonly MutantExpectation[] = [
  {
    mutant: "per-statement-queue",
    designs: DESIGNS,
    violates: UNHELD_FRAME,
  },
  {
    mutant: "release-before-commit",
    designs: DESIGNS,
    violates: UNHELD_FRAME,
  },
  {
    mutant: "direct-bypasses-queue",
    designs: DESIGNS,
    violates: ["NoForeignStatement", "Atomic"],
  },
  {
    mutant: "shutdown-bypasses-queue",
    designs: DESIGNS,
    violates: ["ShutdownOutsideFrame"],
  },
  {
    mutant: "dispatch-after-shutdown",
    designs: DESIGNS,
    violates: ["NoForeignStatement", "ShutdownOutsideFrame"],
  },
  { mutant: "reentry-waits", designs: ["wait"], violates: ["NoSelfWait"] },
];

describe("ConnectionOwnership spec", () => {
  it("targets every ownership invariant with a violating mutant", () => {
    const covered = new Set(MUTANTS.flatMap((mutant) => mutant.violates));
    expect(covered).toEqual(new Set(OWNERSHIP_INVARIANTS));
  });

  for (const design of DESIGNS) {
    it(`holds every invariant under the ${design} design`, () => {
      const result = checkSpec(readConfig(design));
      expect(result).toMatchObject({ status: "ok", queue: 0 });
      expect(result.distinct).toBeGreaterThan(1000);
    });
  }

  for (const { mutant, designs, violates } of MUTANTS) {
    for (const design of designs) {
      for (const invariant of violates) {
        it(`catches mutant ${mutant} under ${design} with ${invariant}`, () => {
          const result = checkSpec(
            selectInvariants(withMutant(readConfig(design), mutant), [
              invariant,
            ]),
          );
          expect({ status: result.status, name: result.name }).toEqual({
            status: "invariant",
            name: invariant,
          });
        });
      }
    }
  }
});
