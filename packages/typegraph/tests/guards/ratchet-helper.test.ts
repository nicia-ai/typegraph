/**
 * Unit tests for the shared ratchet and transitional-ledger helper.
 *
 * Exercises every invariant on isolated temporary fixtures without mutating
 * committed data files:
 * - rise without a ledger row fails naming the family and "add a ledger row"
 * - update mode never raises anything
 * - decrease fails in normal mode naming the exact update command
 * - decrease in update mode shrinks only attributed ledger rows, then the floor,
 *   and a subsequent normal-mode run passes
 * - accounting mismatches (`baseline !== floor + Σ row.count`), unknown
 *   families, and malformed rows (missing owner/stage/removal) fail loudly
 * - stale rows fail in default mode; stage L defers only `later_than_L`
 *   owners; stage C7 fails if any row remains or any family exceeds its floor
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { format, resolveConfig } from "prettier";
import { afterEach, describe, expect, it } from "vitest";

import { writePerfDetails } from "../../scripts/perf-counts/write-details";
import {
  assertRatchetCount,
  assertRatchetCounts,
  assertStatementSiteRatchet,
  evaluateTransitionalLedger,
  loadRatchetBaselines,
  loadTransitionalLedger,
  parseTransitionalLedger,
  serializeTransitionalLedger,
  type TransitionalLedger,
  UPDATE_COMMAND,
  validateFloorsWithinBase,
  validateRawFloorsWithinBase,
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

describe("update JSON writers", () => {
  it.each([
    [
      "perf details",
      (filePath: string) => {
        writePerfDetails({ sample: { byteBatches: [1, 2, 3] } }, filePath);
      },
    ],
    [
      "ratchet baselines",
      (filePath: string) => {
        writeRatchetBaselines(
          { families: { "sample:long-family": { floor: 1, baseline: 2 } } },
          filePath,
        );
      },
    ],
    [
      "statement site ledger",
      (filePath: string) => {
        writeStatementSiteLedger(
          {
            files: {
              "src/example.ts": {
                floor: { s: 1, p: 2, d: 3, o: 4, v: 5, b: 6 },
                baseline: { s: 1, p: 2, d: 3, o: 4, v: 5, b: 6 },
              },
            },
          },
          filePath,
        );
      },
    ],
  ] as const)("matches Prettier for %s", async (_name, write) => {
    const filePath = path.join(createFixtureDir(), "sample.json");
    write(filePath);
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const config = await resolveConfig(path.join(repoRoot, "sample.json"));
    const output = fs.readFileSync(filePath, "utf8");
    expect(output).toBe(
      await format(JSON.stringify(JSON.parse(output)), {
        ...config,
        parser: "json",
      }),
    );
  });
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
      assertRatchetCounts({ "raw:claims": 17 }, { paths, updateMode: true });
    }).toThrow(/raw:claims.*add a ledger row/s);

    // Update mode MUST NEVER raise anything.
    expect(() => {
      assertRatchetCounts({ "raw:claims": 17 }, { paths, updateMode: true });
    }).toThrow(/raw:claims.*add a ledger row/s);
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:claims"],
    ).toEqual({ floor: 16, baseline: 16 });
  });

  it("refuses a two-row decrease without attribution, then shrinks only named rows", () => {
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
      assertRatchetCounts({ "raw:store": 18 }, { paths, updateMode: false });
    }).toThrow(UPDATE_COMMAND);

    const originalLedger = fs.readFileSync(paths.ledgerPath, "utf8");
    expect(() => {
      assertRatchetCounts({ "raw:store": 18 }, { paths, updateMode: true });
    }).toThrow(
      /measured decrease 1.*row-first.*owner L.*count 1.*removal.*row-second.*TYPEGRAPH_RATCHET_ATTRIBUTE=raw:store=<row-id>/s,
    );
    expect(fs.readFileSync(paths.ledgerPath, "utf8")).toBe(originalLedger);
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:store"],
    ).toEqual({ floor: 16, baseline: 19 });

    process.env["TYPEGRAPH_RATCHET_ATTRIBUTE"] = "raw:store=row-first";
    try {
      assertRatchetCounts({ "raw:store": 18 }, { paths, updateMode: true });
    } finally {
      delete process.env["TYPEGRAPH_RATCHET_ATTRIBUTE"];
    }
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:store"],
    ).toEqual({ floor: 16, baseline: 18 });
    expect(
      loadTransitionalLedger(paths.ledgerPath).rows.map((row) => ({
        id: row.id,
        count: row.count,
      })),
    ).toEqual([{ id: "row-second", count: 2 }]);

    // Re-running normal mode at 18 now passes.
    expect(() => {
      assertRatchetCounts({ "raw:store": 18 }, { paths, updateMode: false });
    }).not.toThrow();

    // The remaining sole row shrinks, then the floor.
    assertRatchetCounts({ "raw:store": 14 }, { paths, updateMode: true });
    expect(
      loadRatchetBaselines(paths.baselinesPath).families["raw:store"],
    ).toEqual({ floor: 14, baseline: 14 });
    expect(loadTransitionalLedger(paths.ledgerPath).rows).toEqual([]);
    expect(() => {
      assertRatchetCounts({ "raw:store": 14 }, { paths, updateMode: false });
    }).not.toThrow();
  });

  it("keeps quoted reason and pattern values byte-identical when a row count changes", () => {
    const paths = createFixturePaths(createFixtureDir());
    writeRatchetBaselines(
      { families: { "raw:quoted": { floor: 2, baseline: 4 } } },
      paths.baselinesPath,
    );
    const original =
      'version: 1\nlater_than_L: []\nrows:\n  - id: quoted\n    family: raw:quoted\n    count: 2\n    owner: L\n    stage: L\n    reason: "quoted: reason"\n    removal:\n      kind: pattern-absent\n      pattern: "quoted: pattern"\n      paths: [src/example.ts]\n';
    fs.writeFileSync(paths.ledgerPath, original);
    assertRatchetCount("raw:quoted", 3, { paths, updateMode: true });
    expect(fs.readFileSync(paths.ledgerPath, "utf8")).toBe(
      original.replace("count: 2", "count: 1"),
    );
  });

  it("lowers the floor for a family with no rows while another family refuses attribution", () => {
    const paths = createFixturePaths(createFixtureDir());
    writeRatchetBaselines(
      {
        families: {
          "raw:free": { floor: 3, baseline: 3 },
          "raw:busy": { floor: 1, baseline: 3 },
        },
      },
      paths.baselinesPath,
    );
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: [],
        rows: [
          {
            id: "first",
            family: "raw:busy",
            count: 1,
            owner: "L",
            stage: "L",
            reason: "first",
            removal: { kind: "family-at-or-below-floor", family: "raw:busy" },
          },
          {
            id: "second",
            family: "raw:busy",
            count: 1,
            owner: "L",
            stage: "L",
            reason: "second",
            removal: { kind: "family-at-or-below-floor", family: "raw:busy" },
          },
        ],
      },
      paths.ledgerPath,
    );
    expect(() => {
      assertRatchetCounts(
        { "raw:free": 2, "raw:busy": 2 },
        { paths, updateMode: true },
      );
    }).toThrow("TYPEGRAPH_RATCHET_ATTRIBUTE");
    expect(loadRatchetBaselines(paths.baselinesPath).families).toEqual({
      "raw:free": { floor: 2, baseline: 2 },
      "raw:busy": { floor: 1, baseline: 3 },
    });
  });

  it("round trips the committed ledger byte-for-byte", () => {
    const ledgerPath = path.join(
      import.meta.dirname,
      "transitional-ledger.yaml",
    );
    const copyPath = createFixturePaths(createFixtureDir()).ledgerPath;
    const original = fs.readFileSync(ledgerPath, "utf8");
    fs.writeFileSync(copyPath, original);
    writeTransitionalLedger(loadTransitionalLedger(copyPath), copyPath);
    expect(fs.readFileSync(copyPath, "utf8")).toBe(original);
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

    // Live K2b-2 and C7 rows: pass default mode, are DEFERRED at stage L, and FAIL at stage C7.
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K2b-2", "C7"],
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
          {
            id: "deferred-c7",
            family: "none",
            count: 0,
            owner: "C7",
            stage: "C7",
            reason: "still present interim marker owned by C7",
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
    expect(stageLEval.deferredRows).toHaveLength(2);
    expect(stageLEval.stageFailures).toEqual([]);
    expect(stageLEval.floorFailures).toEqual([]);

    const stageC7Eval = evaluateTransitionalLedger({
      stage: "C7",
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(stageC7Eval.deferredRows).toEqual([]);
    expect(stageC7Eval.stageFailures.map((failure) => failure.id)).toEqual([
      "deferred-k2b2",
      "deferred-c7",
    ]);
  });

  it("defers only exact later-than-L owner tokens and checks every row at C7", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "sample.ts"), "liveMarker\n");
    writeRatchetBaselines({ families: {} }, paths.baselinesPath);
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    const owners = [
      "K1-4",
      "K1-5/K1-6",
      "K1-4, then L",
      "R1",
      "R2",
      "R-a1",
      "R4",
      "R7",
      "R10",
      "O1/O2",
    ];
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K1-4", "K1-5", "K1-6", "R1", "R4"],
        rows: owners.map((owner, index) => ({
          id: `owner-${index}`,
          family: "none" as const,
          count: 0,
          owner,
          stage: "C7" as const,
          reason: "live interim marker",
          removal: {
            kind: "pattern-absent" as const,
            pattern: "liveMarker",
            paths: ["src"],
          },
        })),
      },
      paths.ledgerPath,
    );

    const options = { paths, packageRoot: dir, repoRoot: dir };
    const atL = evaluateTransitionalLedger({ ...options, stage: "L" });
    expect(atL.deferredRows).toHaveLength(4);
    expect(atL.deferredRows.join("\n")).toContain("owner-6");
    expect(atL.stageFailures.map((failure) => failure.id)).toEqual([
      "owner-2",
      "owner-4",
      "owner-5",
      "owner-7",
      "owner-8",
      "owner-9",
    ]);

    const atC7 = evaluateTransitionalLedger({ ...options, stage: "C7" });
    expect(atC7.deferredRows).toEqual([]);
    expect(atC7.stageFailures.map((failure) => failure.id)).toEqual(
      owners.map((_, index) => `owner-${index}`),
    );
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
      assertStatementSiteRatchet(raised, { paths, updateMode: false });
    }).toThrow(/statement-site:src\/store\/example\.ts#s.*add a ledger row/);

    const decreased = new Map([
      ["src/store/example.ts", { s: 1, p: 0, d: 0, o: 1, v: 0, b: 3 }],
    ]);
    expect(() => {
      assertStatementSiteRatchet(decreased, { paths, updateMode: false });
    }).toThrow(UPDATE_COMMAND);

    assertStatementSiteRatchet(decreased, { paths, updateMode: true });
    expect(() => {
      assertStatementSiteRatchet(decreased, { paths, updateMode: false });
    }).not.toThrow();
  });

  it("pins exact family-set equality per prefix in assertRatchetCounts while allowing single-key assertRatchetCount", () => {
    const dir = createFixtureDir();
    const paths = createFixturePaths(dir);
    writeRatchetBaselines(
      {
        families: {
          "raw:claims": { floor: 16, baseline: 16 },
          "raw:collections": { floor: 0, baseline: 0 },
          "raw:store": { floor: 16, baseline: 16 },
        },
      },
      paths.baselinesPath,
    );
    writeTransitionalLedger(
      { version: 1, later_than_L: ["K2b-2"], rows: [] },
      paths.ledgerPath,
    );
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);

    // Dropping a family from a prefix fails immediately.
    expect(() => {
      assertRatchetCounts({ "raw:claims": 16, "raw:store": 16 }, { paths });
    }).toThrow(/raw:.*raw:collections/);

    // Explicit prefixes also catch an empty measured map.
    expect(() => {
      assertRatchetCounts({}, { paths, prefixes: ["raw:"] });
    }).toThrow(/raw:claims/);

    // Full prefix passes; singular assertRatchetCount checks one scalar family.
    expect(() => {
      assertRatchetCounts(
        { "raw:claims": 16, "raw:collections": 0, "raw:store": 16 },
        { paths, prefixes: ["raw:"] },
      );
      assertRatchetCount("raw:claims", 16, { paths });
    }).not.toThrow();
  });

  it("refuses raised raw:* floors above the frozen Phase 0 BASE even when floor === baseline", () => {
    const frozenBase = { "raw:claims": 16, "raw:store": 16 };
    expect(
      validateRawFloorsWithinBase(
        {
          families: {
            "raw:claims": { floor: 16, baseline: 16 },
            "raw:store": { floor: 16, baseline: 16 },
          },
        },
        frozenBase,
      ),
    ).toEqual([]);

    // Editing both floor and baseline to 17 passes row accounting but fails BASE.
    const violations = validateRawFloorsWithinBase(
      {
        families: {
          "raw:claims": { floor: 17, baseline: 17 },
          "raw:store": { floor: 16, baseline: 16 },
        },
      },
      frozenBase,
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("raw:claims");
    expect(violations[0]).toContain("17");
    expect(violations[0]).toContain("16");

    // Same pin applies to frozen bundle-access BASE ceilings (DEFERRED_LIVE_TOTAL <= 253, TOTAL_ROW_COUNT <= 428).
    const bundleBase = {
      "bundle-access:deferred-live-total": 253,
      "bundle-access:total-rows": 428,
    };
    const bundleViolations = validateFloorsWithinBase(
      {
        families: {
          "bundle-access:deferred-live-total": { floor: 254, baseline: 254 },
          "bundle-access:total-rows": { floor: 428, baseline: 428 },
        },
      },
      bundleBase,
    );
    expect(bundleViolations).toHaveLength(1);
    expect(bundleViolations[0]).toContain("bundle-access:deferred-live-total");
    expect(bundleViolations[0]).toContain("254");
    expect(bundleViolations[0]).toContain("253");
  });

  it("runs typecheck removal checks only at stage L/C7 and fails on tsc --noEmit errors", () => {
    const dir = createFixtureDir();
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "ES2022",
          module: "ESNext",
        },
        include: ["src"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "src", "broken.ts"),
      'export const badValue: number = "not-a-number";\nexport const carryMarker = true;\n',
      "utf8",
    );

    const paths = createFixturePaths(dir);
    writeRatchetBaselines({ families: {} }, paths.baselinesPath);
    emptyStatementSiteLedger(paths.statementSiteLedgerPath);
    writeTransitionalLedger(
      {
        version: 1,
        later_than_L: ["K2b-2"],
        rows: [
          {
            id: "carry-with-typecheck",
            family: "none",
            count: 0,
            owner: "C6b",
            stage: "L",
            reason: "Carry row guarded by tsc --noEmit at stage L/C7",
            removal: {
              kind: "all",
              checks: [
                { kind: "typecheck" },
                {
                  kind: "pattern-absent",
                  pattern: "carryMarker",
                  paths: ["src"],
                },
              ],
            },
          },
        ],
      },
      paths.ledgerPath,
    );

    // Default mode does not spawn tsc and sees the row as live via pattern check.
    const defaultEval = evaluateTransitionalLedger({
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(defaultEval.accountingErrors).toEqual([]);
    expect(defaultEval.staleRows).toEqual([]);

    // Stage L runs tsc --noEmit and reports the TS error even if pattern check passes.
    fs.writeFileSync(
      path.join(dir, "src", "broken.ts"),
      'export const badValue: number = "not-a-number";\n',
      "utf8",
    );
    const stageLEval = evaluateTransitionalLedger({
      stage: "L",
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(stageLEval.stageFailures).toHaveLength(1);
    expect(
      stageLEval.stageFailures[0]?.failures.some((message) =>
        message.includes("error TS"),
      ),
    ).toBe(true);

    // Fixing the type error clears the typecheck check (only the unremoved row notice remains).
    fs.writeFileSync(
      path.join(dir, "src", "broken.ts"),
      "export const goodValue: number = 42;\n",
      "utf8",
    );
    const fixedEval = evaluateTransitionalLedger({
      stage: "C7",
      paths,
      packageRoot: dir,
      repoRoot: dir,
    });
    expect(fixedEval.stageFailures).toHaveLength(1);
    expect(
      fixedEval.stageFailures[0]?.failures.some((message) =>
        message.includes("error TS"),
      ),
    ).toBe(false);
  });

  it("enforces verify.sh fail-closed explicit VERIFY_BASE and no-write astro check", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const verifyScriptPath = path.join(repoRoot, ".agents", "verify.sh");
    const scriptSource = fs.readFileSync(verifyScriptPath, "utf8");

    // verify.sh must never execute `astro sync` (must only check and instruct).
    expect(scriptSource).not.toMatch(/^\s*pnpm\b.*\bastro sync\b/m);
    expect(scriptSource).toContain("require_docs_types");

    // Extract and run resolve_verify_base directly so explicit empty or
    // nonexistent VERIFY_BASE fails loudly without falling back to origin/main.
    const resolveFunctionMatch = /resolve_verify_base\(\) \{[\s\S]*?\n\}/u.exec(
      scriptSource,
    );
    expect(resolveFunctionMatch).not.toBeNull();
    const resolveFunction = resolveFunctionMatch?.[0] ?? "";

    for (const badBase of ["", "refs/heads/does-not-exist-g0-verify-base"]) {
      let exitCode = 0;
      let stderr = "";
      try {
        execFileSync(
          "bash",
          ["-c", `${resolveFunction}\nresolve_verify_base`],
          {
            cwd: repoRoot,
            env: { ...process.env, VERIFY_BASE: badBase },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (error: unknown) {
        exitCode =
          (
            typeof error === "object" &&
            error !== null &&
            "status" in error &&
            typeof error.status === "number"
          ) ?
            error.status
          : 1;
        stderr =
          (
            typeof error === "object" &&
            error !== null &&
            "stderr" in error &&
            typeof error.stderr === "string"
          ) ?
            error.stderr
          : "";
      }
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("VERIFY_BASE");
    }
  });

  it("enforces verify.sh full git-status stability (R5) and fail-closed git diff in verify.sh fast", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const verifyScriptPath = path.join(repoRoot, ".agents", "verify.sh");
    const scriptSource = fs.readFileSync(verifyScriptPath, "utf8");

    expect(scriptSource).toContain("compute_git_worktree_fingerprint");
    expect(scriptSource).toContain("assert_git_status_unchanged");
    expect(scriptSource).toContain("collect_changed_typegraph_files");
    expect(scriptSource).not.toContain("< <(");

    // Strip only the CLI dispatch and repo-root cd so the harness executes
    // verify.sh's verbatim shell options (`set -euo pipefail`, `shopt ...`)
    // and function definitions inside the scratch repository.
    const dispatchMarker = '\nif [[ "$#" -lt 1 ]]; then';
    const dispatchIndex = scriptSource.indexOf(dispatchMarker);
    expect(dispatchIndex).toBeGreaterThan(0);
    const verifyLibrarySource = scriptSource
      .slice(0, dispatchIndex)
      .replace(/^REPO_ROOT=.*$/m, 'REPO_ROOT="$PWD"')
      .replace(/^cd "\$REPO_ROOT"$/m, "");

    function runBash(
      body: string,
      options: Readonly<{
        cwd: string;
        args?: readonly string[];
        env?: NodeJS.ProcessEnv;
      }>,
    ): Readonly<{ exitCode: number; stdout: string; stderr: string }> {
      try {
        const stdout = execFileSync(
          "bash",
          [
            "-c",
            `${verifyLibrarySource}\n${body}`,
            "--",
            ...(options.args ?? []),
          ],
          {
            cwd: options.cwd,
            env: options.env ?? process.env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        return { exitCode: 0, stdout, stderr: "" };
      } catch (error: unknown) {
        const record = typeof error === "object" && error !== null ? error : {};
        return {
          exitCode:
            "status" in record && typeof record.status === "number" ?
              record.status
            : 1,
          stdout:
            "stdout" in record && typeof record.stdout === "string" ?
              record.stdout
            : "",
          stderr:
            "stderr" in record && typeof record.stderr === "string" ?
              record.stderr
            : "",
        };
      }
    }

    // Build an isolated scratch git repository to exercise both modes.
    const scratchRepo = createFixtureDir();
    execFileSync("git", ["init", "-q"], { cwd: scratchRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: scratchRepo,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: scratchRepo });
    fs.writeFileSync(path.join(scratchRepo, ".gitignore"), "ignored.log\n");
    fs.writeFileSync(path.join(scratchRepo, "tracked.txt"), "initial\n");
    execFileSync("git", ["add", ".gitignore", "tracked.txt"], {
      cwd: scratchRepo,
    });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: scratchRepo });

    // 1. R5: gitignored output is allowed; untracked files, further edits to
    //    an already-modified tracked file, and further edits to an already-
    //    staged file all change the combined fingerprint and fail.
    const beforeClean = runBash("compute_git_worktree_fingerprint", {
      cwd: scratchRepo,
    });
    expect(beforeClean.exitCode).toBe(0);
    const cleanFingerprint = beforeClean.stdout.trim();
    expect(cleanFingerprint.length).toBeGreaterThan(0);

    fs.writeFileSync(path.join(scratchRepo, "ignored.log"), "build cache\n");
    expect(
      runBash('assert_git_status_unchanged "$1"', {
        cwd: scratchRepo,
        args: [cleanFingerprint],
      }).exitCode,
    ).toBe(0);

    fs.writeFileSync(path.join(scratchRepo, "untracked.txt"), "oops\n");
    expect(
      runBash('assert_git_status_unchanged "$1"', {
        cwd: scratchRepo,
        args: [cleanFingerprint],
      }).exitCode,
    ).not.toBe(0);
    fs.rmSync(path.join(scratchRepo, "untracked.txt"));

    // Further edit to an already-modified tracked file (identical porcelain status).
    fs.writeFileSync(path.join(scratchRepo, "tracked.txt"), "dirty-1\n");
    const dirtyStatusBefore = execFileSync("git", ["status", "--porcelain"], {
      cwd: scratchRepo,
      encoding: "utf8",
    });
    const dirtyBefore = runBash("compute_git_worktree_fingerprint", {
      cwd: scratchRepo,
    });
    expect(dirtyBefore.exitCode).toBe(0);

    fs.writeFileSync(path.join(scratchRepo, "tracked.txt"), "dirty-2\n");
    const dirtyStatusAfter = execFileSync("git", ["status", "--porcelain"], {
      cwd: scratchRepo,
      encoding: "utf8",
    });
    expect(dirtyStatusAfter).toBe(dirtyStatusBefore);
    expect(
      runBash('assert_git_status_unchanged "$1"', {
        cwd: scratchRepo,
        args: [dirtyBefore.stdout.trim()],
      }).exitCode,
    ).not.toBe(0);

    // Further edit to an already-staged tracked file (identical porcelain status).
    execFileSync("git", ["add", "tracked.txt"], { cwd: scratchRepo });
    const stagedStatusBefore = execFileSync("git", ["status", "--porcelain"], {
      cwd: scratchRepo,
      encoding: "utf8",
    });
    const stagedBefore = runBash("compute_git_worktree_fingerprint", {
      cwd: scratchRepo,
    });
    expect(stagedBefore.exitCode).toBe(0);

    fs.writeFileSync(path.join(scratchRepo, "tracked.txt"), "dirty-3\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: scratchRepo });
    const stagedStatusAfter = execFileSync("git", ["status", "--porcelain"], {
      cwd: scratchRepo,
      encoding: "utf8",
    });
    expect(stagedStatusAfter).toBe(stagedStatusBefore);
    expect(
      runBash('assert_git_status_unchanged "$1"', {
        cwd: scratchRepo,
        args: [stagedBefore.stdout.trim()],
      }).exitCode,
    ).not.toBe(0);

    // Run the actual full dispatch with a fake pnpm. The file is already
    // untracked before full starts, so porcelain status stays identical.
    const verifyDirectory = path.join(scratchRepo, ".agents");
    fs.mkdirSync(verifyDirectory);
    const scratchVerifyScript = path.join(verifyDirectory, "verify.sh");
    fs.writeFileSync(scratchVerifyScript, scriptSource, { mode: 0o755 });
    const fakePnpmDirectory = createFixtureDir();
    fs.writeFileSync(
      path.join(fakePnpmDirectory, "pnpm"),
      '#!/usr/bin/env bash\nprintf "changed\\n" >> untracked.txt\n',
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(scratchRepo, "untracked.txt"), "initial\n");
    const untrackedStatusBefore = execFileSync(
      "git",
      ["status", "--porcelain"],
      { cwd: scratchRepo, encoding: "utf8" },
    );
    let fullExitCode = 0;
    try {
      execFileSync("bash", [scratchVerifyScript, "full"], {
        cwd: scratchRepo,
        env: {
          ...process.env,
          PATH: `${fakePnpmDirectory}:${process.env["PATH"] ?? ""}`,
        },
        stdio: "pipe",
      });
    } catch (error: unknown) {
      fullExitCode =
        (
          typeof error === "object" &&
          error !== null &&
          "status" in error &&
          typeof error.status === "number"
        ) ?
          error.status
        : 1;
    }
    expect(
      execFileSync("git", ["status", "--porcelain"], {
        cwd: scratchRepo,
        encoding: "utf8",
      }),
    ).toBe(untrackedStatusBefore);
    expect(fullExitCode).not.toBe(0);

    // 2. verify.sh fast: exercise the script's real call shape
    //    `changed_list="$(collect_changed_typegraph_files ...)"` inside
    //    `set -euo pipefail` with a `git` shim that exits 17, and assert a
    //    non-zero exit BEFORE reaching `vitest related`.
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    for (const failingSubcommand of ["diff", "ls-files"]) {
      const fakeBinDir = createFixtureDir();
      const fakeGitPath = path.join(fakeBinDir, "git");
      fs.writeFileSync(
        fakeGitPath,
        `#!/usr/bin/env bash\nif [[ "\${1:-}" == "${failingSubcommand}" ]]; then\n  exit 17\nfi\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const result = runBash(
        [
          'changed_list="$(collect_changed_typegraph_files "HEAD")"',
          'echo "REACHED_VITEST_RELATED:${changed_list}"',
        ].join("\n"),
        {
          cwd: scratchRepo,
          env: {
            ...process.env,
            PATH: `${fakeBinDir}:${process.env["PATH"] ?? ""}`,
          },
        },
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("REACHED_VITEST_RELATED");
    }

    expect(scriptSource).toContain("shopt -s inherit_errexit");
  });

  it("keeps the bag scan's original wall-clock budget alongside the CPU bound", () => {
    const bagTestPath = path.resolve(
      import.meta.dirname,
      "../data-keyed-bag-ratchet.test.ts",
    );
    const source = fs.readFileSync(bagTestPath, "utf8");
    expect(source).toContain(
      ["const started = performance", ".now();"].join(""),
    );
    expect(source).toContain(
      ["expect(wallElapsedMs)", ".toBeLessThan(2000);"].join(""),
    );
  });
});
