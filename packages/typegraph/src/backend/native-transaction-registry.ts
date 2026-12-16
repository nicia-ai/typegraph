/**
 * Identity evidence and doom state for native transaction generations.
 * ESM and CJS need the same evidence at every step: a backend derives from a
 * registered binding, the binding identifies a live generation, and that
 * generation owns one doom record. Graph-specific state stays in its own
 * registry.
 */
import { ConfigurationError } from "../errors";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import type { BundledExecuteStatementFunction } from "./bundled-member-trust";
import type { RegisteredAtomicMutationPrograms } from "./capabilities/atomic-mutation-program";
import type { RegisteredAtomicSqlProgram } from "./capabilities/atomic-sql-program";
import type {
  ConnectionTransactionProbe,
  NativeHandle,
} from "./native-transaction-handle";
import type { SchemaClearFence } from "./schema-clear-fence";
import type { DriverSavepointScope, SavepointGuard } from "./session-savepoint";

const REGISTRY_KEY = typeGraphGlobalSymbol("native-transaction-registry");
// Bump when the shared record or any of its payloads changes incompatibly.
// That includes NativeTransactionState as later slices add or reinterpret
// fields, as well as the kind and meaning of the identity evidence in each map.
const REGISTRY_LAYOUT = 15;

type BundledMemberFunction = (...args: readonly unknown[]) => unknown;

type LazySavepointResolver = Readonly<{
  isBundledLazy: (candidate: object) => boolean;
  readExecuteStatement: (
    owner: object,
  ) => BundledExecuteStatementFunction | undefined;
}>;

type SavepointCleanupEvidence = Readonly<{
  binding: object;
  generation: object;
}>;

interface FastBundledCommandPortBrandConstructor {
  new (port: object): object;
  readonly has: (port: object) => boolean;
}

/**
 * What one bind records: the native transaction (or token) it runs on, and
 * the exact driver handle it was bound over, when the bind had one.
 */
type BoundNativeTransaction = Readonly<{
  nativeTransaction: object;
  handle: object | undefined;
}>;

interface ActiveAdoption {
  depth: number;
  exclusive: boolean;
}

// Deliberate same-process code can obtain the global symbol and forge registry
// evidence (or import internals). This registry protects against ordinary
// decoration and cross-format copies, not a hostile process peer.
type NativeTransactionRegistry = Readonly<{
  layout: typeof REGISTRY_LAYOUT;
  derivationSources: WeakMap<object, object>;
  boundTransactions: WeakMap<object, BoundNativeTransaction>;
  engineSavepoints: WeakMap<object, object>;
  witnessedTransactions: WeakSet<object>;
  savepointCleanup: WeakMap<object, SavepointCleanupEvidence>;
  tokenProbes: WeakMap<object, ConnectionTransactionProbe | undefined>;
  pinnedProbes: WeakMap<object, () => boolean>;
  /** Driver-client observation wrappers must preserve native identity. */
  observedClientTargets: WeakMap<object, object>;
  endedIdentities: WeakSet<object>;
  publishedTokens: WeakMap<object, object>;
  observedConnectionIntervals: WeakMap<object, object>;
  /** The Store owns the payload for its session and savepoint state. */
  transactionStates: WeakMap<object, object>;
  adoptionClassifiers: WeakMap<object, (handle: object) => NativeHandle>;
  activeAdoptions: WeakMap<object, ActiveAdoption>;
  readOnlyEngineHandles: WeakMap<object, NativeHandle>;
  activeReadOnlyScopes: { count: number };
  /**
   * The body of the transaction TypeGraph is opening in the current
   * synchronous turn (`openTypeGraphTransaction`): an opener that receives
   * exactly that body runs TypeGraph's code, any other body is the caller's.
   */
  typeGraphTransactionBody: { current: object | undefined };
  bundledMemberKeys: WeakMap<
    BundledMemberFunction,
    PropertyKey | Set<PropertyKey>
  >;
  bundledSavepointControls: WeakMap<
    object,
    () => BundledExecuteStatementFunction | undefined
  >;
  commandPortDelegates: WeakMap<object, () => object | undefined>;
  bundledFrozenStrategyObjects: WeakSet<object>;
  bundledCommandPorts: WeakSet<object>;
  fastBundledCommandPortBrand: FastBundledCommandPortBrandConstructor;
  lazySavepointResolvers: {
    current?: LazySavepointResolver;
    moduleToken?: object;
  };
  driverSavepointScopes: WeakMap<object, DriverSavepointScope>;
  savepointGuards: WeakMap<object, SavepointGuard>;
  savepointlessSessions: WeakSet<object>;
  bundledTransactionBackends: WeakSet<object>;
  provenZeroRowRejections: WeakSet<object>;
  savepointRecoveredErrors: WeakSet<object>;
  intervalProbes: WeakMap<object, () => boolean>;
  firstPartyFactoryBackends: WeakSet<object>;
  bundledRootAutocommitBackends: WeakSet<object>;
  eligibleSchemaFencedInsertBackends: WeakSet<object>;
  atomicSqlProgramExecutors: WeakMap<object, RegisteredAtomicSqlProgram>;
  atomicMutationProgramExecutors: WeakMap<
    object,
    RegisteredAtomicMutationPrograms
  >;
  schemaClearFences: WeakMap<object, SchemaClearFence>;
  lazyStateKey: symbol;
  /**
   * The brand of a transaction execution record and the key a materialized
   * lazy transaction backend keeps its execution under
   * (`drizzle/execution/transaction-execution.ts`).
   */
  transactionExecutionKey: symbol;
  lazyTargets: WeakMap<object, object>;
  lazyFrozenBundled: WeakSet<object>;
  lazyFrozenMutated: WeakSet<object>;
  lazyFrozenEagerKeys: WeakMap<object, object>;
  lazyCapturedExecuteStatements: WeakMap<
    object,
    BundledExecuteStatementFunction
  >;
}>;

function createNativeTransactionRegistry(): NativeTransactionRegistry {
  /**
   * Returns the object it is constructed over, so a subclass's private field
   * is installed on that object itself rather than on a fresh instance.
   */
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class -- a base whose constructor returns its argument is the only way to install a private field on an existing object.
  class BrandTarget {
    constructor(target: object) {
      return target;
    }
  }

  // Brands the fresh, TypeGraph-built port it is constructed over and freezes
  // it: the result is that same object, so it keeps its own members and
  // prototype without a copy or a prototype change on the per-write path.
  class FastBundledCommandPortBrand extends BrandTarget {
    readonly #brand = true;

    constructor(port: object) {
      super(port);
      Object.freeze(this);
    }

    static has(port: object): boolean {
      return #brand in port;
    }
  }

  const registry: NativeTransactionRegistry = {
    layout: REGISTRY_LAYOUT,
    derivationSources: new WeakMap<object, object>(),
    boundTransactions: new WeakMap<object, BoundNativeTransaction>(),
    engineSavepoints: new WeakMap<object, object>(),
    witnessedTransactions: new WeakSet<object>(),
    savepointCleanup: new WeakMap<object, SavepointCleanupEvidence>(),
    tokenProbes: new WeakMap<object, ConnectionTransactionProbe | undefined>(),
    pinnedProbes: new WeakMap<object, () => boolean>(),
    observedClientTargets: new WeakMap<object, object>(),
    endedIdentities: new WeakSet<object>(),
    publishedTokens: new WeakMap<object, object>(),
    observedConnectionIntervals: new WeakMap<object, object>(),
    transactionStates: new WeakMap<object, object>(),
    adoptionClassifiers: new WeakMap<
      object,
      (handle: object) => NativeHandle
    >(),
    activeAdoptions: new WeakMap<object, ActiveAdoption>(),
    readOnlyEngineHandles: new WeakMap<object, NativeHandle>(),
    activeReadOnlyScopes: { count: 0 },
    typeGraphTransactionBody: { current: undefined },
    bundledMemberKeys: new WeakMap<
      BundledMemberFunction,
      PropertyKey | Set<PropertyKey>
    >(),
    bundledSavepointControls: new WeakMap<
      object,
      () => BundledExecuteStatementFunction | undefined
    >(),
    commandPortDelegates: new WeakMap<object, () => object | undefined>(),
    bundledFrozenStrategyObjects: new WeakSet<object>(),
    bundledCommandPorts: new WeakSet<object>(),
    fastBundledCommandPortBrand: FastBundledCommandPortBrand,
    lazySavepointResolvers: {},
    driverSavepointScopes: new WeakMap<object, DriverSavepointScope>(),
    savepointGuards: new WeakMap<object, SavepointGuard>(),
    savepointlessSessions: new WeakSet<object>(),
    bundledTransactionBackends: new WeakSet<object>(),
    provenZeroRowRejections: new WeakSet<object>(),
    savepointRecoveredErrors: new WeakSet<object>(),
    intervalProbes: new WeakMap<object, () => boolean>(),
    firstPartyFactoryBackends: new WeakSet<object>(),
    bundledRootAutocommitBackends: new WeakSet<object>(),
    eligibleSchemaFencedInsertBackends: new WeakSet<object>(),
    atomicSqlProgramExecutors: new WeakMap<
      object,
      RegisteredAtomicSqlProgram
    >(),
    atomicMutationProgramExecutors: new WeakMap<
      object,
      RegisteredAtomicMutationPrograms
    >(),
    schemaClearFences: new WeakMap<object, SchemaClearFence>(),
    lazyStateKey: Symbol("lazyBackendState"),
    transactionExecutionKey: Symbol("transactionExecution"),
    lazyTargets: new WeakMap<object, object>(),
    lazyFrozenBundled: new WeakSet<object>(),
    lazyFrozenMutated: new WeakSet<object>(),
    lazyFrozenEagerKeys: new WeakMap<object, object>(),
    lazyCapturedExecuteStatements: new WeakMap<
      object,
      BundledExecuteStatementFunction
    >(),
  };
  // Hide granting stores from spreads and routine logging. Ordinary decoration
  // (copying, inheritance, Proxy, and deriveBackend) carries no private brand.
  for (const key of Reflect.ownKeys(registry)) {
    if (key === "layout") continue;
    Object.defineProperty(registry, key, { enumerable: false });
  }
  return Object.freeze(registry);
}

function isCompatibleRegistry(
  value: unknown,
): value is NativeTransactionRegistry {
  return (
    typeof value === "object" &&
    value !== null &&
    "layout" in value &&
    value.layout === REGISTRY_LAYOUT &&
    "readOnlyEngineHandles" in value &&
    value.readOnlyEngineHandles instanceof WeakMap &&
    "activeReadOnlyScopes" in value &&
    typeof value.activeReadOnlyScopes === "object" &&
    value.activeReadOnlyScopes !== null &&
    "count" in value.activeReadOnlyScopes &&
    typeof value.activeReadOnlyScopes.count === "number" &&
    "typeGraphTransactionBody" in value &&
    typeof value.typeGraphTransactionBody === "object" &&
    value.typeGraphTransactionBody !== null &&
    "derivationSources" in value &&
    value.derivationSources instanceof WeakMap &&
    "boundTransactions" in value &&
    value.boundTransactions instanceof WeakMap &&
    "witnessedTransactions" in value &&
    value.witnessedTransactions instanceof WeakSet &&
    "engineSavepoints" in value &&
    value.engineSavepoints instanceof WeakMap &&
    "savepointCleanup" in value &&
    value.savepointCleanup instanceof WeakMap &&
    "tokenProbes" in value &&
    value.tokenProbes instanceof WeakMap &&
    "pinnedProbes" in value &&
    value.pinnedProbes instanceof WeakMap &&
    "observedClientTargets" in value &&
    value.observedClientTargets instanceof WeakMap &&
    "endedIdentities" in value &&
    value.endedIdentities instanceof WeakSet &&
    "publishedTokens" in value &&
    value.publishedTokens instanceof WeakMap &&
    "observedConnectionIntervals" in value &&
    value.observedConnectionIntervals instanceof WeakMap &&
    "transactionStates" in value &&
    value.transactionStates instanceof WeakMap &&
    "adoptionClassifiers" in value &&
    value.adoptionClassifiers instanceof WeakMap &&
    "activeAdoptions" in value &&
    value.activeAdoptions instanceof WeakMap &&
    "bundledMemberKeys" in value &&
    value.bundledMemberKeys instanceof WeakMap &&
    "bundledSavepointControls" in value &&
    value.bundledSavepointControls instanceof WeakMap &&
    "commandPortDelegates" in value &&
    value.commandPortDelegates instanceof WeakMap &&
    "bundledFrozenStrategyObjects" in value &&
    value.bundledFrozenStrategyObjects instanceof WeakSet &&
    "bundledCommandPorts" in value &&
    value.bundledCommandPorts instanceof WeakSet &&
    "fastBundledCommandPortBrand" in value &&
    typeof value.fastBundledCommandPortBrand === "function" &&
    "has" in value.fastBundledCommandPortBrand &&
    typeof value.fastBundledCommandPortBrand.has === "function" &&
    "lazySavepointResolvers" in value &&
    typeof value.lazySavepointResolvers === "object" &&
    value.lazySavepointResolvers !== null &&
    "driverSavepointScopes" in value &&
    value.driverSavepointScopes instanceof WeakMap &&
    "savepointGuards" in value &&
    value.savepointGuards instanceof WeakMap &&
    "savepointlessSessions" in value &&
    value.savepointlessSessions instanceof WeakSet &&
    "bundledTransactionBackends" in value &&
    value.bundledTransactionBackends instanceof WeakSet &&
    "provenZeroRowRejections" in value &&
    value.provenZeroRowRejections instanceof WeakSet &&
    "savepointRecoveredErrors" in value &&
    value.savepointRecoveredErrors instanceof WeakSet &&
    "intervalProbes" in value &&
    value.intervalProbes instanceof WeakMap &&
    "firstPartyFactoryBackends" in value &&
    value.firstPartyFactoryBackends instanceof WeakSet &&
    "bundledRootAutocommitBackends" in value &&
    value.bundledRootAutocommitBackends instanceof WeakSet &&
    "eligibleSchemaFencedInsertBackends" in value &&
    value.eligibleSchemaFencedInsertBackends instanceof WeakSet &&
    "atomicSqlProgramExecutors" in value &&
    value.atomicSqlProgramExecutors instanceof WeakMap &&
    "atomicMutationProgramExecutors" in value &&
    value.atomicMutationProgramExecutors instanceof WeakMap &&
    "schemaClearFences" in value &&
    value.schemaClearFences instanceof WeakMap &&
    "lazyStateKey" in value &&
    typeof value.lazyStateKey === "symbol" &&
    "transactionExecutionKey" in value &&
    typeof value.transactionExecutionKey === "symbol" &&
    "lazyTargets" in value &&
    value.lazyTargets instanceof WeakMap &&
    "lazyFrozenBundled" in value &&
    value.lazyFrozenBundled instanceof WeakSet &&
    "lazyFrozenMutated" in value &&
    value.lazyFrozenMutated instanceof WeakSet &&
    "lazyFrozenEagerKeys" in value &&
    value.lazyFrozenEagerKeys instanceof WeakMap &&
    "lazyCapturedExecuteStatements" in value &&
    value.lazyCapturedExecuteStatements instanceof WeakMap
  );
}

function resolveNativeTransactionRegistry(): NativeTransactionRegistry {
  // This key is stable across layouts so incompatible versions cannot each
  // establish separate records for the same native transaction.
  const installed = Object.getOwnPropertyDescriptor(globalThis, REGISTRY_KEY);
  if (installed !== undefined) {
    const existing: unknown = installed.value;
    if (isCompatibleRegistry(existing)) return existing;
    throw new ConfigurationError(
      "TypeGraph copies have incompatible native transaction registries.",
      { expectedLayout: REGISTRY_LAYOUT },
      { suggestion: "Load one version of TypeGraph in this process." },
    );
  }
  const registry = createNativeTransactionRegistry();
  Object.defineProperty(globalThis, REGISTRY_KEY, {
    configurable: false,
    enumerable: false,
    value: registry,
    writable: false,
  });
  return registry;
}

export const nativeTransactionRegistry: NativeTransactionRegistry =
  resolveNativeTransactionRegistry();
