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

import ts from "typescript";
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
    name: "pinned key/export/surface/lane/spec inventory",
    pattern:
      /\b(?:DERIVABLE_KEY_REASONS|NON_DERIVABLE_KEY_REASONS|MISSING_PEER_LEDGER|BASE_SCHEMA_RELEASES|GRAPH_RELATIONS|NOT_GRAPH_SCOPED|ROOT_VALUE_EXPORTS|PENDING_BACKEND_CONTRACT_LEAKS|PUBLISHED_HANDLES|PRE_SR_DEBT_CEILINGS|ALLOWED_MODEL_IMPORTS|MODULE_ALLOWLIST|EXPECTED_LANES|RECORDED_CLASSIFICATIONS|LANE_SCRIPT_RELATIVE_PATH|ALIAS_PREFIX|ENGINE_PINS)\b/u,
  },
];

const SRC_SEGMENT_PATTERN = /(?:^|[/\\])src(?:[/\\]|$)/u;
const READ_FILE_PREFILTER = /\breadFile(?:Sync)?\b/u;

function expressionMentionsSourcePath(
  node: ts.Node,
  sourcePathIdentifiers: ReadonlySet<string>,
): boolean {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddleOrTemplateTail(node)
  ) {
    return SRC_SEGMENT_PATTERN.test(node.text);
  }
  if (ts.isIdentifier(node)) {
    return sourcePathIdentifiers.has(node.text);
  }
  let matched = false;
  ts.forEachChild(node, (child) => {
    if (
      !matched &&
      expressionMentionsSourcePath(child, sourcePathIdentifiers)
    ) {
      matched = true;
    }
  });
  return matched;
}

function isReadFileCall(node: ts.CallExpression): boolean {
  const callee = node.expression;
  if (
    ts.isIdentifier(callee) &&
    (callee.text === "readFileSync" || callee.text === "readFile")
  ) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(callee) &&
    (callee.name.text === "readFileSync" || callee.name.text === "readFile")
  ) {
    return true;
  }
  return false;
}

const ITERATION_METHODS = new Set([
  "every",
  "filter",
  "find",
  "flatMap",
  "forEach",
  "map",
  "some",
]);

/**
 * Detects `readFileSync` / `readFile` calls reading a path built with a `"src"`
 * segment (directly or via local path constants/helpers/iterators), without
 * tripping on ordinary `import ... from "../src/..."` statements or temp-dir
 * fixtures.
 */
function readsSourcePathByPlainPath(source: string): boolean {
  if (!READ_FILE_PREFILTER.test(source)) return false;
  const parsed = ts.createSourceFile(
    "candidate.test.ts",
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const sourcePathIdentifiers = new Set<string>();
  const variableDeclarations: ts.VariableDeclaration[] = [];
  const readCalls: ts.CallExpression[] = [];

  function collect(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      variableDeclarations.push(node);
    } else if (ts.isCallExpression(node) && isReadFileCall(node)) {
      readCalls.push(node);
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);

  // Propagate path variables holding a "src" segment to fixed point.
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of variableDeclarations) {
      if (
        !ts.isIdentifier(declaration.name) ||
        declaration.initializer === undefined
      ) {
        continue;
      }
      if (sourcePathIdentifiers.has(declaration.name.text)) continue;
      if (
        expressionMentionsSourcePath(
          declaration.initializer,
          sourcePathIdentifiers,
        )
      ) {
        sourcePathIdentifiers.add(declaration.name.text);
        changed = true;
      }
    }
  }

  /**
   * Collects loop/callback element parameter names that are in scope at
   * `call` from enclosing `for..of` loops or array-iteration callbacks whose
   * iterable mentions a `"src"` path. Keeping these bindings scoped to their
   * enclosing loop/callback prevents a common parameter name like `file` in a
   * `tmpdir()` write fixture from tainting unrelated `readFile` calls.
   */
  function scopedSourceIdentifiersAt(call: ts.CallExpression): Set<string> {
    const scoped = new Set(sourcePathIdentifiers);
    const ancestors: ts.Node[] = [];
    for (
      let cursor: ts.Node = call.parent;
      !ts.isSourceFile(cursor);
      cursor = cursor.parent
    ) {
      ancestors.push(cursor);
    }
    for (const ancestor of ancestors.toReversed()) {
      if (
        ts.isForOfStatement(ancestor) &&
        expressionMentionsSourcePath(ancestor.expression, scoped) &&
        ts.isVariableDeclarationList(ancestor.initializer)
      ) {
        for (const declaration of ancestor.initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            scoped.add(declaration.name.text);
          }
        }
      } else if (
        (ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor)) &&
        ts.isCallExpression(ancestor.parent) &&
        ancestor.parent.arguments[0] === ancestor &&
        ts.isPropertyAccessExpression(ancestor.parent.expression) &&
        ITERATION_METHODS.has(ancestor.parent.expression.name.text) &&
        expressionMentionsSourcePath(
          ancestor.parent.expression.expression,
          scoped,
        )
      ) {
        const firstParameter = ancestor.parameters[0];
        if (
          firstParameter !== undefined &&
          ts.isIdentifier(firstParameter.name)
        ) {
          scoped.add(firstParameter.name.text);
        }
      }
    }
    return scoped;
  }

  return readCalls.some((call) => {
    const firstArgument = call.arguments[0];
    if (firstArgument === undefined) return false;
    const scoped = scopedSourceIdentifiersAt(call);
    return expressionMentionsSourcePath(firstArgument, scoped);
  });
}

function detectGuardSignals(source: string): readonly string[] {
  const matched = GUARD_SIGNALS.filter((signal) =>
    signal.pattern.test(source),
  ).map((signal) => signal.name);
  if (readsSourcePathByPlainPath(source)) {
    matched.push('readFile/readFileSync of path with "src" segment');
  }
  return matched;
}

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
        relativePath.startsWith("tests/property/graph-merge/") ||
        relativePath.startsWith("tests/backends/postgres/pglite-") ||
        relativePath.startsWith("tests/do-sqlite/"),
    );
    expect(guardsOverlaps).toEqual([]);

    const vitestConfig = fs.readFileSync(
      path.join(PACKAGE_ROOT, "vitest.config.ts"),
      "utf8",
    );
    expect(vitestConfig).toContain(
      "exclude: [...SHARED_EXCLUDE, ...GUARDS_GLOBS]",
    );

    const nonPgliteEntries = GUARDS_PGLITE_TEST_FILES.filter(
      (relativePath) => !pgliteSet.has(relativePath),
    );
    expect(nonPgliteEntries).toEqual([]);
  });

  it("serializes guards:update with --no-file-parallelism so shared data writes cannot race", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as Readonly<{ scripts?: Readonly<Record<string, string>> }>;
    expect(manifest.scripts?.["guards:update"]).toContain(
      "--no-file-parallelism",
    );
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

  it("detects plain-path src/ reads via readFileSync or readFile without false positives on imports", () => {
    const plainReadSync = [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const TARGET = path.join(ROOT, "src", "store", "store.ts");',
      'const content = fs.readFileSync(TARGET, "utf8");',
    ].join("\n");
    expect(detectGuardSignals(plainReadSync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const plainReadAsync = [
      'import { readFile } from "node:fs/promises";',
      'const content = await readFile("../src/backend/types.ts", "utf8");',
    ].join("\n");
    expect(detectGuardSignals(plainReadAsync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const iteratedReadSync = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      'const files = ["src/store/operation-scope.ts"];',
      'const hits = files.filter((file) => /foo/.test(readFileSync(path.join(ROOT, file), "utf8")));',
    ].join("\n");
    expect(detectGuardSignals(iteratedReadSync)).toContain(
      'readFile/readFileSync of path with "src" segment',
    );

    const ordinaryBehavioralTest = [
      'import { readFile } from "node:fs/promises";',
      'import { defineGraph } from "../src";',
      'const out = await readFile(path.join(tempDir, "output.json"), "utf8");',
    ].join("\n");
    expect(detectGuardSignals(ordinaryBehavioralTest)).toEqual([]);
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
      const matchedSignals = detectGuardSignals(source);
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
