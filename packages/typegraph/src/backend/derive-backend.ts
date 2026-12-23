/**
 * The one construction seam for derived backends.
 *
 * Every backend the library builds FROM another backend — an overlay, an
 * allowlist projection, a narrowing-by-omission, a managed-close wrapper — is
 * built here, and every constructor in this module carries the source's
 * serialized-resource audit, its first-party-factory write-fence mark, and
 * its schema-fenced-insert origin evidence onto the object it returns. Raw
 * `{ ...backend }`, `Object.assign` and rest-omission construction build a
 * NEW object none of those proofs follow, which
 * is the defect this module exists to make unreachable: a derived backend
 * that lost its resource-audit mark reads as unowned, and the import/clone
 * guards then let a read-and-write-through-one-connection stream proceed into
 * a deadlock; one that lost its write-fence mark would resolve
 * `resolveWriteFencePlan`'s dialect-derivation arm at one call site and
 * `unfenced` at another for the same underlying backend.
 *
 * This is the only module that imports {@link carryBackendResourceAudit},
 * {@link carryFirstPartyFactoryMark}, {@link carrySchemaFencedInsertEligibility},
 * and {@link carrySerializationFailureClassifier}.
 *
 * Naming convention this module's ratchet depends on: an identifier ending in
 * `Backend` denotes a whole backend object; a members fragment is named
 * `*Members`.
 */
import { createIdentitySlot } from "../utils/identity-slot";
import { carrySerializationFailureClassifier } from "../utils/sql-errors";
import { downgradeAtomicBatch } from "./capabilities/execution";
import { carrySchemaFencedInsertEligibility } from "./capabilities/schema-fenced-insert";
import { carryFirstPartyFactoryMark } from "./capabilities/write-fence";
import { carryGraphCommandPortSessionMetadata } from "./command-contract";
import {
  GRAPH_BACKEND_PROJECTION_KEYS,
  type ProjectedGraphBackendKey,
} from "./graph-backend-keys";
import { nativeTransactionRegistry } from "./native-transaction-registry";
import { closeManagedConnection } from "./serialized-execution-queue";
import { carryBackendResourceAudit } from "./transaction-resource";
import {
  type AdapterBackend,
  type BackendCapabilities,
  type GraphBackend,
  type GraphCommandPort,
  type TransactionBackend,
} from "./types";

function recordBackendDerivation(derived: object, source: object): void {
  nativeTransactionRegistry.derivationSources.set(derived, source);
}

/**
 * The backend and each source it was derived from through this seam, nearest
 * first. Identity a resource earned on any link is inherited by the links
 * derived from it, so consumers resolve such identity along this chain.
 */
export function backendDerivationChain(
  backend: object,
): readonly [object, ...object[]] {
  let source = nativeTransactionRegistry.derivationSources.get(backend);
  if (source === undefined) return [backend];
  const chain: [object, ...object[]] = [backend];
  const visited = new Set<object>(chain);
  while (source !== undefined && !visited.has(source)) {
    chain.push(source);
    visited.add(source);
    source = nativeTransactionRegistry.derivationSources.get(source);
  }
  return chain;
}

/** Returns whether `candidate` was built from `source` through this seam. */
export function isBackendDerivedFrom(
  candidate: object,
  source: object,
): boolean {
  return (
    candidate !== source && backendDerivationChain(candidate).includes(source)
  );
}

/** Returns the original backend at the root of a `deriveBackend` chain. */
export function backendDerivationRoot(backend: object): object {
  return backendDerivationChain(backend).at(-1) ?? backend;
}

/**
 * Rejects overlay members that are not members of the decorated backend, so a
 * misspelled override cannot silently add a property nothing forwards to.
 *
 * Public so custom backend wrappers can use the same audited decoration seam
 * whose lineage the conformance runners verify.
 */
export type ExactBackendOverlay<T extends object, O extends Partial<T>> = O &
  Readonly<Record<Exclude<keyof O, keyof T>, never>>;

function isGraphCommandPort(value: unknown): value is GraphCommandPort {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Readonly<Record<string, unknown>>;
  if (
    candidate["session"] !== "root" &&
    candidate["session"] !== "transaction"
  ) {
    return false;
  }
  const descriptor = Object.getOwnPropertyDescriptor(candidate, "execute");
  if (descriptor !== undefined) {
    return (
      typeof descriptor.value === "function" ||
      typeof descriptor.get === "function"
    );
  }
  return "execute" in candidate;
}

function resolveDerivedCapabilities(
  capabilities: unknown,
  preserveAtomicSession: boolean,
): unknown {
  if (typeof capabilities !== "object" || capabilities === null) return;
  const capabilityMembers = capabilities as Readonly<
    Record<PropertyKey, unknown>
  >;
  const execution = capabilityMembers["execution"];
  if (typeof execution !== "object" || execution === null) return;
  const executionMembers = execution as Readonly<Record<PropertyKey, unknown>>;
  if (!("atomicBatch" in executionMembers)) return;
  const typed = capabilityMembers as BackendCapabilities;
  return preserveAtomicSession && typed.execution.atomicBatch === "session" ?
      typed
    : downgradeAtomicBatch(typed);
}

/**
 * The members whose replacement must restate
 * `capabilities.nodeUpdatePrecondition`: the node row writes that declaration
 * is a promise about.
 */
const NODE_UPDATE_PRECONDITION_MEMBERS = [
  "updateNode",
  "updateResolvedNodesBatch",
] as const;

/**
 * The member whose replacement must restate the `"held-read"` level of
 * `capabilities.nodeUpdatePrecondition`: the lock that holds the read.
 */
const NODE_UPDATE_HELD_READ_MEMBER = "lockNodes";

/**
 * Withdraws `nodeUpdatePrecondition` from a derivation whose overlay replaces
 * a node row write without restating `capabilities`, and lowers `"held-read"`
 * to `"version-and-props"` from one whose overlay replaces `lockNodes`. The
 * declaration says the write applies the read-row predicate and, at its
 * higher level, that the read is held to the write; a replacement may do
 * neither, and a promise about a member the overlay swapped out is not the
 * base's to make. An overlay that upholds it restates it by overriding
 * `capabilities` as well.
 */
function withdrawUnrestatedNodeUpdatePrecondition(
  capabilities: unknown,
  overrides: object,
  overridesCapabilities: boolean,
): unknown {
  if (overridesCapabilities) return capabilities;
  if (typeof capabilities !== "object" || capabilities === null) {
    return capabilities;
  }
  if (!("nodeUpdatePrecondition" in capabilities)) return capabilities;
  const typed = capabilities as BackendCapabilities;
  if (
    NODE_UPDATE_PRECONDITION_MEMBERS.some((member) =>
      Object.hasOwn(overrides, member),
    )
  ) {
    const { nodeUpdatePrecondition: _withdrawn, ...withdrawn } = typed;
    return Object.freeze(withdrawn);
  }
  if (
    typed.nodeUpdatePrecondition === "held-read" &&
    Object.hasOwn(overrides, NODE_UPDATE_HELD_READ_MEMBER)
  ) {
    return Object.freeze({
      ...typed,
      nodeUpdatePrecondition: "version-and-props",
    } satisfies BackendCapabilities);
  }
  return capabilities;
}

function deriveExecutionCapabilities(
  base: object,
  overrides: object,
  preserveAtomicSession: boolean,
): unknown {
  const overridesCapabilities = Object.hasOwn(overrides, "capabilities");
  const capabilities =
    overridesCapabilities ?
      (Reflect.get(overrides, "capabilities", overrides) as unknown)
    : (Reflect.get(base, "capabilities", base) as unknown);
  const resolved = resolveDerivedCapabilities(
    capabilities,
    preserveAtomicSession && !overridesCapabilities,
  );
  // The internal binding wrapper forwards the original lock and write
  // arguments, so its admission bookkeeping leaves the base evidence intact.
  if (preserveAtomicSession && !overridesCapabilities) return resolved;
  const source = resolved ?? capabilities;
  const derived = withdrawUnrestatedNodeUpdatePrecondition(
    source,
    overrides,
    overridesCapabilities,
  );
  // Nothing withdrawn: `resolved` as before, where `undefined` keeps the proxy
  // reading `capabilities` straight through to its source.
  return derived === source ? resolved : derived;
}

/**
 * A same-session command-port wrapper preserves the underlying transaction's
 * coordination and isolation evidence. A root-to-transaction override is a
 * deliberate session boundary (recorded capture opens that transaction), so
 * it starts with fresh evidence that the transaction factory must bind.
 */
function carryDerivedCommandPortMetadata(
  base: object,
  overrides: object,
): void {
  if (!Object.hasOwn(overrides, "commands")) return;
  // Only the exact private overlay can postpone the transfer. Its binder
  // carries the original session before publishing the reserved data slot.
  if (
    deferredMembers.get(overrides) !== undefined &&
    Reflect.getOwnPropertyDescriptor(overrides, "commands")?.value ===
      DEFERRED_BACKEND_MEMBER
  )
    return;
  const baseCommands: unknown = Reflect.get(base, "commands");
  carryCommandSession(baseCommands, Reflect.get(overrides, "commands"));
}

function carryCommandSession(
  baseCommands: unknown,
  overrideCommands: unknown,
): void {
  if (
    isGraphCommandPort(baseCommands) &&
    isGraphCommandPort(overrideCommands) &&
    baseCommands.session === overrideCommands.session
  ) {
    carryGraphCommandPortSessionMetadata(baseCommands, overrideCommands);
  }
}

// A template can reserve data slots without allocating one function per
// member on every operation. Only a fresh private overrides object can
// carry a binder. Copies, prototypes and unrelated derivations cannot.
export const DEFERRED_BACKEND_MEMBER = Symbol("deferred backend member");
const deferredMembers =
  createIdentitySlot<(key: string, base: object) => void>();

export function deferBackendMembers(
  overrides: Record<string, unknown>,
  bind: (key: string) => void,
  commandView?: () => object,
): void {
  if (commandView === undefined) {
    deferredMembers.set(overrides, bind);
    return;
  }
  // The same immutable session port serves every read on this projection.
  // Resolve it on the actual base of the derivation, before a property or
  // descriptor read can expose the view. The binder survives detachment.
  overrides["commands"] = DEFERRED_BACKEND_MEMBER;
  deferredMembers.set(overrides, (key, base) => {
    if (key !== "commands") {
      bind(key);
      return;
    }
    const port = commandView();
    carryCommandSession(Reflect.get(base, key), port);
    overrides[key] = port;
  });
}

function resolveOverride(
  base: object,
  overrides: object,
  property: PropertyKey,
  value: unknown,
): unknown {
  if (value !== DEFERRED_BACKEND_MEMBER || typeof property !== "string")
    return value;
  const bind = deferredMembers.get(overrides);
  if (bind === undefined) return value;
  bind(property, base);
  return Reflect.get(overrides, property, overrides);
}

type MapBackendOwnMember = (key: PropertyKey, value: unknown) => unknown;

function mappedOwnMemberReader(
  base: object,
  mapMember: MapBackendOwnMember,
): (property: PropertyKey) => unknown {
  const mapped = new Map<PropertyKey, unknown>();
  return (property) => {
    if (mapped.has(property)) return mapped.get(property);
    const value: unknown = Reflect.get(base, property, base);
    if (!Object.hasOwn(base, property)) return value;
    const member = mapMember(property, value);
    mapped.set(property, member);
    return member;
  };
}

/**
 * Decorates a backend with overlay members without copying it.
 *
 * This is a decoration primitive: every non-overridden target property remains
 * reachable. Never use it to narrow a capability surface; construct an
 * explicit allowlist projection first, then decorate that projection.
 *
 * Backend wrappers use this instead of object spread so proxy backends keep
 * getters and non-enumerable members, and so the derived object carries the
 * source's serialized-resource audit. GraphBackend functions are receiver-free
 * by contract, so delegated methods are returned unchanged.
 *
 * `T` is bounded by `object`, not by the backend union — the same bound
 * {@link projectBackend} carries — so a PROJECTION is decorable too: the write
 * pipeline's read-only row-work target is what a batch's pending-aware
 * validation overlays. `ExactBackendOverlay` still rejects any key `T` does not
 * declare, so the looser bound cannot smuggle a member onto a surface that
 * withholds it.
 */
function deriveBackendInternal<
  T extends object,
  const O extends Partial<T> = Partial<T>,
>(
  base: T,
  overrides: ExactBackendOverlay<T, O>,
  preserveAtomicSession: boolean,
  immutable = false,
  mapOwnMember?: MapBackendOwnMember,
): T {
  const derivedCapabilities = deriveExecutionCapabilities(
    base,
    overrides,
    preserveAtomicSession,
  );
  // A Proxy may not report a different value for a non-writable,
  // non-configurable data property on its target. Bundled backends are often
  // frozen at public boundaries, so proxying `base` directly makes a valid
  // overlay throw before it can forward anything. The extensible shell owns
  // no backend members; every operation below still delegates to `base` or
  // `overrides`, preserving getters and the no-copy decoration contract.
  const decorationShell = Object.create(Reflect.getPrototypeOf(base)) as T;

  function hasOverlayProperty(property: PropertyKey): boolean {
    return Object.hasOwn(overrides, property);
  }

  const readMappedMember =
    mapOwnMember === undefined ? undefined : (
      mappedOwnMemberReader(base, mapOwnMember)
    );

  const decoratedBackend = new Proxy(decorationShell, {
    get(_targetObject, property) {
      if (property === "capabilities" && derivedCapabilities !== undefined) {
        return derivedCapabilities;
      }
      if (hasOverlayProperty(property)) {
        return resolveOverride(
          base,
          overrides,
          property,
          Reflect.get(overrides, property, overrides),
        );
      }
      return readMappedMember === undefined ?
          Reflect.get(base, property, base)
        : readMappedMember(property);
    },

    has(_targetObject, property) {
      return hasOverlayProperty(property) || Reflect.has(base, property);
    },

    ownKeys() {
      return [
        ...new Set([...Reflect.ownKeys(base), ...Reflect.ownKeys(overrides)]),
      ];
    },

    getOwnPropertyDescriptor(_targetObject, property) {
      if (property === "capabilities" && derivedCapabilities !== undefined) {
        const source = hasOverlayProperty(property) ? overrides : base;
        const descriptor = Reflect.getOwnPropertyDescriptor(source, property);
        return descriptor === undefined ? undefined : (
            {
              configurable: true,
              enumerable: descriptor.enumerable ?? false,
              value: derivedCapabilities,
              writable: "writable" in descriptor ? descriptor.writable : false,
            }
          );
      }
      if (hasOverlayProperty(property)) {
        const descriptor = Reflect.getOwnPropertyDescriptor(
          overrides,
          property,
        );
        if (descriptor === undefined) return;
        if ("value" in descriptor) {
          const value = resolveOverride(
            base,
            overrides,
            property,
            descriptor.value,
          );
          return { ...descriptor, value, configurable: true };
        }
        return { ...descriptor, configurable: true };
      }
      const descriptor = Reflect.getOwnPropertyDescriptor(base, property);
      if (descriptor === undefined) return;
      if (readMappedMember === undefined) {
        return { ...descriptor, configurable: true };
      }
      // A descriptor exposes the same held value as a property read. The
      // lazy source can describe an unbuilt property with an accessor, even
      // though the fully materialized binding exposes a data property.
      return {
        configurable: true,
        enumerable: descriptor.enumerable ?? false,
        writable: descriptor.writable ?? true,
        value: readMappedMember(property),
      };
    },

    set(_targetObject, property, value) {
      if (immutable) return false;
      if (hasOverlayProperty(property)) {
        return Reflect.set(overrides, property, value, overrides);
      }
      return Reflect.set(base, property, value, base);
    },

    defineProperty(_targetObject, property, attributes) {
      if (immutable) return false;
      if (hasOverlayProperty(property)) {
        // An accessor can observe its receiver. Finish all reserved slots
        // before exposing that object or making any slot non-writable.
        if (deferredMembers.get(overrides) !== undefined) {
          for (const key of Object.keys(overrides)) {
            const descriptor = Reflect.getOwnPropertyDescriptor(overrides, key);
            resolveOverride(base, overrides, key, descriptor?.value);
          }
        }
        return Reflect.defineProperty(overrides, property, attributes);
      }
      return Reflect.defineProperty(base, property, attributes);
    },

    deleteProperty(_targetObject, property) {
      if (immutable) return false;
      if (hasOverlayProperty(property)) {
        return Reflect.deleteProperty(overrides, property);
      }
      return Reflect.deleteProperty(base, property);
    },

    setPrototypeOf(_targetObject, prototype) {
      if (immutable) return false;
      return Reflect.setPrototypeOf(base, prototype);
    },
  });
  carryBackendResourceAudit(decoratedBackend, base);
  carryFirstPartyFactoryMark(decoratedBackend, base);
  carrySchemaFencedInsertEligibility(decoratedBackend, base);
  carrySerializationFailureClassifier(decoratedBackend, base);
  carryDerivedCommandPortMetadata(base, overrides);
  recordBackendDerivation(decoratedBackend, base);
  return decoratedBackend;
}

export function deriveBackend<
  T extends object,
  const O extends Partial<T> = Partial<T>,
>(base: T, overrides: ExactBackendOverlay<T, O>): T {
  return deriveBackendInternal(base, overrides, false);
}

/**
 * Carries every backend provenance/audit mark and records `base` as the
 * derivation source of `gated` without copying properties. Used by the Store's
 * transaction statement gate so every lookup along `backendDerivationChain`
 * sees `base`'s evidence while keeping per-transaction wrapping allocation-minimal.
 */
export function carryBackendEvidenceForGate<T extends object>(
  gated: T,
  base: object,
  ownedLazyView = false,
): T {
  if (ownedLazyView) {
    nativeTransactionRegistry.gateViews.set(gated, { source: base });
  } else {
    carryBackendResourceAudit(gated, base);
    carrySerializationFailureClassifier(gated, base);
    carryFirstPartyFactoryMark(gated, base);
    carrySchemaFencedInsertEligibility(gated, base);
  }
  recordBackendDerivation(gated, base);
  return gated;
}

/**
 * Decorates one already-open transaction without discarding its session
 * declaration. The caller must separately bind exact transport and semantic
 * registrations to the returned object before exposing it to Store code. A
 * capabilities override still downgrades the declaration: this seam preserves
 * evidence from the base session; it never accepts replacement evidence.
 * Member wrappers must forward the underlying predicate and lock arguments
 * unchanged so the base node-update precondition remains valid.
 * A mapper requires an immutable factory-owned source. It maps own members
 * when their values are read and keeps the mapped values for this binding.
 *
 * @internal
 */
export function deriveTransactionSessionBackend<
  T extends TransactionBackend,
  const O extends Partial<T> = Partial<T>,
>(
  base: T,
  overrides: ExactBackendOverlay<T, O>,
  options?: Readonly<
    | { immutable?: boolean; mapOwnMember?: undefined }
    | { immutable: true; mapOwnMember: MapBackendOwnMember }
  >,
): T {
  return deriveBackendInternal(
    base,
    overrides,
    true,
    options?.immutable === true,
    options?.mapOwnMember,
  );
}

/** Public name for the audited, decoration-only backend derivation seam. */
export function decorateBackend<
  T extends object,
  const O extends Partial<T> = Partial<T>,
>(base: T, overrides: ExactBackendOverlay<T, O>): T {
  return deriveBackend(base, overrides);
}

/**
 * Copies exactly `keys` off `base` into a fresh object.
 *
 * Generic over the SOURCE's own type, so a structurally wider input keeps the
 * declared types of the members it does provide. Keys the source does not
 * carry stay absent rather than becoming `undefined` members.
 *
 * @internal
 */
export function projectBackend<
  TBackend extends object,
  const TKey extends keyof TBackend,
>(base: TBackend, keys: readonly TKey[]): Readonly<Pick<TBackend, TKey>> {
  const entries = keys.flatMap((key) => {
    if (!Reflect.has(base, key)) return [];
    const value = Reflect.get(base, key) as unknown;
    const projectedValue =
      key === "capabilities" ?
        (resolveDerivedCapabilities(value, false) ?? value)
      : value;
    return [[key, projectedValue] as const];
  });

  // Keys are constrained to TBackend and values are copied from that same
  // object without reshaping. Optional members remain absent.
  const projection = Object.fromEntries(entries) as Readonly<
    Pick<TBackend, TKey>
  >;
  // A projection forwards every statement to the SAME connection as its source,
  // so it owns the same serialized transaction resource. Carrying here rather
  // than at each call site keeps the verdict attached through the projections
  // built deep inside the store (recorded-time capture, hooked query backends),
  // where an import guard would otherwise see an unaudited backend and let a
  // read-and-write-through-one-connection stream proceed into a deadlock.
  carryBackendResourceAudit(projection, base);
  carryFirstPartyFactoryMark(projection, base);
  carrySchemaFencedInsertEligibility(projection, base);
  carrySerializationFailureClassifier(projection, base);
  recordBackendDerivation(projection, base);
  return projection;
}

/**
 * Every key a derived backend must retain: the source's own keys — enumerable
 * or not, string or symbol — plus every key on its prototype chain up to, but
 * not including, `Object.prototype`.
 *
 * A class-implemented GraphBackend is a supported shape and keeps its methods
 * on the prototype, so `Reflect.ownKeys` alone would silently drop them.
 */
export function backendKeys<TBackend extends object>(
  base: TBackend,
): readonly (keyof TBackend)[] {
  const keys = new Set<PropertyKey>();
  let current: object | undefined = base;
  while (current !== undefined && current !== Object.prototype) {
    for (const key of Reflect.ownKeys(current)) keys.add(key);
    current = Reflect.getPrototypeOf(current) ?? undefined;
  }
  // Every key was enumerated off `base` itself, so each one is a key of
  // TBackend at runtime; the compiler cannot narrow `PropertyKey` against an
  // unresolved type parameter.
  return [...keys] as unknown as readonly (keyof TBackend)[];
}

/**
 * Narrows a backend by omission — the seam replacement for
 * `const { omitted, ...rest } = backend`.
 *
 * Omits from the SOURCE's keys, so a structurally wider input (an
 * `AdapterBackend` with `transactionWithNative` / `adoptTransaction`) keeps
 * every member it had except the named ones.
 *
 * KEY RULE, deliberately NOT the rest destructure's rule: the retained set is
 * every own key (enumerable or not, string or symbol) PLUS every key on the
 * prototype chain up to — not including — `Object.prototype`, minus `omitted`.
 * A rest destructure copies only own ENUMERABLE keys and drops prototype
 * members; the declared `Omit<TBackend, TKey>` promises they survive, and
 * enumerating the prototype chain is what makes that promise true. Retaining
 * non-enumerable own keys is the other deliberate difference: a member hidden
 * behind a non-enumerable descriptor is still a member the wrapper forwards.
 *
 * @internal
 */
export function projectBackendWithout<
  TBackend extends object,
  const TKey extends keyof TBackend,
>(base: TBackend, omitted: readonly TKey[]): Omit<TBackend, TKey> {
  const excluded = new Set<PropertyKey>(omitted);
  const retained = backendKeys(base).filter((key) => !excluded.has(key));
  return projectBackend(base, retained);
}

/**
 * Creates a runtime GraphBackend projection.
 *
 * Structurally wider inputs (for example AdapterBackend) lose every property
 * not named by the portable GraphBackend allowlist. Optional port members stay
 * absent when the source does not provide them.
 *
 * @internal
 */
export function projectGraphBackend(base: GraphBackend): GraphBackend {
  return projectBackend<GraphBackend, ProjectedGraphBackendKey>(
    base,
    GRAPH_BACKEND_PROJECTION_KEYS,
  );
}

/**
 * Wraps a GraphBackend with idempotent close that also runs a teardown
 * callback (e.g. closing the underlying database connection).
 */
export function wrapWithManagedClose<TNativeTransaction>(
  backend: AdapterBackend<TNativeTransaction>,
  teardown: () => void | Promise<void>,
  ownedConnection?: object,
): AdapterBackend<TNativeTransaction>;
export function wrapWithManagedClose(
  backend: GraphBackend,
  teardown: () => void | Promise<void>,
  ownedConnection?: object,
): GraphBackend;
export function wrapWithManagedClose(
  backend: GraphBackend,
  teardown: () => void | Promise<void>,
  ownedConnection?: object,
): GraphBackend {
  let backendClosed = false;
  let teardownComplete = false;
  let closeInFlight: Promise<void> | undefined;

  async function closeManagedResources(): Promise<void> {
    const errors: unknown[] = [];
    if (!backendClosed) {
      try {
        await backend.close();
        backendClosed = true;
      } catch (error) {
        errors.push(error);
      }
    }
    if (!teardownComplete) {
      try {
        await teardown();
        teardownComplete = true;
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        "The backend and its managed resource both failed to close.",
      );
    }
  }

  const closeOverlay: Pick<GraphBackend, "close"> = {
    async close(): Promise<void> {
      if (backendClosed && teardownComplete) return;
      if (ownedConnection !== undefined) {
        return closeManagedConnection(ownedConnection, closeManagedResources);
      }
      closeInFlight ??= closeManagedResources().finally(() => {
        closeInFlight = undefined;
      });
      await closeInFlight;
    },
  };
  return deriveBackend(backend, closeOverlay);
}
