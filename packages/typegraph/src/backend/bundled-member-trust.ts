/**
 * Single owner of bundled-member trust for TypeGraph's transaction gate and
 * write-path fast paths.
 *
 * THE RULE: a member call counts as trusted-bundled ONLY if the exact function
 * object being invoked is a function created by TypeGraph's bundled backend
 * factory for that member key (or an internal TypeGraph admission/gate wrapper
 * over one). Trust is captured privately at bundled backend construction and
 * never re-read from user-visible objects, never cached on a port or proxy, and
 * never inferred from object identity or a forwarded symbol.
 */
import type { CompiledStatementSql } from "../query/sql-intent";
import { backendDerivationChain } from "./derive-backend";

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
const BUNDLED_MEMBER_KEYS = new WeakMap<
  AnyFunction,
  PropertyKey | Set<PropertyKey>
>();

/**
 * Private savepoint control providers captured at bundled backend construction,
 * used strictly to route engine-owned SAVEPOINT / ROLLBACK TO / RELEASE
 * statements through the bundled engine's own `executeStatement` (never used
 * to decide member trust).
 */
const BUNDLED_SAVEPOINT_CONTROLS = new WeakMap<
  object,
  () => BundledExecuteStatementFunction | undefined
>();

/**
 * Maps a bundled factory member function back to its bundled backend owner for
 * savepoint-control resolution through Proxy wrappers (never used to grant
 * member trust).
 */
const BUNDLED_OWNER_BY_MEMBER_FN = new WeakMap<AnyFunction, WeakRef<object>>();

const SAVEPOINT_OWNER_PROBE_KEYS = [
  "getNode",
  "getNodes",
  "compileSql",
  "checkUnique",
] as const;

const SAVEPOINT_OWNER_PROBE_KEY_SET: ReadonlySet<PropertyKey> = new Set(
  SAVEPOINT_OWNER_PROBE_KEYS,
);

/**
 * Resolves a Store-internal command-port wrapper (such as `createGatedCommandPort`
 * or `buildRecordedCommandsPort`) one hop toward the underlying raw port so
 * callers can inspect the live `execute` function at invocation time.
 */
const COMMAND_PORT_DELEGATES = new WeakMap<object, () => object | undefined>();

/**
 * Module-private mark placed on TypeGraph's own frozen fast bundled command
 * ports (and recorded-capture wrappers built directly over one), allowing O(1)
 * recognition with zero WeakMap writes or closures on the bundled hot path.
 */
const FAST_BUNDLED_COMMAND_PORT = Symbol("typegraph.fastBundledCommandPort");

/**
 * Captured once when `createGatedCommandPort` builds a gated port over a
 * custom or decorated command port, so `isTrustedBundledCommandPort` never
 * re-reads `rawPort.execute` after the port is built.
 */
const GATED_COMMAND_PORT_TRUSTED = new WeakMap<object, boolean>();

/** Marks a TypeGraph-owned frozen bundled command port wrapper for O(1) lookup. */
export function markFastBundledCommandPort<T extends object>(port: T): T {
  (port as Record<PropertyKey, unknown>)[FAST_BUNDLED_COMMAND_PORT] = true;
  return port;
}

/** Whether `port` carries the module-private fast bundled command-port mark. */
export function isFastBundledCommandPort(port: unknown): boolean {
  return (
    typeof port === "object" &&
    port !== null &&
    Object.hasOwn(port, FAST_BUNDLED_COMMAND_PORT) &&
    (port as Record<PropertyKey, unknown>)[FAST_BUNDLED_COMMAND_PORT] === true
  );
}

/** Records the capture-once trust verdict of a gated custom/decorated command port. */
export function registerGatedCommandPortTrust(
  gatedPort: object,
  trusted: boolean,
): void {
  GATED_COMMAND_PORT_TRUSTED.set(gatedPort, trusted);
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
  owner?: object,
): void {
  if (typeof fn !== "function") return;
  const typed = fn as AnyFunction;
  if (
    owner !== undefined &&
    SAVEPOINT_OWNER_PROBE_KEY_SET.has(memberKey) &&
    !BUNDLED_OWNER_BY_MEMBER_FN.has(typed)
  ) {
    BUNDLED_OWNER_BY_MEMBER_FN.set(typed, new WeakRef(owner));
  }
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
export function isBundledSubObjectKey(key: PropertyKey): boolean {
  return BUNDLED_SUB_OBJECT_KEYS.has(key);
}

/**
 * Records a bundled backend member value (function or nested operation
 * sub-object) captured directly from the bundled factory before user code can
 * observe or mutate the object.
 */
export function recordBundledMemberValue(
  key: PropertyKey,
  value: unknown,
  owner?: object,
): void {
  if (typeof value === "function") {
    recordBundledMemberFunction(key, value, owner);
    return;
  }
  if (
    typeof value === "object" &&
    value !== null &&
    isBundledSubObjectKey(key)
  ) {
    const prefix = String(key);
    for (const subKey of Reflect.ownKeys(value)) {
      const subValue: unknown = Reflect.get(value, subKey, value);
      if (typeof subValue === "function") {
        recordBundledMemberFunction(
          `${prefix}.${String(subKey)}`,
          subValue,
          owner,
        );
      }
    }
  }
}

/**
 * Captures every own member (and nested sub-object member) of a freshly built
 * eager bundled backend, plus its private `executeStatement` for savepoint
 * control.
 */
export function recordBundledBackendSnapshot(backend: object): void {
  let capturedExecuteStatement: BundledExecuteStatementFunction | undefined;
  for (const key of Reflect.ownKeys(backend)) {
    const value: unknown = Reflect.get(backend, key, backend);
    recordBundledMemberValue(key, value, backend);
    if (key === "executeStatement" && typeof value === "function") {
      capturedExecuteStatement = value as BundledExecuteStatementFunction;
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
 * Checks at call time whether the live `execute` function on `port` (after
 * unwrapping TypeGraph's own gate/recorded-capture command-port wrappers) is
 * a trusted bundled `commands.execute` function.
 */
export function isTrustedBundledCommandPort(port: unknown): boolean {
  if (isFastBundledCommandPort(port)) return true;
  let current: unknown = port;
  let hops = 0;
  while (typeof current === "object" && current !== null && hops < 8) {
    const captured = GATED_COMMAND_PORT_TRUSTED.get(current);
    if (captured !== undefined) return captured;
    if (isFastBundledCommandPort(current)) return true;
    const next = COMMAND_PORT_DELEGATES.get(current);
    if (next === undefined) break;
    current = next();
    hops += 1;
  }
  if (typeof current !== "object" || current === null) return false;
  const captured = GATED_COMMAND_PORT_TRUSTED.get(current);
  if (captured !== undefined) return captured;
  if (isFastBundledCommandPort(current)) return true;
  const executeFunction: unknown = Reflect.get(current, "execute", current);
  return isTrustedBundledMember("commands.execute", executeFunction);
}

/**
 * Module-level hook registered once by `lazy-backend.ts` so lazy bundled
 * transactions avoid per-transaction closure allocation in
 * `BUNDLED_SAVEPOINT_CONTROLS`.
 */
let lazySavepointResolver:
  | Readonly<{
      isBundledLazy: (candidate: object) => boolean;
      readExecuteStatement: (
        owner: object,
      ) => BundledExecuteStatementFunction | undefined;
    }>
  | undefined;

export function registerLazyBundledSavepointResolver(
  isBundledLazy: (candidate: object) => boolean,
  readExecuteStatement: (
    owner: object,
  ) => BundledExecuteStatementFunction | undefined,
): void {
  lazySavepointResolver = { isBundledLazy, readExecuteStatement };
}

function hasBundledSavepointOwner(candidate: object): boolean {
  return (
    BUNDLED_SAVEPOINT_CONTROLS.has(candidate) ||
    lazySavepointResolver?.isBundledLazy(candidate) === true
  );
}

function findOwnerInPrototypeChain(candidate: object): object | undefined {
  let current: object | null = candidate;
  while (current !== null && current !== Object.prototype) {
    if (hasBundledSavepointOwner(current)) return current;
    current = Reflect.getPrototypeOf(current);
  }
  return undefined;
}

/**
 * Resolves the bundled backend owner behind `target` solely for routing
 * engine-owned SAVEPOINT / ROLLBACK TO / RELEASE control statements (and
 * driver savepoint scope/guard lookups). Never used to grant member trust.
 */
export function resolveBundledSavepointOwner(
  target: object,
): object | undefined {
  if (hasBundledSavepointOwner(target)) return target;
  for (const link of backendDerivationChain(target)) {
    const owner = findOwnerInPrototypeChain(link);
    if (owner !== undefined) return owner;
  }
  for (const key of SAVEPOINT_OWNER_PROBE_KEYS) {
    try {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member === "function") {
        const owner = BUNDLED_OWNER_BY_MEMBER_FN.get(
          member as AnyFunction,
        )?.deref();
        if (owner !== undefined && hasBundledSavepointOwner(owner)) {
          return owner;
        }
      }
    } catch {
      // Ignore throwing Proxy getters while probing for an underlying owner.
    }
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
  return lazySavepointResolver?.readExecuteStatement(owner);
}
