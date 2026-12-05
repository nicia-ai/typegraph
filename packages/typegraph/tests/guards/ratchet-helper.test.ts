/**
 * Unit tests for the shared ratchet and transitional-ledger helper.
 *
 * Exercises every invariant on isolated temporary fixtures without mutating
 * committed data files:
 * - rise without a ledger row fails naming the family and "add a ledger row"
 * - update mode never raises anything
 * - decrease fails in normal mode naming the exact update command
 * - decrease in update mode shrinks ledger rows first (LIFO), then the floor,
 *   and a subsequent normal-mode run passes
 * - accounting mismatches (`baseline !== floor + Σ row.count`), unknown
 *   families, and malformed rows (missing owner/stage/removal) fail loudly
 * - stale rows fail in default mode; stage L defers only `later_than_L`
 *   owners; stage C7 fails if any row remains or any family exceeds its floor
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertRatchetCounts,
  assertStatementSiteRatchet,
  evaluateTransitionalLedger,
  loadRatchetBaselines,
  loadTransitionalLedger,
  parseTransitionalLedger,
  serializeTransitionalLedger,
  type TransitionalLedger,
  UPDATE_COMMAND,
  writeRatchetBaselines,
  writeStatementSiteLedger,
  writeTransitionalLedger,
} from "./ratchet-helper";

const temporaryDirectories: string[] = [];

function createFixtureDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typegraph-ratchet-test-"));
  temporaryDirectories.push(dir);
  return dir;
}

function createFixturePaths(dir: string): Readonly<{
  baselinesPath: string;
  ledgerPath: string;
  statementSiteLedgerPath: string;
}> {
  return {
    baselinesPath: path.join(dir, "baselines.json"),
    ledgerPath: path.join(dir, "ledger.yaml"),
    statementSiteLedgerPath: path.join(dir, "statement-sites.json"),
  };
}

function emptyStatementSiteLedger(filePath: string): void {
  writeStatementSiteLedger({ files: {} }, filePath);
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("shared ratchet helper", () => {
  it("fails on a rise naming the family and instructing to add a ledger row (even in update mode)", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    writeRatchetBaselines(
      { families: { "raw:claims": { floor: 16, baseline: 16 } } },
      paths.baselinesPath,
    );
    writeTransitionalLedger(
      { version: 1, later_than_L: ["K2b-2"], rows: [] },
      paths.ledgerPath,
    );
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    expect(() => {
      assertRatchetCounts({ "raw:claims": 17 }, { paths });
    }).toThrow(/raw:claims.*add a ledger row/s);

    // Update mode MUST NEVER raise anything.
    expect(() => {
      assertRatchetCounts({ "raw:claims": 17 }, { paths, updateMode: true });
    }).toThrow(/raw:claims.*add a ledger row/s);
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:claims"],
    ).toEqual({ floor: 16, baseline: 16 });
  });

  it("fails on a decrease in normal mode with the exact update command, then tightens in update mode (rows LIFO first, then floor)", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    writeRatchetBaselines(
      { families: { "raw:store": { floor: 16, baseline: 19 } } },
      paths.baselinesPath,
    );
    const initialLedger: TransitionalLedger = {
      version: 1,
      later_than_L: ["K2b-2"],
      rows: [
        {
          id: "row-first",
          family: "raw:store",
          count: 1,
          owner: "L",
          stage: "L",
          reason: "first temporary rise",
          removal: { kind: "family-at-or-below-floor", family: "raw:store" },
        },
        {
          id: "row-second",
          family: "raw:store",
          count: 2,
          owner: "L",
          stage: "L",
          reason: "second temporary rise",
          removal: { kind: "family-at-or-below-floor", family: "raw:store" },
        },
      ],
    };
    writeTransitionalLedger(initialLedger, paths.ledgerPath);
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    // Normal mode rejects the decrease with the exact update command.
    expect(() => {
      assertRatchetCounts({ "raw:store": 18 }, { paths });
    }).toThrow(UPDATE_COMMAND);

    // Update mode shrinks the newest row (row-second: 2 -> 1) first.
    assertRatchetCounts({ "raw:store": 18 }, { paths, updateMode: true });
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:store"],
    ).toEqual({ floor: 16, baseline: 18 });
    expect(
      loadTransitionalLedger(paths.ledgerPath).rows.map((row) => ({
        id: row.id,
        count: row.count,
      })),
    ).toEqual([
      { id: "row-first", count: 1 },
      { id: "row-second", count: 1 },
    ]);

    // Re-running normal mode at 18 now passes.
    expect(() => {
      assertRatchetCounts({ "raw:store": 18 }, { paths });
    }).not.toThrow();

    // Shrinking further past all ledger rows (18 -> 14) deletes both rows and lowers the floor (16 -> 14).
    assertRatchetCounts({ "raw:store": 14 }, { paths, updateMode: true });
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:store"],
    ).toEqual({ floor: 14, baseline: 14 });
    expect(loadTransitionalLedger(paths.ledgerPath).rows).toEqual([]);
    expect(() => {
      assertRatchetCounts({ "raw:store": 14 }, { paths });
    }).not.toThrow();
  });

  it("enforces baseline == floor + sum(row.count) and rejects unknown families and malformed rows", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    writeRatchetBaselines(
      { families: { "raw:claims": { floor: 16, baseline: 17 } } },
      paths.baselinesPath,
    );
    writeTransitionalLedger(
      { version: 1, later_than_L: ["K2b-2"], rows: [] },
      paths.ledgerPath,
    );
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    // Mismatch: baseline 17 != floor 16 + 0 rows.
    const mismatchEval = evaluateTransitionalLedger({
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(mismatchEval.accountingErrors).toHaveLength(1);
    expect(mismatchEval.accountingErrors[0]).toContain("raw:claims");
    expect(() => {
      assertRatchetCounts({ "raw:claims": 17 }, { paths });
    }).toThrow(/baseline \(17\) !== floor \(16\)/);

    // Unknown family in ledger row.
    writeRatchetBaselines(
      { families: { "raw:claims": { floor: 16, baseline: 16 } } },
      paths.baselinesPath,
    );
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K2b-2"],
        rows: [
          {
            id: "bad-family",
            family: "raw:does-not-exist",
            count: 1,
            owner: "L",
            stage: "L",
            reason: "unknown family test",
            removal: {
              kind: "family-at-or-below-floor",
              family: "raw:does-not-exist",
            },
          },
        ],
      },
      paths.ledgerPath,
    );
    const unknownFamilyEval = evaluateTransitionalLedger({
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(
      unknownFamilyEval.accountingErrors.some((message) =>
        message.includes("raw:does-not-exist"),
      ),
    ).toBe(true);

    // Malformed rows (missing owner, bad stage, missing removal).
    const validBase: TransitionalLedger = {
      version: 1,
      later_than_L: ["K2b-2"],
      rows: [],
    };
    expect(() =>
      parseTransitionalLedger(
        serializeTransitionalLedger({
          ...validBase,
          rows: [
            {
              id: "missing-owner",
              family: "none",
              count: 0,
              owner: "",
              stage: "L",
              reason: "no owner",
              removal: {
                kind: "pattern-absent",
                pattern: "foo",
                paths: ["src"],
              },
            },
          ],
        }),
      ),
    ).toThrow(/owner/);

    expect(() =>
      parseTransitionalLedger(
        `version: 1\nlater_than_L: []\nrows:\n  - id: bad-stage\n    family: none\n    count: 0\n    owner: L\n    stage: M9\n    reason: bad stage\n    removal:\n      kind: pattern-absent\n      pattern: foo\n      paths: [src]\n`,
      ),
    ).toThrow(/stage/);

    expect(() =>
      parseTransitionalLedger(
        `version: 1\nlater_than_L: []\nrows:\n  - id: no-removal\n    family: none\n    count: 0\n    owner: L\n    stage: L\n    reason: missing removal\n`,
      ),
    ).toThrow(/removal/);
  });

  it("flags stale rows in default mode, defers only later_than_L at stage L, and requires empty ledger at stage C7", () => {
    const dir = createFixtureDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "sample.ts"),
      "export const liveMarker = true;\n",
      "utf8",
    );

    const paths = createFixturePaths(dir);
    writeRatchetBaselines({ families: {} }, paths.baselinesPath);
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    // Stale row: pattern is ALREADY absent from src.
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K2b-2"],
        rows: [
          {
            id: "already-gone",
            family: "none",
            count: 0,
            owner: "L",
            stage: "L",
            reason: "already removed interim marker",
            removal: {
              kind: "pattern-absent",
              pattern: "neverPresentMarker",
              paths: ["src"],
            },
          },
        ],
      },
      paths.ledgerPath,
    );
    const staleEval = evaluateTransitionalLedger({
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(staleEval.staleRows).toHaveLength(1);
    expect(staleEval.staleRows[0]).toContain("already-gone");

    // Live K2b-2 row only: passes default mode, is DEFERRED at stage L, and FAILS at stage C7.
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K2b-2"],
        rows: [
          {
            id: "deferred-k2b2",
            family: "none",
            count: 0,
            owner: "K2b-2",
            stage: "C7",
            reason: "still present interim marker owned by K2b-2",
            removal: {
              kind: "pattern-absent",
              pattern: "liveMarker",
              paths: ["src"],
            },
          },
        ],
      },
      paths.ledgerPath,
    );

    const defaultEval = evaluateTransitionalLedger({
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(defaultEval.accountingErrors).toEqual([]);
    expect(defaultEval.staleRows).toEqual([]);

    const stageLEval = evaluateTransitionalLedger({
      stage: "L",
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(stageLEval.deferredRows).toHaveLength(1);
    expect(stageLEval.stageFailures).toEqual([]);
    expect(stageLEval.floorFailures).toEqual([]);

    const stageC7Eval = evaluateTransitionalLedger({
      stage: "C7",
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(stageC7Eval.deferredRows).toEqual([]);
    expect(stageC7Eval.stageFailures).toHaveLength(1);
    expect(stageC7Eval.stageFailures[0]?.id).toBe("deferred-k2b2");
  });

  it("enforces identical ratchet semantics on statement-site ledger counts", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    writeRatchetBaselines({ families: {} }, paths.baselinesPath);
    writeTransitionalLedger(
      { version: 1, later_than_L: ["K2b-2"], rows: [] },
      paths.ledgerPath,
    );
    writeStatementSiteLedger(
      {
        files: {
          "src/store/example.ts": {
            floor: { s: 2, p: 0, d: 0, o: 1, v: 0, b: 3 },
            baseline: { s: 2, p: 0, d: 0, o: 1, v: 0, b: 3 },
          },
        },
      },
      paths.statementSiteLedgerPath,
    );

    const raised = new Map([
      ["src/store/example.ts", { s: 3, p: 0, d: 0, o: 1, v: 0, b: 3 }],
    ]);
    expect(() => {
      assertStatementSiteRatchet(raised, { paths });
    }).toThrow(/statement-site:src\/store\/example\.ts#s.*add a ledger row/);

    const decreased = new Map([
      ["src/store/example.ts", { s: 1, p: 0, d: 0, o: 1, v: 0, b: 3 }],
    ]);
    expect(() => {
      assertStatementSiteRatchet(decreased, { paths });
    }).toThrow(UPDATE_COMMAND);

    assertStatementSiteRatchet(decreased, { paths, updateMode: true });
    expect(() => {
      assertStatementSiteRatchet(decreased, { paths });
    }).not.toThrow();
  });
});
