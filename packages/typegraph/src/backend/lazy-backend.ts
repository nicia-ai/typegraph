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
import { BUNDLED_TRANSACTION_BASE_KEY } from "./native-transaction-handle";

/** One group: today's construction call for a set of members, run with one transaction's context. */
export type LazyMemberGroup<Context> = Readonly<{
  name: string;
  /**
   * Built for every object before it is returned. Only for a group whose key
   * set depends on the object's context, which no recorded key map can hold.
   */
  eager?: true;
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

const LAZY_CONTEXT = Symbol("lazyBackendContext");
const LAZY_BUILT_GROUPS = Symbol("lazyBackendBuiltGroups");
const LAZY_META = Symbol("lazyBackendMeta");
const LAZY_GATE_STATE = Symbol("lazyBackendGateState");
const LAZY_GATE_HANDLER = Symbol("lazyBackendGateHandler");
const LAZY_RAW_GROUPS = Symbol("lazyBackendRawGroups");
const LAZY_TARGETS = new WeakMap<object, LazyTarget<unknown>>();

function isGatedSubObjectKey(key: string): boolean {
  return (
    key === "commands" ||
    key === "catalog" ||
    key === "lineage" ||
    key === "recordedTime"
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
  const target = LAZY_TARGETS.get(backend);
  if (target === undefined) return undefined;
  return target[LAZY_META]?.resolveShapeToken(target);
}

/** Returns the gate state attached in place to a lazy backend, if any. */
export function getAttachedLazyBackendGateState(
  backend: object,
): object | undefined {
  return LAZY_TARGETS.get(backend)?.[LAZY_GATE_STATE];
}

/**
 * Checks whether `backend` has a non-undefined member named `key` WITHOUT
 * materializing a lazy backend's member group or triggering gate wrapping.
 * Falls back to `Reflect.get(backend, key) !== undefined` on non-lazy backends.
 */
export function hasDefinedBackendMember(backend: object, key: string): boolean {
  const target = LAZY_TARGETS.get(backend);
  if (target === undefined) {
    return Reflect.get(backend, key) !== undefined;
  }
  if (Object.hasOwn(target, key)) {
    return target[key] !== undefined;
  }
  const rawGroups = target[LAZY_RAW_GROUPS];
  if (rawGroups !== undefined) {
    const meta = target[LAZY_META];
    const index = meta?.groupOfKey.get(key);
    if (index !== undefined) {
      const rawGroup = rawGroups[index];
      if (rawGroup !== undefined) {
        return Object.hasOwn(rawGroup, key) && rawGroup[key] !== undefined;
      }
    }
  }
  return target[LAZY_META]?.definedKeys.has(key) === true;
}

/**
 * Returns a reusable {@link hasDefinedBackendMember} predicate bound to
 * `backend`, resolving the lazy target once instead of per member check.
 */
export function createDefinedMemberChecker(
  backend: object,
): (key: string) => boolean {
  const target = LAZY_TARGETS.get(backend);
  if (target === undefined) {
    return (key: string) => Reflect.get(backend, key) !== undefined;
  }
  const meta = target[LAZY_META];
  return (key: string) => {
    if (Object.hasOwn(target, key)) {
      return target[key] !== undefined;
    }
    const rawGroups = target[LAZY_RAW_GROUPS];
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
 * Attaches `state` and singleton `handler` directly to a lazy backend's
 * underlying target in O(1). Returns `true` if `backend` is a lazy backend.
 */
export function attachLazyBackendGate<State extends object>(
  backend: object,
  state: State,
  handler: LazyBackendGateHandler<State>,
): boolean {
  const target = LAZY_TARGETS.get(backend);
  if (target === undefined || !Object.isExtensible(target)) return false;
  const typedHandler = handler as LazyBackendGateHandler;
  // Wrap any already-present own members (typically only eager `executeRaw`)
  // in place so every own property on `target` is guaranteed gated and the
  // hot `get` trap can return `target[key]` directly without per-read checks.
  for (const key of Object.keys(target)) {
    const value = target[key];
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
  target[LAZY_GATE_STATE] = state;
  target[LAZY_GATE_HANDLER] = typedHandler;
  return true;
}

/** One bit per group in {@link LAZY_BUILT_GROUPS}. */
const MAX_LAZY_GROUPS = 31;

type LazyFactoryMeta = Readonly<{
  definedKeys: ReadonlySet<string>;
  groupOfKey: ReadonlyMap<string, number>;
  resolveShapeToken: (target: object) => object;
}>;

/** The private state is absent once every group is built and the object is no longer extensible. */
type LazyTarget<Context> = Record<PropertyKey, unknown> & {
  [LAZY_CONTEXT]?: Context;
  [LAZY_BUILT_GROUPS]?: number;
  [LAZY_META]?: LazyFactoryMeta;
  [LAZY_GATE_STATE]?: object | undefined;
  [LAZY_GATE_HANDLER]?: LazyBackendGateHandler | undefined;
  [LAZY_RAW_GROUPS]?: (Record<string, unknown> | undefined)[] | undefined;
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
  return (
    key === LAZY_CONTEXT ||
    key === LAZY_BUILT_GROUPS ||
    key === LAZY_META ||
    key === LAZY_GATE_STATE ||
    key === LAZY_GATE_HANDLER ||
    key === LAZY_RAW_GROUPS ||
    key === BUNDLED_TRANSACTION_BASE_KEY
  );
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
  target: Record<PropertyKey, unknown>,
  members: Readonly<Record<string, unknown>>,
): void {
  for (const key of Object.keys(members)) {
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
  eagerKeysOfTarget: WeakMap<object, EagerKeysByGroup>,
): ProxyHandler<LazyTarget<Context>> {
  function buildGroupMembers(
    target: LazyTarget<Context>,
    index: number,
    key: string,
  ): Readonly<Record<string, unknown>> {
    const group = groupAt(groups, index);
    if (buildingGroupName !== undefined) {
      throw new CompilerInvariantError(
        `lazy backend group ${buildingGroupName} read ${key} while building`,
        { building: buildingGroupName, key, group: group.name },
      );
    }
    const context = target[LAZY_CONTEXT];
    const built = target[LAZY_BUILT_GROUPS];
    if (!(LAZY_CONTEXT in target) || built === undefined) {
      throw new CompilerInvariantError(
        `lazy backend group ${group.name} has no transaction context`,
      );
    }
    const members = runGroupBuild(group, context as Context);
    const keys = Object.keys(members);
    if (
      keys.length !== keyMap.keysOfGroup[index]?.length ||
      keys.some((member) => keyMap.groupOfKey.get(member) !== index)
    ) {
      throw new CompilerInvariantError(
        `lazy backend group ${group.name} returned a key set that differs from the one recorded`,
        { group: group.name, keys },
      );
    }
    target[LAZY_BUILT_GROUPS] = built | (1 << index);
    return members;
  }

  function hasPendingOrStashed(
    target: LazyTarget<Context>,
    key: PropertyKey,
  ): boolean {
    if (typeof key !== "string") return false;
    const index = keyMap.groupOfKey.get(key);
    const built = target[LAZY_BUILT_GROUPS];
    if (index === undefined || built === undefined) return false;
    if ((built & (1 << index)) === 0) return true;
    const rawGroup = target[LAZY_RAW_GROUPS]?.[index];
    return rawGroup !== undefined && Object.hasOwn(rawGroup, key);
  }

  function materialize(
    target: LazyTarget<Context>,
    index: number,
    key: string,
  ): unknown {
    const state = target[LAZY_GATE_STATE];
    if (state === undefined) {
      const members = buildGroupMembers(target, index, key);
      defineMembers(target, members);
      return target[key];
    }
    let rawGroups = target[LAZY_RAW_GROUPS];
    let rawGroup = rawGroups?.[index];
    if (rawGroup === undefined) {
      rawGroup = buildGroupMembers(target, index, key);
      if (rawGroups === undefined) {
        rawGroups = [];
        target[LAZY_RAW_GROUPS] = rawGroups;
      }
      rawGroups[index] = rawGroup;
    }
    if (!Object.hasOwn(rawGroup, key)) return undefined;
    const rawValue = rawGroup[key];
    const handler = target[LAZY_GATE_HANDLER];
    const value =
      handler === undefined ? rawValue : (
        wrapGatedMember(state, handler, key, rawValue, target)
      );
    target[key] = value;
    return value;
  }

  function readMember(target: LazyTarget<Context>, key: PropertyKey): unknown {
    if (Object.hasOwn(target, key)) return target[key];
    if (typeof key !== "string") return target[key];
    const index = keyMap.groupOfKey.get(key);
    const built = target[LAZY_BUILT_GROUPS];
    if (index === undefined || built === undefined) return target[key];
    if ((built & (1 << index)) === 0) {
      return materialize(target, index, key);
    }
    const rawGroup = target[LAZY_RAW_GROUPS]?.[index];
    if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
      return materialize(target, index, key);
    }
    return target[key];
  }

  function materializeAll(target: LazyTarget<Context>): void {
    for (const keys of keyMap.keysOfGroup) {
      for (const key of keys) {
        readMember(target, key);
      }
    }
    Reflect.deleteProperty(target, LAZY_CONTEXT);
    Reflect.deleteProperty(target, LAZY_BUILT_GROUPS);
    Reflect.deleteProperty(target, LAZY_META);
    Reflect.deleteProperty(target, LAZY_GATE_STATE);
    Reflect.deleteProperty(target, LAZY_GATE_HANDLER);
    Reflect.deleteProperty(target, LAZY_RAW_GROUPS);
  }

  return {
    get(target, key, receiver) {
      if (Object.hasOwn(target, key)) return target[key];
      if (typeof key === "string") {
        const index = keyMap.groupOfKey.get(key);
        const built = target[LAZY_BUILT_GROUPS];
        if (index !== undefined && built !== undefined) {
          if ((built & (1 << index)) === 0) {
            return materialize(target, index, key);
          }
          const rawGroup = target[LAZY_RAW_GROUPS]?.[index];
          if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
            return materialize(target, index, key);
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
      const eagerKeys = eagerKeysOfTarget.get(target);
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
      readMember(target, key);
      return Reflect.set(target, key, value, receiver);
    },
    deleteProperty(target, key) {
      readMember(target, key);
      if (typeof key === "string") {
        const index = keyMap.groupOfKey.get(key);
        if (index !== undefined) {
          const rawGroup = target[LAZY_RAW_GROUPS]?.[index];
          if (rawGroup !== undefined && Object.hasOwn(rawGroup, key)) {
            Reflect.deleteProperty(rawGroup, key);
          }
        }
      }
      return Reflect.deleteProperty(target, key);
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
 * them is built first. Held weakly, so it never outlives its context.
 */
export function memoizeForContext<Context extends object, Value extends object>(
  build: (context: Context) => Value,
): (context: Context) => Value {
  const values = new WeakMap<Context, Value>();
  return (context) => {
    const memoized = values.get(context);
    if (memoized !== undefined) return memoized;
    const value = build(context);
    values.set(context, value);
    return value;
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
function priorGroupOf<Context>(
  keyMap: LazyKeyMap,
  eagerKeys: EagerKeysByGroup,
  target: LazyTarget<Context>,
  key: string,
): number | undefined {
  const lazy = keyMap.groupOfKey.get(key);
  if (lazy !== undefined || !Object.hasOwn(target, key)) return lazy;
  return eagerKeys.findIndex((keys) => keys?.includes(key) === true);
}

function defineEagerMembers<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  keyMap: LazyKeyMap,
  target: LazyTarget<Context>,
  context: Context,
): EagerKeysByGroup {
  const eagerKeys: (readonly string[] | undefined)[] = [];
  for (const [index, group] of groups.entries()) {
    if (group.eager !== true) continue;
    const members = runGroupBuild(group, context);
    const keys = Object.keys(members);
    for (const key of keys) {
      const prior = priorGroupOf(keyMap, eagerKeys, target, key);
      if (prior !== undefined) refuseSharedKey(groups, key, [prior, index]);
    }
    eagerKeys[index] = keys;
    defineMembers(target, members);
  }
  return eagerKeys;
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
  const eagerKeysOfTarget = new WeakMap<object, EagerKeysByGroup>();
  for (const [index, group] of groups.entries()) {
    if (group.eager === true) eagerGroupsBuilt |= 1 << index;
  }
  const shapeTokens = new Map<string, object>();
  const resolveShapeToken = (target: object): object => {
    let shapeSignature = "";
    if (eagerGroupsBuilt !== 0) {
      const eagerKeys = eagerKeysOfTarget.get(target);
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
    const target = {
      [LAZY_CONTEXT]: context,
      [LAZY_BUILT_GROUPS]: eagerGroupsBuilt,
      [LAZY_META]: recorded?.meta,
      [LAZY_GATE_STATE]: undefined,
      [LAZY_GATE_HANDLER]: undefined,
      [LAZY_RAW_GROUPS]: undefined,
    } as LazyTarget<Context>;
    if (recorded === undefined) {
      const builtGroups = groups.map((group) =>
        group.eager === true ? {} : runGroupBuild(group, context),
      );
      const keyMap = recordKeyMap(groups, builtGroups);
      const meta: LazyFactoryMeta = {
        definedKeys: keyMap.definedKeys,
        groupOfKey: keyMap.groupOfKey,
        resolveShapeToken,
      };
      recorded = {
        keyMap,
        meta,
        handler: createLazyHandler(groups, keyMap, eagerKeysOfTarget),
      };
      target[LAZY_META] = meta;
      for (const members of builtGroups) defineMembers(target, members);
      target[LAZY_BUILT_GROUPS] = allGroupsBuilt;
    }
    const eagerKeys = defineEagerMembers(
      groups,
      recorded.keyMap,
      target,
      context,
    );
    if (eagerGroupsBuilt !== 0) eagerKeysOfTarget.set(target, eagerKeys);
    // Every member is reached through the handler's traps, which keep a plain
    // object's own-key semantics, so the proxy has the backend's shape.
    const proxy = new Proxy(target, recorded.handler) as unknown as Backend;
    LAZY_TARGETS.set(proxy, target);
    return proxy;
  };
}
