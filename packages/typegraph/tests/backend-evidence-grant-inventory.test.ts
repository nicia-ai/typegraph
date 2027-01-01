/** Exact source inventory for bundled trust grants. A new caller needs review. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");
const GRANTS: ReadonlySet<string> = new Set([
  "createTransactionSurfaceView",
  "markFastBundledCommandPort",
  "recordTrustedBundledCommandPort",
  "recordBundledMemberFunction",
  "recordBundledMemberValue",
  "registerBundledFrozenStrategyObject",
  "registerBundledSavepointControl",
  "registerBundledHeldBindingSource",
  "registerBundledSurface",
  "registerLazyBundledSavepointResolver",
  "registerOwnedSchemaWriteOpener",
]);
const LAZY_WRITE_STORES: ReadonlySet<string> = new Set([
  "LAZY_TARGETS",
  "LAZY_FROZEN_BUNDLED",
  "LAZY_FROZEN_MUTATED",
  "LAZY_FROZEN_EAGER_KEYS",
  "LAZY_CAPTURED_EXECUTE_STATEMENTS",
]);
// <module>:typeGraphTransactionBody is the caller-body slot: only bodies TypeGraph opened are trusted, any other body marks caller-held SQL (D2′).
const EXPECTED_REGISTRY_ACCESSES = `
backend/bundled-member-trust.ts#<module>:bundledCommandPorts
backend/bundled-member-trust.ts#<module>:bundledFrozenStrategyObjects
backend/bundled-member-trust.ts#<module>:bundledMemberKeys
backend/bundled-member-trust.ts#<module>:bundledSavepointControls
backend/bundled-member-trust.ts#<module>:bundledSurfaceBrand
backend/bundled-member-trust.ts#<module>:commandPortDelegates
backend/bundled-member-trust.ts#<module>:fastBundledCommandPortBrand
backend/bundled-member-trust.ts#<module>:lazySavepointResolvers
backend/bundled-member-trust.ts#<module>:transactionSurfaceViews
backend/capabilities/atomic-mutation-program.ts#<module>:atomicMutationProgramExecutors
backend/capabilities/atomic-sql-program.ts#<module>:atomicSqlProgramExecutors
backend/capabilities/autocommit-single-statement.ts#<module>:bundledRootAutocommitBackends
backend/capabilities/recorded-write.ts#<module>:recordedWriteExecutors
backend/capabilities/schema-fenced-insert.ts#<module>:eligibleSchemaFencedInsertBackends
backend/capabilities/write-fence.ts#<module>:firstPartyFactoryBackends
backend/bundled-member-trust.ts#bundledHeldBindingSource:derivationSources
backend/derive-backend.ts#backendDerivationChain:derivationSources
backend/derive-backend.ts#backendDerivationChain:derivationSources
backend/derive-backend.ts#carryBackendEvidenceForGate:gateViews
backend/derive-backend.ts#recordBackendDerivation:derivationSources
backend/drizzle/execution/postgres-execution.ts#getPinnedPostgresTransactionConnection:observedClientTargets
backend/drizzle/execution/postgres-execution.ts#replacePinnedPostgresTransactionClient:observedClientTargets
backend/drizzle/execution/transaction-execution.ts#<module>:transactionExecutionKey
backend/lazy-backend.ts#<module>:lazyCapturedExecuteStatements
backend/lazy-backend.ts#<module>:lazyFrozenBundled
backend/lazy-backend.ts#<module>:lazyFrozenEagerKeys
backend/lazy-backend.ts#<module>:lazyFrozenMutated
backend/lazy-backend.ts#<module>:lazyStateKey
backend/lazy-backend.ts#<module>:lazyTargets
backend/lazy-backend.ts#<module>:transactionExecutionKey
backend/native-transaction-handle.ts#<module>:bundledTransactionBackends
backend/native-transaction-handle.ts#<module>:intervalProbes
backend/native-transaction-handle.ts#<module>:provenZeroRowRejections
backend/native-transaction-handle.ts#<module>:savepointRecoveredErrors
backend/native-transaction-handle.ts#assertNativeAdoptionLive:witnessedTransactions
backend/native-transaction-handle.ts#captureAdoptedNativeTransaction:boundTransactions
backend/native-transaction-handle.ts#classifyNativeAdoption:adoptionClassifiers
backend/native-transaction-handle.ts#createNativeTransactionToken:tokenProbes
backend/native-transaction-handle.ts#hasWitnessedTransactionEnded:endedIdentities
backend/native-transaction-handle.ts#hasWitnessedTransactionEnded:witnessedTransactions
backend/native-transaction-handle.ts#identifyNativeTransaction:endedIdentities
backend/native-transaction-handle.ts#identifyNativeTransaction:engineSavepoints
backend/native-transaction-handle.ts#identifyNativeTransaction:pinnedProbes
backend/native-transaction-handle.ts#identifyNativeTransaction:publishedTokens
backend/native-transaction-handle.ts#identifyNativeTransaction:witnessedTransactions
backend/native-transaction-handle.ts#identifyUnprovenConnectionHandle:observedConnectionIntervals
backend/native-transaction-handle.ts#isAdoptedTransactionClosed:endedIdentities
backend/native-transaction-handle.ts#isAdoptedTransactionClosed:tokenProbes
backend/native-transaction-handle.ts#isConnectionTransactionView:tokenProbes
backend/native-transaction-handle.ts#canCloseNativeTransactionCalls:engineSavepoints
backend/native-transaction-handle.ts#isNativeTransactionEndedByEngine:pinnedProbes
backend/native-transaction-handle.ts#isNativeTransactionEndedByEngine:tokenProbes
backend/native-transaction-handle.ts#isTokenLive:endedIdentities
backend/native-transaction-handle.ts#isTokenLive:endedIdentities
backend/native-transaction-handle.ts#isTokenLive:publishedTokens
backend/native-transaction-handle.ts#isTokenLive:publishedTokens
backend/native-transaction-handle.ts#isTokenLive:publishedTokens
backend/native-transaction-handle.ts#isTokenLive:tokenProbes
backend/native-transaction-handle.ts#liveIdentity:endedIdentities
backend/native-transaction-handle.ts#liveIdentity:endedIdentities
backend/native-transaction-handle.ts#liveIdentity:pinnedProbes
backend/native-transaction-handle.ts#liveIdentity:tokenProbes
backend/native-transaction-handle.ts#markAdoptedTransactionSettlement:tokenProbes
backend/native-transaction-handle.ts#publishConnectionNativeTransaction:endedIdentities
backend/native-transaction-handle.ts#publishConnectionNativeTransaction:publishedTokens
backend/native-transaction-handle.ts#publishConnectionNativeTransaction:publishedTokens
backend/native-transaction-handle.ts#publishConnectionNativeTransaction:publishedTokens
backend/native-transaction-handle.ts#publishConnectionNativeTransaction:tokenProbes
backend/native-transaction-handle.ts#readBoundTransactionRecord:boundTransactions
backend/native-transaction-handle.ts#readBoundTransactionRecord:derivationSources
backend/native-transaction-registry.ts#gateEvidenceSource:gateViews
backend/transaction-gate.ts#<module>:gateOwnerKey
backend/native-transaction-handle.ts#recordEngineSavepoint:engineSavepoints
backend/native-transaction-handle.ts#recordNativeTransactionHandle:boundTransactions
backend/native-transaction-handle.ts#recordOpenedNativeTransaction:boundTransactions
backend/native-transaction-handle.ts#registerNativeAdoptionClassifier:adoptionClassifiers
backend/native-transaction-handle.ts#retireObservedInterval:endedIdentities
backend/native-transaction-handle.ts#retireObservedInterval:observedConnectionIntervals
backend/native-transaction-handle.ts#usesObservedAdoptionInterval:observedConnectionIntervals
backend/native-transaction-handle.ts#withWitnessedTransaction:endedIdentities
backend/native-transaction-handle.ts#withWitnessedTransaction:witnessedTransactions
backend/schema-clear-fence.ts#<module>:schemaClearFences
backend/session-savepoint.ts#<module>:driverSavepointScopes
backend/session-savepoint.ts#<module>:savepointGuards
backend/session-savepoint.ts#<module>:savepointlessSessions
backend/session-savepoint.ts#executeOwnedSavepointCleanup:savepointCleanup
backend/session-savepoint.ts#takeOwnedSavepointCleanup:savepointCleanup
store/evolution.ts#withAdoptedTransactionScope:activeAdoptions
store/native-transaction-state.ts#<module>:typeGraphTransactionBody
store/native-transaction-state.ts#holdReadOnlyTransaction:activeReadOnlyScopes
store/native-transaction-state.ts#holdReadOnlyTransaction:activeReadOnlyScopes
store/native-transaction-state.ts#nativeBackendReadOnlyGraph:activeReadOnlyScopes
store/native-transaction-state.ts#callerTransactionHandle:readOnlyEngineHandles
store/native-transaction-state.ts#recordReadOnlyEngineHandle:readOnlyEngineHandles
store/native-transaction-state.ts#stateKeyedBy:transactionStates
store/native-transaction-state.ts#stateKeyedBy:transactionStates
`
  .trim()
  .split("\n");

const EXPECTED_REGISTRY_WRITES = `
backend/bundled-member-trust.ts#createTransactionSurfaceView:transactionSurfaceViews.create
backend/bundled-member-trust.ts#markFastBundledCommandPort:fastBundledCommandPortBrand.new
backend/bundled-member-trust.ts#recordBundledMemberFunction:bundledMemberKeys.set
backend/bundled-member-trust.ts#recordBundledMemberFunction:bundledMemberKeys.set
backend/bundled-member-trust.ts#recordTrustedBundledCommandPort:bundledCommandPorts.add
backend/bundled-member-trust.ts#registerBundledFrozenStrategyObject:bundledFrozenStrategyObjects.add
backend/bundled-member-trust.ts#registerBundledSavepointControl:bundledSavepointControls.set
backend/bundled-member-trust.ts#registerBundledSurface:bundledSurfaceBrand.new
backend/bundled-member-trust.ts#registerCommandPortDelegate:commandPortDelegates.set
backend/capabilities/atomic-mutation-program.ts#markBundledRootAtomicMutationPrograms:atomicMutationProgramExecutors.set
backend/capabilities/atomic-mutation-program.ts#registerAtomicMutationPrograms:atomicMutationProgramExecutors.set
backend/capabilities/atomic-mutation-program.ts#registerBundledAtomicMutationPrograms:atomicMutationProgramExecutors.set
backend/capabilities/atomic-mutation-program.ts#registerDeferredGatedMutationPrograms:atomicMutationProgramExecutors.set
backend/capabilities/atomic-mutation-program.ts#replaceRegisteredAtomicMutationPrograms:atomicMutationProgramExecutors.set
backend/capabilities/atomic-sql-program.ts#registerAtomicSqlProgram:atomicSqlProgramExecutors.set
backend/capabilities/atomic-sql-program.ts#registerBundledAtomicSqlProgram:atomicSqlProgramExecutors.set
backend/capabilities/atomic-sql-program.ts#replaceRegisteredAtomicSqlProgram:atomicSqlProgramExecutors.set
backend/capabilities/autocommit-single-statement.ts#markBundledRootAutocommitEligible:bundledRootAutocommitBackends.add
backend/capabilities/recorded-write.ts#carryRecordedWrite:recordedWriteExecutors.set
backend/capabilities/recorded-write.ts#registerRecordedWrite:recordedWriteExecutors.set
backend/capabilities/schema-fenced-insert.ts#carrySchemaFencedInsertEligibility:eligibleSchemaFencedInsertBackends.add
backend/capabilities/schema-fenced-insert.ts#markSchemaFencedInsertEligible:eligibleSchemaFencedInsertBackends.add
backend/capabilities/write-fence.ts#carryFirstPartyFactoryMark:firstPartyFactoryBackends.add
backend/capabilities/write-fence.ts#markFirstPartyFactory:firstPartyFactoryBackends.add
backend/lazy-backend.ts#buildGroupMembers:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#captureExecuteStatementBeforeMutation:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#captureExecuteStatementBeforeMutation:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#defineProperty:lazyFrozenMutated.add
backend/lazy-backend.ts#deleteProperty:lazyFrozenMutated.add
backend/lazy-backend.ts#materializeAll:lazyFrozenBundled.add
backend/lazy-backend.ts#materializeAll:lazyFrozenMutated.add
backend/lazy-backend.ts#readLazyBundledExecuteStatement:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#readLazyBundledExecuteStatement:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#recordFactoryOwnedGroupMembers:lazyCapturedExecuteStatements.set
backend/lazy-backend.ts#set:lazyFrozenMutated.add
backend/lazy-backend.ts#tryAttachBundledLazyGate:lazyCapturedExecuteStatements.set
backend/native-transaction-handle.ts#identifyUnprovenConnectionHandle:intervalProbes.set
backend/native-transaction-handle.ts#identifyUnprovenConnectionHandle:observedConnectionIntervals.set
backend/native-transaction-handle.ts#markProvenZeroRowRejection:provenZeroRowRejections.add
backend/native-transaction-handle.ts#markSavepointRecoveredError:savepointRecoveredErrors.add
backend/native-transaction-handle.ts#registerBundledTransactionBackend:bundledTransactionBackends.add
backend/native-transaction-handle.ts#retireObservedInterval:observedConnectionIntervals.delete
backend/native-transaction-handle.ts#withWitnessedTransaction:witnessedTransactions.add
backend/schema-clear-fence.ts#registerSchemaClearFence:schemaClearFences.set
backend/session-savepoint.ts#executeOwnedSavepointCleanup:savepointCleanup.delete
backend/session-savepoint.ts#executeOwnedSavepointCleanup:savepointCleanup.set
backend/session-savepoint.ts#registerDriverSavepointScope:driverSavepointScopes.set
backend/session-savepoint.ts#registerSavepointGuard:savepointGuards.set
backend/session-savepoint.ts#registerSavepointlessSession:savepointlessSessions.add
backend/session-savepoint.ts#takeOwnedSavepointCleanup:savepointCleanup.delete
store/evolution.ts#withAdoptedTransactionScope:activeAdoptions.delete
store/evolution.ts#withAdoptedTransactionScope:activeAdoptions.set
`
  .trim()
  .split("\n");

const EXPECTED_STASH_REFERENCES = `
captureExecuteStatementBeforeMutation:state.eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:eagerRaw
collectEagerMembers:state.eagerRaw
collectEagerMembers:state.eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:eagerRaw
createDefinedMemberChecker:rawGroups
createDefinedMemberChecker:rawGroups
createDefinedMemberChecker:rawGroups
createDefinedMemberChecker:state.eagerRaw
createDefinedMemberChecker:state.eagerRaw
createDefinedMemberChecker:state.rawGroups
createDefinedMemberChecker:state.rawGroups
createLazyBackendFactory:state.rawGroups
createReadRawMember:eagerRaw
createReadRawMember:eagerRaw
createReadRawMember:eagerRaw
createReadRawMember:eagerRaw
createReadRawMember:rawGroups
createReadRawMember:rawGroups
createReadRawMember:rawGroups
createReadRawMember:rawGroups
createReadRawMember:rawGroups
createReadRawMember:rawGroups
createReadRawMember:state.eagerRaw
createReadRawMember:state.rawGroups
createReadRawMember:state.rawGroups
deleteProperty:eagerRaw
deleteProperty:eagerRaw
deleteProperty:eagerRaw
deleteProperty:eagerRaw
deleteProperty:state.eagerRaw
deleteProperty:state.rawGroups
get:eagerRaw
get:eagerRaw
get:eagerRaw
get:state.eagerRaw
get:state.rawGroups
hasPendingOrStashed:eagerRaw
hasPendingOrStashed:eagerRaw
hasPendingOrStashed:eagerRaw
hasPendingOrStashed:state.eagerRaw
hasPendingOrStashed:state.rawGroups
materialize:eagerRaw
materialize:eagerRaw
materialize:eagerRaw
materialize:eagerRaw
materialize:rawGroups
materialize:rawGroups
materialize:rawGroups
materialize:rawGroups
materialize:rawGroups
materialize:rawGroups
materialize:state.eagerRaw
materialize:state.rawGroups
materialize:state.rawGroups
materialize:state.rawGroups
priorGroupOf:eagerRaw
priorGroupOf:eagerRaw
priorGroupOf:eagerRaw
readMember:eagerRaw
readMember:eagerRaw
readMember:eagerRaw
readMember:state.eagerRaw
readMember:state.rawGroups
`
  .trim()
  .split("\n");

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
backend/drizzle/engine/root-call-admission.ts#holdBindingMember:recordBundledMemberFunction
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:registerBundledSavepointControl
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:registerBundledHeldBindingSource
backend/drizzle/engine/root-call-admission.ts#holdBindingMembers:recordBundledMemberFunction
backend/drizzle/postgres-fence-sql.ts#<module>:registerBundledFrozenStrategyObject
backend/drizzle/postgres.ts#createPostgresCatalogProbes:recordBundledMemberValue
backend/drizzle/postgres.ts#lateMembers:recordBundledMemberFunction
backend/drizzle/postgres.ts#lateMembers:registerOwnedSchemaWriteOpener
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
backend/schema-clear-fence.ts#registerOwnedSchemaWriteOpener:recordBundledMemberFunction
backend/transaction-gate.ts#createGatedCommandPort:recordBundledMemberFunction
backend/transaction-gate.ts#createGatedCommandPort:recordTrustedBundledCommandPort
backend/transaction-gate.ts#bindBundledRawMethod:recordBundledMemberFunction
backend/transaction-gate.ts#bindBundledMemberMethod:recordBundledMemberFunction
backend/transaction-gate.ts#resolveProperty:recordBundledMemberFunction
backend/transaction-gate.ts#resolveProperty:recordBundledMemberFunction
backend/transaction-gate.ts#wrapFunction:recordBundledMemberFunction
backend/transaction-gate.ts#ownedLazyMember:recordBundledMemberFunction
query/dialect/fulltext-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/fulltext-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/vector/doltlite-vec1-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/vector/libsql-strategy.ts#<module>:registerBundledFrozenStrategyObject
query/dialect/vector/pgvector-strategy.ts#createPgvectorStrategyWithPrefixes:registerBundledFrozenStrategyObject
query/dialect/vector/sqlite-vec-strategy.ts#<module>:registerBundledFrozenStrategyObject
store/recorded-capture/write-touch.ts#buildRecordedCommandsPort:markFastBundledCommandPort
store/recorded-capture/write-touch.ts#createRecordedCommandView:createTransactionSurfaceView
store/recorded-capture/write-touch.ts#resolveRecordedWriteSurface:registerBundledSurface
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

it("pins every registry access and store write", () => {
  const accesses: string[] = [];
  const writes: string[] = [];
  const invalidReferences: string[] = [];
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
        ts.isImportSpecifier(node) &&
        node.propertyName?.text === "nativeTransactionRegistry"
      ) {
        invalidReferences.push(`${relative}#<module>:${node.getText(source)}`);
      }
      if (
        ts.isIdentifier(node) &&
        node.text === "nativeTransactionRegistry" &&
        !ts.isImportSpecifier(node.parent) &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node
        )
      ) {
        invalidReferences.push(
          `${relative}#${enclosingMember(node, source)}:${node.parent.getText(source)}`,
        );
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "nativeTransactionRegistry"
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
      // Building a transaction surface view confers its brand, as
      // constructing the command-port brand does.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        aliases.get(node.expression.expression.text) ===
          "transactionSurfaceViews" &&
        node.expression.name.text === "create"
      )
        writes.push(
          `${relative}#${enclosingMember(node, source)}:transactionSurfaceViews.create`,
        );
      const brand =
        ts.isNewExpression(node) && ts.isIdentifier(node.expression) ?
          aliases.get(node.expression.text)
        : undefined;
      if (
        brand === "fastBundledCommandPortBrand" ||
        brand === "bundledSurfaceBrand"
      )
        writes.push(
          `${relative}#${enclosingMember(node, source)}:${brand}.new`,
        );
      ts.forEachChild(node, visitWrites);
    }
    visitWrites(source);
  }
  expect(invalidReferences).toEqual([]);
  expect(accesses.toSorted()).toEqual(EXPECTED_REGISTRY_ACCESSES.toSorted());
  expect(writes.toSorted()).toEqual(EXPECTED_REGISTRY_WRITES.toSorted());
}, 60_000);

it("pins every raw stash reference at its reviewed owner", () => {
  const file = path.join(SOURCE_ROOT, "backend/lazy-backend.ts");
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const references: string[] = [];
  function visit(node: ts.Node): void {
    if (
      ts.isIdentifier(node) &&
      (node.text === "eagerRaw" || node.text === "rawGroups")
    ) {
      if (
        ts.isPropertySignature(node.parent) ||
        (ts.isPropertyAssignment(node.parent) && node.parent.name === node)
      ) {
        // State shape declarations and fresh-object initializers are not accesses.
      } else if (
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.name === node
      ) {
        references.push(`${enclosingMember(node, source)}:state.${node.text}`);
      } else {
        references.push(`${enclosingMember(node, source)}:${node.text}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(references.toSorted()).toEqual(EXPECTED_STASH_REFERENCES.toSorted());
});
