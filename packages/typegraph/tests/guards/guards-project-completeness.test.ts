/**
 * Completeness meta-guard for the `guards` vitest project.
 *
 * Ensures that:
 * 1. Every test file under `tests/` that reads a committed baseline, ledger,
 *    inventory, guard scanner, allowlist config, or the shared ratchet/symbol
 *    helpers belongs to `GUARDS_TEST_FILES` (`vitest.guards-project.ts`).
 * 2. Every `tests/guards/*.test.ts` file belongs to `GUARDS_TEST_FILES`.
 * 3. `GUARDS_TEST_FILES` has no missing files, no duplicates, is sorted, and
 *    does not overlap `PGLITE_TEST_FILES` or `tests/graph-merge/**`.
 */
import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { GUARDS_TEST_FILES } from "../../vitest.guards-project";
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
      /from\s+["'][^"']*\/(?:dialect-literal-scan|backend-derivation-scan|adapter-suite-skip-axis-scan|bundle-member-access-scan|drizzle-claim-inventory)["']/u,
  },
  {
    name: "committed baseline/ledger/inventory data file read",
    pattern:
      /\b(?:transitional-ledger\.yaml|ratchet-baselines\.json|statement-site-ledger\.json|read-only-guarantee-ledger\.json|bundle-member-access-baseline\.json|write-fault-injection\.ledger\.json|EXCEPTIONS_LEDGER_RELATIVE_PATH|root-export-moves\.json)\b/u,
  },
  {
    name: "ESLint/Vitest allowlist or inventory import",
    pattern:
      /\b(?:DIALECT_LITERAL_EXEMPTIONS|DRIZZLE_ZONE|WRITE_PIPELINE_EXEMPTIONS|DOOM_CALL_ALLOWLIST|EFFECT_COUNTER_ALLOWLIST|PGLITE_TEST_FILES|GUARDS_TEST_FILES)\b/u,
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
  const pgliteSet = new Set<string>(PGLITE_TEST_FILES);

  it("lists only existing files, sorted and without duplicates", () => {
    const sorted = [...GUARDS_TEST_FILES].toSorted((left, right) =>
      left.localeCompare(right),
    );
    expect([...GUARDS_TEST_FILES]).toEqual(sorted);
    expect(guardsSet.size).toBe(GUARDS_TEST_FILES.length);

    const missing = GUARDS_TEST_FILES.filter(
      (relativePath) => !fs.existsSync(path.join(PACKAGE_ROOT, relativePath)),
    );
    expect(missing).toEqual([]);
  });

  it("does not overlap pglite, graph-merge, or do-sqlite projects", () => {
    const overlaps = GUARDS_TEST_FILES.filter(
      (relativePath) =>
        pgliteSet.has(relativePath) ||
        relativePath.startsWith("tests/graph-merge/") ||
        relativePath.startsWith("tests/property/graph-merge/") ||
        relativePath.startsWith("tests/backends/postgres/pglite-") ||
        relativePath.startsWith("tests/do-sqlite/"),
    );
    expect(overlaps).toEqual([]);
  });

  it("includes every test file under tests/guards/", () => {
    const guardDirectoryTests = collectTestFiles(
      path.join(TESTS_ROOT, "guards"),
    );
    const missing = guardDirectoryTests.filter(
      (relativePath) => !guardsSet.has(relativePath),
    );
    expect(missing).toEqual([]);
  });

  it("includes every test file that reads a baseline, ledger, inventory, or shared guard helper", () => {
    const violations: string[] = [];
    for (const relativePath of collectTestFiles(TESTS_ROOT)) {
      if (relativePath.startsWith("tests/do-sqlite/")) continue;
      if (guardsSet.has(relativePath)) continue;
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
        `Guard test file(s) found outside vitest.guards-project.ts (GUARDS_TEST_FILES):\n\n${violations.join("\n")}\n\n` +
          `Add each guard test file to GUARDS_TEST_FILES in packages/typegraph/vitest.guards-project.ts so \`pnpm --filter @nicia-ai/typegraph test:guards\` runs it.`,
      );
    }
    expect(violations).toEqual([]);
  });
});
