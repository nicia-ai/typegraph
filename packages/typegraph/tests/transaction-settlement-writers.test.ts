/** The four gate decisions own transaction-state writes across the source tree. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

// Type-checking the whole source tree takes seconds alone and longer under load.
const PROGRAM_SCAN_TIMEOUT_MS = 120_000;
const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const DECISION_FUNCTIONS: ReadonlySet<string> = new Set([
  "admitDispatch",
  "admitMember",
  "settleMember",
  "settleCall",
]);
const NATIVE_WRITERS: ReadonlySet<string> = new Set([
  "clearNativeTransactionNeedsProbe",
  "doomNativeTransaction",
  "markNativeTransactionEngineAborted",
  "markNativeTransactionEngineEnded",
  "markNativeTransactionNeedsProbe",
]);

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith(".ts") ? [filename] : [];
  });
}

function enclosingDecision(node: ts.Node): string | undefined {
  let parent = Reflect.get(node, "parent") as ts.Node | undefined;
  while (parent !== undefined) {
    if (ts.isFunctionDeclaration(parent) && parent.name !== undefined)
      return parent.name.text;
    parent = Reflect.get(parent, "parent");
  }
  return undefined;
}

function writesSettlementState(
  expression: ts.Expression,
  checker: ts.TypeChecker,
): boolean {
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const property = expression.name.text;
  if (
    property === "hasEffect" ||
    property === "unprovedEffectFailure" ||
    property === "doom"
  )
    return true;
  if (property !== "status" && property !== "failure") return false;
  const symbol = checker.getSymbolAtLocation(expression.name);
  return (
    symbol?.declarations?.some((declaration) =>
      declaration
        .getSourceFile()
        .fileName.endsWith("/native-transaction-state.ts"),
    ) ?? false
  );
}

it(
  "keeps transaction state writers inside the four decisions",
  () => {
    const violations: string[] = [];
    const configPath = ts.findConfigFile(
      SOURCE_ROOT,
      (fileName) => ts.sys.fileExists(fileName),
      "tsconfig.json",
    );
    if (configPath === undefined)
      throw new Error("Missing package tsconfig.json");
    const config = ts.readConfigFile(configPath, (fileName) =>
      ts.sys.readFile(fileName),
    );
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      path.dirname(configPath),
    );
    const program = ts.createProgram(parsed.fileNames, {
      ...parsed.options,
      noEmit: true,
    });
    const checker = program.getTypeChecker();
    for (const filename of sourceFiles(SOURCE_ROOT)) {
      if (filename.endsWith("/native-transaction-state.ts")) continue;
      const source =
        program.getSourceFile(filename) ??
        ts.createSourceFile(
          filename,
          readFileSync(filename, "utf8"),
          ts.ScriptTarget.Latest,
          true,
        );
      function visit(node: ts.Node): void {
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
            node.operatorToken.kind ===
              ts.SyntaxKind.QuestionQuestionEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
          writesSettlementState(node.left, checker) &&
          !DECISION_FUNCTIONS.has(enclosingDecision(node) ?? "")
        ) {
          const line =
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1;
          violations.push(`${path.relative(SOURCE_ROOT, filename)}:${line}`);
        }
        // Native-state functions own the field assignments in their own module;
        // these seam modules may call those writers only from a decision.
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          NATIVE_WRITERS.has(node.expression.text) &&
          !DECISION_FUNCTIONS.has(enclosingDecision(node) ?? "")
        ) {
          const line =
            source.getLineAndCharacterOfPosition(node.getStart(source)).line +
            1;
          violations.push(`${path.relative(SOURCE_ROOT, filename)}:${line}`);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
    expect(violations).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);
