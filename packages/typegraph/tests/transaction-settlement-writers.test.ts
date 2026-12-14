/** The four gate decisions own transaction-state writes across the source tree. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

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
  source: ts.SourceFile,
): boolean {
  if (!ts.isPropertyAccessExpression(expression)) return false;
  const target = expression.getText(source).replaceAll(/\s+/g, "");
  return (
    /(?:^|\.)native\.(?:engine|doom)\.(?:status|failure)$/.test(target) ||
    /(?:^|\.)(?:frame|engineSavepoint|recovery)\.(?:status|hasEffect|failure)$/.test(
      target,
    ) ||
    /(?:^|\.)(?:ownerOp|root)\.(?:hasEffect|unprovedEffectFailure)$/.test(
      target,
    )
  );
}

it("keeps transaction state writers inside the four decisions", () => {
  const violations: string[] = [];
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    if (filename.endsWith("/native-transaction-state.ts")) continue;
    const source = ts.createSourceFile(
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
        writesSettlementState(node.left, source) &&
        !DECISION_FUNCTIONS.has(enclosingDecision(node) ?? "")
      ) {
        const line =
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        violations.push(`${path.relative(SOURCE_ROOT, filename)}:${line}`);
      }
      // Native-state functions own the field assignments in their own module;
      // these seam modules may call those writers only from a decision.
      if (
        (filename.endsWith("/transaction-gate.ts") ||
          filename.endsWith("/operation-scope.ts") ||
          filename.endsWith("/drizzle/sqlite.ts") ||
          filename.endsWith("/drizzle/postgres.ts") ||
          filename.endsWith("/drizzle/execution/sqlite-execution.ts")) &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        NATIVE_WRITERS.has(node.expression.text) &&
        !DECISION_FUNCTIONS.has(enclosingDecision(node) ?? "")
      ) {
        const line =
          source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        violations.push(`${path.relative(SOURCE_ROOT, filename)}:${line}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(violations).toEqual([]);
});
