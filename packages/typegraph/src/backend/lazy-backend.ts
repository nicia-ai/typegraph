/**
 * Lazy per-transaction backends.
 *
 * A per-transaction backend is a plain object of members, each closing over
 * that transaction's execution. Building every member for every transaction
 * costs more than most transactions use, so a factory built here returns an
 * object whose members are built on first read, one group at a time, by the
 * same construction calls that built them eagerly.
 *
 * The object keeps a plain object's observable shape: its prototype is
 * `Object.prototype`, and every member is an own, enumerable, configurable
 * key before and after it is built, enumerated in the order its group is
 * declared and the group returns it. A built member is memoized on the
 * object, so `tx.member === tx.member`.
 *
 * Mutation keeps a plain object's semantics by building first: assigning or
 * deleting a member builds its group, and `Object.preventExtensions` (so
 * `Object.freeze` and `Object.seal`) builds every group, then drops the
 * transaction context, before the object stops being extensible.
 */
import { CompilerInvariantError } from "../errors";
import { createIdentitySlot } from "../utils/identity-slot";
import {
  type BundledExecuteStatementFunction,
  bundledHeldBindingSource,
  recordBundledMemberFunction,
  recordBundledMemberValue,
  registerLazyBundledSavepointResolver,
} from "./bundled-member-trust";
import { nativeTransactionRegistry } from "./native-transaction-registry";

/** One group: today's construction call for a set of members, run with one transaction's context. */
export type LazyMemberGroup<Context> = Readonly<{
  name: string;
  /**
   * Built for every object before it is returned. Only for a group whose key
   * set depends on the object's context, which no recorded key map can hold.
   */
  eager?: true;
  /**
   * True when every function member (and `commands`) this group returns is
   * constructed directly by TypeGraph's bundled factory rather than forwarded
   * from user/profile options. Never set on provisioning bags (`catalog`,
   * `lineage`, `recordedTime`).
   */
  factoryOwned?: true;
  build: (context: Context) => Readonly<Record<string, unknown>>;
}>;

type UnionToIntersection<U> =
  (U extends unknown ? (union: U) => void : never) extends (
    (intersection: infer I) => void
  ) ?
    I
  : never;

/** Every member a set of groups builds, as one object type. */
export type LazyGroupMembers<
  Groups extends readonly Readonly<{ build: (context: never) => object }>[],
> = UnionToIntersection<ReturnType<Groups[number]["build"]>>;

const LAZY_STATE: unique symbol =
  nativeTransactionRegistry.lazyStateKey as never;
const LAZY_EXECUTION: unique symbol =
  nativeTransactionRegistry.transactionExecutionKey as never;
const FLAG_BUNDLED = 1;
const FLAG_MUTATED = 2;
const FLAG_HAS_OWN_MEMBERS = 4;

/**
 * Keeps `execution`, the transaction execution minted for the transaction
 * backend `backend` (`transaction-execution.ts`), on its own lazy state, so
 * the Store gate reaches it with no registry operation. Kept readable under
 * a private key once every group is built and the state itself is dropped.
 * `false` when `backend` has no lazy state.
 */
export function attachLazyBackendExecution(
  backend: object,
  execution: object,
): boolean {
  const state = (backend as LazyTarget<unknown>)[LAZY_STATE];
  if (state === undefined) return false;
  state.execution = execution;
  return true;
}

/** The execution {@link attachLazyBackendExecution} kept on `backend`. */
export function lazyBackendExecution(backend: object): object | undefined {
  const target = backend as LazyTarget<unknown> & {
    [LAZY_EXECUTION]?: object;
  };
  const state = target[LAZY_STATE];
  return state === undefined ? target[LAZY_EXECUTION] : state.execution;
}

// The target can reach its proxy through the transaction context. Keep
// this cycle on the proxy itself. A long-lived WeakMap can promote the
// entire binding through minor collections even after the caller drops it.
const LAZY_TARGETS = nativeTransactionRegistry.lazyTargets as ReturnType<
  typeof createIdentitySlot<LazyTarget<unknown>>
>;

// Reflect.set admits arbitrary receivers. A non-object cannot be a lazy
// proxy, and testing it for a private field would throw.
function lazyTargetOf(candidate: unknown): LazyTarget<unknown> | undefined {
  return typeof candidate === "object" && candidate !== null ?
      LAZY_TARGETS.get(candidate)
    : undefined;
}

const LAZY_FROZEN_BUNDLED = nativeTransactionRegistry.lazyFrozenBundled;
const LAZY_FROZEN_MUTATED = nativeTransactionRegistry.lazyFrozenMutated;
const LAZY_FROZEN_EAGER_KEYS =
  nativeTransactionRegistry.lazyFrozenEagerKeys as WeakMap<
    object,
    EagerKeysByGroup
  >;
const LAZY_CAPTURED_EXECUTE_STATEMENTS =
  nativeTransactionRegistry.lazyCapturedExecuteStatements;

function isTargetBundled(target: LazyTarget<unknown>): boolean {
  const state = target[LAZY_STATE];
  return (
    (state !== undefined && (state.flags & FLAG_BUNDLED) !== 0) ||
    LAZY_FROZEN_BUNDLED.has(target)
  );
}

function isTargetMutated(target: LazyTarget<unknown>): boolean {
  const state = target[LAZY_STATE];
  return (
    (state !== undefined && (state.flags & FLAG_MUTATED) !== 0) ||
    LAZY_FROZEN_MUTATED.has(target)
  );
}

function readLazyBundledExecuteStatement(
  backend: object,
): BundledExecuteStatementFunction | undefined {
  const target = lazyTargetOf(backend);
  if (target === undefined || !isTargetBundled(target)) return undefined;
  const captured = LAZY_CAPTURED_EXECUTE_STATEMENTS.get(target);
  if (captured !== undefined) return captured;
  if (!isTargetMutated(target) && Object.hasOwn(target, "executeStatement")) {
    const existing = target["executeStatement"];
    if (typeof existing === "function") {
      const fn = existing as BundledExecuteStatementFunction;
      LAZY_CAPTURED_EXECUTE_STATEMENTS.set(target, fn);
      return fn;
    }
  }
  const raw = target[LAZY_STATE]?.meta?.readRawMember(
    target,
    "executeStatement",
  );
  if (typeof raw === "function") {
    const fn = raw as BundledExecuteStatementFunction;
    LAZY_CAPTURED_EXECUTE_STATEMENTS.set(target, fn);
    return fn;
  }
  return undefined;
}

/**
 * Reads a raw (unwrapped) member from a lazy backend without triggering gate
 * wrapping or trust-registry writes. Used by bundled adapters to lazily invoke
 * their own internal group members behind an already-gated atomic program.
 */
export function readRawLazyMember(backend: object, key: string): unknown {
  const target = lazyTargetOf(backend);
  if (target === undefined) return Reflect.get(backend, key, backend);
  const state = target[LAZY_STATE];
  if (state === undefined) return target[key];
  return state.meta?.readRawMember(target, key);
}

const LAZY_RESOLVER_MODULE_TOKEN = Object.freeze({ module: "lazy-backend" });
registerLazyBundledSavepointResolver(
  LAZY_RESOLVER_MODULE_TOKEN,
  (candidate) => {
    const target = lazyTargetOf(candidate);
    return target !== undefined && isTargetBundled(target);
  },
  readLazyBundledExecuteStatement,
);

function isGatedSubObjectKey(key: string): boolean {
  return (
    key === "commands" ||
    key === "catalog" ||
    key === "lineage" ||
    key === "recordedTime" ||
    key === "fulltextStrategy" ||
    key === "vectorStrategy" ||
    key === "fenceSql"
  );
}

function wrapGatedMember(
  state: object,
  handler: LazyBackendGateHandler,
  key: string,
  value: unknown,
  target: object,
): unknown {
  if (typeof value === "function") {
    return handler.wrapFunction(
      state,
      key,
      value as (...fnArguments: readonly unknown[]) => unknown,
      target,
    );
  }
  if (typeof value === "object" && value !== null && isGatedSubObjectKey(key)) {
    return handler.wrapObject(state, key, value, target);
  }
  return value;
}

/**
 * Singleton member gate handler attached alongside a per-transaction state
 * object on a lazy transaction backend. Wraps each accessed member once on
 * first read using bitmasks on the lazy target — zero extra wrapper objects,
 * zero per-transaction handler closures, and zero dynamic properties added to
 * wrapped function objects.
 */
export interface LazyBackendGateHandler<State extends object = object> {
  wrapFunction: (
    state: State,
    key: string,
    fn: (...fnArguments: readonly unknown[]) => unknown,
    target: object,
  ) => (...fnArguments: readonly unknown[]) => unknown;
  wrapObject: (
    state: State,
    key: string,
    value: object,
    target: object,
  ) => object;
}

/**
 * Returns an opaque per-shape identity token for a lazy backend built by
 * {@link createLazyBackendFactory}, or `undefined` for any other object. Two
 * lazy backends from the same factory with the same eager-group key set share
 * the exact same token, allowing O(1) prototype cache lookup without
 * enumerating or materializing any member group.
 */
export function getLazyBackendShapeToken(backend: object): object | undefined {
  const target = lazyTargetOf(backend);
  if (target === undefined) return undefined;
  return target[LAZY_STATE]?.meta?.resolveShapeToken(target);
}

/** Returns the gate state attached in place to a lazy backend, if any. */
export function getAttachedLazyBackendGateState(
  backend: object,
): object | undefined {
  const target = lazyTargetOf(backend);
  if (target === undefined) return undefined;
  return target[LAZY_STATE]?.gateState;
}

/**
 * Returns a reusable predicate bound to `backend` that checks whether it has a
 * non-undefined member named `key` WITHOUT materializing a lazy backend's
 * member group or triggering gate wrapping, resolving the lazy target once
 * instead of per member check. Falls back to
 * `Reflect.get(backend, key) !== undefined` on non-lazy backends.
 */
export function createDefinedMemberChecker(
  backend: object,
): (key: string) => boolean {
  const target = lazyTargetOf(backend);
  if (target === undefined) {
    return (key: string) => Reflect.get(backend, key) !== undefined;
  }
  const state = target[LAZY_STATE];
  const meta = state?.meta;
  if (
    state !== undefined &&
    meta !== undefined &&
    state.rawGroups === undefined &&
    (state.flags & FLAG_MUTATED) === 0
  ) {
    const definedKeys = meta.definedKeys;
    const eagerRaw = state.eagerRaw;
    if (eagerRaw === undefined) {
      return (key: string) =>
        definedKeys.has(key) ||
        (Object.hasOwn(target, key) && target[key] !== undefined);
    }
    return (key: string) =>
      definedKeys.has(key) ||
      (Object.hasOwn(eagerRaw, key) ?
        eagerRaw[key] !== undefined
      : Object.hasOwn(target, key) && target[key] !== undefined);
  }
  return (key: string) => {
    if (Object.hasOwn(target, key)) {
      return target[key] !== undefined;
    }
    const currentState = target[LAZY_STATE];
    if (currentState === undefined) return false;
    const eagerRaw = currentState.eagerRaw;
    if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
      return eagerRaw[key] !== undefined;
    }
    const rawGroups = currentState.rawGroups;
    if (rawGroups !== undefined) {
      const index = meta?.groupOfKey.get(key);
      if (index !== undefined) {
        const rawGroup = rawGroups[index];
        if (rawGroup !== undefined) {
          return Object.hasOwn(rawGroup, key) && rawGroup[key] !== undefined;
        }
      }
    }
    return meta?.definedKeys.has(key) === true;
  };
}

/**
 * Marks a lazy backend created by TypeGraph's bundled adapter as bundled in
 * O(1) without allocating closures, enumerating keys, or changing object shape.
 * On the first transaction of a factory (which built non-eager groups eagerly
 * to record its key map), records only factory-owned top-level functions and
 * `commands.execute` at construction — never user/profile sub-objects.
 */
export function markLazyBackendBundled(backend: object): boolean {
  const target = lazyTargetOf(backend);
  const state = target?.[LAZY_STATE];
  if (target === undefined || state === undefined) return false;
  state.flags |= FLAG_BUNDLED;
  if ((state.flags & FLAG_HAS_OWN_MEMBERS) !== 0) {
    const factoryOwnedKeys = state.meta?.factoryOwnedKeys;
    if (factoryOwnedKeys !== undefined) {
      for (const key of factoryOwnedKeys) {
        if (!Object.hasOwn(target, key)) continue;
        const value = target[key];
        if (typeof value === "function") {
          recordBundledMemberFunction(key, value);
        } else if (
          key === "commands" &&
          typeof value === "object" &&
          value !== null
        ) {
          recordBundledMemberValue("commands", value);
        }
      }
    }
  }
  return true;
}

/** Whether any own property on a lazy backend has been assigned, redefined, or deleted. */
export function isLazyBackendMutated(backend: object): boolean {
  const target = lazyTargetOf(backend);
  return target !== undefined && isTargetMutated(target);
}

/**
 * Whether `backend` is an unmutated, immutable bundled lazy backend created by
 * TypeGraph's own adapter factory. Equivalent to checking
 * `isTrustedBundledMember` on factory-owned top-level members (`commands`,
 * `execute`, `executeStatement`, `insertNodeIfAbsent`) because bundled lazy
 * backends reject `set`/`defineProperty`/`delete`/`setPrototypeOf` and never
 * forward user-supplied functions for those members — allowing O(1) checks on
 * the bundled hot path with zero per-write registry calls.
 */
export function isUnmutatedBundledLazyBackend(backend: object): boolean {
  const target = lazyTargetOf(backend);
  return (
    target !== undefined && isTargetBundled(target) && !isTargetMutated(target)
  );
}

/** Only the factory's own command group can wait until the gate's first read.
 * A configurable port supplied by an adapter needs its binding-time snapshot.
 */
export function hasFactoryCommandGroup(backend: object): boolean {
  const target = lazyTargetOf(backend);
  if (target === undefined) return false;
  return target[LAZY_STATE]?.meta?.factoryOwnedKeys.has("commands") === true;
}

/**
 * The member-shape token of `backend` when it is an unmutated, immutable
 * bundled lazy backend ({@link isUnmutatedBundledLazyBackend}), and
 * `undefined` for any other backend: the eligibility decision and the shape
 * it applies to, from one lookup.
 */
export function unmutatedBundledLazyBackendShape(
  backend: object,
): object | undefined {
  const target = lazyTargetOf(backend);
  if (
    target === undefined ||
    !isTargetBundled(target) ||
    isTargetMutated(target)
  ) {
    return undefined;
  }
  return target[LAZY_STATE]?.meta?.resolveShapeToken(target);
}

/** Verifies the gate's derivation and returns its immutable source's shape token. */
export function bundledHeldBindingShape(
  binding: object,
  gate: object,
): object | undefined {
  const source = bundledHeldBindingSource(binding, gate);
  return source === undefined ? undefined : (
      unmutatedBundledLazyBackendShape(source)
    );
}

/** Checks defined members of the exact held source without exposing its functions. */
export function bundledHeldBindingMemberChecker(
  binding: object,
  gate: object,
): ((key: string) => boolean) | undefined {
  const source = bundledHeldBindingSource(binding, gate);
  return source === undefined ? undefined : createDefinedMemberChecker(source);
}

/**
 * Single-lookup fast path for `wrapTransactionWithGate`: inspects `backend`
 * once in `LAZY_TARGETS` and either recognizes an existing gate for the same
 * native transaction, attaches `state` + `handler` in place on an unmutated
 * bundled lazy backend, or reports `"not-lazy"` / `"mutated"` / `"other-gate"`.
 */
export function tryAttachBundledLazyGate<State extends object>(
  backend: object,
  isSameNative: (existingState: object) => boolean,
  canAttachInPlace: () => boolean,
  createState: () => State,
  handler: LazyBackendGateHandler<State>,
): "already-gated" | "attached" | "fallback-bundled" | "fallback-custom" {
  const target = lazyTargetOf(backend);
  if (target === undefined) return "fallback-bundled";
  const lazyState = target[LAZY_STATE];
  if (lazyState === undefined) {
    return isTargetBundled(target) && !isTargetMutated(target) ?
        "fallback-bundled"
      : "fallback-custom";
  }
  const existingState = lazyState.gateState;
  if (existingState !== undefined) {
    return isSameNative(existingState) ? "already-gated" : "fallback-bundled";
  }
  const flags = lazyState.flags;
  if ((flags & FLAG_BUNDLED) === 0 || (flags & FLAG_MUTATED) !== 0) {
    return "fallback-custom";
  }
  if (!Object.isExtensible(target) || !canAttachInPlace()) {
    return "fallback-bundled";
  }
  const state = createState();
  const typedHandler = handler as LazyBackendGateHandler;
  if ((flags & FLAG_HAS_OWN_MEMBERS) !== 0) {
    for (const key of Object.keys(target)) {
      const value = target[key];
      if (
        key === "executeStatement" &&
        typeof value === "function" &&
        !LAZY_CAPTURED_EXECUTE_STATEMENTS.has(target)
      ) {
        LAZY_CAPTURED_EXECUTE_STATEMENTS.set(
          target,
          value as BundledExecuteStatementFunction,
        );
      }
      const wrapped = wrapGatedMember(state, typedHandler, key, value, target);
      if (wrapped === value) continue;
      const descriptor = Object.getOwnPropertyDescriptor(target, key);
      if (descriptor !== undefined && !descriptor.writable) {
        if (!descriptor.configurable) continue;
        Object.defineProperty(target, key, { ...descriptor, value: wrapped });
      } else {
        target[key] = wrapped;
      }
    }
  }
  lazyState.gateState = state;
  lazyState.gateHandler = typedHandler;
  return "attached";
}

/** One bit per group in {@link LazyTargetState.built}. */
const MAX_LAZY_GROUPS = 31;

type LazyFactoryMeta = Readonly<{
  definedKeys: ReadonlySet<string>;
  factoryOwnedKeys: ReadonlySet<string>;
  groupOfKey: ReadonlyMap<string, number>;
  resolveShapeToken: (target: LazyTarget<unknown>) => object;
  readRawMember: (target: LazyTarget<unknown>, key: string) => unknown;
}>;

/** Mutable monomorphic per-transaction lazy state stored under one private symbol. */
interface LazyTargetState<Context> {
  context: Context | undefined;
  hasContext: boolean;
  built: number;
  meta: LazyFactoryMeta | undefined;
  gateState: object | undefined;
  gateHandler: LazyBackendGateHandler | undefined;
  rawGroups: (Record<string, unknown> | undefined)[] | undefined;
  eagerRaw: Record<string, unknown> | undefined;
  eagerKeys: EagerKeysByGroup | undefined;
  flags: number;
  /** The transaction execution of a transaction backend, once minted. */
  execution: object | undefined;
}

/** The private state is absent once every group is built and the object is no longer extensible. */
type LazyTarget<Context> = Record<PropertyKey, unknown> & {
  [LAZY_STATE]?: LazyTargetState<Context>;
};

/** Key strings only, never a member: a recorded map pins no transaction. */
type LazyKeyMap = Readonly<{
  groupOfKey: ReadonlyMap<string, number>;
  /** Each group's keys in build order; empty for an eager group, whose keys are recorded per object. */
  keysOfGroup: readonly (readonly string[])[];
  /** Lazy keys whose recorded member value was not `undefined`. */
  definedKeys: ReadonlySet<string>;
}>;

/** One object's eager-group keys, indexed by group; `undefined` for a lazy group. */
type EagerKeysByGroup = readonly (readonly string[] | undefined)[];

/** The group whose `build` is running, for the re-entrancy refusal; `undefined` when none is. */
let buildingGroupName: string | undefined;

function isPrivateKey(key: PropertyKey): boolean {
  return key === LAZY_STATE || key === LAZY_EXECUTION;
}

function groupAt<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  index: number,
): LazyMemberGroup<Context> {
  const group = groups[index];
  if (group === undefined) {
    throw new CompilerInvariantError(`lazy backend has no group ${index}`);
  }
  return group;
}

function runGroupBuild<Context>(
  group: LazyMemberGroup<Context>,
  context: Context,
): Readonly<Record<string, unknown>> {
  const enclosing = buildingGroupName;
  buildingGroupName = group.name;
  try {
    return group.build(context);
  } finally {
    buildingGroupName = enclosing;
  }
}

function refuseSharedKey<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  key: string,
  indexes: readonly [number, number],
): never {
  const names = indexes
    .toSorted((left, right) => left - right)
    .map((index) => groupAt(groups, index).name);
  throw new CompilerInvariantError(
    `lazy backend key ${key} is returned by groups ${names.join(" and ")}`,
    { key, groups: names },
  );
}

function recordKeyMap<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  builtGroups: readonly Readonly<Record<string, unknown>>[],
): LazyKeyMap {
  const groupOfKey = new Map<string, number>();
  const definedKeys = new Set<string>();
  const keysOfGroup: string[][] = [];
  for (const [index, members] of builtGroups.entries()) {
    const keys = Object.keys(members);
    keysOfGroup.push(keys);
    for (const key of keys) {
      const prior = groupOfKey.get(key);
      if (prior !== undefined) refuseSharedKey(groups, key, [prior, index]);
      groupOfKey.set(key, index);
      if (members[key] !== undefined) definedKeys.add(key);
    }
  }
  return { groupOfKey, keysOfGroup, definedKeys };
}

function defineMembers(
  target: LazyTarget<unknown>,
  members: Readonly<Record<string, unknown>>,
): void {
  const keys = Object.keys(members);
  if (keys.length === 0) return;
  const state = target[LAZY_STATE];
  if (state !== undefined) {
    state.flags |= FLAG_HAS_OWN_MEMBERS;
  }
  for (const key of keys) {
    // A key the caller already assigned keeps the caller's value, as it would
    // on an eagerly built object.
    if (Object.hasOwn(target, key)) continue;
    // Assignment, not defineProperty: it creates the same writable,
    // enumerable, configurable data property, and defining a transaction's
    // ~70 core members through defineProperty measured ~10 µs per write.
    target[key] = members[key];
  }
}

function createLazyHandler<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  keyMap: LazyKeyMap,
): ProxyHandler<LazyTarget<Context>> {
  function captureExecuteStatementBeforeMutation(
    target: LazyTarget<Context>,
  ): void {
    const state = target[LAZY_STATE];
    if (
      state === undefined ||
      (state.flags & (FLAG_BUNDLED | FLAG_MUTATED)) !== FLAG_BUNDLED ||
      LAZY_CAPTURED_EXECUTE_STATEMENTS.has(target)
    ) {
      return;
    }
    if ((state.flags & FLAG_HAS_OWN_MEMBERS) !== 0) {
      const ownValue = target["executeStatement"];
      if (typeof ownValue === "function") {
        LAZY_CAPTURED_EXECUTE_STATEMENTS.set(
          target,
          ownValue as BundledExecuteStatementFunction,
        );
        return;
      }
    }
    const eagerValue = state.eagerRaw?.["executeStatement"];
    if (typeof eagerValue === "function") {
      LAZY_CAPTURED_EXECUTE_STATEMENTS.set(
        target,
        eagerValue as BundledExecuteStatementFunction,
      );
    }
  }

  function recordFactoryOwnedGroupMembers(
    target: LazyTarget<Context>,
    group: LazyMemberGroup<Context>,
    members: Readonly<Record<string, unknown>>,
    onlyKey?: string,
  ): void {
    if (
      (onlyKey === undefined || onlyKey === "executeStatement") &&
      Object.hasOwn(members, "executeStatement") &&
      typeof members["executeStatement"] === "function" &&
      !LAZY_CAPTURED_EXECUTE_STATEMENTS.has(target)
    ) {
      LAZY_CAPTURED_EXECUTE_STATEMENTS.set(
        target,
        members["executeStatement"] as BundledExecuteStatementFunction,
      );
    }
    if (group.factoryOwned !== true) return;
    for (const memberKey of onlyKey === undefined ?
      Object.keys(members)
    : [onlyKey]) {
      const memberValue = members[memberKey];
      if (typeof memberValue === "function") {
        recordBundledMemberFunction(memberKey, memberValue);
      } else if (
        memberKey === "commands" &&
        typeof memberValue === "object" &&
        memberValue !== null
      ) {
        recordBundledMemberValue("commands", memberValue);
      }
    }
  }

  function matchesRecordedGroup(
    index: number,
    keys: readonly string[],
  ): boolean {
    if (keys.length !== keyMap.keysOfGroup[index]?.length) return false;
    // Avoid allocating a callback or iterator for every materialized group.
    let position = 0;
    while (position < keys.length) {
      const key = keys[position++];
      if (key === undefined || keyMap.groupOfKey.get(key) !== index)
        return false;
    }
    return true;
  }

  function buildGroupMembers(
    target: LazyTarget<Context>,
    state: LazyTargetState<Context>,
    index: number,
    key: string,
    stashed?: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>> {
    const group = groupAt(groups, index);
    if (buildingGroupName !== undefined) {
      throw new CompilerInvariantError(
        `lazy backend group ${buildingGroupName} read ${key} while building`,
        { building: buildingGroupName, key, group: group.name },
      );
    }
    if (!state.hasContext) {
      throw new CompilerInvariantError(
        `lazy backend group ${group.name} has no transaction context`,
      );
    }
    const members = stashed ?? runGroupBuild(group, state.context as Context);
    const keys =
      group.eager === true ?
        (state.eagerKeys?.[index] ?? [])
      : Object.keys(members);
    if (
      group.eager === true ?
        !keys.includes(key) || !Object.hasOwn(members, key)
      : !matchesRecordedGroup(index, keys)
    ) {
      throw new CompilerInvariantError(
        `lazy backend group ${group.name} returned a key set that differs from the one recorded`,
        { group: group.name, keys },
      );
    }
    state.built |= 1 << index;
    if ((state.flags & FLAG_BUNDLED) !== 0) {
      if (
        (group.eager !== true || key === "executeStatement") &&
        Object.hasOwn(members, "executeStatement") &&
        typeof members["executeStatement"] === "function" &&
        !LAZY_CAPTURED_EXECUTE_STATEMENTS.has(target)
      ) {
        LAZY_CAPTURED_EXECUTE_STATEMENTS.set(
          target,
          members["executeStatement"] as BundledExecuteStatementFunction,
        );
      }
      // Non-eager top-level functions must belong to a factory-owned group.
      // Eager groups may hold user functions; those remain untrusted. The
      // catalog, lineage, and recorded-time groups carry sub-objects through
      // the gated sub-object path.
      if (group.eager !== true && group.factoryOwned !== true) {
        for (const memberKey of keys) {
          if (typeof members[memberKey] === "function") {
            throw new CompilerInvariantError(
              `bundled lazy backend group ${group.name} returned a top-level function ${memberKey} without factoryOwned: true`,
              { group: group.name, key: memberKey },
            );
          }
        }
      }
      // Record ONLY factory-owned top-level functions and `commands.execute`
      // when an ungated bundled lazy backend materializes a group (e.g.
      // wrapped by `deriveBackend` / user Proxy or inspected directly).
      // Never record sub-objects (`catalog`, `lineage`, `recordedTime`,
      // `fulltextStrategy`, `vectorStrategy`, `fenceSql`) here: bundled
      // strategies and catalog probes register their own functions at
      // construction, and user-supplied bags are never trusted.
      if (state.gateState === undefined) {
        recordFactoryOwnedGroupMembers(
          target,
          group,
          members,
          group.eager === true ? key : undefined,
        );
      }
    }
    return members;
  }

  function hasPendingOrStashed(
    target: LazyTarget<Context>,
    key: PropertyKey,
  ): boolean {
    if (typeof key !== "string") return false;
    const state = target[LAZY_STATE];
    if (state === undefined) return false;
    const eagerRaw = state.eagerRaw;
    if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) return true;
    const index = keyMap.groupOfKey.get(key);
    if (index === undefined) return false;
    if ((state.built & (1 << index)) === 0) return true;
    const rawGroup = state.rawGroups?.[index];
    return rawGroup !== undefined && Object.hasOwn(rawGroup, key);
  }

  function materialize(
    target: LazyTarget<Context>,
    state: LazyTargetState<Context>,
    index: number,
    key: string,
  ): unknown {
    const gateState = state.gateState;
    const eagerRaw = state.eagerRaw;
    if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
      let eagerIndex = -1;
      const eagerKeys = state.eagerKeys;
      if (eagerKeys !== undefined) {
        let position = 0;
        while (position < eagerKeys.length) {
          const eagerKey = eagerKeys[position];
          if (eagerKey?.includes(key) === true) {
            eagerIndex = position;
            break;
          }
          position++;
        }
      }
      if (eagerIndex < 0) {
        throw new CompilerInvariantError(
          `eager lazy backend member ${key} has no owning group`,
        );
      }
      const members = buildGroupMembers(
        target,
        state,
        eagerIndex,
        key,
        eagerRaw,
      );
      const rawValue = members[key];
      const handler = state.gateHandler;
      const value =
        gateState === undefined || handler === undefined ?
          rawValue
        : wrapGatedMember(gateState, handler, key, rawValue, target);
      target[key] = value;
      state.flags |= FLAG_HAS_OWN_MEMBERS;
      return value;
    }
    if (gateState === undefined) {
      // An internal raw read can build and stash a group before this public
      // read. Validate and record those exact factory values through the
      // same construction path as a freshly built group.
      const members = buildGroupMembers(
        target,
        state,
        index,
        key,
        state.rawGroups?.[index],
      );
      defineMembers(target, members);
      return target[key];
    }
    let rawGroups = state.rawGroups;
    let rawGroup = rawGroups?.[index];
    if (rawGroup === undefined) {
      rawGroup = buildGroupMembers(target, state, index, key);
      if (rawGroups === undefined) {
        rawGroups = [];
        state.rawGroups = rawGroups;
      }
      rawGroups[index] = rawGroup;
    }
    if (!Object.hasOwn(rawGroup, key)) return undefined;
    const rawValue = rawGroup[key];
    const handler = state.gateHandler;
    const value =
      handler === undefined ? rawValue : (
        wrapGatedMember(gateState, handler, key, rawValue, target)
      );
    target[key] = value;
    state.flags |= FLAG_HAS_OWN_MEMBERS;
    return value;
  }

  function readMember(target: LazyTarget<Context>, key: PropertyKey): unknown {
    if (Object.hasOwn(target, key)) return target[key];
    if (typeof key !== "string") return target[key];
    const state = target[LAZY_STATE];
    if (state === undefined) return target[key];
    const eagerRaw = state.eagerRaw;
    if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
      return materialize(target, state, -1, key);
    }
    const index = keyMap.groupOfKey.get(key);
    if (index === undefined) return target[key];
    if ((state.built & (1 << index)) === 0) {
      return materialize(target, state, index, key);
    }
    const rawGroup = state.rawGroups?.[index];
    if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
      return materialize(target, state, index, key);
    }
    return target[key];
  }

  function materializeAll(target: LazyTarget<Context>): void {
    captureExecuteStatementBeforeMutation(target);
    const state = target[LAZY_STATE];
    const eagerKeys = state?.eagerKeys;
    for (const [index, recordedKeys] of keyMap.keysOfGroup.entries()) {
      for (const key of eagerKeys?.[index] ?? recordedKeys) {
        readMember(target, key);
      }
    }
    if (state !== undefined) {
      if ((state.flags & FLAG_BUNDLED) !== 0) {
        LAZY_FROZEN_BUNDLED.add(target);
      }
      if ((state.flags & FLAG_MUTATED) !== 0) {
        LAZY_FROZEN_MUTATED.add(target);
      }
      if (eagerKeys !== undefined) {
        LAZY_FROZEN_EAGER_KEYS.set(target, eagerKeys);
      }
      if (state.execution !== undefined) {
        Reflect.defineProperty(target, LAZY_EXECUTION, {
          value: state.execution,
        });
      }
    }
    Reflect.deleteProperty(target, LAZY_STATE);
  }

  return {
    get(target, key, receiver) {
      if (Object.hasOwn(target, key)) {
        return target[key];
      }
      if (typeof key === "string") {
        const state = target[LAZY_STATE];
        if (state !== undefined) {
          const eagerRaw = state.eagerRaw;
          if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
            return materialize(target, state, -1, key);
          }
          const index = keyMap.groupOfKey.get(key);
          if (index !== undefined) {
            if ((state.built & (1 << index)) === 0) {
              return materialize(target, state, index, key);
            }
            const rawGroup = state.rawGroups?.[index];
            if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
              return materialize(target, state, index, key);
            }
          }
        }
      }
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (isPrivateKey(key)) return false;
      return (
        Object.hasOwn(target, key) ||
        hasPendingOrStashed(target, key) ||
        key in target
      );
    },
    ownKeys(target) {
      const eagerKeys =
        target[LAZY_STATE]?.eagerKeys ?? LAZY_FROZEN_EAGER_KEYS.get(target);
      const keys: (string | symbol)[] = [];
      for (const [index, recordedKeys] of keyMap.keysOfGroup.entries()) {
        for (const key of eagerKeys?.[index] ?? recordedKeys) {
          if (Object.hasOwn(target, key) || hasPendingOrStashed(target, key)) {
            keys.push(key);
          }
        }
      }
      const declared = new Set(keys);
      for (const key of Reflect.ownKeys(target)) {
        if (!isPrivateKey(key) && !declared.has(key)) keys.push(key);
      }
      return keys;
    },
    // A pending key reports an accessor descriptor, so an assignment would be
    // refused as a write to a getter without a setter: build the group first.
    set(target, key, value, receiver) {
      const isDirectTarget =
        receiver === target || lazyTargetOf(receiver) === target;
      if (isDirectTarget && isTargetBundled(target)) {
        return false;
      }
      readMember(target, key);
      if (!isDirectTarget) {
        return Reflect.set(target, key, value, receiver);
      }
      captureExecuteStatementBeforeMutation(target);
      const state = target[LAZY_STATE];
      if (state !== undefined && Object.isExtensible(target)) {
        state.flags |= FLAG_MUTATED | FLAG_HAS_OWN_MEMBERS;
      } else {
        LAZY_FROZEN_MUTATED.add(target);
      }
      if (typeof key === "string") {
        const gateState = state?.gateState;
        const handler = state?.gateHandler;
        if (gateState !== undefined && handler !== undefined) {
          const gatedValue = wrapGatedMember(
            gateState,
            handler,
            key,
            value,
            target,
          );
          return Reflect.set(target, key, gatedValue, target);
        }
      }
      return Reflect.set(target, key, value, receiver);
    },
    defineProperty(target, key, descriptor) {
      if (isTargetBundled(target)) {
        return false;
      }
      readMember(target, key);
      captureExecuteStatementBeforeMutation(target);
      const state = target[LAZY_STATE];
      if (state !== undefined && Object.isExtensible(target)) {
        state.flags |= FLAG_MUTATED | FLAG_HAS_OWN_MEMBERS;
      } else if (
        ("value" in descriptor && descriptor.value !== target[key]) ||
        typeof descriptor.get === "function"
      ) {
        LAZY_FROZEN_MUTATED.add(target);
      }
      if (typeof key === "string") {
        const gateState = state?.gateState;
        const handler = state?.gateHandler;
        if (gateState !== undefined && handler !== undefined) {
          if ("value" in descriptor) {
            return Reflect.defineProperty(target, key, {
              ...descriptor,
              value: wrapGatedMember(
                gateState,
                handler,
                key,
                descriptor.value,
                target,
              ),
            });
          }
          if (typeof descriptor.get === "function") {
            const originalGetter = Reflect.get(descriptor, "get") as (
              this: unknown,
            ) => unknown;
            return Reflect.defineProperty(target, key, {
              ...descriptor,
              get(this: unknown) {
                const rawValue: unknown = Reflect.apply(
                  originalGetter,
                  this,
                  [],
                );
                return wrapGatedMember(
                  gateState,
                  handler,
                  key,
                  rawValue,
                  target,
                );
              },
            });
          }
        }
      }
      return Reflect.defineProperty(target, key, descriptor);
    },
    deleteProperty(target, key) {
      if (isTargetBundled(target)) {
        return false;
      }
      readMember(target, key);
      captureExecuteStatementBeforeMutation(target);
      const state = target[LAZY_STATE];
      if (state !== undefined && Object.isExtensible(target)) {
        state.flags |= FLAG_MUTATED;
      } else {
        LAZY_FROZEN_MUTATED.add(target);
      }
      if (typeof key === "string" && state !== undefined) {
        const eagerRaw = state.eagerRaw;
        if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
          Reflect.deleteProperty(eagerRaw, key);
        }
        const index = keyMap.groupOfKey.get(key);
        if (index !== undefined) {
          const rawGroup = state.rawGroups?.[index];
          if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
            Reflect.deleteProperty(rawGroup, key);
          }
        }
      }
      return Reflect.deleteProperty(target, key);
    },
    setPrototypeOf(target, prototype) {
      if (isTargetBundled(target)) {
        return false;
      }
      return Reflect.setPrototypeOf(target, prototype);
    },
    preventExtensions(target) {
      materializeAll(target);
      return Reflect.preventExtensions(target);
    },
    getOwnPropertyDescriptor(target, key) {
      if (isPrivateKey(key)) return;
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (own !== undefined || !hasPendingOrStashed(target, key)) {
        return own;
      }
      return {
        get: () => readMember(target, key),
        enumerable: true,
        configurable: true,
      };
    },
  };
}

/**
 * Runs `build` once per context and returns that result for the context from
 * then on: a prelude several groups of one object share, built by whichever of
 * them is built first. Each memoizer owns a separate private slot on the
 * context. A value can close over that context without rooting a cycle in
 * a long-lived factory's WeakMap.
 */
export function memoizeForContext<Context extends object, Value extends object>(
  build: (context: Context) => Value,
): (context: Context) => Value {
  const cells = createIdentitySlot<{ value: Value | undefined }>();
  return (context) => {
    let cell = cells.get(context);
    if (cell === undefined) {
      cell = { value: undefined };
      cells.set(context, cell);
    }
    // A synchronous reentry shares this cell. The last successful build
    // wins, and a throw never overwrites a completed inner build.
    return (cell.value ??= build(context));
  };
}

/**
 * Builds every group into one plain object, refusing a key two groups return:
 * the eager assembly of the same groups a lazy factory builds on demand.
 */
export function buildBackendMembers<
  Context,
  Groups extends readonly LazyMemberGroup<Context>[],
>(groups: Groups, context: Context): LazyGroupMembers<Groups> {
  const builtGroups = groups.map((group) => runGroupBuild(group, context));
  recordKeyMap(groups, builtGroups);
  const members: Record<PropertyKey, unknown> = {};
  for (const built of builtGroups) defineMembers(members, built);
  return members as LazyGroupMembers<Groups>;
}

/** The group that already put `key` on an object under construction, if any. */
function priorGroupOf(
  keyMap: LazyKeyMap,
  eagerKeys: EagerKeysByGroup,
  eagerRaw: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const lazy = keyMap.groupOfKey.get(key);
  if (lazy !== undefined) return lazy;
  if (eagerRaw === undefined || !Object.hasOwn(eagerRaw, key)) return undefined;
  return eagerKeys.findIndex((keys) => keys?.includes(key) === true);
}

function collectEagerMembers<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  eagerGroupIndexes: readonly number[],
  keyMap: LazyKeyMap,
  state: LazyTargetState<Context>,
  context: Context,
): void {
  if (eagerGroupIndexes.length === 0) return;
  if (eagerGroupIndexes.length === 1) {
    const index = eagerGroupIndexes[0];
    if (index === undefined) return;
    const group = groupAt(groups, index);
    const members = runGroupBuild(group, context);
    const keys = Object.keys(members);
    if (keys.length === 0) return;
    for (const key of keys) {
      const prior = keyMap.groupOfKey.get(key);
      if (prior !== undefined) refuseSharedKey(groups, key, [prior, index]);
    }
    const eagerKeys: (readonly string[] | undefined)[] = [];
    eagerKeys[index] = keys;
    state.eagerKeys = eagerKeys;
    state.eagerRaw = { ...members };
    return;
  }
  const eagerKeys: (readonly string[] | undefined)[] = [];
  let eagerRaw: Record<string, unknown> | undefined;
  for (const index of eagerGroupIndexes) {
    const group = groupAt(groups, index);
    const members = runGroupBuild(group, context);
    const keys = Object.keys(members);
    if (keys.length === 0) continue;
    for (const key of keys) {
      const prior = priorGroupOf(keyMap, eagerKeys, eagerRaw, key);
      if (prior !== undefined) refuseSharedKey(groups, key, [prior, index]);
    }
    eagerKeys[index] = keys;
    if (eagerRaw === undefined) {
      eagerRaw = { ...members };
    } else {
      for (const key of keys) eagerRaw[key] = members[key];
    }
  }
  if (eagerRaw !== undefined) {
    state.eagerKeys = eagerKeys;
    state.eagerRaw = eagerRaw;
  }
}

function createReadRawMember<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  keyMap: LazyKeyMap,
): (lazyTarget: LazyTarget<unknown>, key: string) => unknown {
  return (lazyTarget, key) => {
    const state = lazyTarget[LAZY_STATE];
    if (state === undefined) return;
    const eagerRaw = state.eagerRaw;
    if (eagerRaw !== undefined && Object.hasOwn(eagerRaw, key)) {
      return eagerRaw[key];
    }
    const index = keyMap.groupOfKey.get(key);
    if (index === undefined) return;
    let rawGroups = state.rawGroups;
    let rawGroup = rawGroups?.[index];
    if (rawGroup !== undefined) {
      return rawGroup[key];
    }
    if ((state.built & (1 << index)) !== 0) {
      return Object.hasOwn(lazyTarget, key) ? lazyTarget[key] : undefined;
    }
    const group = groupAt(groups, index);
    if (!state.hasContext) return;
    rawGroup = runGroupBuild(group, state.context as Context);
    state.built |= 1 << index;
    if (rawGroups === undefined) {
      rawGroups = [];
      state.rawGroups = rawGroups;
    }
    rawGroups[index] = rawGroup;
    return rawGroup[key];
  };
}

/**
 * Built once per connection. `groups` may close over connection constants only;
 * the context reaches a group only as `build`'s argument.
 *
 * The first object builds every group eagerly and records which group returns
 * each key; every later object builds a group on the first read of any of its
 * keys. A group never reads the object while it builds, and returns the same
 * key set for every context unless it is declared `eager`.
 */
export function createLazyBackendFactory<Context, Backend extends object>(
  groups: readonly LazyMemberGroup<Context>[],
): (context: Context) => Backend {
  if (groups.length > MAX_LAZY_GROUPS) {
    throw new CompilerInvariantError(
      `a lazy backend supports at most ${MAX_LAZY_GROUPS} groups`,
      { groups: groups.map((group) => group.name) },
    );
  }
  const allGroupsBuilt = 2 ** groups.length - 1;
  let eagerGroupsBuilt = 0;
  const eagerGroupIndexes: number[] = [];
  for (const [index, group] of groups.entries()) {
    if (group.eager === true) {
      eagerGroupsBuilt |= 1 << index;
      eagerGroupIndexes.push(index);
    }
  }
  const shapeTokens = new Map<string, object>();
  const resolveShapeToken = (target: LazyTarget<unknown>): object => {
    let shapeSignature = "";
    if (eagerGroupsBuilt !== 0) {
      const eagerKeys = target[LAZY_STATE]?.eagerKeys;
      if (eagerKeys !== undefined) {
        for (const groupKeys of eagerKeys) {
          if (groupKeys !== undefined && groupKeys.length > 0) {
            shapeSignature =
              shapeSignature === "" ?
                groupKeys.length === 1 ?
                  (groupKeys[0] ?? "")
                : groupKeys.join(",")
              : `${shapeSignature}|${groupKeys.join(",")}`;
          }
        }
      }
    }
    let shapeToken = shapeTokens.get(shapeSignature);
    if (shapeToken === undefined) {
      shapeToken = Object.create(null) as object;
      shapeTokens.set(shapeSignature, shapeToken);
    }
    return shapeToken;
  };
  let recorded:
    | Readonly<{
        keyMap: LazyKeyMap;
        meta: LazyFactoryMeta;
        handler: ProxyHandler<LazyTarget<Context>>;
      }>
    | undefined;

  return (context) => {
    const state: LazyTargetState<Context> = {
      context,
      hasContext: true,
      built: eagerGroupsBuilt,
      meta: recorded?.meta,
      gateState: undefined,
      gateHandler: undefined,
      rawGroups: undefined,
      eagerRaw: undefined,
      eagerKeys: undefined,
      flags: 0,
      execution: undefined,
    };
    const target: LazyTarget<Context> = {
      [LAZY_STATE]: state,
    };
    if (recorded === undefined) {
      const builtGroups = groups.map((group) =>
        group.eager === true ? {} : runGroupBuild(group, context),
      );
      const keyMap = recordKeyMap(groups, builtGroups);
      const factoryOwnedKeys = new Set<string>();
      for (const [index, group] of groups.entries()) {
        if (group.factoryOwned !== true) continue;
        for (const key of keyMap.keysOfGroup[index] ?? []) {
          factoryOwnedKeys.add(key);
        }
      }
      const meta: LazyFactoryMeta = {
        definedKeys: keyMap.definedKeys,
        factoryOwnedKeys,
        groupOfKey: keyMap.groupOfKey,
        resolveShapeToken,
        readRawMember: createReadRawMember(groups, keyMap),
      };
      recorded = {
        keyMap,
        meta,
        handler: createLazyHandler(groups, keyMap),
      };
      state.meta = meta;
      state.rawGroups = builtGroups.map((members, index) =>
        groups[index]?.eager === true ? undefined : { ...members },
      );
      for (const members of builtGroups) defineMembers(target, members);
      state.built = allGroupsBuilt;
    }
    collectEagerMembers(
      groups,
      eagerGroupIndexes,
      recorded.keyMap,
      state,
      context,
    );
    // Every member is reached through the handler's traps, which keep a plain
    // object's own-key semantics, so the proxy has the backend's shape.
    const proxy = new Proxy(target, recorded.handler) as unknown as Backend;
    LAZY_TARGETS.set(proxy, target);
    return proxy;
  };
}
