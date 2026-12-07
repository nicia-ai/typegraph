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
  diffLegacyLineInventory,
  diffSymbolInventory,
  enclosingSymbolPath,
  enclosingSymbolPathAtOffset,
  formatLegacyLineKey,
  formatSymbolSiteKey,
  type LegacyLineSiteKey,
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
  kind: "empty-object-literal";
  /** 1-based ordinal within `(file, symbol, kind)` in source order. */
  ordinal: number;
  /** Normalized source text fingerprint (comments stripped, whitespace collapsed). */
  fingerprint: string;
  /** Why a `{}` literal is correct here. Mandatory. */
  reason: string;
}>;

type LegacyAllowedSite = LegacyLineSiteKey &
  Readonly<{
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

/**
 * Independent legacy line-scanner allowlist, keyed by `(file, enclosing symbol
 * path, full normalized line text)`. Every non-comment line matching
 * `legacyPattern.statement` or `legacyPattern.cast` is checked against this
 * list directly without deduplicating against the AST scan.
 */
const LEGACY_ALLOWLIST: readonly LegacyAllowedSite[] = [
  {
    file: "backend/drizzle/contribution-materializations.ts",
    symbol: "gateFulltextMethods",
    line: "} = {};",
    reason:
      "`gated` is keyed by `keyof GatableFulltextBackend` — a closed set of method names written in this file, not data.",
  },
  {
    file: "backend/graph-backend-keys.ts",
    symbol: "<module>",
    line: "> = {};",
    reason:
      "A compile-time exhaustiveness witness (`Record<Exclude<keyof GraphBackend, …>, never>`); never read, never assigned.",
  },
  {
    file: "backend/lazy-backend.ts",
    symbol: "buildBackendMembers",
    line: "const members: Record<PropertyKey, unknown> = {};",
    reason:
      "`buildBackendMembers` assembles a backend from its groups; every key is a backend member name a group returns, written by name in the backend files, not data. The backend keeps `Object.prototype`, as a lazily built one does.",
  },
  {
    file: "backend/serialized-execution-queue.ts",
    symbol: "createSerializedExecutionQueue",
    line: "const taskMarker: object = {};",
    reason:
      "An identity sentinel compared by reference; no key is ever assigned to it.",
  },
  {
    file: "backend/session-savepoint.ts",
    symbol: "decideInsideDriverScope",
    line: "const decided: { release?: ReleaseDecision<T> } = {};",
    reason:
      "A one-slot holder with the single static key `release`, set from inside the driver scope; never keyed by data.",
  },
  {
    file: "graph-extension/validation.ts",
    symbol: "validatePropertyModifiers",
    line: "searchable = {};",
    reason:
      "The `{ language?: string }` modifier struct in its default form — a fixed shape, not a bag.",
  },
  {
    file: "interchange/export.ts",
    symbol: "createRendezvousChannel/finish",
    line: "terminal = {};",
    reason:
      "A `{ error?: unknown }` discriminator marking the channel closed; its one key is written by name in this file.",
  },
  {
    file: "utils/object.ts",
    symbol: "compactUndefined",
    line: "const result: Record<string, unknown> = {};",
    reason:
      "`compactUndefined` rebuilds an OPTION/STRUCT literal whose keys the caller writes out by name (every call site passes a literal). Its result is a public struct compared with `toStrictEqual`, so it must keep `Object.prototype`.",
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

type LegacyFoundSite = LegacyLineSiteKey & Readonly<{ lineNumber: number }>;

/**
 * Verbatim base regexes from the pre-G0 line scanner. Kept running as a
 * separate, independent check alongside the AST scan (with no deduplication):
 * any line flagged by either regex must match `LEGACY_ALLOWLIST` exactly, even
 * if the AST scan accepts the site.
 */
const legacyPattern = {
  statement: /=\s*\{\}\s*;\s*$/,
  cast: /=\s*\{\}\s*as\s/,
} as const;

const {
  createSourceFile,
  forEachChild,
  isAsExpression,
  isBinaryExpression,
  isBindingElement,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParameter,
  isParenthesizedExpression,
  isPropertyDeclaration,
  isSatisfiesExpression,
  isTypeAssertionExpression,
  isTypeNode,
  isVariableDeclaration,
  JSDocParsingMode,
  ScriptKind,
  ScriptTarget,
  SyntaxKind,
} = ts;

const ASSIGNMENT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  SyntaxKind.EqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
]);

function inspectEmptyObjectLiteral(expression: ts.Expression): Readonly<{
  isEmptyObject: boolean;
  hasCast: boolean;
  literal: ts.Expression;
}> {
  let unwrapped: ts.Expression = expression;
  let hasCast = false;
  while (
    isParenthesizedExpression(unwrapped) ||
    isAsExpression(unwrapped) ||
    isSatisfiesExpression(unwrapped) ||
    isTypeAssertionExpression(unwrapped) ||
    isNonNullExpression(unwrapped)
  ) {
    if (
      isAsExpression(unwrapped) ||
      isSatisfiesExpression(unwrapped) ||
      isTypeAssertionExpression(unwrapped)
    ) {
      hasCast = true;
    }
    unwrapped = unwrapped.expression;
  }
  return {
    isEmptyObject:
      isObjectLiteralExpression(unwrapped) && unwrapped.properties.length === 0,
    hasCast,
    literal: unwrapped,
  };
}

const AST_PARSE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ScriptTarget.Latest,
  jsDocParsingMode: JSDocParsingMode.ParseNone,
};

/**
 * Minimal sound pre-filter for the AST pass: every file whose text contains
 * `{}` after `=`, `>`, or `(` (allowing intervening whitespace or comments) is
 * parsed in full with the TypeScript AST. No regex fast path decides that a
 * matching file is clean.
 */
function hasEmptyBracesAfterDelimiter(source: string): boolean {
  // Deliberately over-select: comments and strings can contain delimiter
  // characters, so only the AST may decide whether a candidate is a site.
  let position = source.indexOf("{");
  while (position !== -1) {
    let after = position + 1;
    while (after < source.length) {
      const code = source.codePointAt(after);
      if (code !== undefined && ts.isWhiteSpaceLike(code)) {
        after += 1;
        continue;
      }
      if (code === 47 && source.codePointAt(after + 1) === 42) {
        const end = source.indexOf("*/", after + 2);
        if (end === -1) break;
        after = end + 2;
        continue;
      }
      if (code === 47 && source.codePointAt(after + 1) === 47) {
        const end = source.indexOf("\n", after + 2);
        if (end === -1) break;
        after = end + 1;
        continue;
      }
      break;
    }
    if (source.codePointAt(after) === 125) {
      let before = position - 1;
      while (before >= 0) {
        const code = source.codePointAt(before);
        if (code !== undefined && ts.isWhiteSpaceLike(code)) {
          before -= 1;
          continue;
        }
        if (
          code === 47 &&
          before > 0 &&
          source.codePointAt(before - 1) === 42
        ) {
          const start = source.lastIndexOf("/*", before - 2);
          if (start === -1) return true;
          before = start - 1;
          continue;
        }
        break;
      }
      const previous = source.codePointAt(before);
      if (previous === 61 || previous === 62 || previous === 40) return true;
      // A `//` before the braces might be a comment or part of a string.
      // Either way, defer the decision to the AST.
      const lineStart = source.lastIndexOf("\n", before) + 1;
      if (source.includes("//", lineStart)) return true;
    }
    position = source.indexOf("{", position + 1);
  }
  return false;
}

type RawFoundSite = Omit<FoundSite, "ordinal">;

const KIND_FIRST_TYPE = SyntaxKind.FirstTypeNode;
const KIND_LAST_TYPE = SyntaxKind.LastTypeNode;
const KIND_IMPORT_DECLARATION = SyntaxKind.ImportDeclaration;
const KIND_INTERFACE_DECLARATION = SyntaxKind.InterfaceDeclaration;
const KIND_TYPE_ALIAS_DECLARATION = SyntaxKind.TypeAliasDeclaration;
const KIND_VARIABLE_DECLARATION = SyntaxKind.VariableDeclaration;
const KIND_PROPERTY_DECLARATION = SyntaxKind.PropertyDeclaration;
const KIND_BINARY_EXPRESSION = SyntaxKind.BinaryExpression;
const KIND_PARAMETER = SyntaxKind.Parameter;
const KIND_BINDING_ELEMENT = SyntaxKind.BindingElement;

function matchEmptyObjectAstTarget(node: ts.Node): ts.Expression | undefined {
  const kind = node.kind;
  if (
    kind === KIND_VARIABLE_DECLARATION ||
    kind === KIND_PROPERTY_DECLARATION
  ) {
    if (
      (isVariableDeclaration(node) || isPropertyDeclaration(node)) &&
      node.initializer !== undefined
    ) {
      const inspected = inspectEmptyObjectLiteral(node.initializer);
      return inspected.isEmptyObject ? inspected.literal : undefined;
    }
    return undefined;
  }
  if (kind === KIND_BINARY_EXPRESSION) {
    if (
      isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
    ) {
      // Record any assignment whose RHS is an empty literal, whatever its parent.
      const inspected = inspectEmptyObjectLiteral(node.right);
      return inspected.isEmptyObject ? inspected.literal : undefined;
    }
    return undefined;
  }
  if (
    (kind === KIND_PARAMETER || kind === KIND_BINDING_ELEMENT) &&
    (isParameter(node) || isBindingElement(node)) &&
    node.initializer !== undefined
  ) {
    const inspected = inspectEmptyObjectLiteral(node.initializer);
    return inspected.isEmptyObject && inspected.hasCast ?
        inspected.literal
      : undefined;
  }
  return undefined;
}

function isPureTypeSubtree(node: ts.Node): boolean {
  const kind = node.kind;
  if (ts.isExpressionWithTypeArguments(node)) return false;
  return (
    kind === KIND_IMPORT_DECLARATION ||
    kind === KIND_INTERFACE_DECLARATION ||
    kind === KIND_TYPE_ALIAS_DECLARATION ||
    (kind >= KIND_FIRST_TYPE && kind <= KIND_LAST_TYPE) ||
    isTypeNode(node)
  );
}

function scanSourceWithAst(
  file: string,
  source: string,
  parsedCache?: { value?: ts.SourceFile },
): readonly FoundSite[] {
  if (!hasEmptyBracesAfterDelimiter(source)) return [];
  const parsed =
    parsedCache?.value ??
    createSourceFile(
      file,
      source,
      AST_PARSE_OPTIONS,
      /* setParentNodes */ false,
      ScriptKind.TS,
    );
  if (parsedCache !== undefined) {
    parsedCache.value = parsed;
  }
  const lines = source.split("\n");
  const rawSites: RawFoundSite[] = [];
  const ancestors: ts.Node[] = [];
  const needsLegacyParents = LEGACY_LINE_PREFILTER.test(source);

  function visit(node: ts.Node): void {
    ancestors.push(node);
    const pureType = isPureTypeSubtree(node);
    if (pureType && !needsLegacyParents) {
      ancestors.pop();
      return;
    }
    const literal = pureType ? undefined : matchEmptyObjectAstTarget(node);
    if (literal !== undefined) {
      for (const [index, ancestor] of ancestors.entries()) {
        if (index > 0) Reflect.set(ancestor, "parent", ancestors[index - 1]);
      }
      const literalStart = literal.getStart(parsed);
      const { line } = parsed.getLineAndCharacterOfPosition(literalStart);
      rawSites.push({
        file,
        symbol: enclosingSymbolPath(node, parsed),
        kind: "empty-object-literal",
        fingerprint: normalizeAstNodeText(node, parsed),
        lineNumber: line + 1,
        line: (lines[line] ?? "").trim(),
      });
    }
    forEachChild(node, (child) => {
      if (needsLegacyParents) Reflect.set(child, "parent", node);
      visit(child);
    });
    ancestors.pop();
  }

  visit(parsed);
  return assignSymbolOrdinals(rawSites);
}

const LEGACY_LINE_PREFILTER = /=\s*\{\}/;

function scanSourceWithLegacyPattern(
  file: string,
  source: string,
  parsedCache?: { value?: ts.SourceFile },
): readonly LegacyFoundSite[] {
  if (!LEGACY_LINE_PREFILTER.test(source)) return [];
  const sites: LegacyFoundSite[] = [];
  const lines = source.split("\n");
  let parsed: ts.SourceFile | undefined = parsedCache?.value;
  let lineStartOffset = 0;

  for (const [index, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim();
    // Doc-comment and comment bodies routinely quote `{}` while explaining
    // this very rule.
    if (
      !trimmed.startsWith("*") &&
      !trimmed.startsWith("//") &&
      (legacyPattern.statement.test(trimmed) ||
        legacyPattern.cast.test(trimmed))
    ) {
      const match =
        legacyPattern.statement.exec(rawLine) ??
        legacyPattern.cast.exec(rawLine);
      const offset = lineStartOffset + (match?.index ?? 0);
      parsed ??= createSourceFile(
        file,
        source,
        AST_PARSE_OPTIONS,
        /* setParentNodes */ true,
        ScriptKind.TS,
      );
      if (parsedCache !== undefined) {
        parsedCache.value = parsed;
      }
      sites.push({
        file,
        symbol: enclosingSymbolPathAtOffset(parsed, offset),
        line: normalizeTextFragment(trimmed),
        lineNumber: index + 1,
      });
    }
    lineStartOffset += rawLine.length + 1;
  }

  return sites;
}

type DualScanResult = Readonly<{
  astSites: readonly FoundSite[];
  legacySites: readonly LegacyFoundSite[];
}>;

function scanSourceForEmptyObjectAccumulators(
  file: string,
  source: string,
): DualScanResult {
  const parsedCache: { value?: ts.SourceFile } = {};
  return {
    astSites: scanSourceWithAst(file, source, parsedCache),
    legacySites: scanSourceWithLegacyPattern(file, source, parsedCache),
  };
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

const SOURCE_TEXTS = collectTypeScriptFiles(SOURCE_ROOT).map((file) => ({
  file: path.relative(SOURCE_ROOT, file).replaceAll(path.sep, "/"),
  source: fs.readFileSync(file, "utf8"),
}));

function scanForEmptyObjectAccumulators(): DualScanResult {
  const astSites: FoundSite[] = [];
  const legacySites: LegacyFoundSite[] = [];
  for (const { file, source } of SOURCE_TEXTS) {
    const result = scanSourceForEmptyObjectAccumulators(file, source);
    astSites.push(...result.astSites);
    legacySites.push(...result.legacySites);
  }
  return { astSites, legacySites };
}

describe("data-keyed bag ratchet", () => {
  const scan = scanForEmptyObjectAccumulators();
  const astDiff = diffSymbolInventory(scan.astSites, ALLOWLIST);
  const legacyDiff = diffLegacyLineInventory(
    scan.legacySites,
    LEGACY_ALLOWLIST,
  );

  it("has no empty-object-literal accumulator outside the allowlist", () => {
    const reported = [
      ...astDiff.undeclared.map(
        (site) =>
          `[ast] ${formatSymbolSiteKey(site)} (${site.file}:${site.lineNumber})  ${site.line}`,
      ),
      ...legacyDiff.undeclared.map(
        (site) =>
          `[legacy] ${formatLegacyLineKey(site)} (${site.file}:${site.lineNumber})`,
      ),
    ];
    if (reported.length > 0) {
      // Thrown rather than asserted so the remediation instructions lead the
      // failure output instead of trailing a diff of anonymous strings.
      throw new Error(
        `A \`{}\` literal was assigned in statement position at a site the allowlist does not cover:\n\n${reported.join("\n")}\n\n` +
          `If its keys are DATA — a kind name, a schema property name, a JSON-Schema keyword, a query alias, anything off \`JSON.parse\` — build it with \`createDataKeyedBag()\` from src/utils/object.ts. A \`bag[key] = value\` with \`key === "__proto__"\` reaches \`Object.prototype\`'s setter and silently drops the value.\n\n` +
          `If its keys are STATIC — an options struct, a discriminated-union member, a fixed lookup table — add it to ALLOWLIST (and LEGACY_ALLOWLIST if matched by the base regex) in this file with a one-line reason.`,
      );
    }
    expect(reported).toEqual([]);
  });

  it("has no stale allowlist entry", () => {
    // An allowlist that outlives the code it excuses is how the class comes
    // back: the next reader trusts a list that no longer describes the tree.
    const reported = [
      ...astDiff.stale.map((entry) => `[ast] ${formatSymbolSiteKey(entry)}`),
      ...legacyDiff.stale.map(
        (entry) => `[legacy] ${formatLegacyLineKey(entry)}`,
      ),
    ];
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
    expect(found.astSites).toHaveLength(1);
    expect(found.astSites[0]?.symbol).toBe("defineGraph");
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
    ).toEqual({ astSites: [], legacySites: [] });
  });

  it("catches class property initializers, compound assignments, and cast parameter defaults", () => {
    const classProperty =
      "class Registry { readonly entries: Record<string, number> = {}; }";
    expect(scanSourceWithAst("fixture.ts", classProperty)).toHaveLength(1);

    const compoundAssignments = [
      "function init(a?: Record<string, number>, b?: Record<string, number>) {",
      "  a ??= {};",
      "  b ||= {};",
      "}",
    ].join("\n");
    expect(scanSourceWithAst("fixture.ts", compoundAssignments)).toHaveLength(
      2,
    );

    const castParameterDefault =
      "function accumulate(bag = {} as Record<string, number>) { return bag; }";
    expect(scanSourceWithAst("fixture.ts", castParameterDefault)).toHaveLength(
      1,
    );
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
    // does not treat as an assignment) still fails through the independent legacy check.
    const legacyOnly = ["const raw = `", "cache = {};", "`;"].join("\n");
    expect(scanSourceWithAst("fixture.ts", legacyOnly)).toEqual([]);
    expect(scanSourceWithLegacyPattern("fixture.ts", legacyOnly)).toHaveLength(
      1,
    );
  });

  it("rejects angle-bracket object-type assertions, call-before-block assignments, and allowlisted-line keyword edits", () => {
    // 1. Angle-bracket assertion whose type contains `{ ... }` alone in a file.
    const angleBracketAssertion = "const bag = <{ [key: string]: number }>{};";
    expect(scanSourceWithAst("fixture.ts", angleBracketAssertion)).toHaveLength(
      1,
    );

    // 2. Call expression `fn(cache = {})` followed by `{` on the next line.
    const callBeforeBlock = "fn(cache = {})\n{\n  void cache;\n}";
    expect(scanSourceWithAst("fixture.ts", callBeforeBlock)).toHaveLength(1);

    // 3. Mutating `const result` -> `let result` in `utils/object.ts` leaves
    //    the AST `VariableDeclaration` fingerprint unchanged, but fails the
    //    independent legacy line check.
    const objectFile = "utils/object.ts";
    const objectSource = fs.readFileSync(
      path.join(SOURCE_ROOT, objectFile),
      "utf8",
    );
    const letMutant = objectSource.replace(
      "const result: Record<string, unknown> = {};",
      "let result: Record<string, unknown> = {};",
    );
    expect(letMutant).not.toBe(objectSource);
    const objectAstAllowlist = ALLOWLIST.filter(
      (entry) => entry.file === objectFile,
    );
    const objectLegacyAllowlist = LEGACY_ALLOWLIST.filter(
      (entry) => entry.file === objectFile,
    );
    expect(
      diffSymbolInventory(
        scanSourceWithAst(objectFile, letMutant),
        objectAstAllowlist,
      ),
    ).toEqual({ undeclared: [], stale: [] });
    const letLegacyDiff = diffLegacyLineInventory(
      scanSourceWithLegacyPattern(objectFile, letMutant),
      objectLegacyAllowlist,
    );
    expect(letLegacyDiff.undeclared).toHaveLength(1);
    expect(letLegacyDiff.undeclared[0]?.line).toBe(
      "let result: Record<string, unknown> = {};",
    );
    expect(letLegacyDiff.stale).toHaveLength(1);
  });

  it("scans empty objects after URL strings", () => {
    for (const source of [
      'export const u = "http://example"; export const bag = <{ [key: string]: number }>{};',
      'export const u = "http://example"; g(cache = {});',
    ]) {
      expect(scanSourceWithAst("fixture.ts", source)).toHaveLength(1);
    }
  });

  it("scans assignments after Unicode and control whitespace", () => {
    for (const separator of ["\u00A0", "\v", "\f"]) {
      const source = `export const x = g(cache =${separator}{});`;
      expect(scanSourceWithAst("fixture.ts", source)).toHaveLength(1);
    }
  });

  it("scans assignments in class heritage expressions", () => {
    expect(
      scanSourceWithAst(
        "fixture.ts",
        "export class A extends mixin(cache = {}) {}",
      ),
    ).toHaveLength(1);
  });

  it("scans the tree cheaply enough to stay in the unit suite", () => {
    const started = performance.now();
    const cpuStart = process.cpuUsage();
    const rescan = scanForEmptyObjectAccumulators();
    const cpuDelta = process.cpuUsage(cpuStart);
    const elapsedMs = (cpuDelta.user + cpuDelta.system) / 1000;
    const wallElapsedMs = performance.now() - started;
    console.info(
      `bag scan budget: CPU ${elapsedMs.toFixed(1)} ms; wall ${wallElapsedMs.toFixed(1)} ms`,
    );

    expect(rescan.astSites.length).toBe(scan.astSites.length);
    expect(rescan.legacySites.length).toBe(scan.legacySites.length);
    expect(elapsedMs).toBeLessThan(2000);
    expect(wallElapsedMs).toBeLessThan(2000);
  });

  it("requires a reason on every allowlist entry", () => {
    const missing = [...ALLOWLIST, ...LEGACY_ALLOWLIST].filter(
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
