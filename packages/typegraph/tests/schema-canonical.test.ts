/**
 * Unit tests for schema/canonical.ts (sortedReplacer + canonicalEqual).
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  canonicalEqual,
  canonicalJson,
  sortedReplacer,
} from "../src/schema/canonical";

describe("sortedReplacer", () => {
  it("sorts object keys lexicographically", () => {
    const input = { z: 1, a: 2, m: 3 };
    const output = JSON.stringify(input, sortedReplacer);
    expect(output).toBe('{"a":2,"m":3,"z":1}');
  });

  it("sorts nested object keys recursively", () => {
    const input = { z: { y: 2, a: 1 }, a: 1 };
    const output = JSON.stringify(input, sortedReplacer);
    expect(output).toBe('{"a":1,"z":{"a":1,"y":2}}');
  });

  it("preserves array order", () => {
    const input = { items: [3, 1, 2] };
    const output = JSON.stringify(input, sortedReplacer);
    expect(output).toBe('{"items":[3,1,2]}');
  });

  it("does not reorder objects nested inside arrays", () => {
    // Object keys inside arrays still get sorted, but array order is preserved.
    const input = { items: [{ z: 1, a: 2 }, { b: 3 }] };
    const output = JSON.stringify(input, sortedReplacer);
    expect(output).toBe('{"items":[{"a":2,"z":1},{"b":3}]}');
  });
});

describe("canonicalEqual", () => {
  it("returns true for equivalent objects with different key orders", () => {
    const a = { ui: { icon: "x", title: "y" }, audit: { pii: false } };
    const b = { audit: { pii: false }, ui: { title: "y", icon: "x" } };
    expect(canonicalEqual(a, b)).toBe(true);
  });

  it("returns false when values differ", () => {
    const a = { count: 1 };
    const b = { count: 2 };
    expect(canonicalEqual(a, b)).toBe(false);
  });

  it("returns false when arrays have different orders", () => {
    expect(canonicalEqual([1, 2, 3], [3, 2, 1])).toBe(false);
  });

  it("treats two undefined inputs as equal", () => {
    expect(canonicalEqual(undefined, undefined)).toBe(true);
  });

  it("compares primitives by value", () => {
    expect(canonicalEqual("hello", "hello")).toBe(true);
    expect(canonicalEqual(42, 42)).toBe(true);
    expect(canonicalEqual(true, true)).toBe(true);
  });

  it("compares what toJSON returns, not the elements of an array that has one", () => {
    const converted = Object.assign([1], { toJSON: () => "a" });
    expect(canonicalEqual([1], converted)).toBe(false);
    expect(canonicalEqual(converted, [1])).toBe(false);
    expect(canonicalEqual({ list: converted }, { list: "a" })).toBe(true);
  });

  it("answers what comparing the canonical texts answers", () => {
    // Values `JSON.stringify` keeps, converts and drops, few enough of each
    // that two draws often agree.
    const leaf = fc.constantFrom<unknown>(
      "a",
      "null",
      0,
      -0,
      1,
      Number.NaN,
      true,
      false,
      undefined,
      // eslint-disable-next-line unicorn/no-null -- a JSON value
      null,
      new Date(0),
      new Date(0).toISOString(),
      { toJSON: () => "a" },
      Object.assign([1], { toJSON: () => "a" }),
    );
    const { value } = fc.letrec<{ value: unknown }>((tie) => ({
      value: fc.oneof(
        { maxDepth: 3, withCrossShrink: true },
        leaf,
        fc.array(tie("value"), { maxLength: 3 }),
        // A hole, which serializes as `null`.
        fc.array(tie("value"), { maxLength: 2 }).map((items) => {
          const sparse = [...items];
          sparse.length += 1;
          return sparse;
        }),
        fc.dictionary(fc.constantFrom("a", "b", "__proto__"), tie("value")),
      ),
    }));
    const outcomes = new Set<boolean>();
    fc.assert(
      fc.property(value, value, (left, right) => {
        for (const other of [right, reversedCopy(left)]) {
          const expected = canonicalJson(left) === canonicalJson(other);
          outcomes.add(expected);
          expect(canonicalEqual(left, other)).toBe(expected);
        }
      }),
      { numRuns: 3000 },
    );
    expect(outcomes).toEqual(new Set([true, false]));
  });

  it("serializes nothing to find two plain values equal", () => {
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      expect(
        canonicalEqual(
          { a: [1, { b: "x" }], c: "y" },
          { c: "y", a: [1, { b: "x" }] },
        ),
      ).toBe(true);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });
});

/** `value` rebuilt with its keys in the opposite order. */
function reversedCopy(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Object.hasOwn(value, "toJSON") ? value : (
        value.map((item) => reversedCopy(item))
      );
  }
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Date || Object.hasOwn(value, "toJSON")) return value;
  return Object.fromEntries(
    Object.entries(value)
      .toReversed()
      .map(([key, member]) => [key, reversedCopy(member)]),
  );
}
