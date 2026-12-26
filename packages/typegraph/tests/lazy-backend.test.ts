import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  buildBackendMembers,
  createLazyBackendFactory,
  type LazyMemberGroup,
  memoizeForContext,
} from "../src/backend/lazy-backend";
import { CompilerInvariantError } from "../src/errors";

type Members = Record<string, unknown>;

type TestContext = Readonly<{
  label: string;
  /** The object under construction; `undefined` until the factory returned it. */
  self: () => Members | undefined;
}>;

function countingGroups(
  shape: Readonly<Record<string, readonly string[]>>,
): Readonly<{
  groups: readonly LazyMemberGroup<TestContext>[];
  builds: Map<string, number>;
}> {
  const builds = new Map<string, number>();
  const groups = Object.entries(shape).map(([name, keys]) => ({
    name,
    build: (context: TestContext) => {
      builds.set(name, (builds.get(name) ?? 0) + 1);
      return Object.fromEntries(
        keys.map((key) => [key, () => `${context.label}:${key}`]),
      );
    },
  }));
  return { groups, builds };
}

function createObject(
  factory: (context: TestContext) => Members,
  label: string,
): Members {
  const holder: { created?: Members } = {};
  holder.created = factory({ label, self: () => holder.created });
  return holder.created;
}

function freshPair(): Readonly<{
  eager: Members;
  lazy: Members;
  builds: Map<string, number>;
}> {
  const { groups, builds } = countingGroups({
    first: ["a", "b"],
    second: ["c"],
  });
  const factory = createLazyBackendFactory<TestContext, Members>(groups);
  const eager = createObject(factory, "eager");
  builds.clear();
  return { eager, lazy: createObject(factory, "lazy"), builds };
}

function defined(): string {
  return "defined";
}

function assigned(): string {
  return "assigned";
}

describe("lazy backend", () => {
  it("materializes a group once", () => {
    const { groups, builds } = countingGroups({
      first: ["a", "b"],
      second: ["c"],
    });
    const factory = createLazyBackendFactory<TestContext, Members>(groups);
    createObject(factory, "eager");
    builds.clear();

    const lazy = createObject(factory, "lazy");
    const firstRead = lazy["a"];
    const secondRead = lazy["a"];
    const sibling = lazy["b"];

    console.log("builds after reading a, a, b:", Object.fromEntries(builds));
    expect(builds.get("first")).toBe(1);
    expect(builds.get("second")).toBeUndefined();
    expect(firstRead).toBe(secondRead);
    expect((sibling as () => string)()).toBe("lazy:b");
  });

  it("reports every member as an own enumerable key without materializing", () => {
    const { groups, builds } = countingGroups({
      first: ["a", "b"],
      second: ["c"],
      third: ["d", "e"],
    });
    const factory = createLazyBackendFactory<TestContext, Members>(groups);
    const eager = createObject(factory, "eager");
    builds.clear();
    const lazy = createObject(factory, "lazy");

    const forInKeys = (target: Members): string[] => {
      const keys: string[] = [];
      for (const key in target) keys.push(key);
      return keys;
    };
    const enumerable = (target: Members) =>
      Object.keys(eager).map(
        (key) => Object.getOwnPropertyDescriptor(target, key)?.enumerable,
      );

    console.log(
      "eager keys:",
      Object.keys(eager),
      "lazy keys:",
      Object.keys(lazy),
    );
    expect(Object.keys(lazy)).toEqual(Object.keys(eager));
    expect(Reflect.ownKeys(lazy)).toEqual(Reflect.ownKeys(eager));
    expect(forInKeys(lazy)).toEqual(forInKeys(eager));
    expect(Object.keys(eager).map((key) => key in lazy)).toEqual(
      Object.keys(eager).map(() => true),
    );
    expect(enumerable(lazy)).toEqual(enumerable(eager));
    expect(Object.getPrototypeOf(lazy)).toBe(Object.prototype);
    expect(builds.size).toBe(0);
  });

  it("a group never reads a sibling while building", () => {
    const groupShape = fc
      .array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 })
      .chain((sizes) => {
        const keys = sizes.flatMap((size, group) =>
          Array.from({ length: size }, (_, index) => `g${group}k${index}`),
        );
        return fc.record({
          sizes: fc.constant(sizes),
          siblings: fc.array(fc.constantFrom(...keys), {
            minLength: keys.length,
            maxLength: keys.length,
          }),
          order: fc.shuffledSubarray(keys, {
            minLength: keys.length,
            maxLength: keys.length,
          }),
        });
      });

    fc.assert(
      fc.property(groupShape, ({ sizes, siblings, order }) => {
        const firstKeyOfGroup = sizes.map((_, group) =>
          sizes.slice(0, group).reduce((sum, size) => sum + size, 0),
        );
        const groups = sizes.map((size, group) => ({
          name: `g${group}`,
          build: (context: TestContext) =>
            Object.fromEntries(
              Array.from({ length: size }, (_, index) => {
                const sibling = siblings[(firstKeyOfGroup[group] ?? 0) + index];
                return [
                  `g${group}k${index}`,
                  // Reads its sibling only when called, never while building.
                  () => typeof context.self()?.[sibling ?? ""],
                ];
              }),
            ),
        }));
        const factory = createLazyBackendFactory<TestContext, Members>(groups);
        createObject(factory, "eager");
        const lazy = createObject(factory, "lazy");
        for (const key of order) {
          const member = lazy[key] as () => string;
          expect(member()).toBe("function");
        }
        expect(Object.keys(lazy).toSorted()).toEqual(order.toSorted());
      }),
      { numRuns: 200 },
    );

    const seeded = createLazyBackendFactory<TestContext, Members>([
      {
        name: "reader",
        // Reads its sibling while building: refused on a lazy object.
        build: (context) => ({ read: context.self()?.["target"] }),
      },
      { name: "sibling", build: () => ({ target: () => "target" }) },
    ]);
    createObject(seeded, "eager");
    const lazy = createObject(seeded, "lazy");
    let refusal: unknown;
    try {
      void lazy["read"];
    } catch (error) {
      refusal = error;
    }
    console.log("seeded refusal:", (refusal as Error | undefined)?.message);
    expect(refusal).toBeInstanceOf(CompilerInvariantError);
    expect((refusal as Error).message).toBe(
      "lazy backend group reader read target while building",
    );
  });

  it("a key returned by two groups is refused at recording", () => {
    const { groups } = countingGroups({ first: ["a", "b"], second: ["b"] });
    const factory = createLazyBackendFactory<TestContext, Members>(groups);
    expect(() => createObject(factory, "eager")).toThrow(
      expect.objectContaining({
        name: "CompilerInvariantError",
        message: "lazy backend key b is returned by groups first and second",
      }),
    );
  });

  it("builds an eager group for every object, whose key set may vary by context", () => {
    const { groups, builds } = countingGroups({ first: ["a"] });
    const varying: LazyMemberGroup<TestContext> = {
      name: "varying",
      eager: true,
      build: (context) =>
        context.label === "with-extra" ? { extra: () => "extra" } : {},
    };
    const factory = createLazyBackendFactory<TestContext, Members>([
      ...groups,
      varying,
    ]);
    const recording = createObject(factory, "recording");
    builds.clear();
    const withExtra = createObject(factory, "with-extra");

    console.log("keys:", Object.keys(recording), Object.keys(withExtra));
    expect(Object.keys(recording)).toEqual(["a"]);
    expect(Object.keys(withExtra)).toEqual(["a", "extra"]);
    expect(builds.get("first")).toBeUndefined();
  });

  it("refuses a key returned by an eager group and a lazy one", () => {
    const { groups } = countingGroups({ first: ["a"] });
    const factory = createLazyBackendFactory<TestContext, Members>([
      ...groups,
      { name: "eagerA", eager: true, build: () => ({ a: () => "eager" }) },
    ]);
    expect(() => createObject(factory, "recording")).toThrow(
      expect.objectContaining({
        name: "CompilerInvariantError",
        message: "lazy backend key a is returned by groups first and eagerA",
      }),
    );
  });

  it("refuses a key two eager groups return on any object", () => {
    const factory = createLazyBackendFactory<TestContext, Members>([
      { name: "eagerA", eager: true, build: () => ({ a: () => "eagerA" }) },
      {
        name: "eagerB",
        eager: true,
        build: (context) =>
          context.label === "colliding" ? { a: () => "eagerB" } : {},
      },
    ]);
    const recording = createObject(factory, "recording");

    console.log("recording keys:", Object.keys(recording));
    expect(() => createObject(factory, "colliding")).toThrow(
      expect.objectContaining({
        name: "CompilerInvariantError",
        message: "lazy backend key a is returned by groups eagerA and eagerB",
      }),
    );
  });

  it.each([
    { order: "eager before lazy", eagerFirst: true },
    { order: "lazy before eager", eagerFirst: false },
  ])(
    "refuses a key an eager group shares with a lazy one on any object ($order)",
    ({ eagerFirst }) => {
      const lazyGroup: LazyMemberGroup<TestContext> = {
        name: "lazyGroup",
        build: () => ({ a: () => "lazy" }),
      };
      const eagerGroup: LazyMemberGroup<TestContext> = {
        name: "eagerGroup",
        eager: true,
        build: (context) =>
          context.label === "colliding" ? { a: () => "eager" } : {},
      };
      const groups =
        eagerFirst ? [eagerGroup, lazyGroup] : [lazyGroup, eagerGroup];
      const factory = createLazyBackendFactory<TestContext, Members>(groups);
      createObject(factory, "recording");

      expect(() => createObject(factory, "colliding")).toThrow(
        expect.objectContaining({
          name: "CompilerInvariantError",
          message: `lazy backend key a is returned by groups ${groups.map((group) => group.name).join(" and ")}`,
        }),
      );
    },
  );

  it("enumerates an eager group between lazy ones in declared order", () => {
    const { groups } = countingGroups({ first: ["a", "b"], last: ["c"] });
    const [first, last] = groups;
    if (first === undefined || last === undefined) throw new Error("groups");
    const ordered: readonly LazyMemberGroup<TestContext>[] = [
      first,
      { name: "middle", eager: true, build: () => ({ m: () => "middle" }) },
      last,
    ];
    const holder: { assembled?: Members } = {};
    holder.assembled = buildBackendMembers(ordered, {
      label: "assembled",
      self: () => holder.assembled,
    });
    const assembled = holder.assembled;
    const factory = createLazyBackendFactory<TestContext, Members>(ordered);
    const recording = createObject(factory, "recording");
    const lazy = createObject(factory, "lazy");
    const lazyReadLast = createObject(factory, "read-last");
    void lazyReadLast["c"];

    console.log("assembled keys:", Reflect.ownKeys(assembled));
    console.log("recording keys:", Reflect.ownKeys(recording));
    console.log("lazy keys:", Reflect.ownKeys(lazy));
    console.log("read-last keys:", Reflect.ownKeys(lazyReadLast));
    expect(Reflect.ownKeys(assembled)).toEqual(["a", "b", "m", "c"]);
    expect(Reflect.ownKeys(recording)).toEqual(Reflect.ownKeys(assembled));
    expect(Reflect.ownKeys(lazy)).toEqual(Reflect.ownKeys(assembled));
    expect(Reflect.ownKeys(lazyReadLast)).toEqual(Reflect.ownKeys(assembled));
    expect(Reflect.ownKeys(Object.freeze(lazy))).toEqual(
      Reflect.ownKeys(assembled),
    );
  });

  it("shares one memoized prelude among an object's groups, and builds one per object", () => {
    const preludeLabels: string[] = [];
    const preludeOf = memoizeForContext((context: TestContext) => {
      preludeLabels.push(context.label);
      return { label: context.label };
    });
    const factory = createLazyBackendFactory<TestContext, Members>([
      { name: "first", build: (context) => ({ a: preludeOf(context) }) },
      { name: "second", build: (context) => ({ b: preludeOf(context) }) },
    ]);
    createObject(factory, "recording");
    const lazy = createObject(factory, "lazy");
    const firstPrelude = lazy["a"];
    const secondPrelude = lazy["b"];

    console.log("prelude builds:", preludeLabels);
    expect(secondPrelude).toBe(firstPrelude);
    expect(preludeLabels).toEqual(["recording", "lazy"]);
  });

  it("keeps the lazy proxy and its self-referencing prelude out of weak maps", () => {
    const prelude = memoizeForContext((context: object) => ({ context }));
    const factory = createLazyBackendFactory([
      {
        name: "node",
        build: (context: object) => ({ node: prelude(context) }),
      },
    ]);
    factory({});
    const context = {};
    const writes = vi.spyOn(WeakMap.prototype, "set");
    try {
      const lazy = factory(context);
      Reflect.get(lazy, "node");
      const keys = writes.mock.calls.map(([key]) => key);
      expect(keys).not.toContain(context);
      expect(keys).not.toContain(lazy);
    } finally {
      writes.mockRestore();
    }
  });

  it("builds a prelude even when a value is inherited", () => {
    const built = { label: "local" };
    const prelude = memoizeForContext(() => built);
    const context = Object.freeze({});
    expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
    let result: typeof built;
    try {
      Object.defineProperty(Object.prototype, "value", {
        configurable: true,
        value: { label: "inherited" },
      });
      result = prelude(context);
    } finally {
      Reflect.deleteProperty(Object.prototype, "value");
    }
    expect(result).toBe(built);
    expect(prelude(context)).toBe(built);
  });

  it("keeps each prelude private to its memoizer and exact context", () => {
    const context = Object.freeze({});
    const first = memoizeForContext(() => ({}));
    const second = memoizeForContext(() => ({}));
    const value = first(context);
    expect(first(context)).toBe(value);
    expect(second(context)).not.toBe(value);
    expect(first(new Proxy(context, {}))).not.toBe(value);
    expect(first(Object.create(context) as object)).not.toBe(value);
    expect(Reflect.ownKeys(context)).toEqual([]);
  });

  it.each([false, true])(
    "keeps the last successful prelude through synchronous reentry (outer throws %s)",
    (failOuter) => {
      const context = {};
      const inner = {};
      const outer = {};
      const failure = new Error("outer failed");
      let builds = 0;
      const read = memoizeForContext((current: object): object => {
        builds++;
        if (builds > 1) return inner;
        expect(read(current)).toBe(inner);
        if (failOuter) throw failure;
        return outer;
      });
      let result: unknown;
      try {
        result = read(context);
      } catch (error) {
        result = error;
      }
      expect(result).toBe(failOuter ? failure : outer);
      expect(read(context)).toBe(failOuter ? inner : outer);
      expect(builds).toBe(2);
    },
  );

  it("forwards primitive receivers to a setter without granting direct access", () => {
    const { lazy } = freshPair();
    const seen: unknown[] = [];
    Object.defineProperty(lazy, "extra", {
      set(this: unknown) {
        seen.push(this);
      },
    });
    for (const receiver of [false, 0, "", Symbol("receiver"), undefined]) {
      expect(Reflect.set(lazy, "extra", "value", receiver)).toBe(true);
      expect(seen.at(-1)).toBe(receiver);
    }
  });

  describe("keeps a plain object's reflection and mutation semantics", () => {
    it("freezes with every member built", () => {
      const { eager, lazy } = freshPair();
      Object.freeze(lazy);
      console.log("frozen keys:", Reflect.ownKeys(lazy));
      expect(Object.isFrozen(lazy)).toBe(true);
      expect(Reflect.ownKeys(lazy)).toEqual(Reflect.ownKeys(eager));
      expect((lazy["c"] as () => string)()).toBe("lazy:c");
    });

    it("stops being extensible with every member built", () => {
      const { eager, lazy, builds } = freshPair();
      Object.preventExtensions(lazy);
      console.log(
        "builds after preventExtensions:",
        Object.fromEntries(builds),
      );
      expect(Object.isExtensible(lazy)).toBe(false);
      expect(Reflect.ownKeys(lazy)).toEqual(Reflect.ownKeys(eager));
      expect(builds).toEqual(
        new Map([
          ["first", 1],
          ["second", 1],
        ]),
      );
    });

    it("forgets a deleted member that was never built", () => {
      const { lazy } = freshPair();
      expect(delete lazy["a"]).toBe(true);
      console.log("keys after delete:", Object.keys(lazy));
      expect("a" in lazy).toBe(false);
      expect(lazy["a"]).toBeUndefined();
      expect(Object.keys(lazy)).toEqual(["b", "c"]);
      expect((lazy["b"] as () => string)()).toBe("lazy:b");
      expect("a" in lazy).toBe(false);
    });

    it("keeps a defined or assigned member over its group's build", () => {
      const { lazy } = freshPair();
      Object.defineProperty(lazy, "a", {
        value: defined,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      lazy["c"] = assigned;
      void lazy["b"];
      expect(lazy["a"]).toBe(defined);
      expect(lazy["c"]).toBe(assigned);
      expect(Object.keys(lazy)).toEqual(["a", "b", "c"]);
    });
  });
});
