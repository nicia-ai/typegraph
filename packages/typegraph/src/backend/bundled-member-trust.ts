/**
 * Single owner of bundled-member trust for TypeGraph's transaction gate and
 * write-path fast paths.
 *
 * THE RULE: a member call counts as trusted-bundled ONLY if the exact function
 * object being invoked is a function created by TypeGraph's bundled backend
 * factory for that member key (or an internal TypeGraph admission/gate wrapper
 * over one). Trust is recorded only at construction by the factory that created
 * the function — never inferred from a `get` trap, never granted to
 * profile/user-supplied provisioning bags (`lineage`, `recordedTime`, custom
 * `catalog`, custom strategies), and never resolved by probing members through
 * a user Proxy.
 */
import type { CompiledStatementSql } from "../query/sql-intent";
import { backendDerivationChain } from "./derive-backend";
import {
  nativeTransactionRegistry,
  type TransactionSurfaceFunctions,
} from "./native-transaction-registry";
import type {
  AdapterBackend,
  GraphCommandPort,
  TransactionBackend,
} from "./types";

type AnyFunction = (...args: readonly unknown[]) => unknown;
export type BundledExecuteStatementFunction = (
  query: CompiledStatementSql,
) => Promise<void>;

const BUNDLED_SUB_OBJECT_KEYS: ReadonlySet<PropertyKey> = new Set([
  "commands",
  "catalog",
  "lineage",
  "recordedTime",
  "fulltextStrategy",
  "vectorStrategy",
  "fenceSql",
]);

/**
 * Private registry mapping each bundled factory member function to the member
 * key (or keys, if a factory shares one function across two keys) it was
 * created for. Weakly held so transactions are freely garbage-collected.
 */
const BUNDLED_MEMBER_KEYS = nativeTransactionRegistry.bundledMemberKeys;

// Only the original constructor in this copy can opt in. Store callers can
// attach a gate before the binding escapes. Direct adapter callers retain
// the independently usable held binding.
type Adopter = AdapterBackend<never>["adoptTransaction"];
const STORE_ADOPTERS = new WeakMap<Adopter, Adopter>();
export function registerStoreAdopter<T extends Adopter>(
  adopt: T,
  internal: NoInfer<T>,
): T {
  STORE_ADOPTERS.set(adopt, internal);
  return adopt;
}

/** Only exact function identity selects an alternative. A decorator must run. */
export function resolveStoreAdopter<T extends Adopter>(adopt: T): T {
  // Registration pairs the two functions with the same native handle type.
  return (STORE_ADOPTERS.get(adopt) as T | undefined) ?? adopt;
}

/** Whole-call admission for an exact, freshly constructed Store binding. */
export type AdoptionHolds = Readonly<{
  commands: GraphCommandPort;
  member: (key: string, value: unknown) => unknown;
}>;
const STORE_ADOPTION_HOLDS = new WeakMap<object, AdoptionHolds>();

export function registerStoreAdoptionHolds(
  target: TransactionBackend,
  holds: AdoptionHolds,
): void {
  STORE_ADOPTION_HOLDS.set(target, holds);
}

export function storeAdoptionHolds(target: object): AdoptionHolds | undefined {
  return STORE_ADOPTION_HOLDS.get(target);
}

/**
 * The exact immutable admission wrapper retains the member shape of its
 * bundled source. Copies and caller-derived wrappers have no entry.
 */
const BUNDLED_HELD_SOURCES = new WeakMap<object, TransactionBackend>();

/** Records the adapter's freshly built immutable admission wrapper. */
export function registerBundledHeldBindingSource(
  binding: object,
  source: TransactionBackend,
): void {
  BUNDLED_HELD_SOURCES.set(binding, source);
}

/**
 * Returns the shape source of an exact held binding. When a caller has
 * unwrapped an engine gate, require that exact gate to derive directly from
 * the binding before allowing its shape through.
 */
export function bundledHeldBindingSource(
  binding: object,
  gate?: object,
): TransactionBackend | undefined {
  if (
    gate !== undefined &&
    nativeTransactionRegistry.derivationSources.get(gate) !== binding
  ) {
    return;
  }
  return BUNDLED_HELD_SOURCES.get(binding);
}

/** Only the derived binding needs a separate shape source for recorded writes. */
export function bundledAdoptionKind(
  binding: object,
): "derived" | "in-place" | undefined {
  if (BUNDLED_HELD_SOURCES.has(binding)) return "derived";
  if (STORE_ADOPTION_HOLDS.has(binding)) return "in-place";
  return undefined;
}

/**
 * Private savepoint control providers captured at bundled backend construction,
 * used strictly to route engine-owned SAVEPOINT / ROLLBACK TO / RELEASE
 * statements through the bundled engine's own `executeStatement` (never used
 * to decide member trust).
 */
const BUNDLED_SAVEPOINT_CONTROLS =
  nativeTransactionRegistry.bundledSavepointControls;

/**
 * Resolves a Store-internal command-port wrapper (such as
 * `buildRecordedCommandsPort`) one hop toward the underlying port so callers
 * can inspect `execute` through the single trust predicate.
 */
const COMMAND_PORT_DELEGATES = nativeTransactionRegistry.commandPortDelegates;

/**
 * Shared identity set of TypeGraph's own `Object.freeze`'d dialect strategy
 * singletons (`fts5Strategy`, `tsvectorStrategy`, `sqliteVecStrategy`,
 * `libsqlVectorStrategy`, `pgvectorStrategy`, `postgresFenceSql`). Every own
 * function on these frozen singletons is registered in `BUNDLED_MEMBER_KEYS` at
 * construction and cannot be mutated or replaced; any user-supplied strategy or
 * `{ ...bundledStrategy, ... }` spread is a distinct object and is NOT in this
 * set, so it always goes through `createGatedSubObject` ->
 * `isTrustedBundledMember`. Therefore checking this set for a sync strategy
 * sub-object is strictly equivalent to checking `isTrustedBundledMember` on
 * every method call, with zero per-write registry lookups on PG/PGlite.
 */
const BUNDLED_FROZEN_STRATEGY_OBJECTS =
  nativeTransactionRegistry.bundledFrozenStrategyObjects;

/**
 * Registers a frozen TypeGraph-owned strategy singleton and records all of its
 * own functions under `${memberKey}.${subKey}` at construction.
 */
export function registerBundledFrozenStrategyObject<T extends object>(
  memberKey: "fulltextStrategy" | "vectorStrategy" | "fenceSql",
  strategy: T,
): T {
  const frozen = Object.freeze(strategy);
  recordBundledMemberValue(memberKey, frozen);
  BUNDLED_FROZEN_STRATEGY_OBJECTS.add(frozen);
  return frozen;
}

/** Whether `value` is an exact TypeGraph-owned frozen strategy singleton. */
export function isBundledFrozenStrategyObject(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    BUNDLED_FROZEN_STRATEGY_OBJECTS.has(value)
  );
}

/**
 * Shared identity marks for TypeGraph-owned frozen command ports
 * constructed directly from an unmutated, immutable bundled lazy backend's
 * factory-built `commands` group (and recorded-capture wrappers built directly
 * over one). The exact port identity is required because a copy can carry
 * the same trusted execute function. Recorded data ports are frozen before
 * admission; gated Proxies reject mutation through their traps.
 */
const BUNDLED_COMMAND_PORTS = nativeTransactionRegistry.bundledCommandPorts;
// The shared private-field class rejects ordinary decoration: spread,
// Object.assign, Object.create, Proxy, and decorateBackend cannot carry its
// brand. A deliberate same-process caller can reach the global registry symbol
// and forge a mark, just as it can by importing internal modules. That is
// outside the trust boundary for ordinary user-created backend wrappers.
const FastBundledCommandPortBrand =
  nativeTransactionRegistry.fastBundledCommandPortBrand;

/**
 * Long-lived transaction surfaces and their per-transaction views. A surface
 * is minted once, by {@link registerBundledSurface}, when it is built over an
 * unmutated bundled base; a view pairs it with one transaction's state.
 */
const BundledSurfaceBrand = nativeTransactionRegistry.bundledSurfaceBrand;
const TRANSACTION_SURFACE_VIEWS =
  nativeTransactionRegistry.transactionSurfaceViews;

/**
 * Mints a transaction surface's evidence, once, at its construction: the
 * caller has just built `surface`, a fresh object it has not shared, over an
 * unmutated bundled base and holds it for that base's lifetime. The brand is
 * stamped onto it and it is frozen; it holds no transaction, and only a
 * minted surface gets views.
 */
export function registerBundledSurface<T extends TransactionSurfaceFunctions>(
  surface: T,
): T {
  return new BundledSurfaceBrand(surface) as T;
}

/** Whether `value` is a surface {@link registerBundledSurface} minted. */
export function isBundledSurface(value: object): boolean {
  return BundledSurfaceBrand.has(value);
}

/**
 * A surface whose functions all take one transaction state type. The view
 * factory is typed by it so a surface's functions keep demanding exactly the
 * state they were written for: a state that carries a brand (an operation
 * target) cannot be satisfied by an unbranded one through the view.
 */
export type TransactionSurfaceFor<State extends object> = Readonly<{
  session: (state: State) => string;
  execute: (state: State, command: never, context: never) => Promise<unknown>;
  members: Readonly<
    Record<
      string,
      (state: State, first: never, second: never) => Promise<unknown>
    >
  >;
}>;

/** One frozen view of a registered surface for one transaction's `state`. */
export function createTransactionSurfaceView<State extends object>(
  surface: TransactionSurfaceFor<State>,
  state: State,
): object {
  return TRANSACTION_SURFACE_VIEWS.create(surface, state);
}

/**
 * Returns a binder for reserved data slots on this view's private overlay.
 * Each detached member keeps the state of the view that issued it.
 */
export function bindTransactionSurfaceViewMembers(
  view: object,
  into: Record<string, unknown>,
): ((key: string) => void) | undefined {
  // Older copies with the same registry layout fill every slot eagerly.
  return TRANSACTION_SURFACE_VIEWS.bindMembers(view, into, true);
}

/** Records an exact TypeGraph-owned port whose captured execute is bundled. */
export function recordTrustedBundledCommandPort(port: object): void {
  BUNDLED_COMMAND_PORTS.add(port);
}

/**
 * Marks a TypeGraph-owned bundled command port wrapper for O(1) lookup and
 * freezes it. `port` must be a fresh object this module's caller just built
 * and has not shared: the brand is stamped onto it, and the returned port is
 * that same, now frozen, object.
 */
export function markFastBundledCommandPort<T extends object>(port: T): T {
  return new FastBundledCommandPortBrand(port) as T;
}

/** Whether `port` is an exact TypeGraph-owned fast bundled command port. */
export function isFastBundledCommandPort(port: unknown): boolean {
  return (
    typeof port === "object" &&
    port !== null &&
    FastBundledCommandPortBrand.has(port) &&
    Object.isFrozen(port)
  );
}

/**
 * The single trust predicate: returns `true` if and only if `fn` is the exact
 * function created by TypeGraph's bundled backend factory (or a TypeGraph
 * internal wrapper over one) for `memberKey`.
 */
export function isTrustedBundledMember(
  memberKey: PropertyKey,
  fn: unknown,
): boolean {
  if (typeof fn !== "function") return false;
  const recorded = BUNDLED_MEMBER_KEYS.get(fn as AnyFunction);
  if (recorded === undefined) return false;
  return typeof recorded === "object" ?
      recorded.has(memberKey)
    : recorded === memberKey;
}

/** Records a bundled factory function (or internal wrapper over one) for `memberKey`. */
export function recordBundledMemberFunction(
  memberKey: PropertyKey,
  fn: unknown,
): void {
  if (typeof fn !== "function") return;
  const typed = fn as AnyFunction;
  const existing = BUNDLED_MEMBER_KEYS.get(typed);
  if (existing === undefined) {
    BUNDLED_MEMBER_KEYS.set(typed, memberKey);
    return;
  }
  if (typeof existing === "object") {
    existing.add(memberKey);
    return;
  }
  if (existing !== memberKey) {
    BUNDLED_MEMBER_KEYS.set(typed, new Set([existing, memberKey]));
  }
}

/** Whether `key` names a nested operation sub-object on a transaction backend. */
function isBundledSubObjectKey(key: PropertyKey): boolean {
  return BUNDLED_SUB_OBJECT_KEYS.has(key);
}

/**
 * Records a bundled factory member value (a function or a TypeGraph-created
 * sub-object such as bundled catalog probes or a built-in strategy singleton).
 * Never called on user/profile-supplied provisioning bags.
 */
export function recordBundledMemberValue(
  key: PropertyKey,
  value: unknown,
): void {
  if (typeof value === "function") {
    recordBundledMemberFunction(key, value);
    return;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    isBundledSubObjectKey(key)
  ) {
    if (key === "commands")
      recordTrustedBundledCommandPort(
        Object.isFrozen(value) ? value : Object.freeze(value),
      );
    const prefix = String(key);
    for (const subKey of Reflect.ownKeys(value)) {
      const subValue: unknown = Reflect.get(value, subKey, value);
      if (typeof subValue === "function") {
        recordBundledMemberFunction(`${prefix}.${String(subKey)}`, subValue);
      }
    }
  }
}

/**
 * Captures every factory-created own function member (plus `commands.execute`)
 * of a freshly built eager bundled backend, and its private `executeStatement`
 * for savepoint control. Deliberately skips profile/user-supplied sub-objects
 * (`catalog`, `lineage`, `recordedTime`, `fulltextStrategy`, `vectorStrategy`,
 * `fenceSql`): built-in strategies and bundled catalog probes register their
 * own functions where they are constructed.
 */
export function recordBundledBackendSnapshot(backend: object): void {
  let capturedExecuteStatement: BundledExecuteStatementFunction | undefined;
  for (const key of Reflect.ownKeys(backend)) {
    const value: unknown = Reflect.get(backend, key, backend);
    if (typeof value === "function") {
      recordBundledMemberFunction(key, value);
      if (key === "executeStatement") {
        capturedExecuteStatement = value as BundledExecuteStatementFunction;
      }
    } else if (
      key === "commands" &&
      typeof value === "object" &&
      value !== null
    ) {
      recordBundledMemberValue("commands", value);
    }
  }
  registerBundledSavepointControl(backend, () => capturedExecuteStatement);
}

/** Registers a private savepoint-control provider for a bundled backend owner. */
export function registerBundledSavepointControl(
  owner: object,
  getExecuteStatement: () => BundledExecuteStatementFunction | undefined,
): void {
  BUNDLED_SAVEPOINT_CONTROLS.set(owner, getExecuteStatement);
}

/** Registers an internal command-port wrapper's live underlying port resolver. */
export function registerCommandPortDelegate(
  wrapper: object,
  resolveUnderlying: () => object | undefined,
): void {
  COMMAND_PORT_DELEGATES.set(wrapper, resolveUnderlying);
}

/**
 * Checks exact TypeGraph-owned command ports, unwrapping only TypeGraph's
 * recorded-capture command-port delegates. A copied port does not inherit
 * trust merely because it copied a bundled `execute` function.
 */
export function isTrustedBundledCommandPort(port: unknown): boolean {
  let current: unknown = port;
  let hops = 0;
  while (typeof current === "object" && current !== null && hops < 8) {
    // A view acts only through a surface minted over a bundled base, with
    // the state of the transaction that built it.
    if (TRANSACTION_SURFACE_VIEWS.has(current)) return true;
    if (
      (FastBundledCommandPortBrand.has(current) ||
        BUNDLED_COMMAND_PORTS.has(current)) &&
      Object.hasOwn(current, "execute")
    )
      return true;
    const next = COMMAND_PORT_DELEGATES.get(current);
    if (next === undefined) break;
    current = next();
    hops += 1;
  }
  return false;
}

/**
 * Module-level hook registered once by `lazy-backend.ts` so lazy bundled
 * transactions avoid per-transaction closure allocation in
 * `BUNDLED_SAVEPOINT_CONTROLS`.
 */
const lazySavepointResolvers = nativeTransactionRegistry.lazySavepointResolvers;

export function registerLazyBundledSavepointResolver(
  moduleToken: object,
  isBundledLazy: (candidate: object) => boolean,
  readExecuteStatement: (
    owner: object,
  ) => BundledExecuteStatementFunction | undefined,
): void {
  // Every module copy resolves through the same lazy identity stores. Keep
  // only one equivalent resolver, so repeated module loads cannot retain
  // each old module instance for the lifetime of the process.
  lazySavepointResolvers.moduleToken = moduleToken;
  lazySavepointResolvers.current = {
    isBundledLazy,
    readExecuteStatement,
  };
}

function hasBundledSavepointOwner(candidate: object): boolean {
  if (BUNDLED_SAVEPOINT_CONTROLS.has(candidate)) return true;
  const resolver = lazySavepointResolvers.current;
  if (resolver?.isBundledLazy(candidate) === true) return true;
  return false;
}

/**
 * Resolves the bundled backend base that owns `target`'s transaction session
 * strictly from the unforgeable `deriveBackend` derivation chain (never by
 * probing members or prototypes through a user Proxy). Captured once when the
 * session gate is constructed so savepoints always target this session's own
 * bundled base, or none if `target` has no bundled base in its derivation chain.
 */
export function resolveBundledBaseForSession(
  target: object,
): object | undefined {
  for (const link of backendDerivationChain(target)) {
    if (hasBundledSavepointOwner(link)) return link;
  }
  return undefined;
}

/**
 * Returns the privately captured bundled factory `executeStatement` for
 * `owner`, immune to post-construction reassignment on `owner`.
 */
export function resolveBundledExecuteStatementForOwner(
  owner: object,
): BundledExecuteStatementFunction | undefined {
  const direct = BUNDLED_SAVEPOINT_CONTROLS.get(owner);
  if (direct !== undefined) return direct();
  const resolver = lazySavepointResolvers.current;
  if (resolver?.isBundledLazy(owner) === true)
    return resolver.readExecuteStatement(owner);
  return undefined;
}
