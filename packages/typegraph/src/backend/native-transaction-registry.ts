/**
 * Identity evidence and doom state for native transaction generations.
 * ESM and CJS need the same evidence at every step: a backend derives from a
 * registered binding, the binding identifies a live generation, and that
 * generation owns one doom record. Graph-specific state stays in its own
 * registry.
 */
import { ConfigurationError } from "../errors";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { BrandTarget, createIdentitySlot } from "../utils/identity-slot";
import type { BundledExecuteStatementFunction } from "./bundled-member-trust";
import type { RegisteredAtomicMutationPrograms } from "./capabilities/atomic-mutation-program";
import type { RegisteredAtomicSqlProgram } from "./capabilities/atomic-sql-program";
import type { RecordedNodeCreateExecutor } from "./capabilities/recorded-node-create";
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
const REGISTRY_LAYOUT = 20;

type BundledMemberFunction = (...args: readonly unknown[]) => unknown;

type MemberKeys = PropertyKey | Set<PropertyKey>;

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
 * The functions of a long-lived transaction surface: built once per Store and
 * unmutated bundled base, holding no transaction. Each takes the state of the
 * transaction it acts for as its first argument; only a view supplies it.
 */
export type TransactionSurfaceFunctions = Readonly<{
  session: (state: never) => string;
  execute: (state: never, command: never, context: never) => Promise<unknown>;
  members: Readonly<
    Record<
      string,
      (state: never, first: never, second: never) => Promise<unknown>
    >
  >;
}>;

/**
 * A surface's functions take the surface's own state type. A view passes back
 * exactly the state it was built with, so the call is typed once, here.
 */
type SurfaceStateCall<Arguments extends readonly unknown[]> = (
  state: object,
  ...args: Arguments
) => Promise<unknown>;

interface BundledSurfaceBrandConstructor {
  new (surface: object): object;
  readonly has: (surface: object) => boolean;
}

/**
 * Builds and recognizes transaction surface views. A view is the only object
 * that pairs a surface with a transaction's state; nothing else can.
 */
type TransactionSurfaceViews = Readonly<{
  /** One frozen view of `surface` for one transaction's `state`. */
  create: (surface: TransactionSurfaceFunctions, state: object) => object;
  /** Whether `value` is a view: its private brand, read without a weak lookup. */
  has: (value: object) => boolean;
  /**
   * Bind receiver-free functions to this view. Lazy overlays reserve the
   * exact keys and request each binding on its first observation.
   */
  bindMembers: (
    view: object,
    into: Record<string, unknown>,
    lazy?: boolean,
  ) => ((key: string) => void) | undefined;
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

// A fresh view of an immutable, gated session has that session's factory
// evidence. Its executable registrations are bound to this one call, so
// they live on the view itself. Ordinary derivations never inherit them.
interface GateView {
  readonly source: object;
  sql?: RegisteredAtomicSqlProgram;
  mutations?: RegisteredAtomicMutationPrograms;
}

type ProgramRegistry<Value> = Readonly<{
  get: (target: object) => Value | undefined;
  has: (target: object) => boolean;
  set: (target: object, value: Value) => void;
}>;

function createProgramRegistry<Key extends "sql" | "mutations">(
  views: ReturnType<typeof createIdentitySlot<GateView>>,
  key: Key,
): ProgramRegistry<NonNullable<GateView[Key]>> {
  type Registration = NonNullable<GateView[Key]>;
  const bindings = new WeakMap<object, Registration>();
  return {
    get(target) {
      const view = views.get(target);
      return view === undefined ?
          bindings.get(target)
        : (view[key] as Registration | undefined);
    },
    has(target) {
      const view = views.get(target);
      return view === undefined ?
          bindings.has(target)
        : view[key] !== undefined;
    },
    set(target, value) {
      const view = views.get(target);
      if (view === undefined) bindings.set(target, value);
      else view[key] = value;
    },
  };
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
  bundledMemberKeys: Readonly<{
    get: (fn: BundledMemberFunction) => MemberKeys | undefined;
    set: (fn: BundledMemberFunction, keys: MemberKeys) => void;
  }>;
  bundledSavepointControls: WeakMap<
    object,
    () => BundledExecuteStatementFunction | undefined
  >;
  commandPortDelegates: WeakMap<object, () => object | undefined>;
  bundledFrozenStrategyObjects: WeakSet<object>;
  bundledCommandPorts: WeakSet<object>;
  fastBundledCommandPortBrand: FastBundledCommandPortBrandConstructor;
  /**
   * Mints a surface built over an unmutated bundled base, once, at its
   * construction: stamps a private brand on it and freezes it. Only a minted
   * surface gets a view.
   */
  bundledSurfaceBrand: BundledSurfaceBrandConstructor;
  transactionSurfaceViews: TransactionSurfaceViews;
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
  recordedNodeCreateExecutors: WeakMap<object, RecordedNodeCreateExecutor>;
  eligibleSchemaFencedInsertBackends: WeakSet<object>;
  gateViews: ReturnType<typeof createIdentitySlot<GateView>>;
  atomicSqlProgramExecutors: ProgramRegistry<RegisteredAtomicSqlProgram>;
  atomicMutationProgramExecutors: ProgramRegistry<RegisteredAtomicMutationPrograms>;
  schemaClearFences: WeakMap<object, SchemaClearFence>;
  gateOwnerKey: symbol;
  lazyStateKey: symbol;
  /**
   * The brand of a transaction execution record and the key a materialized
   * lazy transaction backend keeps its execution under
   * (`drizzle/execution/transaction-execution.ts`).
   */
  transactionExecutionKey: symbol;
  lazyTargets: ReturnType<typeof createIdentitySlot<object>>;
  lazyFrozenBundled: WeakSet<object>;
  lazyFrozenMutated: WeakSet<object>;
  lazyFrozenEagerKeys: WeakMap<object, object>;
  lazyCapturedExecuteStatements: WeakMap<
    object,
    BundledExecuteStatementFunction
  >;
}>;

function createNativeTransactionRegistry(): NativeTransactionRegistry {
  // Both module formats use this same private field. Each short-lived
  // function carries only the names it implements. Its callers still have
  // to earn admission on the transaction that owns the call.
  class BundledMemberKeys extends BrandTarget {
    #keys: MemberKeys;

    private constructor(fn: BundledMemberFunction, keys: MemberKeys) {
      super(fn);
      this.#keys = keys;
    }

    static get(fn: BundledMemberFunction): MemberKeys | undefined {
      return #keys in fn ? fn.#keys : undefined;
    }

    static set(fn: BundledMemberFunction, keys: MemberKeys): void {
      if (#keys in fn) fn.#keys = keys;
      else new BundledMemberKeys(fn, keys);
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

  // Brands the fresh surface it is constructed over and freezes it, as the
  // command-port brand does: read back without a weak lookup.
  class BundledSurfaceBrand extends BrandTarget {
    readonly #minted = true;

    constructor(surface: object) {
      super(surface);
      Object.freeze(this);
    }

    static has(surface: object): boolean {
      return #minted in surface;
    }
  }

  // One view per surface and transaction. Its two private fields are written
  // once, here, and the view is frozen: it never rebinds to another state,
  // and no property of it, its prototype or its members leads to the surface.
  // Spread, Object.assign, Object.create and Proxy carry neither field, so a
  // copy is not a view.
  class TransactionSurfaceView {
    readonly #surface: TransactionSurfaceFunctions;
    readonly #state: object;
    /** Receiver-free, as `GraphCommandPort.execute` is declared. */
    readonly execute: (command: never, context: never) => Promise<unknown>;

    constructor(surface: TransactionSurfaceFunctions, state: object) {
      this.#surface = surface;
      this.#state = state;
      const execute = surface.execute as SurfaceStateCall<[never, never]>;
      this.execute = (command, context) => execute(state, command, context);
      Object.freeze(this);
    }

    get session(): string {
      return (this.#surface.session as (state: object) => string)(this.#state);
    }

    static has(value: object): boolean {
      return #surface in value;
    }

    static bindMembers(
      view: TransactionSurfaceView,
      into: Record<string, unknown>,
      lazy?: boolean,
    ): ((key: string) => void) | undefined {
      const state = view.#state;
      const members = view.#surface.members;
      function bind(key: string): void {
        const call = members[key] as SurfaceStateCall<[never, never]>;
        into[key] = (first: never, second: never) => call(state, first, second);
      }

      // A caller sharing layout 20 may still request an eager fill.
      if (lazy === true) return bind;
      for (const key of Object.keys(members)) bind(key);
      return undefined;
    }
  }
  // An instance must not hand out its constructor: a view is built only
  // through `transactionSurfaceViews.create`, which refuses an unregistered
  // surface.
  Reflect.deleteProperty(TransactionSurfaceView.prototype, "constructor");
  Object.freeze(TransactionSurfaceView.prototype);

  const transactionSurfaceViews: TransactionSurfaceViews = Object.freeze({
    create(surface: TransactionSurfaceFunctions, state: object): object {
      if (!BundledSurfaceBrand.has(surface)) {
        throw new ConfigurationError(
          "A transaction surface view needs a surface minted over a bundled base.",
        );
      }
      return new TransactionSurfaceView(surface, state);
    },
    has(value: object): boolean {
      return TransactionSurfaceView.has(value);
    },
    bindMembers(view: object, into: Record<string, unknown>, lazy?: boolean) {
      if (!TransactionSurfaceView.has(view)) {
        throw new ConfigurationError("Not a transaction surface view.");
      }
      return TransactionSurfaceView.bindMembers(
        view as TransactionSurfaceView,
        into,
        lazy,
      );
    },
  });

  const gateViews = createIdentitySlot<GateView>();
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
    bundledMemberKeys: BundledMemberKeys,
    bundledSavepointControls: new WeakMap<
      object,
      () => BundledExecuteStatementFunction | undefined
    >(),
    commandPortDelegates: new WeakMap<object, () => object | undefined>(),
    bundledFrozenStrategyObjects: new WeakSet<object>(),
    bundledCommandPorts: new WeakSet<object>(),
    fastBundledCommandPortBrand: FastBundledCommandPortBrand,
    bundledSurfaceBrand: BundledSurfaceBrand,
    transactionSurfaceViews,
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
    recordedNodeCreateExecutors: new WeakMap<
      object,
      RecordedNodeCreateExecutor
    >(),
    eligibleSchemaFencedInsertBackends: new WeakSet<object>(),
    gateViews,
    atomicSqlProgramExecutors: createProgramRegistry(gateViews, "sql"),
    atomicMutationProgramExecutors: createProgramRegistry(
      gateViews,
      "mutations",
    ),
    schemaClearFences: new WeakMap<object, SchemaClearFence>(),
    gateOwnerKey: Symbol("typegraph.gateOwnerOp"),
    lazyStateKey: Symbol("lazyBackendState"),
    transactionExecutionKey: Symbol("transactionExecution"),
    lazyTargets: createIdentitySlot<object>(),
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

function isIdentitySlot(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "get" in value &&
    typeof value.get === "function" &&
    "set" in value &&
    typeof value.set === "function"
  );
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
    typeof value.bundledMemberKeys === "function" &&
    "get" in value.bundledMemberKeys &&
    typeof value.bundledMemberKeys.get === "function" &&
    "set" in value.bundledMemberKeys &&
    typeof value.bundledMemberKeys.set === "function" &&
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
    "bundledSurfaceBrand" in value &&
    typeof value.bundledSurfaceBrand === "function" &&
    "transactionSurfaceViews" in value &&
    typeof value.transactionSurfaceViews === "object" &&
    value.transactionSurfaceViews !== null &&
    "create" in value.transactionSurfaceViews &&
    typeof value.transactionSurfaceViews.create === "function" &&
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
    "recordedNodeCreateExecutors" in value &&
    value.recordedNodeCreateExecutors instanceof WeakMap &&
    "eligibleSchemaFencedInsertBackends" in value &&
    value.eligibleSchemaFencedInsertBackends instanceof WeakSet &&
    "gateViews" in value &&
    isIdentitySlot(value.gateViews) &&
    "atomicSqlProgramExecutors" in value &&
    typeof value.atomicSqlProgramExecutors === "object" &&
    value.atomicSqlProgramExecutors !== null &&
    "get" in value.atomicSqlProgramExecutors &&
    typeof value.atomicSqlProgramExecutors.get === "function" &&
    "set" in value.atomicSqlProgramExecutors &&
    typeof value.atomicSqlProgramExecutors.set === "function" &&
    "has" in value.atomicSqlProgramExecutors &&
    typeof value.atomicSqlProgramExecutors.has === "function" &&
    "atomicMutationProgramExecutors" in value &&
    typeof value.atomicMutationProgramExecutors === "object" &&
    value.atomicMutationProgramExecutors !== null &&
    "get" in value.atomicMutationProgramExecutors &&
    typeof value.atomicMutationProgramExecutors.get === "function" &&
    "set" in value.atomicMutationProgramExecutors &&
    typeof value.atomicMutationProgramExecutors.set === "function" &&
    "has" in value.atomicMutationProgramExecutors &&
    typeof value.atomicMutationProgramExecutors.has === "function" &&
    "schemaClearFences" in value &&
    value.schemaClearFences instanceof WeakMap &&
    "gateOwnerKey" in value &&
    typeof value.gateOwnerKey === "symbol" &&
    "lazyStateKey" in value &&
    typeof value.lazyStateKey === "symbol" &&
    "transactionExecutionKey" in value &&
    typeof value.transactionExecutionKey === "symbol" &&
    "lazyTargets" in value &&
    isIdentitySlot(value.lazyTargets) &&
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

/** Authority inherited only by the exact call view minted over a bundled gate. */
export function gateEvidenceSource(target: object): object {
  return nativeTransactionRegistry.gateViews.get(target)?.source ?? target;
}
