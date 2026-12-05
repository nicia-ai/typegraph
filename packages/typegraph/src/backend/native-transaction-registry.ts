/**
 * Identity evidence and doom state for native transaction generations.
 * ESM and CJS need the same evidence at every step: a backend derives from a
 * registered binding, the binding identifies a live generation, and that
 * generation owns one doom record. Graph-specific state stays in its own
 * registry.
 */
import { ConfigurationError } from "../errors";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import type {
  ConnectionTransactionProbe,
  NativeHandle,
} from "./native-transaction-handle";
import type { SavepointCleanup } from "./session-savepoint";

const REGISTRY_KEY = typeGraphGlobalSymbol("native-transaction-registry");
// Bump when the shared record or any of its payloads changes incompatibly.
// That includes NativeTransactionState as later slices add or reinterpret
// fields, as well as the kind and meaning of the identity evidence in each map.
const REGISTRY_LAYOUT = 10;

type SavepointCleanupEvidence = Readonly<{
  binding: object;
  generation: object;
  /** Which cleanup statement the grant is for (`session-savepoint.ts`). */
  cleanup: SavepointCleanup;
}>;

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
}>;

function createNativeTransactionRegistry(): NativeTransactionRegistry {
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
    value.activeAdoptions instanceof WeakMap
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
