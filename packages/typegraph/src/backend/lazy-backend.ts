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
 * key before and after it is built. A built member is memoized on the
 * object, so `tx.member === tx.member`.
 *
 * Mutation keeps a plain object's semantics by building first: assigning or
 * deleting a member builds its group, and `Object.preventExtensions` (so
 * `Object.freeze` and `Object.seal`) builds every group, then drops the
 * transaction context, before the object stops being extensible.
 */
import { CompilerInvariantError } from "../errors";

/** One group: today's construction call for a set of members, run with one transaction's context. */
export type LazyMemberGroup<Context> = Readonly<{
  name: string;
  build: (context: Context) => Readonly<Record<string, unknown>>;
}>;

const LAZY_CONTEXT = Symbol("lazyBackendContext");
const LAZY_BUILT_GROUPS = Symbol("lazyBackendBuiltGroups");

/** One bit per group in {@link LAZY_BUILT_GROUPS}. */
const MAX_LAZY_GROUPS = 31;

/** The private state is absent once every group is built and the object is no longer extensible. */
type LazyTarget<Context> = Record<PropertyKey, unknown> & {
  [LAZY_CONTEXT]?: Context;
  [LAZY_BUILT_GROUPS]?: number;
};

/** Key strings only, never a member: a recorded map pins no transaction. */
type LazyKeyMap = Readonly<{
  groupOfKey: ReadonlyMap<string, number>;
  keyCountOfGroup: readonly number[];
  /** Every mapped key, in recording order. */
  keys: readonly string[];
}>;

/** The group whose `build` is running, for the re-entrancy refusal; `undefined` when none is. */
let buildingGroupName: string | undefined;

function isPrivateKey(key: PropertyKey): boolean {
  return key === LAZY_CONTEXT || key === LAZY_BUILT_GROUPS;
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

function recordKeyMap<Context>(
  groups: readonly LazyMemberGroup<Context>[],
  builtGroups: readonly Readonly<Record<string, unknown>>[],
): LazyKeyMap {
  const groupOfKey = new Map<string, number>();
  const keyCountOfGroup: number[] = [];
  for (const [index, members] of builtGroups.entries()) {
    const keys = Object.keys(members);
    keyCountOfGroup.push(keys.length);
    for (const key of keys) {
      const prior = groupOfKey.get(key);
      if (prior !== undefined) {
        const names = [
          groupAt(groups, prior).name,
          groupAt(groups, index).name,
        ];
        throw new CompilerInvariantError(
          `lazy backend key ${key} is returned by groups ${names.join(" and ")}`,
          { key, groups: names },
        );
      }
      groupOfKey.set(key, index);
    }
  }
  return { groupOfKey, keyCountOfGroup, keys: [...groupOfKey.keys()] };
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
): ProxyHandler<LazyTarget<Context>> {
  function pendingGroupOf(
    target: LazyTarget<Context>,
    key: PropertyKey,
  ): number | undefined {
    if (typeof key !== "string") return undefined;
    const index = keyMap.groupOfKey.get(key);
    const built = target[LAZY_BUILT_GROUPS];
    if (index === undefined || built === undefined) return undefined;
    return (built & (1 << index)) === 0 ? index : undefined;
  }

  function materialize(
    target: LazyTarget<Context>,
    index: number,
    key: string,
  ): unknown {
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
      keys.length !== keyMap.keyCountOfGroup[index] ||
      keys.some((member) => keyMap.groupOfKey.get(member) !== index)
    ) {
      throw new CompilerInvariantError(
        `lazy backend group ${group.name} returned a key set that differs from the one recorded`,
        { group: group.name, keys },
      );
    }
    target[LAZY_BUILT_GROUPS] = built | (1 << index);
    defineMembers(target, members);
    return target[key];
  }

  function readMember(target: LazyTarget<Context>, key: PropertyKey): unknown {
    const index = pendingGroupOf(target, key);
    return index === undefined || typeof key !== "string" ?
        target[key]
      : materialize(target, index, key);
  }

  function materializeAll(target: LazyTarget<Context>): void {
    for (const key of keyMap.keys) readMember(target, key);
    Reflect.deleteProperty(target, LAZY_CONTEXT);
    Reflect.deleteProperty(target, LAZY_BUILT_GROUPS);
  }

  return {
    get(target, key, receiver) {
      if (!Object.hasOwn(target, key)) {
        const index = pendingGroupOf(target, key);
        if (index !== undefined)
          return materialize(target, index, key as string);
      }
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (isPrivateKey(key)) return false;
      return pendingGroupOf(target, key) !== undefined || key in target;
    },
    ownKeys(target) {
      const keys: (string | symbol)[] = [];
      for (const key of keyMap.keys) {
        if (
          Object.hasOwn(target, key) ||
          pendingGroupOf(target, key) !== undefined
        ) {
          keys.push(key);
        }
      }
      for (const key of Reflect.ownKeys(target)) {
        if (isPrivateKey(key)) continue;
        if (typeof key === "string" && keyMap.groupOfKey.has(key)) continue;
        keys.push(key);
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
      return Reflect.deleteProperty(target, key);
    },
    preventExtensions(target) {
      materializeAll(target);
      return Reflect.preventExtensions(target);
    },
    getOwnPropertyDescriptor(target, key) {
      if (isPrivateKey(key)) return;
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (own !== undefined || pendingGroupOf(target, key) === undefined) {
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
 * Built once per connection. `groups` may close over connection constants only;
 * the context reaches a group only as `build`'s argument.
 *
 * The first object builds every group eagerly and records which group returns
 * each key; every later object builds a group on the first read of any of its
 * keys. A group never reads the object while it builds, and returns the same
 * key set for every context.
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
  let handler: ProxyHandler<LazyTarget<Context>> | undefined;

  return (context) => {
    const target = {
      [LAZY_CONTEXT]: context,
      [LAZY_BUILT_GROUPS]: 0,
    } as LazyTarget<Context>;
    if (handler === undefined) {
      const builtGroups = groups.map((group) => runGroupBuild(group, context));
      handler = createLazyHandler(groups, recordKeyMap(groups, builtGroups));
      for (const members of builtGroups) defineMembers(target, members);
      target[LAZY_BUILT_GROUPS] = allGroupsBuilt;
    }
    // Every member is reached through the handler's traps, which keep a plain
    // object's own-key semantics, so the proxy has the backend's shape.
    return new Proxy(target, handler) as unknown as Backend;
  };
}
