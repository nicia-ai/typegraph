/**
 * Every enumeration of a backend's keys goes through `backendKeys`
 * (`src/backend/derive-backend.ts`).
 *
 * A per-transaction backend is a lazy object (`src/backend/lazy-backend.ts`)
 * and a class-implemented backend keeps its members on its prototype; an
 * enumeration that does not go through the one owner can silently see none of
 * a backend's members and wrap nothing.
 *
 * The scan is type-aware: it resolves the checker's type of the enumerated
 * value, so an enumeration of a backend under any name is found.
 */
import path from "node:path";

import * as ts from "typescript";
import { describe, expect, it } from "vitest";

import { createPackageProgram } from "./backend-derivation-scan";

const packageRoot = path.resolve(import.meta.dirname, "..");

/** A value whose type carries one of these is a backend. */
const BACKEND_MARKER_PROPERTIES = ["getNode", "executeStatement"] as const;

const ENUMERATING_CALLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["Object", new Set(["keys", "values", "entries", "getOwnPropertyNames"])],
  ["Reflect", new Set(["ownKeys"])],
]);

/** The owner of backend key enumeration, and the lazy object that answers it. */
const ALLOWED_FILES: ReadonlySet<string> = new Set([
  "src/backend/derive-backend.ts",
  "src/backend/lazy-backend.ts",
]);

const SCANNED_ROOTS = ["src/", "tests/"] as const;

type EnumerationSite = Readonly<{ file: string; line: number; text: string }>;

function toRelativePosixPath(fileName: string): string {
  return path.relative(packageRoot, fileName).split(path.sep).join("/");
}

function isBackendType(checker: ts.TypeChecker, type: ts.Type): boolean {
  const apparent =
    (type.flags & ts.TypeFlags.TypeParameter) === 0 ?
      type
    : (checker.getBaseConstraintOfType(type) ?? type);
  const constituents = apparent.isUnion() ? apparent.types : [apparent];
  return constituents.some((constituent) =>
    BACKEND_MARKER_PROPERTIES.some(
      (property) =>
        checker.getPropertyOfType(
          checker.getApparentType(constituent),
          property,
        ) !== undefined,
    ),
  );
}

/**
 * Types whose values carry dispatch-key-named properties but are not backends,
 * so enumerating their own keys is correct and `backendKeys` would be wrong.
 * Matched by declaration identity (declaring file and name) on the enumerated
 * value's declared type, directly or under `Readonly`/`Partial`. A union passes
 * only when every member is listed, and an intersection never does, so
 * `OverrideTable & GraphBackend` is still a backend.
 */
const NOT_A_BACKEND_TYPES: ReadonlyMap<string, string> = new Map([
  [
    "src/backend/kernel/api.ts#OverrideTable",
    "plain data: dispatch key → override; not a backend",
  ],
  [
    "src/backend/kernel/api.ts#CaptureOverrideTable",
    "plain data: dispatch key → override; not a backend",
  ],
  [
    "src/store/operation-scope.ts#CaptureSnapshotTable",
    "validated capture-key override data; not a backend",
  ],
]);

const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set([
  "Readonly",
  "Partial",
]);

function declarationIdentity(symbol: ts.Symbol): string | undefined {
  const declaration = symbol.declarations?.[0];
  if (declaration === undefined) return undefined;
  const file = toRelativePosixPath(declaration.getSourceFile().fileName);
  return `${file}#${symbol.name}`;
}

function resolvedSymbol(
  checker: ts.TypeChecker,
  node: ts.Node,
): ts.Symbol | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  if (symbol === undefined) return undefined;
  return (symbol.flags & ts.SymbolFlags.Alias) === 0 ?
      symbol
    : checker.getAliasedSymbol(symbol);
}

function isNotABackendTypeNode(
  checker: ts.TypeChecker,
  node: ts.TypeNode,
): boolean {
  if (ts.isParenthesizedTypeNode(node)) {
    return isNotABackendTypeNode(checker, node.type);
  }
  if (ts.isUnionTypeNode(node)) {
    return node.types.every((member) => isNotABackendTypeNode(checker, member));
  }
  if (!ts.isTypeReferenceNode(node)) return false;
  const symbol = resolvedSymbol(checker, node.typeName);
  if (symbol === undefined) return false;
  const identity = declarationIdentity(symbol);
  if (identity !== undefined && NOT_A_BACKEND_TYPES.has(identity)) return true;
  const [wrapped] = node.typeArguments ?? [];
  return (
    TRANSPARENT_WRAPPERS.has(symbol.name) &&
    node.typeArguments?.length === 1 &&
    wrapped !== undefined &&
    isNotABackendTypeNode(checker, wrapped)
  );
}

function isNotABackendAliasType(type: ts.Type): boolean {
  const alias = type.aliasSymbol;
  if (alias === undefined) return false;
  const identity = declarationIdentity(alias);
  return identity !== undefined && NOT_A_BACKEND_TYPES.has(identity);
}

/**
 * Whether `expression` names a value of a listed not-a-backend type: by its
 * declaration's type annotation when it has one, otherwise by the alias of its
 * inferred type (a `for…of` binding over `readonly OverrideTable[]`).
 */
function isNotABackendValue(
  checker: ts.TypeChecker,
  expression: ts.Expression,
): boolean {
  if (!ts.isIdentifier(expression)) return false;
  const declaration = resolvedSymbol(checker, expression)?.valueDeclaration;
  const annotation =
    (
      declaration !== undefined &&
      (ts.isParameter(declaration) ||
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration))
    ) ?
      declaration.type
    : undefined;
  if (annotation !== undefined) {
    return isNotABackendTypeNode(checker, annotation);
  }
  return isNotABackendAliasType(checker.getTypeAtLocation(expression));
}

function enumeratedExpression(node: ts.Node): ts.Expression | undefined {
  if (ts.isForInStatement(node)) return node.expression;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (
    !ts.isPropertyAccessExpression(callee) ||
    !ts.isIdentifier(callee.expression)
  ) {
    return undefined;
  }
  const methods = ENUMERATING_CALLS.get(callee.expression.text);
  if (methods?.has(callee.name.text) !== true) return undefined;
  return node.arguments[0];
}

function scanBackendKeyEnumerations(
  program: ts.Program,
): readonly EnumerationSite[] {
  const checker = program.getTypeChecker();
  const sites: EnumerationSite[] = [];
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    const file = toRelativePosixPath(sourceFile.fileName);
    if (!SCANNED_ROOTS.some((root) => file.startsWith(root))) continue;
    if (ALLOWED_FILES.has(file)) continue;
    const visit = (node: ts.Node): void => {
      const enumerated = enumeratedExpression(node);
      if (
        enumerated !== undefined &&
        !isNotABackendValue(checker, enumerated) &&
        isBackendType(checker, checker.getTypeAtLocation(enumerated))
      ) {
        const line =
          sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const text = (sourceFile.text.split("\n")[line - 1] ?? "").trim();
        sites.push({ file, line, text });
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sourceFile, visit);
  }
  return sites;
}

const FIXTURE_FILE = path.join(
  packageRoot,
  "tests",
  "backend-key-enumeration-fixture.ts",
);

const FIXTURE_SOURCE = `
import type { CaptureOverrideTable, OverrideTable } from "../src/backend/kernel/api";
import type { GraphBackend } from "../src/backend/types";

declare const table: OverrideTable;
declare const captureTable: CaptureOverrideTable;
declare const eitherTable: OverrideTable | CaptureOverrideTable;
declare const readonlyTable: Readonly<OverrideTable>;
declare const partialTable: Partial<CaptureOverrideTable>;
declare const backend: GraphBackend;
declare const mixed: OverrideTable & GraphBackend;
declare const either: OverrideTable | GraphBackend;
declare const tables: readonly OverrideTable[];
declare const backends: readonly GraphBackend[];

export const overrideTableKeys = [
  Object.keys(table),
  Object.entries(captureTable),
  Object.keys(eitherTable),
  Object.keys(readonlyTable),
  Object.keys(partialTable),
];
for (const each of tables) Object.keys(each);
for (const eachBackend of backends) Object.keys(eachBackend);
export const backendInSameFile = Object.keys(backend);
export const intersectionWithBackend = Object.keys(mixed);
export const unionWithBackend = Object.keys(either);
`;

/** The fixture compiled alone, against the package's own types and options. */
function scanFixture(): readonly EnumerationSite[] {
  const packageProgram = createPackageProgram();
  const options = packageProgram.getCompilerOptions();
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) =>
    fileName === FIXTURE_FILE || fileExists(fileName);
  host.readFile = (fileName) =>
    fileName === FIXTURE_FILE ? FIXTURE_SOURCE : readFile(fileName);
  host.getSourceFile = (fileName, languageVersion, ...rest) =>
    fileName === FIXTURE_FILE ?
      ts.createSourceFile(fileName, FIXTURE_SOURCE, languageVersion, true)
    : getSourceFile(fileName, languageVersion, ...rest);
  const program = ts.createProgram({
    rootNames: [FIXTURE_FILE],
    options,
    host,
  });
  return scanBackendKeyEnumerations(program).filter(
    (site) => site.file === "tests/backend-key-enumeration-fixture.ts",
  );
}

describe("backend key enumeration ratchet", () => {
  it("excludes only the listed not-a-backend types, never a backend beside or combined with one", () => {
    const flagged = scanFixture().map((site) => site.text);
    console.log("fixture enumerations flagged:", flagged);
    expect({
      overrideTableEnumerationsFlagged: flagged.filter(
        (text) =>
          text.startsWith("Object.") ||
          text.startsWith("for (const each of tables)"),
      ),
      backendInSameFile: flagged.some((text) =>
        text.startsWith("export const backendInSameFile"),
      ),
      inferredBackendBinding: flagged.some((text) =>
        text.startsWith("for (const eachBackend of backends)"),
      ),
      intersectionWithBackend: flagged.some((text) =>
        text.startsWith("export const intersectionWithBackend"),
      ),
      unionWithBackend: flagged.some((text) =>
        text.startsWith("export const unionWithBackend"),
      ),
    }).toEqual({
      overrideTableEnumerationsFlagged: [],
      backendInSameFile: true,
      inferredBackendBinding: true,
      intersectionWithBackend: true,
      unionWithBackend: true,
    });
  }, 120_000);

  it("enumerates a backend's keys only through backendKeys", () => {
    const sites = scanBackendKeyEnumerations(createPackageProgram());
    for (const site of sites) {
      console.log(
        `backend key enumeration: ${site.file}:${site.line} ${site.text}`,
      );
    }
    expect(sites).toEqual([]);
  }, 120_000);
});
