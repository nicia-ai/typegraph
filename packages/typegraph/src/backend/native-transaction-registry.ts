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
import type {
  ConnectionTransactionProbe,
  NativeHandle,
} from "./native-transaction-handle";
import type { DriverSavepointScope, SavepointGuard } from "./session-savepoint";

const REGISTRY_KEY = typeGraphGlobalSymbol("native-transaction-registry");
// Bump when the shared record or any of its payloads changes incompatibly.
// That includes NativeTransactionState as later slices add or reinterpret
// fields, as well as the kind and meaning of the identity evidence in each map.
const REGISTRY_LAYOUT = 10;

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
  lazySavepointResolvers: Set<LazySavepointResolver>;
  driverSavepointScopes: WeakMap<object, DriverSavepointScope>;
  savepointGuards: WeakMap<object, SavepointGuard>;
  savepointlessSessions: WeakSet<object>;
}>;

function createNativeTransactionRegistry(): NativeTransactionRegistry {
  class FastBundledCommandPortBrand {
    readonly #brand = true;

    constructor(port: object) {
      Object.setPrototypeOf(this, Reflect.getPrototypeOf(port));
      Object.defineProperties(this, Object.getOwnPropertyDescriptors(port));
      Object.freeze(this);
    }

    static has(port: object): boolean {
      return #brand in port;
    }
  }

  return Object.freeze({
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
    lazySavepointResolvers: new Set<LazySavepointResolver>(),
    driverSavepointScopes: new WeakMap<object, DriverSavepointScope>(),
    savepointGuards: new WeakMap<object, SavepointGuard>(),
    savepointlessSessions: new WeakSet<object>(),
  });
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
    value.lazySavepointResolvers instanceof Set &&
    "driverSavepointScopes" in value &&
    value.driverSavepointScopes instanceof WeakMap &&
    "savepointGuards" in value &&
    value.savepointGuards instanceof WeakMap &&
    "savepointlessSessions" in value &&
    value.savepointlessSessions instanceof WeakSet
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
