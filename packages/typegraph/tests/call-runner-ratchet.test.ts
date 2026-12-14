/**
 * The call lifecycle (admission, settlement of a rejection, release) is run
 * by the shared runners, never paired by hand (design §A, structural check
 * 3). The boundary is an import boundary:
 *
 * 1. **Only `src/store/call-runner.ts` imports the lifecycle functions** of
 *    `src/store/operation-scope.ts`. Every other module runs a call through
 *    a runner, so no site can admit a call and release it without settling
 *    its rejection. `operation-scope.ts` itself defines them.
 * 2. **A query operation source has one terminal API, `run`.** The source a
 *    read built in a transaction carries (`QueryOperationSource`) has no
 *    enter / fail / exit a terminal could pair by hand, and
 *    `query-operation.ts` exports no such functions.
 *
 * The scan parses each file's syntax tree, so a comment naming a lifecycle
 * function is not an import.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const OPERATION_SCOPE = path.join(SOURCE_ROOT, "store/operation-scope.ts");
const CALL_RUNNER = path.join(SOURCE_ROOT, "store/call-runner.ts");
const QUERY_OPERATION = path.join(
  SOURCE_ROOT,
  "query/builder/query-operation.ts",
);

/** The call-lifecycle functions only the call runner may import. */
const LIFECYCLE_FUNCTIONS: ReadonlySet<string> = new Set([
  "enterCall",
  "failWriteCall",
  "exitCall",
  "settleCall",
  "enterReadCall",
  "failReadCall",
  "exitReadCall",
  "countReadCall",
]);

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith(".ts") ? [filename] : [];
  });
}

function parse(filename: string): ts.SourceFile {
  return ts.createSourceFile(
    filename,
    readFileSync(filename, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
}

/** The file a relative module specifier in `from` names, without extension. */
function resolveRelative(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const resolved = path.resolve(path.dirname(from), specifier);
  return resolved.endsWith(".ts") ? resolved : `${resolved}.ts`;
}

/** Whether `specifier`, a module specifier in `source`, names `target`. */
function takesFrom(
  source: ts.SourceFile,
  specifier: ts.Expression | undefined,
  target: string,
): boolean {
  return (
    specifier !== undefined &&
    ts.isStringLiteral(specifier) &&
    resolveRelative(source.fileName, specifier.text) === target
  );
}

/**
 * Every name `source` imports or re-exports from `target`, and `*` for a
 * namespace import or star re-export of it.
 */
function namesTakenFrom(
  source: ts.SourceFile,
  target: string,
): readonly string[] {
  const names: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!takesFrom(source, statement.moduleSpecifier, target)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        names.push("*");
        continue;
      }
      for (const element of bindings.elements) {
        names.push((element.propertyName ?? element.name).text);
      }
    } else if (ts.isExportDeclaration(statement)) {
      if (!takesFrom(source, statement.moduleSpecifier, target)) continue;
      const clause = statement.exportClause;
      if (clause === undefined || ts.isNamespaceExport(clause)) {
        names.push("*");
        continue;
      }
      for (const element of clause.elements) {
        names.push((element.propertyName ?? element.name).text);
      }
    }
  }
  return names;
}

it("imports the call-lifecycle functions only in the call runner", () => {
  const violations: string[] = [];
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    if (filename === OPERATION_SCOPE || filename === CALL_RUNNER) continue;
    for (const name of namesTakenFrom(parse(filename), OPERATION_SCOPE)) {
      if (name === "*" || LIFECYCLE_FUNCTIONS.has(name)) {
        violations.push(`${path.relative(SOURCE_ROOT, filename)}: ${name}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

it("exports every lifecycle function from operation-scope for the runner alone", () => {
  // The boundary above is only meaningful while the runner is what uses them.
  const taken = new Set(namesTakenFrom(parse(CALL_RUNNER), OPERATION_SCOPE));
  expect([...taken]).toEqual(
    expect.arrayContaining(["enterCall", "failWriteCall", "exitCall"]),
  );
});

it("gives a query operation source `run` as its only terminal API", () => {
  const source = parse(QUERY_OPERATION);
  const exported: string[] = [];
  let members: readonly string[] | undefined;
  for (const statement of source.statements) {
    const isExported =
      ts.canHaveModifiers(statement) &&
      (ts
        .getModifiers(statement)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
        false);
    if (!isExported) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      exported.push(statement.name.text);
    }
    if (
      ts.isTypeAliasDeclaration(statement) &&
      statement.name.text === "QueryOperationSource"
    ) {
      const literal = findTypeLiteral(statement.type);
      members = literal?.members.map((member) =>
        member.name !== undefined && ts.isIdentifier(member.name) ?
          member.name.text
        : "?",
      );
    }
  }
  expect(members).toEqual(["run"]);
  expect(
    exported.filter((name) => /^(enter|fail|exit)QueryExecution$/u.test(name)),
  ).toEqual([]);
  expect(exported).toContain("runQueryExecution");
});

/** The object type literal a `Readonly<{ ... }>` (or bare literal) names. */
function findTypeLiteral(type: ts.TypeNode): ts.TypeLiteralNode | undefined {
  if (ts.isTypeLiteralNode(type)) return type;
  if (ts.isTypeReferenceNode(type)) {
    const [argument] = type.typeArguments ?? [];
    return argument === undefined ? undefined : findTypeLiteral(argument);
  }
  return undefined;
}

it("defines the runners in their owning modules", () => {
  const runner = readFileSync(CALL_RUNNER, "utf8");
  for (const name of [
    "runCall",
    "runEnteredCall",
    "runReadCall",
    "runTargetRead",
    "runOperationReadCall",
    "handOverCall",
    "releaseHeldCall",
    "holdReadMemberCall",
  ]) {
    expect(runner).toMatch(
      new RegExp(String.raw`export (async )?function ${name}\b`),
    );
  }
  expect(readFileSync(QUERY_OPERATION, "utf8")).toMatch(
    /export (async )?function runQueryExecution\b/,
  );
});
