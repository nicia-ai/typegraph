/** Exact source inventory for bundled trust grants. A new caller needs review. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const GRANTS: ReadonlySet<string> = new Set([
  "markFastBundledCommandPort",
  "recordTrustedBundledCommandPort",
  "recordBundledMemberFunction",
  "recordBundledMemberValue",
  "registerBundledFrozenStrategyObject",
  "registerBundledSavepointControl",
  "registerLazyBundledSavepointResolver",
]);
const LAZY_WRITE_STORES: ReadonlySet<string> = new Set([
  "LAZY_TARGETS",
  "LAZY_FROZEN_BUNDLED",
  "LAZY_FROZEN_MUTATED",
  "LAZY_FROZEN_EAGER_KEYS",
  "LAZY_CAPTURED_EXECUTE_STATEMENTS",
]);
const REGISTRY_GRANT_FIELDS: ReadonlySet<string> = new Set([
  "bundledMemberKeys",
  "bundledSavepointControls",
  "commandPortDelegates",
  "bundledFrozenStrategyObjects",
  "bundledCommandPorts",
  "fastBundledCommandPortBrand",
  "lazySavepointResolvers",
  "driverSavepointScopes",
  "savepointGuards",
  "savepointlessSessions",
  "bundledTransactionBackends",
  "provenZeroRowRejections",
  "savepointRecoveredErrors",
  "intervalProbes",
  "firstPartyFactoryBackends",
  "bundledRootAutocommitBackends",
  "eligibleSchemaFencedInsertBackends",
  "atomicSqlProgramExecutors",
  "atomicMutationProgramExecutors",
  "schemaClearFences",
  "lazyStateKey",
  "lazyTargets",
  "lazyFrozenBundled",
  "lazyFrozenMutated",
  "lazyFrozenEagerKeys",
  "lazyCapturedExecuteStatements",
]);

// The existing gate get site constructs a new internal wrapper over a member
// whose exact function identity was already checked. It never records a value
// obtained from a user-supplied bag. The only lazy get path that may grant a
// factory member is get -> materialize -> buildGroupMembers ->
// recordFactoryOwnedGroupMembers.
const EXPECTED_GRANTS = `
backend/bundled-member-trust.ts#registerBundledFrozenStrategyObject:recordBundledMemberValue
backend/bundled-member-trust.ts#recordBundledMemberValue:recordBundledMemberFunction
backend/bundled-member-trust.ts#recordBundledMemberValue:recordTrustedBundledCommandPort
backend/bundled-member-trust.ts#recordBundledMemberValue:recordBundledMemberFunction
backend/bundled-member-trust.ts#recordBundledBackendSnapshot:recordBundledMemberFunction
backend/bundled-member-trust.ts#recordBundledBackendSnapshot:recordBundledMemberValue
backend/bundled-member-trust.ts#recordBundledBackendSnapshot:registerBundledSavepointControl
backend/drizzle/engine/root-call-admission.ts#admittedReads:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#admittedCommandPort:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#admittedCommandPort:recordTrustedBundledCommandPort
backend/drizzle/engine/root-call-admission.ts#admittedMember:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#holdBindingPort:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#holdBindingPort:recordTrustedBundledCommandPort
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:registerBundledSavepointControl
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:recordBundledMemberFunction
backend/drizzle/postgres-fence-sql.ts#<module>:registerBundledFrozenStrategyObject
backend/drizzle/postgres.ts#createPostgresCatalogProbes:recordBundledMemberValue
backend/drizzle/postgres.ts#lateMembers:recordBundledMemberFunction
backend/drizzle/postgres.ts#lateMembers:registerBundledSavepointControl
backend/drizzle/sqlite.ts#createSqliteCatalogProbes:recordBundledMemberValue
backend/drizzle/sqlite.ts#lateMembers:recordBundledMemberFunction
backend/drizzle/sqlite.ts#lateMembers:registerBundledSavepointControl
backend/lazy-backend.ts#<module>:registerLazyBundledSavepointResolver
backend/lazy-backend.ts#markLazyBackendBundled:recordBundledMemberFunction
backend/lazy-backend.ts#markLazyBackendBundled:recordBundledMemberValue
backend/lazy-backend.ts#recordFactoryOwnedGroupMembers:recordBundledMemberFunction
backend/lazy-backend.ts#recordFactoryOwnedGroupMembers:recordBundledMemberValue
backend/transaction-gate.ts#createFastBundledCommandPort:markFastBundledCommandPort
backend/transaction-gate.ts#createGatedCommandPort:recordBundledMemberFunction
backend/transaction-gate.ts#createGatedCommandPort:recordTrustedBundledCommandPort
backend/transaction-gate.ts#bindBundledRawMethod:recordBundledMemberFunction
backend/transaction-gate.ts#bindBundledMemberMethod:recordBundledMemberFunction
backend/transaction-gate.ts#resolveProperty:recordBundledMemberFunction
backend/transaction-gate.ts#resolveProperty:recordBundledMemberFunction
backend/transaction-gate.ts#wrapFunction:recordBundledMemberFunction
backend/transaction-gate.ts#get:recordBundledMemberFunction
query/dialect/fulltext-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/fulltext-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/vector/libsql-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/vector/pgvector-strategy.ts#createPgvectorStrategyWithPrefixes:registerBundledFrozenStrategyObject
query/dialect/vector/sqlite-vec-strategy.ts#<module>:registerBundledFrozenStrategyObject
store/recorded-capture/write-touch.ts#buildRecordedCommandsPort:markFastBundledCommandPort
`
  .trim()
  .split("\n");

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    return (
      entry.isDirectory() ? sourceFiles(file)
      : entry.name.endsWith(".ts") ? [file]
      : []
    );
  });
}

function enclosingMember(node: ts.Node, source: ts.SourceFile): string {
  for (let current = node.parent; ; current = current.parent) {
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name !== undefined
    )
      return current.name.getText(source);
    if (ts.isSourceFile(current)) return "<module>";
  }
}

function calls(file: string, names: ReadonlySet<string>): readonly string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const result: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name =
        ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text
        : undefined;
      if (name !== undefined && names.has(name))
        result.push(`${enclosingMember(node, source)}:${name}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

it("allows grants only at reviewed construction and internal wrapper sites", () => {
  const actual = sourceFiles(SOURCE_ROOT).flatMap((file) =>
    calls(file, GRANTS).map(
      (call) =>
        `${path.relative(SOURCE_ROOT, file).split(path.sep).join("/")}#${call}`,
    ),
  );
  expect(actual.toSorted()).toEqual(EXPECTED_GRANTS.toSorted());
});

it("refuses aliases of trust-granting imports", () => {
  const aliases = sourceFiles(SOURCE_ROOT).flatMap((file) => {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    return source.statements.flatMap((statement) => {
      if (
        !ts.isImportDeclaration(statement) ||
        !statement.importClause?.namedBindings ||
        !ts.isNamedImports(statement.importClause.namedBindings)
      )
        return [];
      return statement.importClause.namedBindings.elements.flatMap(
        (element) => {
          const imported = element.propertyName?.text;
          return imported !== undefined && GRANTS.has(imported) ?
              [
                `${path.relative(SOURCE_ROOT, file)}:${imported} as ${element.name.text}`,
              ]
            : [];
        },
      );
    });
  });
  expect(aliases).toEqual([]);
});

it("keeps lazy get grants on the single deferred factory-construction chain", () => {
  const file = path.join(SOURCE_ROOT, "backend/lazy-backend.ts");
  const chain = calls(
    file,
    new Set([
      "materialize",
      "buildGroupMembers",
      "recordFactoryOwnedGroupMembers",
    ]),
  );
  expect(chain.toSorted()).toEqual(
    [
      "buildGroupMembers:recordFactoryOwnedGroupMembers",
      "materialize:buildGroupMembers",
      "materialize:buildGroupMembers",
      "materialize:buildGroupMembers",
      "readMember:materialize",
      "readMember:materialize",
      "readMember:materialize",
      "get:materialize",
      "get:materialize",
      "get:materialize",
    ].toSorted(),
  );
  // The other readMember callers are forced materialization for freeze,
  // an accessor returned by the lazy descriptor, or mutation traps that
  // refuse writes to bundled targets before reading a member.
  expect(calls(file, new Set(["readMember"])).toSorted()).toEqual(
    [
      "materializeAll:readMember",
      "set:readMember",
      "defineProperty:readMember",
      "deleteProperty:readMember",
      "getOwnPropertyDescriptor:readMember",
    ].toSorted(),
  );
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const declarations: ts.Node[] = [];
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) || ts.isCallExpression(node))
      declarations.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  const builtMembers = declarations.find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "members" &&
      node.initializer?.getText(source).startsWith("stashed ??") === true,
  );
  expect(builtMembers?.getText(source)).toContain(
    "stashed ?? runGroupBuild(group, state.context as Context)",
  );
  const groupGrant = declarations.find(
    (node) =>
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "recordFactoryOwnedGroupMembers",
  );
  expect(
    groupGrant && ts.isCallExpression(groupGrant) ?
      groupGrant.arguments.map((argument) => argument.getText(source))
    : undefined,
  ).toEqual([
    "target",
    "group",
    "members",
    "group.eager === true ? key : undefined",
  ]);
  const memberValue = declarations.find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "memberValue" &&
      enclosingMember(node, source) === "recordFactoryOwnedGroupMembers",
  );
  expect(
    memberValue && ts.isVariableDeclaration(memberValue) ?
      memberValue.initializer?.getText(source)
    : undefined,
  ).toBe("members[memberKey]");
  const stashedGroup = declarations.find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === "rawGroup" &&
      enclosingMember(node, source) === "createReadRawMember" &&
      node.initializer?.getText(source) === "rawGroups?.[index]",
  );
  const rawBuild = declarations.find(
    (node) =>
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "runGroupBuild" &&
      enclosingMember(node, source) === "createReadRawMember",
  );
  expect(stashedGroup).toBeDefined();
  expect(rawBuild?.getText(source)).toBe(
    "runGroupBuild(group, state.context as Context)",
  );
});

it("pins every lazy-identity write site", () => {
  const file = path.join(SOURCE_ROOT, "backend/lazy-backend.ts");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const writes: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      LAZY_WRITE_STORES.has(node.expression.expression.text) &&
      (node.expression.name.text === "add" ||
        node.expression.name.text === "set")
    ) {
      writes.push(
        `${enclosingMember(node, source)}:${node.expression.expression.text}.${node.expression.name.text}`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(writes.toSorted()).toEqual(
    [
      "readLazyBundledExecuteStatement:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "readLazyBundledExecuteStatement:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "tryAttachBundledLazyGate:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "captureExecuteStatementBeforeMutation:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "captureExecuteStatementBeforeMutation:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "recordFactoryOwnedGroupMembers:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "buildGroupMembers:LAZY_CAPTURED_EXECUTE_STATEMENTS.set",
      "materializeAll:LAZY_FROZEN_BUNDLED.add",
      "materializeAll:LAZY_FROZEN_MUTATED.add",
      "materializeAll:LAZY_FROZEN_EAGER_KEYS.set",
      "set:LAZY_FROZEN_MUTATED.add",
      "defineProperty:LAZY_FROZEN_MUTATED.add",
      "deleteProperty:LAZY_FROZEN_MUTATED.add",
      "createLazyBackendFactory:LAZY_TARGETS.set",
    ].toSorted(),
  );
});

it("pins every registry grant access and store write", () => {
  const accesses: string[] = [];
  const writes: string[] = [];
  for (const file of sourceFiles(SOURCE_ROOT)) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const relative = path.relative(SOURCE_ROOT, file).split(path.sep).join("/");
    const aliases = new Map<string, string>();
    function visit(node: ts.Node): void {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "nativeTransactionRegistry" &&
        REGISTRY_GRANT_FIELDS.has(node.name.text)
      ) {
        accesses.push(
          `${relative}#${enclosingMember(node, source)}:${node.name.text}`,
        );
        if (
          ts.isVariableDeclaration(node.parent) &&
          ts.isIdentifier(node.parent.name)
        )
          aliases.set(node.parent.name.text, node.name.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    function visitWrites(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression)
      ) {
        const receiver = node.expression.expression;
        const field =
          ts.isIdentifier(receiver) ? aliases.get(receiver.text) : undefined;
        if (
          field !== undefined &&
          ["set", "add", "delete", "clear"].includes(node.expression.name.text)
        )
          writes.push(
            `${relative}#${enclosingMember(node, source)}:${field}.${node.expression.name.text}`,
          );
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        aliases.get(node.expression.text) === "fastBundledCommandPortBrand"
      )
        writes.push(
          `${relative}#${enclosingMember(node, source)}:fastBundledCommandPortBrand.new`,
        );
      ts.forEachChild(node, visitWrites);
    }
    visitWrites(source);
  }
  expect(accesses.toSorted()).toMatchSnapshot("registry accesses");
  expect(writes.toSorted()).toMatchSnapshot("registry store writes");
});

it("pins factory-built raw stash writers", () => {
  const file = path.join(SOURCE_ROOT, "backend/lazy-backend.ts");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const writes: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = node.left.getText(source);
      if (
        left === "state.eagerRaw" ||
        left === "state.rawGroups" ||
        /^rawGroups\[.*\]$/.test(left) ||
        /^eagerRaw\[.*\]$/.test(left)
      )
        writes.push(
          `${enclosingMember(node, source)}:${left}=${node.right.getText(source)}`,
        );
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(writes.toSorted()).toMatchSnapshot("raw stash writes");
});
