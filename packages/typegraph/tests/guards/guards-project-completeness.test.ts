/**
 * Completeness meta-guard for the `guards` and `guards-pglite` vitest projects.
 *
 * Ensures that:
 * 1. Every test file under `tests/` that reads a committed baseline, ledger,
 *    inventory, guard scanner, allowlist config, shared guard helper, or
 *    statically scans `src/` belongs to `GUARDS_TEST_FILES` or
 *    `GUARDS_PGLITE_TEST_FILES` (`vitest.guards-project.ts`).
 * 2. Every `tests/guards/*.test.ts` file belongs to the guard projects.
 * 3. `GUARDS_TEST_FILES` and `GUARDS_PGLITE_TEST_FILES` have no missing files,
 *    no duplicates, are sorted, do not overlap each other, and do not overlap
 *    non-guard projects (`GUARDS_PGLITE_TEST_FILES` must be a subset of
 *    `PGLITE_TEST_FILES` and excluded from `pglite` in `vitest.config.ts`).
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  GUARDS_PGLITE_TEST_FILES,
  GUARDS_TEST_FILES,
} from "../../vitest.guards-project";
import { PGLITE_TEST_FILES } from "../../vitest.pglite-project";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..");
const TESTS_ROOT = path.join(PACKAGE_ROOT, "tests");

type GuardSignal = Readonly<{
  name: string;
  pattern: RegExp;
}>;

const GUARD_SIGNALS: readonly GuardSignal[] = [
  {
    name: "shared guard helper import",
    pattern:
      /from\s+["'](?:\.\.?\/)*(?:guards\/)?(?:ratchet-helper|ast-symbol-key)["']/u,
  },
  {
    name: "guard scanner module import",
    pattern:
      /from\s+["'][^"']*\/(?:dialect-literal-scan|backend-derivation-scan|adapter-suite-skip-axis-scan|bundle-member-access-scan|drizzle-claim-inventory|operation-scope-scan)["']/u,
  },
  {
    name: "committed baseline/ledger/inventory data file read",
    pattern:
      /\b(?:transitional-ledger\.yaml|ratchet-baselines\.json|statement-site-ledger\.json|read-only-guarantee-ledger\.json|bundle-member-access-baseline\.json|write-fault-injection\.ledger\.json|EXCEPTIONS_LEDGER_RELATIVE_PATH|root-export-moves\.json)\b/u,
  },
  {
    name: "ESLint/Vitest allowlist or inventory import",
    pattern:
      /\b(?:DIALECT_LITERAL_EXEMPTIONS|DRIZZLE_ZONE|WRITE_PIPELINE_EXEMPTIONS|DOOM_CALL_ALLOWLIST|EFFECT_COUNTER_ALLOWLIST|PGLITE_TEST_FILES|GUARDS_TEST_FILES|GUARDS_PGLITE_TEST_FILES)\b/u,
  },
  {
    name: "TypeScript compiler static scan",
    pattern:
      /from\s+["']typescript["']|\bts\.(?:createProgram|createSourceFile|readConfigFile)\b/u,
  },
  {
    name: "src/ directory static walker",
    pattern: /\bSOURCE_ROOT\b/u,
  },
  {
    name: "pinned key/export/surface/lane inventory",
    pattern:
      /\b(?:DERIVABLE_KEY_REASONS|NON_DERIVABLE_KEY_REASONS|MISSING_PEER_LEDGER|BASE_SCHEMA_RELEASES|GRAPH_RELATIONS|NOT_GRAPH_SCOPED|ROOT_VALUE_EXPORTS|PENDING_BACKEND_CONTRACT_LEAKS|PUBLISHED_HANDLES|PRE_SR_DEBT_CEILINGS|ALLOWED_MODEL_IMPORTS|MODULE_ALLOWLIST|EXPECTED_LANES|RECORDED_CLASSIFICATIONS|LANE_SCRIPT_RELATIVE_PATH|ALIAS_PREFIX)\b/u,
  },
];

function collectTestFiles(directory: string): readonly string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      const relative = path
        .relative(PACKAGE_ROOT, fullPath)
        .split(path.sep)
        .join("/");
      results.push(relative);
    }
  }
  return results.toSorted((left, right) => left.localeCompare(right));
}

describe("guards vitest project completeness", () => {
  const guardsSet = new Set<string>(GUARDS_TEST_FILES);
  const guardsPgliteSet = new Set<string>(GUARDS_PGLITE_TEST_FILES);
  const allGuardsSet = new Set<string>([
    ...GUARDS_TEST_FILES,
    ...GUARDS_PGLITE_TEST_FILES,
  ]);
  const pgliteSet = new Set<string>(PGLITE_TEST_FILES);

  it("lists only existing files, sorted and without duplicates", () => {
    const sortedGuards = [...GUARDS_TEST_FILES].toSorted((left, right) =>
      left.localeCompare(right),
    );
    expect([...GUARDS_TEST_FILES]).toEqual(sortedGuards);
    expect(guardsSet.size).toBe(GUARDS_TEST_FILES.length);

    const sortedGuardsPglite = [...GUARDS_PGLITE_TEST_FILES].toSorted(
      (left, right) => left.localeCompare(right),
    );
    expect([...GUARDS_PGLITE_TEST_FILES]).toEqual(sortedGuardsPglite);
    expect(guardsPgliteSet.size).toBe(GUARDS_PGLITE_TEST_FILES.length);

    const missing = [...allGuardsSet].filter(
      (relativePath) => !fs.existsSync(path.join(PACKAGE_ROOT, relativePath)),
    );
    expect(missing).toEqual([]);
  });

  it("keeps guards and guards-pglite disjoint from each other and non-guard projects", () => {
    const crossGuardOverlap = GUARDS_TEST_FILES.filter((relativePath) =>
      guardsPgliteSet.has(relativePath),
    );
    expect(crossGuardOverlap).toEqual([]);

    const guardsOverlaps = GUARDS_TEST_FILES.filter(
      (relativePath) =>
        pgliteSet.has(relativePath) ||
        relativePath.startsWith("tests/graph-merge/") ||
        relativePath.startsWith("tests/property/graph-merge/") ||
        relativePath.startsWith("tests/backends/postgres/pglite-") ||
        relativePath.startsWith("tests/do-sqlite/"),
    );
    expect(guardsOverlaps).toEqual([]);

    const nonPgliteEntries = GUARDS_PGLITE_TEST_FILES.filter(
      (relativePath) => !pgliteSet.has(relativePath),
    );
    expect(nonPgliteEntries).toEqual([]);
  });

  it("includes every test file under tests/guards/", () => {
    const guardDirectoryTests = collectTestFiles(
      path.join(TESTS_ROOT, "guards"),
    );
    const missing = guardDirectoryTests.filter(
      (relativePath) => !allGuardsSet.has(relativePath),
    );
    expect(missing).toEqual([]);
  });

  it("includes every test file that reads a baseline, ledger, inventory, static scan, or shared guard helper", () => {
    const violations: string[] = [];
    for (const relativePath of collectTestFiles(TESTS_ROOT)) {
      if (relativePath.startsWith("tests/do-sqlite/")) continue;
      if (allGuardsSet.has(relativePath)) continue;
      const source = fs.readFileSync(
        path.join(PACKAGE_ROOT, relativePath),
        "utf8",
      );
      const matchedSignals = GUARD_SIGNALS.filter((signal) =>
        signal.pattern.test(source),
      ).map((signal) => signal.name);
      if (matchedSignals.length > 0) {
        violations.push(
          `${relativePath} matched [${matchedSignals.join(", ")}]`,
        );
      }
    }

    if (violations.length > 0) {
      throw new Error(
        `Guard test file(s) found outside vitest.guards-project.ts (GUARDS_TEST_FILES / GUARDS_PGLITE_TEST_FILES):\n\n${violations.join("\n")}\n\n` +
          `Add each guard test file to GUARDS_TEST_FILES (or GUARDS_PGLITE_TEST_FILES if it boots PGlite) in packages/typegraph/vitest.guards-project.ts so \`pnpm --filter @nicia-ai/typegraph test:guards\` runs it.`,
      );
    }
    expect(violations).toEqual([]);
  });
});
