/**
 * The execution boundaries are structural (design §C, structural checks 1
 * and 2), so a new route cannot bypass them without failing here:
 *
 * 1. **Driver calls only in `backend/drizzle/execution/*`.** Outside it, no
 *    call hands SQL to a driver handle: no `execute | run | all | get |
 *    values | batch | transaction | prepare | query | exec |
 *    executeMultiple` on a Drizzle database or transaction or a driver
 *    client, whether called as a property, by a literal element key or
 *    through `Reflect.get`, and no Drizzle query builder (`select |
 *    selectDistinct | insert | update | delete`) except one built, in the
 *    callback a handle dispatcher's `build` is handed, on the handle that
 *    callback receives.
 * 2. **Inside it, every driver call goes through the one admit-then-dispatch
 *    primitive.** Each driver call is made by the `send` callback of an
 *    `admitThenDispatch` call (resolved by symbol, so an alias is the same
 *    primitive), and a `send` makes one driver call on any path (calls that
 *    build the one call's argument, such as a native batch's statements, are
 *    part of it; a `prepare`, which compiles and sends nothing, is made by a
 *    send but is not its dispatch). The primitive admits the statement before `send` runs and
 *    records a driver rejection in the driver's own turn (D1/D3). The only
 *    other driver calls are a driver client shape's own implementation,
 *    whose calls are driver calls checked where they are made, and the
 *    named, bounded exceptions in {@link RAW_SEND_EXCEPTIONS}. **The
 *    exception list is not empty**: the commit-outcome marker plant
 *    (`sendPlant` in `postgres-commit-outcome.ts`) hands its one marker
 *    statement straight to the transaction's pinned driver client, outside
 *    the primitive. Each exception is pinned by file, function and method,
 *    so a new raw send anywhere else, or a second one in `sendPlant`, fails
 *    here; a receiver whose type was erased by a duck-type guard
 *    (`hasFunctionProperty(client, "query")`) is a driver handle for this
 *    check. The bootstrap statements (adapter-construction probes, the
 *    libSQL session probe, the Durable Object opener, provisioning, the
 *    commit-outcome evidence session) are not exceptions: they name the root
 *    execution in their own `send`, and who names it is pinned by
 *    `tests/root-execution-boundary.test.ts`.
 * 3. **Transaction state is read only by its decision modules.** `doom`,
 *    `engine`, `savepointFrames` and `engineSavepointRecoveries` of a native
 *    transaction state are read only in `transaction-decision.ts` and
 *    `native-transaction-state.ts`; every other consumer branches on what
 *    those modules decide (this extends O9 from writers to readers).
 *
 * Who may import the execution module's internals, and that no entry point
 * exports or takes an execution, is pinned by
 * `tests/execution-module-boundary.test.ts`.
 *
 * Receivers are classified by their checked type, not their name: a
 * TypeGraph backend's own `execute` member is not a driver call. Negative
 * mutations compiled into the same program pin that each check reports the
 * bypass shape it guards.
 */
import { readdirSync, readFileSync } from "node:fs";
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
/**
 * The driver calls inside the execution module made outside the
 * admit-then-dispatch primitive, by `file function method`, each with why it
 * is bounded. They are the only ones; the positive check fails on any other
 * and on an entry no longer made.
 */
const RAW_SEND_EXCEPTIONS: ReadonlyMap<string, string> = new Map([
  [
    "backend/drizzle/execution/postgres-commit-outcome.ts sendPlant unsafe",
    "postgres-js marker plant: the commit-outcome evidence of the transaction TypeGraph opened writes its own marker row on the pinned client once a raw-SQL port is released. It is the opener's evidence statement, never a dispatch of the transaction, and is sent at most once per release (the marker value is planted once until a savepoint rollback undoes it). Its outcome is classified by COMMIT's reply (CONTRACT G4), not by D3, so routing it through the primitive would let a failed plant doom the transaction it witnesses.",
  ],
  [
    "backend/drizzle/execution/postgres-commit-outcome.ts sendPlant query",
    "node-postgres / neon-serverless / PGlite marker plant: the same evidence statement, sent through the raw client behind the observing gate (it must be ordered after every statement already handed over, which the gate, not the primitive, owns). Bounded and classified as the postgres-js plant is.",
  ],
]);

/**
 * Whether `property` was synthesized by a duck-type guard: a member of a
 * mapped type over a literal key (`hasFunctionProperty(client, "query")`
 * narrows `client` to `Readonly<Record<"query", F>>`), which has no
 * declaration of its own. A homomorphic mapped type (`Readonly<Shape>`)
 * keeps its source member's declarations, so a declared shape is not one.
 */
function declaredByDuckTypeGuard(property: ts.Symbol | undefined): boolean {
  return (
    property !== undefined &&
    (property.declarations === undefined || property.declarations.length === 0)
  );
}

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
const MUTATION_SECOND_SCOPE_OPENER = path.join(
  EXECUTION_DIRECTORY,
  "mutation-second-scope-opener.ts",
);
const MUTATION_PROBE_STATEMENT = path.join(
  EXECUTION_DIRECTORY,
  "mutation-probe-statement.ts",
);
const MUTATION_FOREIGN_BUILDER = path.join(
  SOURCE_ROOT,
  "backend/mutation-foreign-builder.ts",
);
const MUTATION_RAW_SEND = path.join(
  EXECUTION_DIRECTORY,
  "mutation-raw-send.ts",
);

/**
 * A mutated copy of the execution module's `file`: `anchor`, which must
 * occur exactly once, replaced by `replacement`.
 */
function mutatedCopy(
  file: string,
  anchor: string,
  replacement: string,
): string {
  const text = readFileSync(path.join(EXECUTION_DIRECTORY, file), "utf8");
  if (text.split(anchor).length !== 2) {
    throw new Error(`Mutation anchor not found exactly once in ${file}`);
  }
  return text.replace(anchor, replacement);
}

const MUTATIONS: Readonly<Record<string, string>> = {
  // A nested driver transaction opener inside the execution module, outside
  // the primitive (the shape of the driver-scope bypass), and a statement
  // sent from the body of an admitted opener rather than through a send.
  [MUTATION_NESTED_OPENER]: `
import { sql } from "drizzle-orm";
import type { AnyPgDatabase } from "./postgres-execution";
import { admitThenDispatch as dispatch, ROOT_EXECUTION } from "./transaction-execution";
export async function openNestedScope(db: AnyPgDatabase): Promise<void> {
  await db.transaction(async () => undefined);
}
export async function sendFromBody(db: AnyPgDatabase): Promise<void> {
  await dispatch(ROOT_EXECUTION, "control", () =>
    db.transaction(async (tx) => {
      await tx.execute(sql\`DELETE FROM typegraph_nodes\`);
    }),
  );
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
  // enterDriverScope with a second driver scope opened after its admitted
  // one, in the same send: admitted by the first opener's admission and
  // classified by its handler, but not admitted itself.
  [MUTATION_SECOND_SCOPE_OPENER]: mutatedCopy(
    "postgres-transaction-session.ts",
    `      () =>
        scopeDb.transaction(async (nested) => {`,
    `      async () => {
        await scopeDb.transaction(async () => undefined);
        return scopeDb.transaction(async (nested) => {`,
  ).replace(
    `            throw error;
          }
        }),`,
    `            throw error;
          }
        });
      },`,
  ),
  // The libSQL session probe with a statement of its own between its BEGIN
  // and ROLLBACK, outside any send.
  [MUTATION_PROBE_STATEMENT]: mutatedCopy(
    "libsql-client.ts",
    `  try {
    await admitThenDispatch(ROOT_EXECUTION, "control", () =>
      client.execute("ROLLBACK"),
    );`,
    `  await client.execute("DELETE FROM typegraph_nodes");
  try {
    await admitThenDispatch(ROOT_EXECUTION, "control", () =>
      client.execute("ROLLBACK"),
    );`,
  ),
  // Raw sends on a receiver whose type a duck-type guard erased: a second
  // one in a function that has an exception, and one in a function that has
  // none.
  [MUTATION_RAW_SEND]: `
import { hasFunctionProperty } from "./postgres-execution";
export function sendPlant(rawClient: object, statement: string): void {
  if (!hasFunctionProperty(rawClient, "query")) return;
  void rawClient.query(statement);
  void rawClient.query("DELETE FROM typegraph_nodes");
}
export function sendElsewhere(client: object): void {
  if (hasFunctionProperty(client, "unsafe")) {
    void client.unsafe("DELETE FROM typegraph_nodes");
  }
}
`,
  // A builder handed to a dispatcher's build that was built on a handle the
  // callback captured, not the one it is handed.
  [MUTATION_FOREIGN_BUILDER]: `
import { sql } from "drizzle-orm";
import type { AnySqliteDatabase, SqliteHandleDispatch } from "./drizzle/execution";
export function readThroughForeignHandle(
  dispatch: SqliteHandleDispatch,
  other: AnySqliteDatabase,
): Promise<unknown> {
  return dispatch.build((handle) => {
    void handle;
    return other.select({ one: sql<number>\`1\` }).from(sql\`typegraph_nodes\`);
  });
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
  if (declaredByDuckTypeGuard(property)) return true;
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

/**
 * The driver call `node` makes, as `method`, or `undefined` when it makes
 * none: a property call on a driver handle (`db.execute(…)`), an element
 * call with a literal key (`db["execute"](…)`), or a method read through
 * `Reflect.get(db, "execute")`.
 */
function driverCall(node: ts.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text;
    if (
      (DRIVER_METHODS.has(method) || BUILDER_METHODS.has(method)) &&
      memberOfDriver(checker.getTypeAtLocation(callee.expression), method)
    ) {
      return method;
    }
    // `Reflect.get(handle, "execute")`
    if (
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === "Reflect" &&
      method === "get"
    ) {
      const [target, key] = node.arguments;
      if (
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
  return undefined;
}

function parentOf(node: ts.Node): ts.Node | undefined {
  return Reflect.get(node, "parent");
}

/** The function `node` runs in, or `undefined` at module level. */
function enclosingFunction(node: ts.Node): ts.Node | undefined {
  return ts.findAncestor(parentOf(node), (ancestor) =>
    ts.isFunctionLike(ancestor),
  );
}

/** The symbol `node` names, through an import alias. */
function resolvedSymbol(node: ts.Node): ts.Symbol | undefined {
  const symbol = checker.getSymbolAtLocation(node);
  return symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias ?
      checker.getAliasedSymbol(symbol)
    : symbol;
}

/** The exported symbol `name` of the execution module's `file`. */
function executionExport(file: string, name: string): ts.Symbol {
  const source = program.getSourceFile(path.join(EXECUTION_DIRECTORY, file));
  const moduleSymbol =
    source === undefined ? undefined : checker.getSymbolAtLocation(source);
  const found =
    moduleSymbol === undefined ? undefined : (
      checker
        .getExportsOfModule(moduleSymbol)
        .find((symbol) => symbol.getName() === name)
    );
  if (found === undefined) throw new Error(`No export ${name} in ${file}`);
  return found;
}

/** Whether `call` calls the admit-then-dispatch primitive. */
function callsPrimitive(call: ts.CallExpression): boolean {
  return (
    resolvedSymbol(call.expression) ===
    executionExport("transaction-execution.ts", "admitThenDispatch")
  );
}

/** The call `fn` is handed to inline as an argument, if it is. */
function callHandedTo(fn: ts.Node): ts.CallExpression | undefined {
  const parent = parentOf(fn);
  return (
      (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
        parent !== undefined &&
        ts.isCallExpression(parent) &&
        parent.arguments.some((argument) => argument === fn)
    ) ?
      parent
    : undefined;
}

/**
 * The function a driver call in `node` is made by: its enclosing function,
 * counting a callback handed inline to a call that is not itself a driver
 * call or the primitive (`statements.map((statement) => …)`) as part of the
 * function that makes that call. A callback handed to a driver call (a
 * transaction body) is a function of its own.
 */
function makingFunction(node: ts.Node): ts.Node | undefined {
  let scope = enclosingFunction(node);
  for (;;) {
    if (scope === undefined) return undefined;
    const handedTo = callHandedTo(scope);
    if (
      handedTo === undefined ||
      driverCall(handedTo) !== undefined ||
      callsPrimitive(handedTo)
    ) {
      return scope;
    }
    scope = enclosingFunction(handedTo);
  }
}

/** Whether `scope` is the `send` callback of an admitThenDispatch call. */
function isPrimitiveSend(scope: ts.Node): boolean {
  const handedTo = callHandedTo(scope);
  return (
    handedTo !== undefined &&
    callsPrimitive(handedTo) &&
    handedTo.arguments[2] === scope
  );
}

/** Whether `inner` lies inside the driver call `outer` (its receiver or arguments). */
function within(inner: ts.Node, outer: ts.Node): boolean {
  return (
    ts.findAncestor(parentOf(inner), (ancestor) => ancestor === outer) !==
    undefined
  );
}

/**
 * Whether `first` and `second` sit in different branches of one `if` or
 * conditional expression: no path runs both.
 */
function exclusive(first: ts.Node, second: ts.Node): boolean {
  for (
    let ancestor = parentOf(first);
    ancestor !== undefined;
    ancestor = parentOf(ancestor)
  ) {
    if (!within(second, ancestor)) continue;
    const branches =
      ts.isIfStatement(ancestor) ?
        [ancestor.thenStatement, ancestor.elseStatement]
      : ts.isConditionalExpression(ancestor) ?
        [ancestor.whenTrue, ancestor.whenFalse]
      : undefined;
    if (branches === undefined) return false;
    const branchOf = (node: ts.Node): number =>
      branches.findIndex(
        (branch) =>
          branch !== undefined && (branch === node || within(node, branch)),
      );
    const firstBranch = branchOf(first);
    const secondBranch = branchOf(second);
    return (
      firstBranch !== -1 && secondBranch !== -1 && firstBranch !== secondBranch
    );
  }
  return false;
}

/**
 * Whether `call`, a builder call outside the execution module, is built in
 * the callback a handle dispatcher's `build` is handed, on the handle that
 * callback receives: the root of its receiver chain is the callback's own
 * parameter.
 */
function dispatchedBuilder(call: ts.CallExpression): boolean {
  const scope = enclosingFunction(call);
  const handedTo = scope === undefined ? undefined : callHandedTo(scope);
  if (
    scope === undefined ||
    handedTo === undefined ||
    !ts.isPropertyAccessExpression(handedTo.expression) ||
    handedTo.arguments[0] !== scope
  ) {
    return false;
  }
  const build = resolvedSymbol(handedTo.expression.name);
  const declaredByDispatcher =
    build?.declarations?.some(
      (declaration) =>
        declaration.getSourceFile().fileName ===
          path.join(EXECUTION_DIRECTORY, "handle-dispatch.ts") &&
        build.getName() === "build",
    ) ?? false;
  if (!declaredByDispatcher) return false;
  let receiver: ts.Expression = call.expression;
  for (;;) {
    if (
      ts.isPropertyAccessExpression(receiver) ||
      ts.isElementAccessExpression(receiver)
    ) {
      receiver = receiver.expression;
    } else if (ts.isCallExpression(receiver)) {
      receiver = receiver.expression;
    } else {
      break;
    }
  }
  const parameter = (scope as ts.SignatureDeclaration).parameters[0];
  return (
    parameter !== undefined &&
    ts.isIdentifier(receiver) &&
    resolvedSymbol(receiver) === checker.getSymbolAtLocation(parameter.name)
  );
}

/**
 * The `file function method` key of a driver call: the named function
 * declaration it is made in (an exception names one function, not a line).
 */
function rawSendKey(
  source: ts.SourceFile,
  node: ts.Node,
  method: string,
): string {
  const declaration = ts.findAncestor(node, (ancestor) =>
    ts.isFunctionDeclaration(ancestor),
  );
  const name =
    declaration !== undefined && ts.isFunctionDeclaration(declaration) ?
      (declaration.name?.text ?? "<anonymous>")
    : "<module>";
  return `${path.relative(SOURCE_ROOT, source.fileName)} ${name} ${method}`;
}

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
      if (ts.isCallExpression(node) && dispatchedBuilder(node)) return;
      return `${location(source, node)} ${method}`;
    },
    files,
  );
}

/**
 * The driver calls inside the execution module not made through the
 * primitive (check #2): made by a function that is not a `send`, or a second
 * call a `send` makes on a path that already made one.
 */
function executionViolations(
  filter: (filename: string) => boolean,
  files?: readonly string[],
  exceptionsMade = new Set<string>(),
  exceptions: ReadonlyMap<string, string> = RAW_SEND_EXCEPTIONS,
): readonly string[] {
  const sendCalls = new Map<ts.Node, ts.Node[]>();
  return scan(
    filter,
    (node, source) => {
      const method = driverCall(node);
      if (method === undefined) return;
      const scope = makingFunction(node);
      if (implementsDriverShape(scope)) return;
      if (scope === undefined || !isPrimitiveSend(scope)) {
        const exception = rawSendKey(source, node, method);
        if (exceptions.has(exception) && !exceptionsMade.has(exception)) {
          exceptionsMade.add(exception);
          return;
        }
        return `${location(source, node)} ${method} outside the primitive`;
      }
      // `prepare` compiles a statement and sends nothing: it must be made by
      // a send, but it is not the send's one dispatch.
      if (method === "prepare") return;
      const made = sendCalls.get(scope) ?? [];
      sendCalls.set(scope, made);
      // Part of a call the send already makes (a batch's own statements).
      if (made.some((earlier) => within(node, earlier))) return;
      const conflicting = made.find((earlier) => !exclusive(earlier, node));
      made.push(node);
      return conflicting === undefined ? undefined : (
          `${location(source, node)} ${method} is a second driver call of one send`
        );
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
  "makes every driver call inside the execution module through the admit-then-dispatch primitive, but the named raw-send exceptions",
  () => {
    const exceptionsMade = new Set<string>();
    expect(
      executionViolations(
        (filename) => filename.startsWith(EXECUTION_DIRECTORY),
        undefined,
        exceptionsMade,
      ),
    ).toEqual([]);
    // Every exception is still made: a stale entry would let a new raw send
    // of the same key in through it.
    expect([...exceptionsMade].toSorted()).toEqual(
      [...RAW_SEND_EXCEPTIONS.keys()].toSorted(),
    );
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a raw send on a duck-typed client outside the primitive, beyond the one its exception names",
  () => {
    const exceptionsMade = new Set<string>();
    expect(
      executionViolations(
        () => true,
        [MUTATION_RAW_SEND],
        exceptionsMade,
        new Map([
          [
            "backend/drizzle/execution/mutation-raw-send.ts sendPlant query",
            "the named exception",
          ],
        ]),
      ),
    ).toEqual([
      "backend/drizzle/execution/mutation-raw-send.ts:6 query outside the primitive",
      "backend/drizzle/execution/mutation-raw-send.ts:10 unsafe outside the primitive",
    ]);
    expect([...exceptionsMade]).toEqual([
      "backend/drizzle/execution/mutation-raw-send.ts sendPlant query",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a nested driver opener, and a statement sent from an opener's body, outside the primitive",
  () => {
    expect(executionViolations(() => true, [MUTATION_NESTED_OPENER])).toEqual([
      "backend/drizzle/execution/mutation-nested-opener.ts:6 transaction outside the primitive",
      "backend/drizzle/execution/mutation-nested-opener.ts:11 execute outside the primitive",
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a second driver call in an admitted send, and calls beside or inside a probe's sends",
  () => {
    expect(
      executionViolations(
        () => true,
        [MUTATION_SECOND_SCOPE_OPENER, MUTATION_PROBE_STATEMENT],
      ),
    ).toEqual([
      expect.stringMatching(
        /^backend\/drizzle\/execution\/mutation-second-scope-opener\.ts:\d+ transaction is a second driver call of one send$/,
      ),
      expect.stringMatching(
        /^backend\/drizzle\/execution\/mutation-probe-statement\.ts:\d+ execute outside the primitive$/,
      ),
    ]);
  },
  PROGRAM_SCAN_TIMEOUT_MS,
);

it(
  "reports a driver method read through Reflect.get, and a builder on a foreign handle, outside the execution module",
  () => {
    expect(
      outsideViolations(
        () => true,
        [MUTATION_REFLECT_GET, MUTATION_FOREIGN_BUILDER],
      ),
    ).toEqual([
      "backend/mutation-reflect-get.ts:4 execute",
      "backend/mutation-foreign-builder.ts:10 select",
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
