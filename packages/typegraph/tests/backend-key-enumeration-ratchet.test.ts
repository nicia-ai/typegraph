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

function scanBackendKeyEnumerations(): readonly EnumerationSite[] {
  const program = createPackageProgram();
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

describe("backend key enumeration ratchet", () => {
  it("enumerates a backend's keys only through backendKeys", () => {
    const sites = scanBackendKeyEnumerations();
    for (const site of sites) {
      console.log(
        `backend key enumeration: ${site.file}:${site.line} ${site.text}`,
      );
    }
    expect(sites).toEqual([]);
  }, 120_000);
});
