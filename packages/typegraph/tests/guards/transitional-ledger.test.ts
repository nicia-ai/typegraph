/**
 * In-repo transitional ledger and final-stage gate (`l-final-gate.py` semantics).
 *
 * Default mode (TYPEGRAPH_LEDGER_STAGE unset):
 * - Validates `transitional-ledger.yaml` structure (unique ids, owner, stage,
 *   single-line reason, parseable removal check).
 * - Enforces `baseline === floor + sum(row.count)` across every ratchet family
 *   in `ratchet-baselines.json` and `statement-site-ledger.json`, and refuses
 *   unknown family references.
 * - Fails any row whose removal check ALREADY passes (stale row).
 *
 * Final-stage mode (`TYPEGRAPH_LEDGER_STAGE=L` or `TYPEGRAPH_LEDGER_STAGE=C7`):
 * - Stage `L`: defers only rows whose owner matches `later_than_L`; runs every
 *   other row's removal check and fails on any open row or non-deferred family
 *   above its floor.
 * - Stage `C7`: nothing is deferred; the ledger must be empty and every family
 *   must be at or below its floor.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { assertPerfLedgerOwners } from "../../scripts/perf-counts/ledger-owner";
import {
  evaluateTransitionalLedger,
  loadRatchetBaselines,
  loadTransitionalLedger,
  resolveLedgerStageFromEnv,
  validateFloorsWithinBase,
  validateRawFloorsWithinBase,
  writeRatchetBaselines,
  writeTransitionalLedger,
} from "./ratchet-helper";

/**
 * Frozen Phase 0 RAW_STATEMENT_TARGET_BASELINE ceilings (M0 / batch 8, before
 * any C6b lane).
 *
 * Changing PHASE0_RAW_BASE is a design decision, not a routine ratchet update:
 * committed `raw:*` floors in `ratchet-baselines.json` must stay at or below
 * these ceilings so C7 floors cannot be raised silently alongside baselines.
 */
const PHASE0_RAW_BASE: Readonly<Record<string, number>> = {
  "raw:operations/edge": 9,
  "raw:operations/node": 7,
  "raw:operations/composition": 15,
  "raw:operations/write": 2,
  "raw:recorded-capture": 22,
  "raw:claims": 16,
  "raw:search-sync": 0,
  "raw:collections": 0,
  "raw:store": 16,
};

/**
 * Frozen Phase 0 bundle-access BASE ceilings (mirroring `l-final-gate.py`'s
 * `guarded_claim_access`: `DEFERRED_LIVE_TOTAL <= 253` and
 * `TOTAL_ROW_COUNT <= 428`).
 *
 * Changing PHASE0_BUNDLE_ACCESS_BASE is a design decision, not a routine
 * ratchet update: committed floors in `ratchet-baselines.json` must stay at or
 * below these ceilings so floors cannot be raised silently alongside baselines.
 */
const PHASE0_BUNDLE_ACCESS_BASE: Readonly<Record<string, number>> = {
  "bundle-access:deferred-live-total": 253,
  "bundle-access:total-rows": 428,
};

const EXPECTED_LATER_THAN_L: readonly string[] = [
  "K1-4",
  "K1-5",
  "K1-6",
  "K2b-2",
  "C7",
  "R1",
  "R3",
  "R4",
  "R5",
  "R6",
];

function evaluateCommittedLedger(
  stage?: ReturnType<typeof resolveLedgerStageFromEnv>,
): ReturnType<typeof evaluateTransitionalLedger> {
  const stageOptions = stage === undefined ? {} : { stage };
  const instructionRows = loadTransitionalLedger().rows.filter((row) =>
    /^perf:(?:claim|node-create|node-update)-h[01]:instructions$/.test(
      row.family,
    ),
  );
  if (instructionRows.length === 0)
    return evaluateTransitionalLedger(stageOptions);
  // Instruction rows cover a paired rise of any size and never go stale by
  // design: there is no stored instruction floor to compare against.
  const fixtureDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "perf-ledger-accounting-"),
  );
  try {
    const baselinesPath = path.join(fixtureDirectory, "baselines.json");
    const families = { ...loadRatchetBaselines().families };
    for (const row of instructionRows) {
      const previous = families[row.family];
      families[row.family] = {
        floor: 0,
        baseline: (previous?.baseline ?? 0) + row.count,
      };
    }
    writeRatchetBaselines({ families }, baselinesPath);
    return evaluateTransitionalLedger({
      ...stageOptions,
      paths: { baselinesPath },
    });
  } finally {
    fs.rmSync(fixtureDirectory, { recursive: true, force: true });
  }
}

describe("transitional ledger", () => {
  it("keeps the recorded control frame check stable across line shifts", () => {
    const row = loadTransitionalLedger().rows.find(
      (entry) => entry.id === "k1-4-recorded-control-no-binding-frame",
    );
    expect(row?.removal.kind).toBe("pattern-absent");
    if (row?.removal.kind !== "pattern-absent")
      throw new Error("missing recorded control frame check");
    const frame = new RegExp(row.removal.pattern);
    for (const line of [830, 831, 832]) {
      expect(
        frame.test(
          `at recordedControlStatementTarget (src/store/recorded-capture.ts:${line})`,
        ),
      ).toBe(true);
    }
  });

  it("parses cleanly with valid structure, later_than_L lanes, and row accounting", () => {
    const ledger = loadTransitionalLedger();
    expect(() => {
      assertPerfLedgerOwners(ledger.rows);
    }).not.toThrow();
    expect(ledger.version).toBe(1);
    expect(ledger.later_than_L).toEqual(EXPECTED_LATER_THAN_L);

    const evaluation = evaluateCommittedLedger();
    expect(evaluation.accountingErrors).toEqual([]);
  });

  it("accepts only an R recovery lane as a perf row owner", () => {
    const row = { id: "perf-rise", family: "perf:claim-h1:calls", owner: "L" };
    expect(() => {
      assertPerfLedgerOwners([row]);
    }).toThrow("perf-rise:L");
    expect(() => {
      assertPerfLedgerOwners([{ ...row, owner: "R2" }]);
    }).not.toThrow();
  });

  it("accepts an instruction ledger family without a stored instruction baseline", () => {
    const ledger = loadTransitionalLedger();
    const family = "perf:claim-h0:instructions";
    const instructionRow = {
      id: "instruction-rise",
      family,
      count: 1,
      owner: "R2",
      stage: "L" as const,
      reason: "A measured instruction rise is assigned for recovery",
      removal: { kind: "family-at-or-below-floor" as const, family },
    };
    const fixtureDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "perf-ledger-"),
    );
    try {
      const ledgerPath = path.join(fixtureDirectory, "ledger.yaml");
      const baselinesPath = path.join(fixtureDirectory, "baselines.json");
      writeTransitionalLedger(
        { ...ledger, rows: [...ledger.rows, instructionRow] },
        ledgerPath,
      );
      // The G0 accounting helper needs an entry for every row. Its fixture
      // entry is synthesized here; the committed baseline keeps 24 perf cells.
      const baselines = loadRatchetBaselines();
      writeRatchetBaselines(
        {
          families: {
            ...baselines.families,
            [family]: { floor: 0, baseline: 1 },
          },
        },
        baselinesPath,
      );
      expect(
        evaluateTransitionalLedger({ paths: { ledgerPath, baselinesPath } })
          .accountingErrors,
      ).toEqual([]);
      expect(baselines.families[family]).toBeUndefined();
    } finally {
      fs.rmSync(fixtureDirectory, { recursive: true, force: true });
    }
  });

  it("pins every raw:* floor at or below the frozen Phase 0 BASE", () => {
    const baselines = loadRatchetBaselines();
    expect(validateRawFloorsWithinBase(baselines, PHASE0_RAW_BASE)).toEqual([]);
  });

  it("pins bundle-access BASE floors at or below the frozen Phase 0 ceilings", () => {
    const baselines = loadRatchetBaselines();
    expect(
      validateFloorsWithinBase(baselines, PHASE0_BUNDLE_ACCESS_BASE),
    ).toEqual([]);
  });

  it("requires a typecheck removal check on the c6b-carries row when present", () => {
    const ledger = loadTransitionalLedger();
    const carryRow = ledger.rows.find(
      (row) => row.id === "c6b-carries-and-legacy-arm",
    );
    if (carryRow === undefined) return;
    const checks =
      carryRow.removal.kind === "all" ?
        carryRow.removal.checks
      : [carryRow.removal];
    expect(checks.some((check) => check.kind === "typecheck")).toBe(true);
  });

  it("contains no stale rows whose removal check already passes", () => {
    const evaluation = evaluateCommittedLedger();
    expect(evaluation.staleRows).toEqual([]);
  });

  it("defers the E-core proof arm at L and reports it at C7", () => {
    const ledger = loadTransitionalLedger();
    const row = ledger.rows.find(
      (entry) => entry.id === "e-core-legacy-proof-arm",
    );
    expect(row).toMatchObject({ owner: "K2b-2", stage: "C7" });
    if (row === undefined) return;
    const fixtureDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "typegraph-ledger-stage-"),
    );
    try {
      const ledgerPath = path.join(
        fixtureDirectory,
        "transitional-ledger.yaml",
      );
      writeTransitionalLedger({ ...ledger, rows: [row] }, ledgerPath);
      const paths = { ledgerPath };
      expect(
        evaluateTransitionalLedger({ stage: "L", paths }).deferredRows,
      ).toEqual(
        expect.arrayContaining([
          expect.stringContaining("e-core-legacy-proof-arm"),
        ]),
      );
      expect(
        evaluateTransitionalLedger({ stage: "C7", paths }).stageFailures.map(
          (failure) => failure.id,
        ),
      ).toContain("e-core-legacy-proof-arm");
    } finally {
      fs.rmSync(fixtureDirectory, { recursive: true, force: true });
    }
  });

  it("reports BoundarySource at L and defers enterRootOperation until C7", () => {
    const ledger = loadTransitionalLedger();
    const boundary = ledger.rows.find(
      (row) => row.id === "boundary-source-union",
    );
    const rootHelper = ledger.rows.find(
      (row) => row.id === "enter-root-operation-helper",
    );
    expect(boundary).toMatchObject({ owner: "L", stage: "L" });
    expect(rootHelper).toMatchObject({ owner: "K2b-2", stage: "C7" });
    if (boundary === undefined || rootHelper === undefined) return;
    const fixtureDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "typegraph-ledger-stage-"),
    );
    try {
      const ledgerPath = path.join(
        fixtureDirectory,
        "transitional-ledger.yaml",
      );
      writeTransitionalLedger(
        { ...ledger, rows: [boundary, rootHelper] },
        ledgerPath,
      );
      const paths = { ledgerPath };
      const atL = evaluateTransitionalLedger({ stage: "L", paths });
      expect(atL.stageFailures.map((failure) => failure.id)).toContain(
        boundary.id,
      );
      expect(atL.deferredRows).toEqual(
        expect.arrayContaining([expect.stringContaining(rootHelper.id)]),
      );
      const atC7 = evaluateTransitionalLedger({ stage: "C7", paths });
      expect(atC7.stageFailures.map((failure) => failure.id)).toEqual(
        expect.arrayContaining([boundary.id, rootHelper.id]),
      );
    } finally {
      fs.rmSync(fixtureDirectory, { recursive: true, force: true });
    }
  });

  it(
    "honors TYPEGRAPH_LEDGER_STAGE=L|C7 final-stage semantics when set",
    { timeout: 300_000 },
    () => {
      const stage = resolveLedgerStageFromEnv();
      if (stage === undefined) return;

      const evaluation = evaluateCommittedLedger(stage);
      expect(evaluation.accountingErrors).toEqual([]);
      const formattedRowFailures = evaluation.stageFailures.map(
        (failure) =>
          `[${failure.id}] (owner ${failure.owner}, stage ${failure.stage}): ${failure.failures.join("; ")}`,
      );
      expect(formattedRowFailures).toEqual([]);
      expect(evaluation.floorFailures).toEqual([]);
    },
  );
});
