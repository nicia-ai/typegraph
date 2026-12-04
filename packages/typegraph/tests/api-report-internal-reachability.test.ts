import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { isOwnStore } from "../src/store/runtime-port";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const REPORT_ROOT = path.join(PACKAGE_ROOT, "etc");
const REPORT_DECLARATION =
  /^(?:export )?(?:declare )?(?:type|interface|const|function|class|enum|namespace) (\w+)/gm;
const PUBLISHED_HANDLES = new Set([
  "StoreRuntimeHandle",
  "TransactionRuntimeHandle",
  "STORE_RUNTIME",
  "TRANSACTION_RUNTIME",
]);

const PRE_SR_DEBT_CEILINGS = {
  ".": 1131,
  "./store": 736,
  "./schema": 1034,
  "./identity": 1002,
  "./interchange": 1029,
  "./graph-merge": 1033,
  "./provenance": 1037,
  "./maintenance": 1037,
  "./profiler": 1029,
  "./sqlite/local": 1037,
  "./postgres/pglite": 1035,
  "./adapters/drizzle/postgres/working-copy": 1050,
} as const;

function sourceFilesBelow(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return (
      entry.isDirectory() ? sourceFilesBelow(entryPath)
      : entry.isFile() && entry.name.endsWith(".ts") ? [entryPath]
      : []
    );
  });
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
    rootNames: internalModulePaths(),
    options: { ...parsed.options, noResolve: true },
  });
}

function internalModulePaths(): string[] {
  return [
    ...[
      "store/operation-scope.ts",
      "store/kernel-binding.ts",
      "store/runtime-port.ts",
      "backend/statements.ts",
      "store/operations/write-session.ts",
      "store/operations/managed-write-state.ts",
      // Owns the published transaction symbol; its other declarations are public Store types.
      "store/types.ts",
    ].map((relativePath) => path.join(SOURCE_ROOT, relativePath)),
    ...sourceFilesBelow(path.join(SOURCE_ROOT, "backend/kernel")),
  ];
}

function exportedInternalNames(program: ts.Program): Set<string> {
  const names = new Set<string>();
  for (const filePath of internalModulePaths()) {
    const source = program.getSourceFile(filePath);
    if (source === undefined) throw new Error(`Missing source ${filePath}`);
    for (const statement of source.statements) {
      if (
        !ts.canHaveModifiers(statement) ||
        !ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      )
        continue;
      if (
        ts.isTypeAliasDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement) ||
        ts.isVariableStatement(statement)
      ) {
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (
              ts.isIdentifier(declaration.name) &&
              (filePath !== path.join(SOURCE_ROOT, "store/types.ts") ||
                PUBLISHED_HANDLES.has(declaration.name.text))
            )
              names.add(declaration.name.text);
          }
        } else if (
          statement.name !== undefined &&
          (filePath !== path.join(SOURCE_ROOT, "store/types.ts") ||
            statement.name.text === "TransactionRuntime")
        )
          names.add(statement.name.text);
      }
    }
  }
  return names;
}

function reportNames(report: string): Set<string> {
  return new Set(
    [...report.matchAll(REPORT_DECLARATION)].flatMap((match) =>
      match[1] === undefined ? [] : [match[1]],
    ),
  );
}

function accessDisciplineViolations(): string[] {
  const violations: string[] = [];
  for (const filePath of sourceFilesBelow(SOURCE_ROOT)) {
    const source = ts.createSourceFile(
      filePath,
      readFileSync(filePath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const relativePath = path.relative(SOURCE_ROOT, source.fileName);
    function visit(node: ts.Node): void {
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.argumentExpression) &&
        (node.argumentExpression.text === "STORE_RUNTIME" ||
          node.argumentExpression.text === "TRANSACTION_RUNTIME")
      ) {
        const assignment = node.parent;
        const isWriter =
          ts.isBinaryExpression(assignment) &&
          assignment.left === node &&
          assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const owner =
          node.argumentExpression.text === "STORE_RUNTIME" ?
            "store/runtime-port.ts"
          : "store/operation-scope.ts";
        if (!isWriter && relativePath !== owner) {
          const line =
            source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          violations.push(
            `${relativePath}:${line} reads ${node.argumentExpression.text}`,
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return violations;
}

describe("internal API reachability", () => {
  const program = createSourceProgram();

  it("publishes only the runtime handles from internal modules", () => {
    const internalNames = exportedInternalNames(program);
    const offending: string[] = [];
    const observed = new Set<string>();
    for (const fileName of readdirSync(REPORT_ROOT).filter((name) =>
      name.endsWith(".api.md"),
    )) {
      const report = readFileSync(path.join(REPORT_ROOT, fileName), "utf8");
      for (const name of reportNames(report)) {
        if (!internalNames.has(name)) continue;
        observed.add(name);
        if (!PUBLISHED_HANDLES.has(name))
          offending.push(`${fileName}: ${name}`);
      }
    }
    expect(offending).toEqual([]);
    expect(observed).toEqual(PUBLISHED_HANDLES);
  });

  it("keeps forgotten-export debt below every pre-SR ceiling", () => {
    const registry = readFileSync(
      path.join(PACKAGE_ROOT, "scripts/api-report.ts"),
      "utf8",
    );
    const debtTable = registry
      .split("const FORGOTTEN_EXPORT_DEBT:")[1]
      ?.split("function forgottenExportFingerprint")[0];
    if (debtTable === undefined) throw new Error("Missing API debt registry");
    const failures: string[] = [];
    for (const [exportPath, ceiling] of Object.entries(PRE_SR_DEBT_CEILINGS)) {
      const escapedPath = exportPath.replaceAll("/", String.raw`\/`);
      const count = new RegExp(
        String.raw`"${escapedPath}": \{\s*count: (\d+)`,
      ).exec(debtTable)?.[1];
      if (count === undefined || Number(count) >= ceiling) {
        failures.push(`${exportPath}: ${count ?? "missing"} >= ${ceiling}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("reads runtime symbols only in their owner modules", () => {
    expect(accessDisciplineViolations()).toEqual([]);
  });

  it("treats a portless value as a foreign Store without throwing", () => {
    expect(isOwnStore({})).toBe(false);
  });
});
