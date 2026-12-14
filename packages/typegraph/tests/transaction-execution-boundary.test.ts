/**
 * The execution boundaries are structural (design §C, structural checks 1
 * and 2), so a new route cannot bypass them without failing here:
 *
 * 1. **Driver calls only in `backend/drizzle/execution/*`.** Outside it, no
 *    call hands SQL to a driver handle: no `execute | run | all | get |
 *    values | batch | transaction | prepare | query | exec |
 *    executeMultiple` on a Drizzle
 *    database or transaction or a driver client, and no Drizzle query
 *    builder (`select | selectDistinct | insert | update | delete`) unless it
 *    is the builder `awaitBuilderOn` admits. Every such call lives in the
 *    execution module, which admits it on the transaction's execution.
 * 2. **Transaction state is read only by its decision modules.** `doom`,
 *    `engine`, `savepointFrames` and `engineSavepointRecoveries` of a native
 *    transaction state are read only in `transaction-decision.ts` and
 *    `native-transaction-state.ts`; every other consumer branches on what
 *    those modules decide (this extends O9 from writers to readers).
 *
 * Receivers are classified by their checked type, not their name: a
 * TypeGraph backend's own `execute` member is not a driver call.
 */
import { readdirSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { beforeAll, expect, it } from "vitest";

// Type-checking the whole source tree takes seconds alone and longer under load.
const PROGRAM_SCAN_TIMEOUT_MS = 180_000;
const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const EXECUTION_DIRECTORY = path.join(SOURCE_ROOT, "backend/drizzle/execution");

const DRIVER_METHODS: ReadonlySet<string> = new Set([
  "execute",
  "run",
  "all",
  "get",
  "values",
  "batch",
  "transaction",
  "prepare",
  "query",
  "exec",
  "executeMultiple",
]);
const BUILDER_METHODS: ReadonlySet<string> = new Set([
  "select",
  "selectDistinct",
  "insert",
  "update",
  "delete",
]);
/** Packages whose objects are driver handles. */
const DRIVER_PACKAGE = new RegExp(
  String.raw`/node_modules/(?:\.pnpm/[^/]+/node_modules/)?(?:drizzle-orm|better-sqlite3|@libsql|pg|postgres|@electric-sql|@neondatabase|@cloudflare|bun-types)/`,
);
/** Driver client shapes the package declares itself, in the execution module. */
const DRIVER_INTERFACES: ReadonlySet<string> = new Set([
  "D1Client",
  "DurableObjectStorageClient",
  "LibsqlClient",
  "PgQueryClient",
  "SqliteClientWithPrepare",
]);
/** The calls that admit a builder they are handed. */
const BUILDER_ADMITTERS: ReadonlySet<string> = new Set(["awaitBuilderOn"]);

const STATE_FIELDS: ReadonlySet<string> = new Set([
  "doom",
  "engine",
  "savepointFrames",
  "engineSavepointRecoveries",
]);
const STATE_READERS: ReadonlySet<string> = new Set([
  path.join(SOURCE_ROOT, "backend/transaction-decision.ts"),
  path.join(SOURCE_ROOT, "store/native-transaction-state.ts"),
]);

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith(".ts") ? [filename] : [];
  });
}

let program: ts.Program;
let checker: ts.TypeChecker;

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
  program = ts.createProgram(
    parsed.fileNames.filter((fileName) => fileName.startsWith(SOURCE_ROOT)),
    { ...parsed.options, noEmit: true },
  );
  checker = program.getTypeChecker();
}, PROGRAM_SCAN_TIMEOUT_MS);

function declaredByDriver(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => declaredByDriver(member, seen));
  }
  // An alias such as `LibsqlClient = Readonly<{…}>` names an anonymous
  // object type, so the alias symbol is consulted as well as the type's own.
  for (const symbol of [type.getSymbol(), type.aliasSymbol]) {
    if (symbol === undefined) continue;
    if (DRIVER_INTERFACES.has(symbol.getName())) return true;
    if (
      symbol.declarations?.some((declaration) =>
        DRIVER_PACKAGE.test(declaration.getSourceFile().fileName),
      ) === true
    ) {
      return true;
    }
  }
  const apparent = checker.getApparentType(type);
  return apparent !== type && declaredByDriver(apparent, seen);
}

function admittedBuilder(node: ts.Node): boolean {
  let parent = Reflect.get(node, "parent") as ts.Node | undefined;
  while (parent !== undefined) {
    if (
      ts.isCallExpression(parent) &&
      ts.isIdentifier(parent.expression) &&
      BUILDER_ADMITTERS.has(parent.expression.text)
    ) {
      return true;
    }
    if (ts.isFunctionLike(parent)) return false;
    parent = Reflect.get(parent, "parent");
  }
  return false;
}

function location(source: ts.SourceFile, node: ts.Node): string {
  const line =
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  return `${path.relative(SOURCE_ROOT, source.fileName)}:${line}`;
}

function scan(
  filter: (filename: string) => boolean,
  visitNode: (node: ts.Node, source: ts.SourceFile) => string | undefined,
): readonly string[] {
  const violations: string[] = [];
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    if (!filter(filename)) continue;
    const source = program.getSourceFile(filename);
    if (source === undefined) throw new Error(`Not in program: ${filename}`);
    const visit = (node: ts.Node): void => {
      const violation = visitNode(node, source);
      if (violation !== undefined) violations.push(violation);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

it(
  "issues every driver call and Drizzle builder inside the execution module",
  () => {
    const violations = scan(
      (filename) => !filename.startsWith(EXECUTION_DIRECTORY),
      (node, source) => {
        if (
          !ts.isCallExpression(node) ||
          !ts.isPropertyAccessExpression(node.expression)
        ) {
          return;
        }
        const method = node.expression.name.text;
        if (!DRIVER_METHODS.has(method) && !BUILDER_METHODS.has(method)) {
          return;
        }
        const receiver = checker.getTypeAtLocation(node.expression.expression);
        if (!declaredByDriver(receiver)) return;
        // The builder's own chain (`insert(…).values(…)`) is part of the
        // builder the admitter is handed.
        if (admittedBuilder(node)) return;
        return `${location(source, node)} ${method}`;
      },
    );
    expect(violations).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reads native transaction state only in its decision modules",
  () => {
    const violations = scan(
      (filename) => !STATE_READERS.has(filename),
      (node, source) => {
        if (
          !ts.isPropertyAccessExpression(node) ||
          !STATE_FIELDS.has(node.name.text)
        ) {
          return;
        }
        const symbol = checker.getSymbolAtLocation(node.name);
        const declaredInState =
          symbol?.declarations?.some((declaration) =>
            declaration
              .getSourceFile()
              .fileName.endsWith("/store/native-transaction-state.ts"),
          ) ?? false;
        return declaredInState ?
            `${location(source, node)} ${node.name.text}`
          : undefined;
      },
    );
    expect(violations).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);
