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
 * 3. **Nothing an entry point returns exposes an execution either.** The
 *    check follows every exported function's (awaited) return type into its
 *    members, their members and what they return in turn, as far as the
 *    types are this package's own: no reachable member is an execution or
 *    takes one.
 * 4. **No raw-SQL member of a lent adapter runs as the root execution.**
 *    The same walk lists every reachable member that accepts raw SQL (a
 *    Drizzle `SQL`, a fragment, a compiled statement or SQL text), pinned in
 *    {@link RAW_SQL_MEMBERS} with the execution each runs on. Each one the
 *    SQLite execution adapter returns (the one adapter a backend lends from
 *    the root execution to a transaction) is then invoked on a lent adapter
 *    after an untrusted path silently ended the transaction: none may reach
 *    the driver. A new raw-SQL member is enumerated, so it is exercised
 *    without anyone having to name it.
 *
 * Negative mutations compiled into the same program, never on disk, pin that
 * each check reports the bypass shape it guards.
 */
import { readdirSync } from "node:fs";
import path from "node:path";

import { sql } from "drizzle-orm";
import ts from "typescript";
import { beforeAll, expect, it } from "vitest";

import {
  insertText,
  lentAfterSilentEnd,
} from "./backends/sqlite/lent-adapter-fixture";

// Type-checking the whole source tree takes seconds alone and longer under load.
const PROGRAM_SCAN_TIMEOUT_MS = 180_000;
const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const EXECUTION_DIRECTORY = path.join(SOURCE_ROOT, "backend/drizzle/execution");
const TRANSACTION_EXECUTION = path.join(
  EXECUTION_DIRECTORY,
  "transaction-execution.ts",
);
const EXECUTION_TYPES = path.join(EXECUTION_DIRECTORY, "types.ts");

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
/** Declares the list shapes the raw-SQL classification compares against. */
const RAW_SQL_SHAPES = path.join(EXECUTION_DIRECTORY, "raw-sql-shapes.ts");
const MUTATION_RETURNED_SURFACE = path.join(
  EXECUTION_DIRECTORY,
  "mutation-returned-surface.ts",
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
  [RAW_SQL_SHAPES]: `
import type { CompiledSqlQuery } from "./types";
export declare const compiledList: readonly CompiledSqlQuery[];
export declare const numberList: readonly number[];
`,
  // An entry point whose returned object carries an execution one member
  // down, beside a member that takes caller SQL.
  [MUTATION_RETURNED_SURFACE]: `
import { ROOT_EXECUTION } from "./transaction-execution";
import type { ExecutableSql } from "./types";
export function leakyAdapter() {
  return {
    inner: { execution: ROOT_EXECUTION },
    run: (query: ExecutableSql): Promise<void> => Promise.resolve(void query),
  };
}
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

/** How a parameter takes raw SQL, in the order an argument is built for it. */
type RawSqlKind = "drizzle" | "compiled" | "compiled-list" | "text";

/** A reachable member that accepts raw SQL, and how each parameter takes it. */
type RawSqlMember = Readonly<{
  path: string;
  parameters: readonly (RawSqlKind | undefined)[];
}>;

/** The type of `name`, a value the in-memory module `filename` declares. */
function declaredValueType(filename: string, name: string): ts.Type {
  const source = program.getSourceFile(filename);
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  const symbol = moduleSymbol?.exports?.get(ts.escapeLeadingUnderscores(name));
  if (source === undefined || symbol === undefined) {
    throw new Error(`${relative(filename)} declares no ${name}`);
  }
  return checker.getTypeOfSymbolAtLocation(symbol, source);
}

/** The raw-SQL types a parameter may accept, read from `types.ts`. */
function rawSqlTypes(): readonly Readonly<{
  kind: RawSqlKind;
  type: ts.Type;
}>[] {
  const source = program.getSourceFile(EXECUTION_TYPES);
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (moduleSymbol === undefined) throw new Error("types.ts is not a module");
  const declared = (name: string): ts.Type => {
    const symbol = checker
      .getExportsOfModule(moduleSymbol)
      .find((exported) => exported.getName() === name);
    if (symbol === undefined) throw new Error(`types.ts exports no ${name}`);
    return checker.getDeclaredTypeOfSymbol(symbol);
  };
  const executable = declared("ExecutableSql");
  const compiled = declared("CompiledSqlQuery");
  return [
    // `ExecutableSql` is Drizzle's `SQL` or a fragment: either is raw SQL.
    ...(executable.isUnion() ? executable.types : [executable]).map((type) => ({
      kind: "drizzle" as const,
      type,
    })),
    { kind: "compiled", type: compiled },
    {
      kind: "compiled-list",
      type: declaredValueType(RAW_SQL_SHAPES, "compiledList"),
    },
    { kind: "text", type: checker.getStringType() },
  ];
}

/** How a parameter of type `type` takes raw SQL, if it does. */
function rawSqlKind(
  type: ts.Type,
  raw: readonly Readonly<{ kind: RawSqlKind; type: ts.Type }>[],
): RawSqlKind | undefined {
  // A parameter that takes any value, any object or any list is not one
  // that takes SQL: `unknown`, `object`, `readonly unknown[]`.
  const defined = checker.getNonNullableType(type);
  if (
    defined.flags &
      (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive) ||
    checker.isTypeAssignableTo(
      declaredValueType(RAW_SQL_SHAPES, "numberList"),
      defined,
    )
  ) {
    return undefined;
  }
  return raw.find((candidate) =>
    checker.isTypeAssignableTo(candidate.type, defined),
  )?.kind;
}

/** Whether `symbol` is declared in this package's own source. */
function isOwnSymbol(symbol: ts.Symbol): boolean {
  return (symbol.declarations ?? []).some((declaration) =>
    declaration.getSourceFile().fileName.startsWith(SOURCE_ROOT),
  );
}

/**
 * Walks everything reachable from the exports of the entry module
 * `filename`: each value's members, each function's parameters and (awaited)
 * return type, and their members in turn, while the types are this
 * package's own. Returns the reachable members that are an execution or take
 * one, and the reachable members that accept raw SQL.
 */
function reachableSurface(filename: string): Readonly<{
  violations: readonly string[];
  rawSqlMembers: readonly RawSqlMember[];
}> {
  const brands = executionBrands();
  const raw = rawSqlTypes();
  const source = program.getSourceFile(filename);
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  if (source === undefined || moduleSymbol === undefined) {
    throw new Error(`Not a module in the program: ${filename}`);
  }
  const file: ts.SourceFile = source;
  const violations = new Set<string>();
  const rawSqlMembers = new Map<string, RawSqlMember>();
  const MAX_DEPTH = 8;

  function visit(type: ts.Type, at: string, depth: number, seen: Set<ts.Type>) {
    if (carriesBrand(type, brands)) {
      violations.add(`${at} is an execution`);
      return;
    }
    if (depth > MAX_DEPTH || seen.has(type)) return;
    const next = new Set(seen).add(type);
    for (const signature of type.getCallSignatures()) {
      const kinds = signature.getParameters().map((parameter) => {
        const parameterType = checker.getTypeOfSymbolAtLocation(
          parameter,
          file,
        );
        if (carriesBrand(parameterType, brands)) {
          violations.add(`${at}(${parameter.getName()}) takes an execution`);
        }
        return rawSqlKind(parameterType, raw);
      });
      if (kinds.some((kind) => kind !== undefined)) {
        rawSqlMembers.set(at, { path: at, parameters: kinds });
      }
      const returned = signature.getReturnType();
      visit(
        checker.getAwaitedType(returned) ?? returned,
        `${at}()`,
        depth + 1,
        next,
      );
    }
    const members = type.isUnionOrIntersection() ? type.types : [type];
    for (const member of members) {
      for (const property of checker.getPropertiesOfType(member)) {
        if (!isOwnSymbol(property)) continue;
        visit(
          checker.getTypeOfSymbolAtLocation(property, file),
          `${at}.${property.getName()}`,
          depth + 1,
          next,
        );
      }
    }
  }

  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const symbol =
      exported.flags & ts.SymbolFlags.Alias ?
        checker.getAliasedSymbol(exported)
      : exported;
    if (!(symbol.flags & ts.SymbolFlags.Value)) continue;
    visit(
      checker.getTypeOfSymbolAtLocation(symbol, source),
      `${relative(filename)}#${exported.getName()}`,
      0,
      new Set(),
    );
  }
  return {
    violations: [...violations].toSorted(),
    rawSqlMembers: [...rawSqlMembers.values()].toSorted((left, right) =>
      left.path.localeCompare(right.path),
    ),
  };
}

const INDEX = path.join(EXECUTION_DIRECTORY, "index.ts");

/**
 * Every member reachable from a public entry module that accepts raw SQL,
 * with the execution it runs on. Derived by the walk, so a new one fails here
 * until it is reviewed; the SQLite execution adapter's are also invoked on a
 * lent adapter below.
 */
const RAW_SQL_MEMBERS: Readonly<Record<string, string>> = {
  // Compile or translate only; send nothing.
  "index.ts#compileQueryWithDialect": "sends nothing",
  "index.ts#toDrizzleSql": "sends nothing",
  "types.ts#compileQueryWithDialect": "sends nothing",
  "types.ts#leadingSqlText": "sends nothing",
  "types.ts#toDrizzleSql": "sends nothing",
  "index.ts#createPostgresExecutionAdapter().compile": "sends nothing",
  "index.ts#createSerialExecutionAdapter().compile": "sends nothing",
  "index.ts#createSqliteExecutionAdapter().compile": "sends nothing",
  "index.ts#createPostgresTransactionSession().compiled.compile":
    "sends nothing",
  "index.ts#createPostgresTransactionSession().operation.compile":
    "sends nothing",
  "index.ts#createPostgresTransactionSession().outerCompiled.compile":
    "sends nothing",
  "index.ts#createPostgresTransactionSession().outerOperation.compile":
    "sends nothing",
  // A caller's PostgreSQL transaction handle: its adopted transaction.
  "index.ts#adoptedHandleDispatch().execute": "the adopted caller transaction",
  // The adapter's execution, fixed at construction: the root execution only
  // over a database (an unscoped transaction handle is refused before any
  // SQL, execution-scope.ts); never lent to a transaction.
  "index.ts#createPostgresExecutionAdapter().execute": "its fixed execution",
  "index.ts#createPostgresExecutionAdapter().executeAtomicBatch":
    "its fixed execution (one D1′ dispatch)",
  "index.ts#createPostgresExecutionAdapter().executeCompiled":
    "its fixed execution",
  "index.ts#createPostgresExecutionAdapter().handle.execute":
    "its fixed execution",
  "index.ts#createPostgresExecutionAdapter().prepare": "its fixed execution",
  // A PostgreSQL transaction session: the session's transaction execution,
  // refusing everything until bindTransactionSession binds it.
  "index.ts#createPostgresTransactionSession().compiled.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().compiled.executeAtomicBatch":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().compiled.executeCompiled":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().compiled.prepare":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().operation.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().operation.executeAtomicBatch":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().operation.executeCompiled":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().operation.prepare":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerCompiled.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerCompiled.executeAtomicBatch":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerCompiled.executeCompiled":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerCompiled.handle.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerCompiled.prepare":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerOperation.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerOperation.executeAtomicBatch":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerOperation.executeCompiled":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerOperation.handle.execute":
    "the session's transaction",
  "index.ts#createPostgresTransactionSession().outerOperation.prepare":
    "the session's transaction",
  // A queue in front of an adapter: the wrapped adapter's execution.
  "index.ts#createSerialExecutionAdapter().execute": "the wrapped adapter's",
  "index.ts#createSerialExecutionAdapter().executeAtomicBatch":
    "the wrapped adapter's",
  "index.ts#createSerialExecutionAdapter().executeCompiled":
    "the wrapped adapter's",
  "index.ts#createSerialExecutionAdapter().prepare": "the wrapped adapter's",
  "index.ts#createSessionAtomicBatchAdapter().executeAtomicBatch":
    "the session's executeCompiled (its transaction)",
  // The SQLite execution adapter: the execution it dispatches on now, the
  // transaction's while lent (invoked on a lent adapter below).
  "index.ts#createSqliteExecutionAdapter().execute": "its current execution",
  "index.ts#createSqliteExecutionAdapter().executeAtomicBatch":
    "its current execution (one D1′ dispatch)",
  "index.ts#createSqliteExecutionAdapter().executeCompiled":
    "its current execution",
  "index.ts#createSqliteExecutionAdapter().executeCompiledGet":
    "its current execution",
  "index.ts#createSqliteExecutionAdapter().executeCompiledGetSync":
    "its current execution",
  "index.ts#createSqliteExecutionAdapter().executeCompiledRun":
    "its current execution",
  "index.ts#createSqliteExecutionAdapter().executePreparedRunBatch":
    "the execution of the transaction backend it is handed",
  "index.ts#createSqliteExecutionAdapter().handle.all": "its current execution",
  "index.ts#createSqliteExecutionAdapter().handle.run": "its current execution",
  "index.ts#createSqliteExecutionAdapter().prepare": "its current execution",
  "index.ts#createSqliteExecutionAdapter().runDrizzle": "its current execution",
  // A transaction's loan of a SQLite adapter: the loan's own surface,
  // fixed on that transaction's execution when lent; refused once the
  // loan is released, and never on root or a later transaction. It has
  // no frame member.
  "index.ts#lendSqliteAdapter().adapter.compile": "sends nothing",
  "index.ts#lendSqliteAdapter().adapter.execute":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executeAtomicBatch":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executeCompiled":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executeCompiledGet":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executeCompiledGetSync":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executeCompiledRun":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.executePreparedRunBatch":
    "the execution of the transaction backend it is handed",
  "index.ts#lendSqliteAdapter().adapter.handle.all":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.handle.run":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.prepare":
    "the loan's transaction, fixed",
  "index.ts#lendSqliteAdapter().adapter.runDrizzle":
    "the loan's transaction, fixed",
  // Root on a handle that cannot be a transaction: each refuses the
  // driver's transaction client before any SQL.
  "index.ts#executeLibsqlProvisioningStatement":
    "root on a fresh libSQL client (a transaction client refused)",
  "index.ts#runLibsqlProvisioningScript":
    "root on a fresh libSQL client (a transaction client refused)",
  "index.ts#executeOutsideTransaction":
    "root on a database (a PgTransaction refused)",
  "index.ts#runPgliteProvisioningScript":
    "root on a PGlite instance (a transaction client refused)",
  // A transaction backend's own handle: that backend's execution.
  "index.ts#transactionBackendHandleDispatch().all":
    "the transaction backend's",
  "index.ts#transactionBackendHandleDispatch().run":
    "the transaction backend's",
  // The liveness probe's capability: the transaction's own execution.
  "transaction-binding.ts#backendExecutionProbe().executor.execute":
    "the probed transaction's",
};

/** A raw-SQL argument of `kind` inserting the row `id`. */
function rawSqlArgument(kind: RawSqlKind | undefined, id: string): unknown {
  const compiled = { sql: insertText(id), params: [] };
  switch (kind) {
    case "drizzle": {
      return sql.raw(insertText(id));
    }
    case "compiled": {
      return compiled;
    }
    case "compiled-list": {
      return [compiled];
    }
    case "text": {
      return insertText(id);
    }
    case undefined: {
      return {};
    }
  }
}

/**
 * Invokes the adapter member at `memberPath` with raw-SQL arguments and,
 * when it returns an object (a prepared statement), each of that object's
 * methods; settles everything, whatever it throws. `false` when the adapter
 * has no such member at runtime.
 */
async function invokeMember(
  adapter: object,
  memberPath: readonly string[],
  parameters: readonly (RawSqlKind | undefined)[],
): Promise<boolean> {
  let owner: unknown;
  let member: unknown = adapter;
  for (const key of memberPath) {
    owner = member;
    member =
      typeof member === "object" && member !== null ?
        Reflect.get(member, key)
      : undefined;
  }
  if (typeof member !== "function") return false;
  const args = parameters.map((kind, index) =>
    rawSqlArgument(kind, `${memberPath.join(".")}-${index}`),
  );
  try {
    const result: unknown = await Reflect.apply(member, owner, args);
    if (typeof result === "object" && result !== null) {
      for (const value of Object.values(result) as unknown[]) {
        if (typeof value !== "function") continue;
        try {
          await Reflect.apply(
            value as (...args: unknown[]) => unknown,
            result,
            [[]],
          );
        } catch {
          // A refusal is what this asserts on through the driver count.
        }
      }
    }
  } catch {
    // A refusal is what this asserts on through the driver count.
  }
  return true;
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

it(
  "exposes no execution through anything a public entry point returns",
  () => {
    expect(
      [...PUBLIC_ENTRY_MODULES].flatMap(
        (filename) => reachableSurface(filename).violations,
      ),
    ).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "pins every reachable member that accepts raw SQL with the execution it runs on",
  () => {
    const prefix = `${relative(EXECUTION_DIRECTORY)}/`;
    expect(
      [...PUBLIC_ENTRY_MODULES]
        .flatMap((filename) => reachableSurface(filename).rawSqlMembers)
        .map((member) => member.path.slice(prefix.length))
        .toSorted(),
    ).toEqual(Object.keys(RAW_SQL_MEMBERS).toSorted());
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "sends nothing through any raw-SQL member of a lent SQLite adapter after a silent end",
  async () => {
    const factory = `${relative(INDEX)}#createSqliteExecutionAdapter().`;
    const members = reachableSurface(INDEX).rawSqlMembers.filter((member) =>
      member.path.startsWith(factory),
    );
    expect(members.length).toBeGreaterThan(0);
    const observed: Record<string, unknown> = {};
    const absent: string[] = [];
    for (const member of members) {
      const name = member.path.slice(factory.length);
      const { adapter, close, sent, durableIds } = lentAfterSilentEnd();
      if (await invokeMember(adapter, name.split("."), member.parameters)) {
        observed[name] = { sent: [...sent], durable: durableIds() };
      } else {
        absent.push(name);
      }
      close();
    }
    expect(observed).toEqual(
      Object.fromEntries(
        Object.keys(observed).map((name) => [name, { sent: [], durable: [] }]),
      ),
    );
    // better-sqlite3 has no native atomic batch; native-batch dispatch
    // admission proves that member on the D1 and libSQL batch drivers.
    expect(absent).toEqual(["executeAtomicBatch"]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports an execution one member down a returned object, and a returned member taking caller SQL",
  () => {
    const surface = reachableSurface(MUTATION_RETURNED_SURFACE);
    expect(surface.violations).toEqual([
      "backend/drizzle/execution/mutation-returned-surface.ts#leakyAdapter().inner.execution is an execution",
    ]);
    expect(surface.rawSqlMembers.map((member) => member.path)).toEqual([
      "backend/drizzle/execution/mutation-returned-surface.ts#leakyAdapter().run",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);
