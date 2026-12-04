/** Spec-side KT-1 pins. Mutation: omit lostRecovery from the history key: full VIEW falls to 359/548. */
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
  KernelCoverage: readFileSync(
    path.join(SPEC_DIR, "KernelCoverage.tla"),
    "utf8",
  ),
};
const HISTORY = [
  "partial",
  "lateFail",
  "misadmit",
  "needless",
  "deadStmt",
  "overlap",
  "undrained",
  "lostRecovery",
  "stray",
] as const;
const NEVER = [
  "misadmit",
  "needless",
  "deadStmt",
  "overlap",
  "undrained",
  "stray",
] as const;
const ENGINE_PINS = {
  sqlite: {
    config: "TransactionSession.cfg",
    full: 503,
    projected: 235,
    generated: 3796,
    edges: 3588,
    duplicates: { CallEnd: 174, Reject: 33 },
    noRecovery: 359,
  },
  pg: {
    config: "TransactionSessionPg.cfg",
    full: 692,
    projected: 362,
    generated: 4884,
    edges: 4543,
    duplicates: { CallEnd: 294, Reject: 46 },
    noRecovery: 548,
  },
} as const;

function configFor(engine: keyof typeof ENGINE_PINS): string {
  return readFileSync(path.join(SPEC_DIR, ENGINE_PINS[engine].config), "utf8");
}

function probeCheck(config: string, probe: string, view?: string) {
  const modules = {
    ...MODULES,
    Probe: `---- MODULE Probe ----\nEXTENDS KernelCoverage\n${probe}\n====\n`,
  };
  return check({
    root: "Probe",
    modules,
    config: `${config}${view === undefined ? "" : `\nVIEW ${view}\n`}`,
  }).result;
}

describe("KernelCoverage spec (KT-1)", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    const pins = ENGINE_PINS[engine];
    it(`pins full, projected and generated counts on ${engine}`, () => {
      const config = configFor(engine);
      const full = check({
        root: "KernelCoverage",
        modules: MODULES,
        config,
      }).result;
      const projected = check({
        root: "KernelCoverage",
        modules: MODULES,
        config: `${config}\nVIEW StateView\n`,
      }).result;
      expect(full.status).toBe("ok");
      expect(projected.status).toBe("ok");
      expect(full.distinct).toBe(pins.full);
      expect(projected.distinct).toBe(pins.projected);
      expect(full.generated).toBe(pins.generated);
      expect(full.depth).toBe(10);
    });

    it(`catches lostRecovery history-key mutation on ${engine}`, () => {
      const projection = [
        "gen",
        "doomed",
        "cb",
        "call",
        "unit",
        "unitState",
        "tx",
        ...HISTORY.filter((flag) => flag !== "lostRecovery"),
      ];
      const result = probeCheck(
        configFor(engine),
        `NoRecovery == <<${projection.join(", ")}>>`,
        "NoRecovery",
      );
      expect(result.status).toBe("ok");
      expect(result.distinct).toBe(pins.noRecovery);
      expect(result.distinct).toBeLessThan(pins.full);
    });

    it(`pins the exact eight history vectors on ${engine}`, () => {
      const config = configFor(engine);
      for (const flag of NEVER) {
        const result = probeCheck(
          `${config}\nINVARIANT Never\n`,
          `Never == ~${flag}`,
        );
        expect(result.status).toBe("ok");
      }
      // The all-false vector is Init; everystate invariant probes cover successor states.
      const reached = new Set<string>(["000"]);
      for (let mask = 0; mask < 8; mask += 1) {
        const vector = ["partial", "lateFail", "lostRecovery"]
          .map(
            (flag, bit) => `${flag} = ${mask & (1 << bit) ? "TRUE" : "FALSE"}`,
          )
          .join(String.raw` /\ `);
        const result = probeCheck(
          `${config}\nINVARIANT NotThis\n`,
          `NotThis == ~(${vector})`,
        );
        if (result.status === "invariant")
          reached.add(mask.toString(2).padStart(3, "0"));
      }
      expect(reached).toEqual(
        new Set(["000", "001", "010", "011", "100", "101", "110", "111"]),
      );
    });

    it(`rejects minimal doom against KernelCoverage on ${engine}`, () => {
      const trace = [
        { action: "CallStart", params: ["c1"] },
        {
          action: "CallEnd",
          params: ["c1", "failure", "unknown"],
          state: { doomed: false },
        },
      ];
      expect(
        conform({
          root: "KernelCoverage",
          modules: MODULES,
          config: configFor(engine),
          trace,
        }).status,
      ).toBe("mismatch");
      expect(
        conform({
          root: "TransactionSession",
          modules: MODULES,
          config: configFor(engine),
          trace,
        }).status,
      ).toBe("conforms");
    });
  }
});

// The spec-only driver uses the same alphabet and dedup key as KT-1, and
// independently recomputes history on every enabled edge.
import { edgeLabel, exploreSpecGraph } from "./spec-state-graph";

describe("KT-1 spec-side graph driver", () => {
  it("renders action instances with the dump alphabet", () => {
    expect(edgeLabel("CallStart", ["c1"])).toBe("CallStart(c1)");
    expect(edgeLabel("CallEnd", ["c1", "ok", "yes"])).toBe(
      'CallEnd(c1,"ok","yes")',
    );
    expect(edgeLabel("Settle", ["returned"])).toBe('Settle("returned")');
    expect(edgeLabel("EngineEnded")).toBe("EngineEnded");
  });
  for (const engine of ["sqlite", "pg"] as const) {
    it(`checks ${engine} native dump integrity`, () => {
      const graph = exploreSpecGraph(engine);
      const pins = ENGINE_PINS[engine];
      expect(graph.fullStates).toBe(pins.full);
      expect(graph.projectedStates).toBe(pins.projected);
      expect(graph.edges).toBe(pins.edges);
      expect(graph.generated).toBe(pins.generated);
      expect(graph.generated - 1 - graph.edges).toBe(
        Object.values(pins.duplicates).reduce(
          (total, count) => total + count,
          0,
        ),
      );
      expect(graph.duplicates).toEqual(pins.duplicates);
      expect(graph.histories.size).toBe(8);
    }, 45_000);
  }
});

const SPEC_MUTANTS = [
  ["admit-when-doomed", "NoMisadmission"],
  ["admit-after-settle", "NoMisadmission"],
  ["ignore-engine-abort", "NoMisadmission"],
  ["open-unit-beside-sibling", "NoUnitBesideSibling"],
  ["ignore-recovery-failure", "NoCommitAfterFailedRecovery"],
  ["ignore-partial-write", "NoPartialCommit"],
  ["ignore-late-failure", "NoCommitAfterLateFailure"],
  ["doom-refusals", "NoNeedlessDoom"],
  ["skip-drain", "DrainBeforeSettle"],
  ["release-with-pending", "NoStrayCommit"],
  ["swallow-row-failure", "NoStrayCommit"],
] as const;

describe("KernelCoverage named spec mutants", () => {
  for (const engine of ["sqlite", "pg"] as const) {
    for (const [mutant, invariant] of SPEC_MUTANTS) {
      it(`${engine} ${mutant} violates ${invariant}`, () => {
        const config = configFor(engine).replace(
          'Mutant = "none"',
          `Mutant = "${mutant}"`,
        );
        const result = check({
          root: "KernelCoverage",
          modules: MODULES,
          config,
        }).result;
        expect({ status: result.status, name: result.name }).toEqual({
          status: "invariant",
          name: invariant,
        });
      });
    }
  }
});
