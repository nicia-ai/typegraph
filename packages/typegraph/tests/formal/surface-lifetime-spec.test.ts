/**
 * Model-checks specs/SurfaceLifetime.tla under both accepted designs, then
 * proves each invariant is load-bearing: every mutant weakens one rule of
 * the contract, and the checker must find each invariant that rule protects
 * violated when it is the only one checked. It also pins the reason the
 * reuse design exists: building per write cannot bound evidence mints.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check } from "everystate";
import { describe, expect, it } from "vitest";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_MODULES = {
  SurfaceLifetime: readFileSync(
    path.join(SPEC_DIR, "SurfaceLifetime.tla"),
    "utf8",
  ),
};
const DESIGN_CONFIGS = {
  "per-write": "SurfaceLifetimePerWrite.cfg",
  reuse: "SurfaceLifetime.cfg",
} as const;
type Design = keyof typeof DESIGN_CONFIGS;
const DESIGNS = Object.keys(DESIGN_CONFIGS) as Design[];
const BOUNDED_WORK_INVARIANT = "MintsOncePerBase";

function readConfig(design: Design): string {
  return readFileSync(path.join(SPEC_DIR, DESIGN_CONFIGS[design]), "utf8");
}

function withMutant(config: string, mutant: string): string {
  return config.replace(/Mutant = "none"/, `Mutant = "${mutant}"`);
}

function onlyInvariant(config: string, invariant: string): string {
  const kept = config
    .split("\n")
    .filter((line) => !line.startsWith("INVARIANT "));
  const deadlockLine = kept.findIndex((line) =>
    line.startsWith("CHECK_DEADLOCK"),
  );
  return kept.toSpliced(deadlockLine, 0, `INVARIANT ${invariant}`).join("\n");
}

function checkSpec(config: string) {
  return check({ root: "SurfaceLifetime", modules: SPEC_MODULES, config })
    .result;
}

type MutantExpectation = Readonly<{
  mutant: string;
  designs: readonly Design[];
  violates: readonly string[];
}>;

const MUTANTS: readonly MutantExpectation[] = [
  {
    mutant: "surface-state-slot",
    designs: ["reuse"],
    violates: ["NoForeignDispatch"],
  },
  {
    mutant: "view-rebinds",
    designs: DESIGNS,
    violates: ["NoForeignDispatch"],
  },
  {
    mutant: "view-outlives-transaction",
    designs: DESIGNS,
    violates: ["NoForeignDispatch", "NoStrayDispatch"],
  },
  {
    mutant: "surface-for-custom-base",
    designs: ["reuse"],
    violates: ["CustomCodeIsKnown", "SurfaceOnlyForBundled"],
  },
  {
    mutant: "surface-for-custom-base",
    designs: ["per-write"],
    violates: ["CustomCodeIsKnown"],
  },
  {
    mutant: "evidence-follows-copy",
    designs: DESIGNS,
    violates: ["TrustOnlyByConstruction"],
  },
];

describe("SurfaceLifetime spec", () => {
  for (const design of DESIGNS) {
    it(`holds every invariant under the ${design} design`, () => {
      const result = checkSpec(readConfig(design));
      expect(result).toMatchObject({ status: "ok", queue: 0 });
      expect(result.distinct).toBeGreaterThan(1000);
    });
  }

  it("bounds evidence mints under reuse and cannot under per-write", () => {
    const result = checkSpec(
      onlyInvariant(readConfig("per-write"), BOUNDED_WORK_INVARIANT),
    );
    expect({ status: result.status, name: result.name }).toEqual({
      status: "invariant",
      name: BOUNDED_WORK_INVARIANT,
    });
  });

  for (const { mutant, designs, violates } of MUTANTS) {
    for (const design of designs) {
      for (const invariant of violates) {
        it(`catches mutant ${mutant} under ${design} with ${invariant}`, () => {
          const result = checkSpec(
            onlyInvariant(withMutant(readConfig(design), mutant), invariant),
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
