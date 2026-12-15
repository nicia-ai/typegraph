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
 *    is the builder `awaitBuilderOn` admits, whether called as a property,
 *    by a literal element key or through `Reflect.get`. Every such call
 *    lives in the execution module, and there it runs on an admitted path:
 *    its function admits the dispatch on an execution (`admit*Dispatch`,
 *    D1) and classifies its rejection (`reject*Dispatch`, D3), or every
 *    call of its function anywhere in the source runs on one, or its
 *    function implements a driver client shape whose own calls are checked
 *    where they are made. The few calls that are not dispatches of a native
 *    transaction (adapter-construction probes, the Durable Object opener)
 *    are listed by name with their reason.
 * 2. **Transaction state is read only by its decision modules.** `doom`,
 *    `engine`, `savepointFrames` and `engineSavepointRecoveries` of a native
 *    transaction state are read only in `transaction-decision.ts` and
 *    `native-transaction-state.ts`; every other consumer branches on what
 *    those modules decide (this extends O9 from writers to readers).
 *
 * Receivers are classified by their checked type, not their name: a
 * TypeGraph backend's own `execute` member is not a driver call. Negative
 * mutations compiled into the same program pin that each check reports the
 * bypass shape it guards.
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
  // postgres-js
  "unsafe",
  "begin",
  "savepoint",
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
  "D1PreparedStatement",
  "DatabaseWithSession",
  "DurableObjectSqlApi",
  "DurableObjectStorageClient",
  "LibsqlClient",
  "NeonHttpBatchClient",
  "NodePgClient",
  "ObservedClient",
  "PgQueryClient",
  "PostgresJsClient",
  "PreparedAllStatement",
  "ScriptClient",
  "SessionLike",
  "SqliteAtomicBatchClient",
  "SqliteClientWithPrepare",
  "StorageTransactionRunner",
  "TextExecuteClient",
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

/**
 * Negative mutations, compiled into the same program but never on disk, so
 * the positive checks (which scan the files on disk) do not see them. Each
 * must be reported by the check that guards it.
 */
const MUTATION_NESTED_OPENER = path.join(
  EXECUTION_DIRECTORY,
  "mutation-nested-opener.ts",
);
const MUTATION_REFLECT_GET = path.join(
  SOURCE_ROOT,
  "backend/mutation-reflect-get.ts",
);
const MUTATIONS: Readonly<Record<string, string>> = {
  // A nested driver transaction opener inside the execution module with no
  // admission or classification (the shape of the driver-scope bypass).
  [MUTATION_NESTED_OPENER]: `
import type { AnyPgDatabase } from "./postgres-execution";
export async function openNestedScope(db: AnyPgDatabase): Promise<void> {
  await db.transaction(async () => undefined);
}
`,
  // A driver method read reflectively outside the execution module.
  [MUTATION_REFLECT_GET]: `
import type { AnyPgDatabase } from "./drizzle/execution/postgres-execution";
export function reflectExecute(db: AnyPgDatabase): unknown {
  const execute = Reflect.get(db, "execute") as (query: string) => unknown;
  return execute.call(db, "DELETE FROM typegraph_nodes");
}
`,
};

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
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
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

function declaredByDriver(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  // An alias such as `LibsqlClient = Readonly<{…}>` names an anonymous
  // object type (or an intersection), so the alias symbol is consulted as
  // well as the type's own.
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
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => declaredByDriver(member, seen));
  }
  const apparent = checker.getApparentType(type);
  return apparent !== type && declaredByDriver(apparent, seen);
}

/**
 * Whether `member`, a method of `receiver`, is declared by a driver package
 * or inside a driver client shape the execution module declares itself. A
 * shape alias such as `PgQueryClient = Readonly<{…}>` is not kept on the
 * type, so the member's own declaration names the shape that declares it.
 */
function memberOfDriver(receiver: ts.Type, member: string): boolean {
  if (declaredByDriver(receiver)) return true;
  const property = checker.getPropertyOfType(
    checker.getApparentType(receiver),
    member,
  );
  return (
    property?.declarations?.some((declaration) => {
      if (DRIVER_PACKAGE.test(declaration.getSourceFile().fileName)) {
        return true;
      }
      const shape = ts.findAncestor(
        declaration,
        (ancestor) =>
          ts.isTypeAliasDeclaration(ancestor) ||
          ts.isInterfaceDeclaration(ancestor),
      );
      return (
        shape !== undefined &&
        (ts.isTypeAliasDeclaration(shape) ||
          ts.isInterfaceDeclaration(shape)) &&
        DRIVER_INTERFACES.has(shape.name.text)
      );
    }) ?? false
  );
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
  files: readonly string[] = sourceFiles(SOURCE_ROOT),
): readonly string[] {
  const violations: string[] = [];
  for (const filename of files) {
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

/**
 * The driver call `node` makes, as `method`, or `undefined` when it makes
 * none: a property call on a driver handle (`db.execute(…)`), an element
 * call with a literal key (`db["execute"](…)`), or a method read through
 * `Reflect.get(db, "execute")`.
 */
function driverCall(node: ts.Node): string | undefined {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (
        (DRIVER_METHODS.has(method) || BUILDER_METHODS.has(method)) &&
        memberOfDriver(checker.getTypeAtLocation(callee.expression), method)
      ) {
        return method;
      }
      // `Reflect.get(handle, "execute")` / `Reflect.apply(handle.execute, …)`
      if (
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Reflect" &&
        (method === "get" || method === "apply")
      ) {
        const [target, key] = node.arguments;
        if (
          method === "get" &&
          target !== undefined &&
          key !== undefined &&
          ts.isStringLiteralLike(key) &&
          DRIVER_METHODS.has(key.text) &&
          memberOfDriver(checker.getTypeAtLocation(target), key.text)
        ) {
          return key.text;
        }
      }
      return undefined;
    }
    if (
      ts.isElementAccessExpression(callee) &&
      ts.isStringLiteralLike(callee.argumentExpression) &&
      DRIVER_METHODS.has(callee.argumentExpression.text) &&
      memberOfDriver(
        checker.getTypeAtLocation(callee.expression),
        callee.argumentExpression.text,
      )
    ) {
      return callee.argumentExpression.text;
    }
  }
  return undefined;
}

/** The function `node` runs in, or `undefined` at module level. */
function enclosingFunction(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(Reflect.get(node, "parent"), (ancestor) =>
    ts.isFunctionLike(ancestor),
  );
}

/**
 * The function whose body `node` runs in, counting a callback handed inline
 * to a call (`statements.map((statement) => client.query(…))`) as part of
 * the function that makes that call.
 */
function effectiveFunction(node: ts.Node): ts.Node | undefined {
  let scope = enclosingFunction(node);
  while (
    scope !== undefined &&
    (ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)) &&
    ts.isCallExpression(scope.parent) &&
    scope.parent.arguments.includes(scope)
  ) {
    scope = enclosingFunction(scope);
  }
  return scope;
}

/** The names of every function `scope` calls, inline callbacks included. */
function calledNames(scope: ts.Node): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      node !== scope &&
      ts.isFunctionLike(node) &&
      !(
        (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
        ts.isCallExpression(node.parent) &&
        node.parent.arguments.includes(node) &&
        effectiveFunction(node.parent) === scope
      )
    ) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) names.add(callee.text);
      else if (ts.isPropertyAccessExpression(callee)) {
        names.add(callee.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return names;
}

/** An admission (D1) of a physical dispatch on an execution. */
const ADMISSION = /^admit\w*Dispatch$/;
/** The rejection classification (D3) of a dispatch the driver rejected. */
const CLASSIFICATIONS: ReadonlySet<string> = new Set([
  "rejectExecutionDispatch",
  "rejectAdapterDispatch",
]);

/** The symbol a function is called by, when it has a name to call it by. */
function functionSymbol(scope: ts.Node): ts.Symbol | undefined {
  const named = Reflect.get(scope, "name") as ts.Node | undefined;
  const parent = Reflect.get(scope, "parent");
  const nameNode =
    named !== undefined && ts.isIdentifier(named) ? named
    : ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ?
      parent.name
    : undefined;
  return nameNode === undefined ? undefined : (
      checker.getSymbolAtLocation(nameNode)
    );
}

let callSitesBySymbol: Map<ts.Symbol, (ts.Node | undefined)[]> | undefined;

/** The functions that call the function `symbol` names, across the source. */
function callersOf(symbol: ts.Symbol): readonly (ts.Node | undefined)[] {
  if (callSitesBySymbol === undefined) {
    const sites = new Map<ts.Symbol, (ts.Node | undefined)[]>();
    scan(
      () => true,
      (node): string | undefined => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
          let callee = checker.getSymbolAtLocation(node.expression);
          if (callee !== undefined && callee.flags & ts.SymbolFlags.Alias) {
            callee = checker.getAliasedSymbol(callee);
          }
          if (callee !== undefined) {
            const list = sites.get(callee) ?? [];
            list.push(effectiveFunction(node));
            sites.set(callee, list);
          }
        }
        return;
      },
    );
    callSitesBySymbol = sites;
  }
  return callSitesBySymbol.get(symbol) ?? [];
}

/** Whether `scope` classifies a rejection itself or through a callee that does. */
function classifies(scope: ts.Node): boolean {
  const names = calledNames(scope);
  if ([...names].some((name) => CLASSIFICATIONS.has(name))) return true;
  const source = scope.getSourceFile();
  return [...names].some((name) => {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (
        ts.isFunctionDeclaration(node) &&
        node.name?.text === name &&
        [...calledNames(node)].some((called) => CLASSIFICATIONS.has(called))
      ) {
        found = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  });
}

/**
 * Whether code in `scope` runs on an admitted path: `scope` admits the
 * dispatch on an execution and classifies its rejection, or every call of
 * `scope` anywhere in the source comes from a function that runs on one.
 */
function onAdmittedPath(
  scope: ts.Node | undefined,
  seen = new Set<ts.Node>(),
): boolean {
  if (scope === undefined || seen.has(scope)) return false;
  seen.add(scope);
  if ([...calledNames(scope)].some((name) => ADMISSION.test(name))) {
    return classifies(scope);
  }
  const symbol = functionSymbol(scope);
  if (symbol === undefined) return false;
  const callers = callersOf(symbol);
  return (
    callers.length > 0 &&
    callers.every((caller) => onAdmittedPath(caller, new Set(seen)))
  );
}

/**
 * Whether `scope` implements a driver client shape (its function returns
 * one): the client's own surface, whose every call is a driver call checked
 * at its call site.
 */
function implementsDriverShape(scope: ts.Node | undefined): boolean {
  for (
    let current = scope;
    current !== undefined;
    current = enclosingFunction(current)
  ) {
    const returnType = Reflect.get(current, "type") as ts.Node | undefined;
    if (
      returnType !== undefined &&
      ts.isTypeReferenceNode(returnType) &&
      ts.isIdentifier(returnType.typeName) &&
      DRIVER_INTERFACES.has(returnType.typeName.text)
    ) {
      return true;
    }
  }
  return false;
}

/** The name of the function `node` runs in, for the allowlist key. */
function functionName(node: ts.Node): string {
  for (
    let scope = effectiveFunction(node);
    scope !== undefined;
    scope = enclosingFunction(scope)
  ) {
    const symbol = functionSymbol(scope);
    if (symbol !== undefined) return symbol.getName();
    const parent = Reflect.get(scope, "parent");
    if (ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
  }
  return "<module>";
}

/**
 * The driver calls inside the execution module that run on no admitted
 * path, by `file#function.method`, each with why it is not a dispatch of a
 * native transaction. Every other driver call there must be admitted and
 * classified (check #1).
 */
const UNADMITTED_EXECUTION_CALLS: Readonly<Record<string, string>> = {
  "libsql-client.ts#localExecuteSharesSession.execute":
    "transaction-mode detection on a fresh local libSQL client, before any backend exists: its own BEGIN and ROLLBACK",
  "sqlite-execution.ts#detectSyncProfile.get":
    "adapter construction: a read-only `SELECT 1` telling a sync driver from an async one, before the adapter has an execution",
  "sqlite-execution.ts#detectMaxBindParameters.prepare":
    "adapter construction: the read-only compile-option and version probes for the bind-parameter limit",
  "sqlite-execution.ts#detectMaxBindParameters.all":
    "adapter construction: the read-only compile-option and version probes for the bind-parameter limit",
  "sqlite-execution.ts#detectOrderedAggregates.prepare":
    "adapter construction: compiles (never runs) a probe statement for ordered-aggregate support",
  "transaction-execution.ts#openStorageTransaction.transaction":
    "the Durable Object opener's BEGIN, on the storage itself, never a dispatch of another transaction",
};

/** The driver calls outside the execution module (check #1). */
function outsideViolations(
  filter: (filename: string) => boolean,
  files?: readonly string[],
): readonly string[] {
  return scan(
    filter,
    (node, source) => {
      const method = driverCall(node);
      if (method === undefined) return;
      // The builder's own chain (`insert(…).values(…)`) is part of the
      // builder the admitter is handed.
      if (admittedBuilder(node)) return;
      return `${location(source, node)} ${method}`;
    },
    files,
  );
}

function executionViolations(
  filter: (filename: string) => boolean,
  files?: readonly string[],
): readonly string[] {
  return scan(
    filter,
    (node, source) => {
      const method = driverCall(node);
      if (method === undefined || admittedBuilder(node)) return;
      const scope = effectiveFunction(node);
      if (implementsDriverShape(scope) || onAdmittedPath(scope)) return;
      const key = `${path.relative(EXECUTION_DIRECTORY, source.fileName)}#${functionName(node)}.${method}`;
      if (Object.hasOwn(UNADMITTED_EXECUTION_CALLS, key)) return;
      return `${location(source, node)} ${key}`;
    },
    files,
  );
}

it(
  "issues every driver call and Drizzle builder inside the execution module",
  () => {
    expect(
      outsideViolations(
        (filename) => !filename.startsWith(EXECUTION_DIRECTORY),
      ),
    ).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "admits and classifies every driver call inside the execution module",
  () => {
    expect(
      executionViolations((filename) =>
        filename.startsWith(EXECUTION_DIRECTORY),
      ),
    ).toEqual([]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a nested driver opener without admission inside the execution module",
  () => {
    expect(executionViolations(() => true, [MUTATION_NESTED_OPENER])).toEqual([
      "backend/drizzle/execution/mutation-nested-opener.ts:4 mutation-nested-opener.ts#openNestedScope.transaction",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a driver method read through Reflect.get outside the execution module",
  () => {
    expect(outsideViolations(() => true, [MUTATION_REFLECT_GET])).toEqual([
      "backend/mutation-reflect-get.ts:4 execute",
    ]);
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
