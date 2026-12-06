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
  normalizeTextFragment,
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
  kind: "empty-object-literal" | "legacy-empty-object-literal";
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
    file: "store/native-transaction-state.ts",
    symbol: "closeNativeTransactionCalls",
    kind: "empty-object-literal",
    ordinal: 1,
    fingerprint: "native.calls.ending ??= {}",
    reason:
      "A two-slot `{ drain?: Promise<void>; resolve?: () => void }` struct marking an ending native transaction; its two keys are written by name in this file, never keyed by data.",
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
  kind: "empty-object-literal" | "legacy-empty-object-literal";
  ordinal: number;
  fingerprint: string;
  lineNumber: number;
  line: string;
}>;

/**
 * Verbatim base regexes from the pre-G0 line scanner. Kept running alongside
 * the AST scan so the union of both scans is a superset of the base guard by
 * construction: any line flagged by either the AST visitor or a legacy regex
 * counts and fails unless declared in ALLOWLIST.
 */
const legacyPattern = {
  statement: /=\s*\{\}\s*;\s*$/,
  cast: /=\s*\{\}\s*as\s/,
} as const;

const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

function inspectEmptyObjectLiteral(expression: ts.Expression): Readonly<{
  isEmptyObject: boolean;
  hasCast: boolean;
  literal: ts.Expression;
}> {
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
    literal: unwrapped,
  };
}

/**
 * Sound pre-filter for the AST pass: every declaration initializer, assignment
 * (`=`, `??=`, `||=`, `&&=`), or cast default parameter whose RHS unwraps to an
 * empty `ObjectLiteralExpression` must match this pattern.
 */
const POSSIBLE_EMPTY_OBJECT_ASSIGNMENT_PATTERN =
  /(?:[?|&]{2}|(?<![=!<>]))=(?!=|>)(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n|\(|<[^;{}]+>)*\{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\}/g;

const CONTROL_FLOW_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "switch",
  "with",
  "catch",
]);

const EXPRESSION_PREFIX_TOKENS = new Set([
  "return",
  "throw",
  "yield",
  "await",
  "case",
  "typeof",
  "void",
  "delete",
  "new",
]);

/**
 * Sound fast-path that avoids full-file parsing of large modules whose only
 * `= {}` occurrences are uncast function/method/arrow parameter defaults
 * (`options: SomeOptions = {},`). Returns `true` ONLY when TypeScript itself
 * parses the enclosing parameter header cleanly with zero diagnostics and zero
 * AST hits; every ambiguous or non-parameter shape returns `false` so the full
 * file is parsed.
 */
function isGuaranteedUncastParameterDefault(
  source: string,
  matchText: string,
  matchStart: number,
  matchEnd: number,
): boolean {
  // Compound assignments (`??=`, `||=`, `&&=`) are never parameter defaults.
  if (!matchText.startsWith("=")) return false;

  // An uncast parameter default must be followed immediately by `,` or `)`.
  if (!/^\s*[,)]/.test(source.slice(matchEnd, matchEnd + 32))) return false;

  // Walk back to the enclosing `(` within a bounded window.
  const minPos = Math.max(0, matchStart - 2000);
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let openParen = -1;
  for (
    let index = matchStart - 1;
    index >= minPos && openParen === -1;
    index -= 1
  ) {
    const ch = source.charAt(index);
    switch (ch) {
      case ")": {
        depthParen += 1;
        break;
      }
      case "(": {
        if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
          openParen = index;
        } else {
          depthParen -= 1;
        }
        break;
      }
      case "}": {
        depthBrace += 1;
        break;
      }
      case "{": {
        depthBrace -= 1;
        break;
      }
      case "]": {
        depthBracket += 1;
        break;
      }
      case "[": {
        depthBracket -= 1;
        break;
      }
      default: {
        break;
      }
    }
  }
  if (openParen === -1) return false;

  // Walk forward from `openParen` to the matching `)`.
  const maxPos = Math.min(source.length, matchEnd + 2000);
  let fwdParen = 0;
  let fwdBrace = 0;
  let fwdBracket = 0;
  let closeParen = -1;
  for (let index = openParen; index < maxPos && closeParen === -1; index += 1) {
    const ch = source.charAt(index);
    switch (ch) {
      case "(": {
        fwdParen += 1;
        break;
      }
      case ")": {
        fwdParen -= 1;
        if (fwdParen === 0 && fwdBrace === 0 && fwdBracket === 0) {
          closeParen = index;
        }
        break;
      }
      case "{": {
        fwdBrace += 1;
        break;
      }
      case "}": {
        fwdBrace -= 1;
        break;
      }
      case "[": {
        fwdBracket += 1;
        break;
      }
      case "]": {
        fwdBracket -= 1;
        break;
      }
      default: {
        break;
      }
    }
  }
  if (closeParen === -1 || closeParen < matchEnd) return false;

  // Inspect what precedes `(` to exclude control-flow / expression calls.
  const lineStart = source.lastIndexOf("\n", openParen - 1) + 1;
  const beforeOnLine = source.slice(lineStart, openParen).trimEnd();
  const previousWordMatch = /([A-Za-z_$][\w$]*)$/.exec(beforeOnLine);
  const previousWord = previousWordMatch?.[1];
  if (previousWord !== undefined && CONTROL_FLOW_KEYWORDS.has(previousWord)) {
    return false;
  }

  // Locate the `=>` or `{` that terminates the function/method header.
  const tailWindow = source.slice(
    closeParen + 1,
    Math.min(source.length, closeParen + 400),
  );
  const arrowOrBrace = /^\s*(?:=>|\{|:\s*[^;=]*?(?:=>|\{))/.exec(tailWindow);
  if (arrowOrBrace === null) return false;

  const headerTail = arrowOrBrace[0];
  const isArrow = headerTail.endsWith("=>");
  if (!isArrow) {
    // Non-arrow `{` body: reject call expressions in ternary/value positions
    // (e.g. `cond ? fn(x = {}) : obj\n{`).
    if (/[?:=,(]/.test(beforeOnLine)) return false;
    const leadingWord = /^\s*([A-Za-z_$][\w$]*)/.exec(beforeOnLine)?.[1];
    if (
      leadingWord !== undefined &&
      EXPRESSION_PREFIX_TOKENS.has(leadingWord)
    ) {
      return false;
    }
    if (previousWord === undefined && !beforeOnLine.endsWith(">")) return false;
  }

  const headerSlice = source.slice(openParen, closeParen + 1) + headerTail;
  const snippet =
    isArrow ?
      `const __p = ${headerSlice} undefined;`
    : `function __p${headerSlice} }`;
  const parsed = ts.createSourceFile(
    "param-check.ts",
    snippet,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    ts.ScriptKind.TS,
  );
  const diagnostics = (
    parsed as unknown as Readonly<{ parseDiagnostics?: readonly unknown[] }>
  ).parseDiagnostics;
  if (diagnostics !== undefined && diagnostics.length > 0) return false;

  // Verify the parsed header has zero AST hits (no assignments, casts, or declarations).
  let hasHit = false;
  const visitHeader = (node: ts.Node): void => {
    if (hasHit) return;
    if (
      ts.isBinaryExpression(node) ||
      ts.isPropertyDeclaration(node) ||
      (ts.isVariableDeclaration(node) &&
        !(ts.isIdentifier(node.name) && node.name.text === "__p"))
    ) {
      hasHit = true;
      return;
    }
    if (
      (ts.isParameter(node) || ts.isBindingElement(node)) &&
      node.initializer !== undefined
    ) {
      const inspected = inspectEmptyObjectLiteral(node.initializer);
      if (inspected.isEmptyObject && inspected.hasCast) {
        hasHit = true;
        return;
      }
    }
    ts.forEachChild(node, visitHeader);
  };
  visitHeader(parsed);
  return !hasHit;
}

type RawFoundSite = Omit<FoundSite, "ordinal"> &
  Readonly<{ literalStart?: number }>;

function scanSourceWithAst(
  file: string,
  source: string,
): readonly RawFoundSite[] {
  const matches = [
    ...source.matchAll(POSSIBLE_EMPTY_OBJECT_ASSIGNMENT_PATTERN),
  ];
  if (matches.length === 0) return [];
  const needsFullParse = matches.some(
    (match) =>
      !isGuaranteedUncastParameterDefault(
        source,
        match[0],
        match.index,
        match.index + match[0].length,
      ),
  );
  if (!needsFullParse) return [];
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const lines = source.split("\n");
  const rawSites: RawFoundSite[] = [];

  function recordAt(node: ts.Node, literal: ts.Expression): void {
    const literalStart = literal.getStart(parsed);
    const { line } = parsed.getLineAndCharacterOfPosition(literalStart);
    rawSites.push({
      file,
      symbol: enclosingSymbolPath(node, parsed),
      kind: "empty-object-literal",
      fingerprint: normalizeAstNodeText(node, parsed),
      lineNumber: line + 1,
      line: (lines[line] ?? "").trim(),
      literalStart,
    });
  }

  function visit(node: ts.Node): void {
    if (
      (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
      node.initializer !== undefined
    ) {
      const inspected = inspectEmptyObjectLiteral(node.initializer);
      if (inspected.isEmptyObject) {
        recordAt(node, inspected.literal);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
    ) {
      // Record any assignment whose RHS is an empty literal, whatever its parent.
      const inspected = inspectEmptyObjectLiteral(node.right);
      if (inspected.isEmptyObject) {
        recordAt(node, inspected.literal);
      }
    } else if (
      (ts.isParameter(node) || ts.isBindingElement(node)) &&
      node.initializer !== undefined
    ) {
      const inspected = inspectEmptyObjectLiteral(node.initializer);
      if (inspected.isEmptyObject && inspected.hasCast) {
        recordAt(node, inspected.literal);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(parsed);
  return rawSites;
}

function legacyLineLiteralOffsets(
  rawLine: string,
  lineStartOffset: number,
): readonly number[] {
  const trimmed = rawLine.trim();
  // Doc-comment and comment bodies routinely quote `{}` while explaining
  // this very rule.
  if (trimmed.startsWith("*") || trimmed.startsWith("//")) return [];
  const offsets: number[] = [];
  const statementMatch = legacyPattern.statement.exec(rawLine);
  if (statementMatch !== null) {
    const braceIndex = statementMatch[0].indexOf("{");
    if (braceIndex !== -1) {
      offsets.push(lineStartOffset + statementMatch.index + braceIndex);
    }
  }
  const castMatch = legacyPattern.cast.exec(rawLine);
  if (castMatch !== null) {
    const braceIndex = castMatch[0].indexOf("{");
    if (braceIndex !== -1) {
      const offset = lineStartOffset + castMatch.index + braceIndex;
      if (!offsets.includes(offset)) {
        offsets.push(offset);
      }
    }
  }
  return offsets;
}

const LEGACY_LINE_PREFILTER = /=\s*\{\}/;

function scanSourceWithLegacyPattern(
  file: string,
  source: string,
  coveredLiteralStarts: ReadonlySet<number> = new Set(),
): readonly RawFoundSite[] {
  if (!LEGACY_LINE_PREFILTER.test(source)) return [];
  const rawSites: RawFoundSite[] = [];
  const lines = source.split("\n");
  let lineStartOffset = 0;

  for (const [index, rawLine] of lines.entries()) {
    const offsets = legacyLineLiteralOffsets(rawLine, lineStartOffset);
    const trimmed = rawLine.trim();
    for (const offset of offsets) {
      if (coveredLiteralStarts.has(offset)) continue;
      rawSites.push({
        file,
        symbol: "<legacy-line>",
        kind: "legacy-empty-object-literal",
        fingerprint: normalizeTextFragment(trimmed),
        lineNumber: index + 1,
        line: trimmed,
        literalStart: offset,
      });
    }
    lineStartOffset += rawLine.length + 1;
  }

  return rawSites;
}

function scanSourceForEmptyObjectAccumulators(
  file: string,
  source: string,
): readonly FoundSite[] {
  const astSites = scanSourceWithAst(file, source);
  const coveredLiteralStarts = new Set<number>(
    astSites.flatMap((site) =>
      site.literalStart === undefined ? [] : [site.literalStart],
    ),
  );
  const legacyOnlySites = scanSourceWithLegacyPattern(
    file,
    source,
    coveredLiteralStarts,
  );
  const combined = [...astSites, ...legacyOnlySites].map(
    ({ literalStart: _literalStart, ...site }) => site,
  );
  return assignSymbolOrdinals(combined);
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

  it("catches non-statement-parent assignments in both AST and legacy scans, and unions legacy-only hits", () => {
    const nonStatementAssignments = [
      "other = cache = {};",
      "const f = () => cache = {};",
      "void other, cache = {};",
      "if (cache = {}) { void cache; }",
      "while (cache = {}) { break; }",
      "fn(cache = {}, other);",
      "const obj = { a: cache = {} };",
      "const f = () => (cache = {});",
      "function tricky(x = (cache = {})) { return x; }",
      "const ending = (native.calls.ending ??= {});",
      "cond ? fn(cache = {}) : fallback\n{ void fallback; }",
    ];
    for (const fixture of nonStatementAssignments) {
      expect(scanSourceWithAst("fixture.ts", fixture)).toHaveLength(1);
      expect(
        scanSourceForEmptyObjectAccumulators("fixture.ts", fixture),
      ).toHaveLength(1);
    }
    for (const baseRegexFixture of [
      "other = cache = {};",
      "const f = () => cache = {};",
      "void other, cache = {};",
    ]) {
      expect(
        scanSourceWithLegacyPattern("fixture.ts", baseRegexFixture),
      ).toHaveLength(1);
    }

    // Legacy-only shape (e.g. a template line ending with `= {};` that AST
    // does not treat as an assignment) still fails through the union.
    const legacyOnly = ["const raw = `", "cache = {};", "`;"].join("\n");
    expect(scanSourceWithAst("fixture.ts", legacyOnly)).toEqual([]);
    expect(scanSourceWithLegacyPattern("fixture.ts", legacyOnly)).toHaveLength(
      1,
    );
    expect(
      scanSourceForEmptyObjectAccumulators("fixture.ts", legacyOnly),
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
