import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  createLazyBackendFactory,
  type LazyMemberGroup,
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
