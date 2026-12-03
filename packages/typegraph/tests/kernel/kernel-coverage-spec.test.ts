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
    edges: 3795,
    noRecovery: 359,
  },
  pg: {
    config: "TransactionSessionPg.cfg",
    full: 692,
    projected: 362,
    edges: 4883,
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
    it(`pins full, projected, and edge counts on ${engine}`, () => {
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
      expect(full.generated - 1).toBe(pins.edges);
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
