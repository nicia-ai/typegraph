/**
 * Who can execute is decided by module boundaries and types, not by a scan
 * that has to spot a bypass:
 *
 * 1. **Outside `backend/drizzle/execution/`, a module imports only the
 *    execution module's public entry modules.** Every import, re-export
 *    (`export … from`, `export * from`), `import type`, `import()` and
 *    `require()` under `src/` is resolved with the compiler's own module
 *    resolution; one that resolves into the execution directory must resolve
 *    to an entry module in {@link PUBLIC_ENTRY_MODULES}. An aliased import
 *    (`import { ROOT_EXECUTION as root }`) resolves like any other.
 * 2. **No public entry module exports an execution or takes one.** Through
 *    every re-export (`export *` included), no exported value's type carries
 *    the root or transaction execution brand, and no exported function has a
 *    parameter whose type does. The brand is identified by the property the
 *    `RootExecution` / `TransactionExecution` types declare, not by a name a
 *    caller could alias. So code outside the module can neither name the root
 *    execution nor hand an execution to a helper that pairs it with a handle:
 *    every entry point chooses its execution itself.
 *
 * Negative mutations compiled into the same program, never on disk, pin that
 * each check reports the bypass shape it guards.
 */
import { readdirSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { beforeAll, expect, it } from "vitest";

// Type-checking the whole source tree takes seconds alone and longer under load.
const PROGRAM_SCAN_TIMEOUT_MS = 180_000;
const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const EXECUTION_DIRECTORY = path.join(SOURCE_ROOT, "backend/drizzle/execution");
const TRANSACTION_EXECUTION = path.join(
  EXECUTION_DIRECTORY,
  "transaction-execution.ts",
);

/**
 * The execution module's public entry modules: the Drizzle-facing barrel,
 * the shared SQL types, and the transaction gate's binding, which imports no Drizzle module.
 */
const PUBLIC_ENTRY_MODULES: ReadonlySet<string> = new Set(
  ["index.ts", "types.ts", "transaction-binding.ts"].map((name) =>
    path.join(EXECUTION_DIRECTORY, name),
  ),
);

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith(".ts") ? [filename] : [];
  });
}

const MUTATION_ALIASED_ROOT = path.join(
  SOURCE_ROOT,
  "store/mutation-aliased-root.ts",
);
const MUTATION_RE_EXPORT = path.join(
  SOURCE_ROOT,
  "store/mutation-re-export.ts",
);
const MUTATION_DYNAMIC_IMPORT = path.join(
  SOURCE_ROOT,
  "store/mutation-dynamic-import.ts",
);
const MUTATION_PUBLIC_ENTRY = path.join(
  EXECUTION_DIRECTORY,
  "mutation-public-entry.ts",
);
const MUTATIONS: Readonly<Record<string, string>> = {
  // The bypass shape: a store module takes the root execution under another
  // name and hands it to a helper that pairs it with a transaction handle.
  [MUTATION_ALIASED_ROOT]: `
import { createSqliteHandleDispatch } from "../backend/drizzle/execution/handle-dispatch";
import { ROOT_EXECUTION as root } from "../backend/drizzle/execution/transaction-execution";
export function runAsRoot(handle: never, query: never): Promise<void> {
  return createSqliteHandleDispatch(root, handle).run(query);
}
`,
  // A module outside re-exporting the internals wholesale.
  [MUTATION_RE_EXPORT]: `
export * from "../backend/drizzle/execution/transaction-execution";
`,
  // A type import and a dynamic import of an internal module.
  [MUTATION_DYNAMIC_IMPORT]: `
import type { Execution } from "../backend/drizzle/execution/transaction-execution";
export async function loadRoot(): Promise<Execution> {
  const internals = await import("../backend/drizzle/execution/transaction-execution");
  return internals.ROOT_EXECUTION;
}
`,
  // An entry module that leaks the root execution and, through \`export *\`,
  // the helpers that take an execution.
  [MUTATION_PUBLIC_ENTRY]: `
export { ROOT_EXECUTION as rootExecution } from "./transaction-execution";
export * from "./handle-dispatch";
`,
};

let program: ts.Program;
let checker: ts.TypeChecker;
let options: ts.CompilerOptions;
let host: ts.CompilerHost;

beforeAll(() => {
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
  options = { ...parsed.options, noEmit: true };
  host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const mutation = MUTATIONS[fileName];
    return mutation === undefined ?
        getSourceFile(fileName, languageVersion, ...rest)
      : ts.createSourceFile(fileName, mutation, languageVersion, true);
  };
  host.fileExists = (fileName) =>
    Object.hasOwn(MUTATIONS, fileName) || fileExists(fileName);
  program = ts.createProgram(
    [
      ...parsed.fileNames.filter((fileName) =>
        fileName.startsWith(SOURCE_ROOT),
      ),
      ...Object.keys(MUTATIONS),
    ],
    options,
    host,
  );
  checker = program.getTypeChecker();
}, PROGRAM_SCAN_TIMEOUT_MS);

function relative(filename: string): string {
  return path.relative(SOURCE_ROOT, filename).split(path.sep).join("/");
}

function location(source: ts.SourceFile, node: ts.Node): string {
  const line =
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  return `${relative(source.fileName)}:${line}`;
}

/**
 * Every module specifier `source` names: import and export declarations,
 * `import x = require(…)`, `import("…")` (expression and type) and
 * `require("…")`.
 */
function moduleSpecifiers(
  source: ts.SourceFile,
): readonly Readonly<{ node: ts.Node; specifier: string }>[] {
  const found: { node: ts.Node; specifier: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      found.push({ node, specifier: node.moduleSpecifier.text });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      found.push({ node, specifier: node.moduleReference.expression.text });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      found.push({ node, specifier: node.argument.literal.text });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push({ node, specifier: node.arguments[0].text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The file `specifier` resolves to from `containingFile`, if any. */
function resolve(
  specifier: string,
  containingFile: string,
): string | undefined {
  return ts.resolveModuleName(specifier, containingFile, options, host)
    .resolvedModule?.resolvedFileName;
}

/**
 * The imports of `files` outside the execution directory that resolve to a
 * module inside it other than a public entry module.
 */
function boundaryViolations(files: readonly string[]): readonly string[] {
  const violations: string[] = [];
  for (const filename of files) {
    if (filename.startsWith(EXECUTION_DIRECTORY + path.sep)) continue;
    const source = program.getSourceFile(filename);
    if (source === undefined) throw new Error(`Not in program: ${filename}`);
    for (const { node, specifier } of moduleSpecifiers(source)) {
      const target = resolve(specifier, filename);
      if (
        target !== undefined &&
        target.startsWith(EXECUTION_DIRECTORY + path.sep) &&
        !PUBLIC_ENTRY_MODULES.has(target)
      ) {
        violations.push(`${location(source, node)} -> ${relative(target)}`);
      }
    }
  }
  return violations;
}

/** The escaped names of the brand properties the execution types declare. */
function executionBrands(): ReadonlySet<ts.__String> {
  const source = program.getSourceFile(TRANSACTION_EXECUTION);
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) {
    throw new Error("transaction-execution.ts is not a module in the program");
  }
  const brands = new Set<ts.__String>();
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    if (!(exported.flags & ts.SymbolFlags.TypeAlias)) continue;
    const type = checker.getDeclaredTypeOfSymbol(exported);
    // Execution types are branded object types; the union `Execution` is
    // covered by its members.
    if (type.isUnion()) continue;
    for (const property of checker.getPropertiesOfType(type)) {
      if (String(property.escapedName).startsWith("__@")) {
        brands.add(property.escapedName);
      }
    }
  }
  if (brands.size !== 2) {
    throw new Error(
      `Expected the root and transaction execution brands, found ${brands.size}`,
    );
  }
  return brands;
}

/** Whether `type`, or a member of it, carries an execution brand. */
function carriesBrand(
  type: ts.Type,
  brands: ReadonlySet<ts.__String>,
): boolean {
  const members = type.isUnionOrIntersection() ? type.types : [type];
  return members.some((member) =>
    checker
      .getPropertiesOfType(member)
      .some((property) => brands.has(property.escapedName)),
  );
}

/**
 * The exports of the entry module `filename`, through every re-export, that
 * are an execution or take one.
 */
function surfaceViolations(filename: string): readonly string[] {
  const brands = executionBrands();
  const source = program.getSourceFile(filename);
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (source === undefined || moduleSymbol === undefined) {
    throw new Error(`Not a module in the program: ${filename}`);
  }
  const violations: string[] = [];
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol =
      exported.flags & ts.SymbolFlags.Alias ?
        checker.getAliasedSymbol(exported)
      : exported;
    if (!(symbol.flags & ts.SymbolFlags.Value)) continue;
    const type = checker.getTypeOfSymbolAtLocation(symbol, source);
    const name = exported.getName();
    if (carriesBrand(type, brands)) {
      violations.push(`${relative(filename)}#${name} is an execution`);
      continue;
    }
    for (const signature of type.getCallSignatures()) {
      for (const parameter of signature.getParameters()) {
        if (
          carriesBrand(
            checker.getTypeOfSymbolAtLocation(parameter, source),
            brands,
          )
        ) {
          violations.push(
            `${relative(filename)}#${name}(${parameter.getName()}) takes an execution`,
          );
        }
      }
    }
  }
  return [...new Set(violations)].toSorted();
}

it(
  "imports the execution module only through its public entry modules",
  () => {
    expect(
      boundaryViolations(
        sourceFiles(SOURCE_ROOT).filter(
          (filename) => !Object.hasOwn(MUTATIONS, filename),
        ),
      ),
    ).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "exports no execution and no function taking one from a public entry module",
  () => {
    expect(
      [...PUBLIC_ENTRY_MODULES].flatMap((filename) =>
        surfaceViolations(filename),
      ),
    ).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports an aliased, re-exported, type-only or dynamic import of the internals",
  () => {
    expect(
      boundaryViolations([
        MUTATION_ALIASED_ROOT,
        MUTATION_RE_EXPORT,
        MUTATION_DYNAMIC_IMPORT,
      ]),
    ).toEqual([
      "store/mutation-aliased-root.ts:2 -> backend/drizzle/execution/handle-dispatch.ts",
      "store/mutation-aliased-root.ts:3 -> backend/drizzle/execution/transaction-execution.ts",
      "store/mutation-re-export.ts:2 -> backend/drizzle/execution/transaction-execution.ts",
      "store/mutation-dynamic-import.ts:2 -> backend/drizzle/execution/transaction-execution.ts",
      "store/mutation-dynamic-import.ts:4 -> backend/drizzle/execution/transaction-execution.ts",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports an entry module that exports the root execution or, through export *, a helper taking an execution",
  () => {
    expect(surfaceViolations(MUTATION_PUBLIC_ENTRY)).toEqual([
      "backend/drizzle/execution/mutation-public-entry.ts#createPostgresHandleDispatch(execution) takes an execution",
      "backend/drizzle/execution/mutation-public-entry.ts#createSqliteHandleDispatch(execution) takes an execution",
      "backend/drizzle/execution/mutation-public-entry.ts#openTransactionOn(execution) takes an execution",
      "backend/drizzle/execution/mutation-public-entry.ts#rootExecution is an execution",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);
