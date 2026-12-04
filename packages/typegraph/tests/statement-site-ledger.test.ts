/**
 * The statement-site ledger: every place Store-side code (`src/**` outside
 * the backend layer) still reaches a backend member directly, counted per
 * file and category, resolved through the checker rather than by name. Call
 * sites move to the dispatch facade (`src/backend/statements.ts`) lane by
 * lane, and each conversion lowers its file's row in
 * `statement-site-ledger.json` in the same commit: a count only falls.
 *
 * Categories:
 * - `s` a call, reference or receiver of a `GraphBackend` member or of a
 *   member of one of its bags (`catalog`, `lineage`, `recordedTime`,
 *   `commands`, …); facts (`dialect`, `capabilities`, …) and bag facts
 *   (`recordedTime.source`, …) are not counted;
 * - `p` a presence test of one (`=== undefined`, `!x`, `x ??`, `x ? :`, …);
 * - `d` a destructuring of one;
 * - `o` a read of an operation's `backend` / `control` handle;
 * - `v` an overlay or projection call (`deriveBackend`, `projectBackend`, …);
 * - `b` a parameter or field typed as a backend (a type whose `getNode`,
 *   `insertNode` or `execute` is the `GraphBackend` member).
 *
 * A file's `projectionMembers` names functions whose bodies are backend
 * layer beneath dispatch (a projection's member bodies): they are not
 * counted, and each name must exist in the file.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { isBundleBindingReceiver } from "../scripts/bundle-member-access-scan";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const BACKEND_LAYER = path.join(SOURCE_ROOT, "backend");
const BACKEND_TYPES = path.join(SOURCE_ROOT, "backend/types.ts");
const OPERATION_SCOPE = path.join(SOURCE_ROOT, "store/operation-scope.ts");
const LEDGER_PATH = path.join(
  import.meta.dirname,
  "statement-site-ledger.json",
);
const SCAN_TIMEOUT_MS = 180_000;

const CATEGORIES = ["s", "p", "d", "o", "v", "b"] as const;
type Category = (typeof CATEGORIES)[number];

const FACT_MEMBERS: ReadonlySet<string> = new Set([
  "dialect",
  "capabilities",
  "tableNames",
  "fulltextStrategy",
  "vectorStrategy",
  "fenceSql",
  "compileSql",
]);
/** Bag members read as facts, never dispatched: `PortFactMember` in `src/backend/kernel/api.ts`. */
const PORT_FACT_MEMBERS: ReadonlyMap<string, string> = new Map([
  ["commands", "session"],
  ["catalog", "indexBehavior"],
  ["recordedTime", "source"],
]);
const OPERATION_HANDLES: ReadonlySet<string> = new Set(["backend", "control"]);
const OVERLAY_CALLEES: ReadonlySet<string> = new Set([
  "deriveBackend",
  "projectBackend",
  "projectBackendWithout",
  "projectGraphBackend",
  "deriveTransactionSessionBackend",
  "deriveTransactionSessionBackendByMember",
]);
const BACKEND_PROBE_MEMBERS = ["getNode", "insertNode", "execute"] as const;
const EQUALITY_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const SHORT_CIRCUIT_OPERATORS: ReadonlySet<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

type LedgerRow = Readonly<
  Record<Category, number> & { projectionMembers?: readonly string[] }
>;
type Ledger = Readonly<{ files: Readonly<Record<string, LedgerRow>> }>;

type Site = Readonly<{ file: string; line: number; category: Category }>;

/** A `GraphBackend` fact, a top-level member, or a callable member of one of its bags. */
type MemberClass = Readonly<{ kind: "fact" | "top" | "bag" }>;

function readLedger(): Ledger {
  return JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as Ledger;
}

function createSourceProgram(): ts.Program {
  const configPath = path.join(PACKAGE_ROOT, "tsconfig.json");
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        );
      },
    },
  );
  if (parsed === undefined) throw new Error(`Could not read ${configPath}`);
  return ts.createProgram({
    rootNames: parsed.fileNames.filter((file) =>
      file.startsWith(SOURCE_ROOT + path.sep),
    ),
    options: parsed.options,
  });
}

/** The declarations of `GraphBackend`'s members and of its bags' callable members. */
function backendMemberIndex(
  program: ts.Program,
  checker: ts.TypeChecker,
): (symbol: ts.Symbol | undefined) => MemberClass | undefined {
  const typesSource = program.getSourceFile(BACKEND_TYPES);
  if (typesSource === undefined) throw new Error("backend types not found");
  let graphBackend: ts.Type | undefined;
  ts.forEachChild(typesSource, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === "GraphBackend") {
      graphBackend = checker.getTypeAtLocation(node.name);
    }
  });
  if (graphBackend === undefined) throw new Error("GraphBackend not found");

  const topDeclarations = new Map<ts.Declaration, string>();
  const bagDeclarations = new Set<ts.Declaration>();
  for (const member of graphBackend.getProperties()) {
    for (const declaration of member.declarations ?? []) {
      topDeclarations.set(declaration, member.name);
    }
    if (FACT_MEMBERS.has(member.name)) continue;
    const declaration = member.valueDeclaration ?? member.declarations?.[0];
    if (declaration === undefined) continue;
    const type = checker.getNonNullableType(
      checker.getTypeOfSymbolAtLocation(member, declaration),
    );
    if (type.getCallSignatures().length > 0) continue;
    for (const property of type.getProperties()) {
      if (PORT_FACT_MEMBERS.get(member.name) === property.name) continue;
      const propertyDeclaration =
        property.valueDeclaration ?? property.declarations?.[0];
      if (propertyDeclaration === undefined) continue;
      const propertyType = checker.getNonNullableType(
        checker.getTypeOfSymbolAtLocation(property, propertyDeclaration),
      );
      if (propertyType.getCallSignatures().length === 0) continue;
      for (const bagDeclaration of property.declarations ?? []) {
        bagDeclarations.add(bagDeclaration);
      }
    }
  }

  function classify(symbol: ts.Symbol | undefined): MemberClass | undefined {
    if (symbol === undefined) return undefined;
    const resolved =
      (symbol.flags & ts.SymbolFlags.Alias) === 0 ?
        symbol
      : checker.getAliasedSymbol(symbol);
    for (const declaration of resolved.declarations ?? []) {
      const top = topDeclarations.get(declaration);
      if (top !== undefined) {
        return { kind: FACT_MEMBERS.has(top) ? "fact" : "top" };
      }
      if (bagDeclarations.has(declaration)) return { kind: "bag" };
    }
    if ((resolved.flags & ts.SymbolFlags.Transient) !== 0) {
      for (const root of checker.getRootSymbols(resolved)) {
        if (root === resolved) continue;
        const hit = classify(root);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  }
  return classify;
}

function memberUseCategory(node: ts.Node): Category {
  const parent = node.parent;
  if (
    ts.isBinaryExpression(parent) &&
    (EQUALITY_OPERATORS.has(parent.operatorToken.kind) ||
      SHORT_CIRCUIT_OPERATORS.has(parent.operatorToken.kind))
  ) {
    return "p";
  }
  if (
    ts.isPrefixUnaryExpression(parent) ||
    ts.isConditionalExpression(parent)
  ) {
    return "p";
  }
  return "s";
}

function functionName(node: ts.Node): string | undefined {
  if (
    (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text;
  }
  if (
    (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) ||
      ts.isFunctionExpression(node.initializer))
  ) {
    return node.name.text;
  }
  return undefined;
}

/** `symbol` is an operation's `backend` / `control` handle. */
function isOperationHandle(symbol: ts.Symbol | undefined): boolean {
  return (
    symbol !== undefined &&
    OPERATION_HANDLES.has(symbol.name) &&
    (symbol.declarations ?? []).some(
      (declaration) => declaration.getSourceFile().fileName === OPERATION_SCOPE,
    )
  );
}

type SiteScan = Readonly<{
  sites: readonly Site[];
  /** Per scanned file, the function names it declares. */
  functionNames: ReadonlyMap<string, ReadonlySet<string>>;
}>;

function scanStatementSites(ledger: Ledger): SiteScan {
  const program = createSourceProgram();
  const checker = program.getTypeChecker();
  const classify = backendMemberIndex(program, checker);
  const sites: Site[] = [];
  const functionNames = new Map<string, Set<string>>();

  function isBackendTyped(typeNode: ts.TypeNode): boolean {
    const type = checker.getTypeAtLocation(typeNode);
    const probe = BACKEND_PROBE_MEMBERS.map((name) =>
      type.getProperty(name),
    ).find((property) => property !== undefined);
    return classify(probe)?.kind === "top";
  }

  for (const source of program.getSourceFiles()) {
    const fileName = source.fileName;
    if (!fileName.startsWith(SOURCE_ROOT + path.sep)) continue;
    if (fileName.startsWith(BACKEND_LAYER + path.sep)) continue;
    const file = path.relative(PACKAGE_ROOT, fileName);
    const excluded = new Set(ledger.files[file]?.projectionMembers);
    const declared = new Set<string>();
    functionNames.set(file, declared);
    const record = (node: ts.Node, category: Category): void => {
      const { line } = source.getLineAndCharacterOfPosition(
        node.getStart(source),
      );
      sites.push({ file, line: line + 1, category });
    };

    const visit = (node: ts.Node): void => {
      const name = functionName(node);
      if (name !== undefined) {
        declared.add(name);
        if (excluded.has(name)) return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        const receiverType = checker.getNonNullableType(
          checker.getTypeAtLocation(node.expression),
        );
        if (isBundleBindingReceiver(checker, receiverType)) {
          ts.forEachChild(node, visit);
          return;
        }
        const symbol = checker.getSymbolAtLocation(node.name);
        const member = classify(symbol);
        if (member !== undefined && member.kind !== "fact") {
          record(node, memberUseCategory(node));
        } else if (member === undefined && isOperationHandle(symbol)) {
          record(node, "o");
        }
      } else if (
        ts.isBindingElement(node) &&
        ts.isObjectBindingPattern(node.parent)
      ) {
        const receiverType = checker.getNonNullableType(
          checker.getTypeAtLocation(node.parent),
        );
        if (isBundleBindingReceiver(checker, receiverType)) {
          ts.forEachChild(node, visit);
          return;
        }
        const propertyName = node.propertyName ?? node.name;
        if (ts.isIdentifier(propertyName)) {
          const property = checker
            .getTypeAtLocation(node.parent)
            .getProperty(propertyName.text);
          const member = classify(property);
          if (member !== undefined && member.kind !== "fact") record(node, "d");
        }
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const calleeName =
          ts.isIdentifier(callee) ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text
          : undefined;
        if (calleeName !== undefined && OVERLAY_CALLEES.has(calleeName)) {
          record(node, "v");
        }
      } else if (
        (ts.isParameter(node) ||
          ts.isPropertySignature(node) ||
          ts.isPropertyDeclaration(node)) &&
        node.type !== undefined &&
        isBackendTyped(node.type)
      ) {
        record(node, "b");
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { sites, functionNames };
}

function countsOf(
  sites: readonly Site[],
): Map<string, Record<Category, number>> {
  const counts = new Map<string, Record<Category, number>>();
  for (const site of sites) {
    const row = counts.get(site.file) ?? { s: 0, p: 0, d: 0, o: 0, v: 0, b: 0 };
    row[site.category] += 1;
    counts.set(site.file, row);
  }
  return counts;
}

/** Every disagreement between the tree and the ledger, as the fix it needs. */
function ledgerFindings(ledger: Ledger, scan: SiteScan): string[] {
  const counts = countsOf(scan.sites);
  const findings: string[] = [];
  for (const [file, row] of counts) {
    const recorded = ledger.files[file];
    if (recorded === undefined) {
      const lines = scan.sites
        .filter((site) => site.file === file)
        .map((site) => `${site.category}@${file}:${site.line}`);
      findings.push(
        `${file} has statement sites but no ledger row (convert them, or add the row in a reviewed commit): ${lines.join(", ")}`,
      );
      continue;
    }
    for (const category of CATEGORIES) {
      const actual = row[category];
      const allowed = recorded[category];
      if (actual > allowed) {
        const lines = scan.sites
          .filter((site) => site.file === file && site.category === category)
          .map((site) => `${file}:${site.line}`);
        findings.push(
          `${file} ${category}: ${actual} sites, ledger allows ${allowed}. A count only falls; the sites: ${lines.join(", ")}`,
        );
      } else if (actual < allowed) {
        findings.push(
          `${file} ${category}: ${actual} sites, ledger says ${allowed}. Lower the row to ${actual}.`,
        );
      }
    }
  }
  for (const [file, recorded] of Object.entries(ledger.files)) {
    if (!counts.has(file)) {
      for (const category of CATEGORIES) {
        if (recorded[category] > 0) {
          findings.push(
            `${file} ${category}: 0 sites, ledger says ${recorded[category]}. Lower the row to 0.`,
          );
        }
      }
    }
    const declared = scan.functionNames.get(file) ?? new Set<string>();
    for (const name of recorded.projectionMembers ?? []) {
      if (!declared.has(name)) {
        findings.push(
          `${file}: projection member ${name} is not a function in the file.`,
        );
      }
    }
  }
  return findings;
}

describe("statement-site ledger", () => {
  it("uses the shared brand skip", () => {
    expect(readFileSync(import.meta.filename, "utf8")).not.toContain(
      "BUNDLE" + "_BINDING",
    );
  });
  it(
    "every file's statement sites equal its ledger row",
    { timeout: SCAN_TIMEOUT_MS },
    () => {
      const ledger = readLedger();
      expect(ledgerFindings(ledger, scanStatementSites(ledger))).toEqual([]);
    },
  );
});
