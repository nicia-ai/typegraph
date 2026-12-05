/**
 * THE RATCHET for the prototype-key WRITE class (issue #441).
 *
 * The invariant it enforces: **an accumulator whose keys are DATA is built by
 * {@link createDataKeyedBag}, never by a `{}` literal.** `bag[key] = value` into
 * a `{}` literal does not create an entry when `key` is `__proto__` — it invokes
 * `Object.prototype`'s `__proto__` setter, which reparents the bag for an object
 * value and does nothing at all for a primitive. Either way the value is
 * dropped silently and every later own-key read agrees the writer never wrote
 * it. Kind names, schema property names, JSON-Schema keywords, query aliases and
 * `JSON.parse`d document keys are all data, and all of them admit `__proto__`.
 *
 * This class has now recurred twice because the enumeration was incomplete each
 * time — first the serializer's kind records, then `defineGraph`'s edge
 * accumulator. So it is made self-enforcing rather than re-audited: this test
 * scans `src/**` for statement-position empty-object-literal initializations and
 * fails on any that is not explicitly allowlisted below.
 *
 * ## Honest statement of its limits
 *
 * - **It is SYNTACTIC, not semantic.** It cannot tell a data-keyed accumulator
 *   from a statically-keyed struct; it only knows that a `{}` literal was
 *   assigned in statement position. It therefore flags *every* such site and
 *   relies on the allowlist to record the ones a human has judged safe.
 * - **Consequently it produces false positives, and the allowlist is the
 *   escape hatch.** Every entry carries a one-line reason. Adding an entry
 *   without one is the failure mode this file is trying to prevent.
 * - **It has false NEGATIVES too.** It does not see an object literal that is
 *   initialized with keys (`const bag = { [alias]: … }`) and only later
 *   bracket-assigned with a data key, nor one built by `Object.assign({}, …)`
 *   (which drops an own `__proto__` from its source for the same reason).
 *   Those sites were enumerated by hand in the sweep that shipped this file;
 *   this scan keeps the cheap, common shape from coming back, it does not
 *   replace review.
 *
 * Deliberately NOT a custom ESLint rule: the cost of a rule (a package, a
 * config, a parser dependency) buys nothing a 40ms file scan does not already
 * give, and the allowlist-with-reasons is more legible than inline disables
 * scattered across the tree.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  assignSymbolOrdinals,
  diffSymbolInventory,
  enclosingSymbolPath,
  formatSymbolSiteKey,
  normalizeAstNodeText,
} from "./guards/ast-symbol-key";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);

/**
 * A site the sweep classified as STATICALLY-KEYED (or otherwise not an
 * accumulator), keyed by AST symbol identity `(file, symbol, kind, ordinal,
 * fingerprint)` so moving or reformatting code inside the symbol does not
 * invalidate it, while changing the binding or initializer does.
 */
type AllowedSite = Readonly<{
  /** Path relative to `packages/typegraph/src`. */
  file: string;
  /** Enclosing AST symbol path (outermost to innermost, `/`-joined). */
  symbol: string;
  kind: "empty-object-literal";
  /** 1-based ordinal within `(file, symbol, kind)` in source order. */
  ordinal: number;
  /** Normalized source text fingerprint (comments stripped, whitespace collapsed). */
  fingerprint: string;
  /** Why a `{}` literal is correct here. Mandatory. */
  reason: string;
}>;

const ALLOWLIST: readonly AllowedSite[] = [
  {
    file: "backend/session-savepoint.ts",
    symbol: "decideInsideDriverScope",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "decided: { release?: ReleaseDecision<T> } = {}",
    reason:
      "A one-slot holder with the single static key `release`, set from inside the driver scope; never keyed by data.",
  },
  {
    file: "backend/drizzle/contribution-materializations.ts",
    symbol: "gateFulltextMethods",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint:
      "gated: { -readonly [K in keyof GatableFulltextBackend]?: GatableFulltextBackend[K]; } = {}",
    reason:
      "`gated` is keyed by `keyof GatableFulltextBackend` — a closed set of method names written in this file, not data.",
  },
  {
    file: "backend/serialized-execution-queue.ts",
    symbol: "createSerializedExecutionQueue",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "taskMarker: object = {}",
    reason:
      "An identity sentinel compared by reference; no key is ever assigned to it.",
  },
  {
    file: "backend/graph-backend-keys.ts",
    symbol: "<module>",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint:
      "MISSING_GRAPH_BACKEND_PROJECTION_KEYS: Record<Exclude<keyof GraphBackend, ProjectedGraphBackendKey>, never> = {}",
    reason:
      "A compile-time exhaustiveness witness (`Record<Exclude<keyof GraphBackend, …>, never>`); never read, never assigned.",
  },
  {
    file: "graph-extension/validation.ts",
    symbol: "validatePropertyModifiers",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "searchable = {}",
    reason:
      "The `{ language?: string }` modifier struct in its default form — a fixed shape, not a bag.",
  },
  {
    file: "interchange/export.ts",
    symbol: "createRendezvousChannel/finish",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "terminal = {}",
    reason:
      "A `{ error?: unknown }` discriminator marking the channel closed; its one key is written by name in this file.",
  },
  {
    file: "utils/object.ts",
    symbol: "compactUndefined",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "result: Record<string, unknown> = {}",
    reason:
      "`compactUndefined` rebuilds an OPTION/STRUCT literal whose keys the caller writes out by name (every call site passes a literal). Its result is a public struct compared with `toStrictEqual`, so it must keep `Object.prototype`.",
  },
  {
    file: "backend/lazy-backend.ts",
    symbol: "buildBackendMembers",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "members: Record<PropertyKey, unknown> = {}",
    reason:
      "`buildBackendMembers` assembles a backend from its groups; every key is a backend member name a group returns, written by name in the backend files, not data. The backend keeps `Object.prototype`, as a lazily built one does.",
  },
];

type FoundSite = Readonly<{
  file: string;
  symbol: string;
  kind: "empty-object-literal";
  ordinal: number;
  fingerprint: string;
  lineNumber: number;
  line: string;
}>;

const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

function inspectEmptyObjectLiteral(
  expression: ts.Expression,
): Readonly<{ isEmptyObject: boolean; hasCast: boolean }> {
  let unwrapped: ts.Expression = expression;
  let hasCast = false;
  while (
    ts.isParenthesizedExpression(unwrapped) ||
    ts.isAsExpression(unwrapped) ||
    ts.isSatisfiesExpression(unwrapped) ||
    ts.isTypeAssertionExpression(unwrapped)
  ) {
    if (
      ts.isAsExpression(unwrapped) ||
      ts.isSatisfiesExpression(unwrapped) ||
      ts.isTypeAssertionExpression(unwrapped)
    ) {
      hasCast = true;
    }
    unwrapped = unwrapped.expression;
  }
  return {
    isEmptyObject:
      ts.isObjectLiteralExpression(unwrapped) &&
      unwrapped.properties.length === 0,
    hasCast,
  };
}

/**
 * Sound pre-filter: a statement-position assignment, variable or class property
 * initializer, or cast default parameter (`= {} as ...`) whose RHS unwraps to
 * an empty `ObjectLiteralExpression` must match this pattern, whereas plain
 * default parameter values (`options = {},` / `= {})`) do not.
 */
const POSSIBLE_EMPTY_OBJECT_ASSIGNMENT_PATTERN =
  /=\s*\(*\s*(?:<[^>]+>\s*)?\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\}\s*\)*\s*(?:;|as\b|satisfies\b|\}|\r?$)/m;

function scanSourceForEmptyObjectAccumulators(
  file: string,
  source: string,
): readonly FoundSite[] {
  if (!POSSIBLE_EMPTY_OBJECT_ASSIGNMENT_PATTERN.test(source)) return [];
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const lines = source.split("\n");
  const rawSites: Omit<FoundSite, "ordinal">[] = [];

  function recordAt(node: ts.Node, literal: ts.Expression): void {
    const { line } = parsed.getLineAndCharacterOfPosition(
      literal.getStart(parsed),
    );
    rawSites.push({
      file,
      symbol: enclosingSymbolPath(node, parsed),
      kind: "empty-object-literal",
      fingerprint: normalizeAstNodeText(node, parsed),
      lineNumber: line + 1,
      line: (lines[line] ?? "").trim(),
    });
  }

  function visit(node: ts.Node): void {
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      node.initializer !== undefined &&
      inspectEmptyObjectLiteral(node.initializer).isEmptyObject
    ) {
      recordAt(node, node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
    ) {
      const inspected = inspectEmptyObjectLiteral(node.right);
      if (
        inspected.isEmptyObject &&
        (ts.isExpressionStatement(node.parent) || inspected.hasCast)
      ) {
        recordAt(node, node.right);
      }
    } else if (
      (ts.isParameter(node) || ts.isBindingElement(node)) &&
      node.initializer !== undefined
    ) {
      const inspected = inspectEmptyObjectLiteral(node.initializer);
      if (inspected.isEmptyObject && inspected.hasCast) {
        recordAt(node, node.initializer);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(parsed);
  return assignSymbolOrdinals(rawSites);
}

function collectTypeScriptFiles(directory: string): readonly string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectTypeScriptFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      found.push(full);
    }
  }
  return found;
}

function scanForEmptyObjectAccumulators(): readonly FoundSite[] {
  return collectTypeScriptFiles(SOURCE_ROOT).flatMap((file) =>
    scanSourceForEmptyObjectAccumulators(
      path.relative(SOURCE_ROOT, file).replaceAll(path.sep, "/"),
      fs.readFileSync(file, "utf8"),
    ),
  );
}

describe("data-keyed bag ratchet", () => {
  const sites = scanForEmptyObjectAccumulators();
  const diff = diffSymbolInventory(sites, ALLOWLIST);

  it("has no empty-object-literal accumulator outside the allowlist", () => {
    const reported = diff.undeclared.map(
      (site) =>
        `${formatSymbolSiteKey(site)} (${site.file}:${site.lineNumber})  ${site.line}`,
    );
    if (reported.length > 0) {
      // Thrown rather than asserted so the remediation instructions lead the
      // failure output instead of trailing a diff of anonymous strings.
      throw new Error(
        `A \`{}\` literal was assigned in statement position at a site the allowlist does not cover:\n\n${reported.join("\n")}\n\n` +
          `If its keys are DATA — a kind name, a schema property name, a JSON-Schema keyword, a query alias, anything off \`JSON.parse\` — build it with \`createDataKeyedBag()\` from src/utils/object.ts. A \`bag[key] = value\` with \`key === "__proto__"\` reaches \`Object.prototype\`'s setter and silently drops the value.\n\n` +
          `If its keys are STATIC — an options struct, a discriminated-union member, a fixed lookup table — add it to ALLOWLIST in this file with a one-line reason.`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("has no stale allowlist entry", () => {
    // An allowlist that outlives the code it excuses is how the class comes
    // back: the next reader trusts a list that no longer describes the tree.
    const reported = diff.stale.map((entry) => formatSymbolSiteKey(entry));
    if (reported.length > 0) {
      throw new Error(
        `These allowlist entries no longer match any source site — the code moved or was fixed. Delete them:\n\n${reported.join("\n")}`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("catches a data-keyed accumulator regressed to a `{}` literal", () => {
    // The scanner is itself load-bearing, so it is exercised against the exact
    // line `defineGraph`'s edge accumulator had before the fix. Without this,
    // a scanner that silently matched nothing would still pass both tests
    // above.
    const regressed =
      "function defineGraph() { const result: Record<string, EdgeRegistration> = {}; return result; }";
    const found = scanSourceForEmptyObjectAccumulators(
      "core/define-graph.ts",
      regressed,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.symbol).toBe("defineGraph");
    expect(
      ALLOWLIST.some(
        (entry) =>
          entry.file === "core/define-graph.ts" &&
          entry.symbol === "defineGraph",
      ),
    ).toBe(false);

    // …and against the shapes it must NOT flag: default parameter values.
    const defaultParams = [
      "export function open(options: SqliteBackendOptions = {}) { return options; }",
      "export function createSqlSchema(names: Partial<SqlTableNames> = {}): SqlSchema { return names; }",
    ].join("\n");
    expect(
      scanSourceForEmptyObjectAccumulators("fixture.ts", defaultParams),
    ).toEqual([]);
  });

  it("catches class property initializers, compound assignments, and cast parameter defaults", () => {
    const classProperty =
      "class Registry { readonly entries: Record<string, number> = {}; }";
    expect(
      scanSourceForEmptyObjectAccumulators("fixture.ts", classProperty),
    ).toHaveLength(1);

    const compoundAssignments = [
      "function init(a?: Record<string, number>, b?: Record<string, number>) {",
      "  a ??= {};",
      "  b ||= {};",
      "}",
    ].join("\n");
    expect(
      scanSourceForEmptyObjectAccumulators("fixture.ts", compoundAssignments),
    ).toHaveLength(2);

    const castParameterDefault =
      "function accumulate(bag = {} as Record<string, number>) { return bag; }";
    expect(
      scanSourceForEmptyObjectAccumulators("fixture.ts", castParameterDefault),
    ).toHaveLength(1);
  });

  it("scans the tree cheaply enough to stay in the unit suite", () => {
    const started = performance.now();
    const rescan = scanForEmptyObjectAccumulators();
    const elapsedMs = performance.now() - started;

    expect(rescan.length).toBe(sites.length);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("requires a reason on every allowlist entry", () => {
    const missing = ALLOWLIST.filter(
      (entry) => entry.reason.trim().length < 20,
    );
    expect(missing.map((entry) => entry.file)).toEqual([]);
  });
});

describe("source text stays reviewable", () => {
  it("has no NUL byte in any source or test file", () => {
    // Git classifies a file containing a NUL byte as BINARY: it prints "Binary
    // files differ" instead of a diff, GitHub renders nothing, and every edit to
    // that file passes review unread. This ratchet file itself shipped a literal
    // NUL as a separator and was invisible for exactly that reason — so the
    // check is the whole tree, not the one file, because the next one will be
    // somewhere else. Write the six-character escape (`\u0000`) instead.
    const roots = [SOURCE_ROOT, path.dirname(fileURLToPath(import.meta.url))];
    const offenders = roots
      .flatMap((root) => collectTypeScriptFiles(root))
      .filter((file) => fs.readFileSync(file).includes(0))
      .map((file) => path.relative(SOURCE_ROOT, file));

    expect(offenders).toEqual([]);
  });
});
