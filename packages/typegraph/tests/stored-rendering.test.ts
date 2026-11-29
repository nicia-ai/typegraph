/**
 * The stored rendering decides a boxed primitive without an exception on the
 * ordinary path.
 *
 * The brand check of a boxed `Number`, `String` or `Boolean` calls each
 * prototype's own `valueOf` and catches the `TypeError` it throws for any
 * other object. Run on every object, it threw three exceptions per plain
 * props object and array, on every write: a 20,000-row `bulkInsert` took six
 * times as long. Only an object that is neither plain nor an array is a
 * candidate now, so a plain value is never brand-checked, while a boxed
 * primitive is still recognised and returned as given, for `JSON.stringify`
 * to coerce exactly as it always has.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  heldAnObjectValue,
  renderStoredValue,
} from "../src/utils/stored-rendering";

/** Counts every call of the three brand-checking `valueOf`s. */
function spyBrandChecks() {
  return [
    vi.spyOn(Number.prototype, "valueOf"),
    vi.spyOn(String.prototype, "valueOf"),
    vi.spyOn(Boolean.prototype, "valueOf"),
  ] as const;
}

function callCount(spies: ReturnType<typeof spyBrandChecks>): number {
  return spies.reduce((total, spy) => total + spy.mock.calls.length, 0);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the stored rendering", () => {
  it("brand-checks no plain object or array", () => {
    const props = {
      title: "plain",
      nested: { list: [1, { deep: [true, "x"] }], empty: {} },
      bare: Object.assign(Object.create(null) as object, { a: [{}] }),
      at: new Date("2024-01-02T03:04:05.678Z"),
    };
    const spies = spyBrandChecks();
    const rendering = renderStoredValue(props);
    expect({
      brandChecks: callCount(spies),
      rendered: rendering.value,
    }).toEqual({
      brandChecks: 0,
      rendered: {
        title: "plain",
        nested: { list: [1, { deep: [true, "x"] }], empty: {} },
        bare: { a: [{}] },
        at: "2024-01-02T03:04:05.678Z",
      },
    });
  });

  it("returns a boxed primitive as given, so JSON writes it through its own coercion", () => {
    // Main stored and keyed a boxed primitive as `JSON.stringify` coerces it:
    // a `Number` through its own `valueOf`, a `String` through its own
    // `toString`. Rendered as the primitive it boxed, a `valueOf` that rounds
    // stored the unrounded number and a `toString` that trims the untrimmed
    // text, and a legacy claim no longer refused its duplicate.
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const rounded = Object.defineProperty(new Number(12.345), "valueOf", {
      value: () => 12.35,
    });
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const trimmed = Object.defineProperty(new String("hello "), "toString", {
      value: () => "hello",
    });
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const flag = new Boolean(false);

    const big = new Object(7n);
    const rendering = renderStoredValue({
      count: rounded,
      label: trimmed,
      nested: { flag, big },
    });
    const rendered = rendering.value as Readonly<{
      count: unknown;
      label: unknown;
      nested: Readonly<{ flag: unknown; big: unknown }>;
    }>;
    expect({
      count: rendered.count === rounded,
      label: rendered.label === trimmed,
      flag: rendered.nested.flag === flag,
      big: rendered.nested.big === big,
      json: JSON.stringify({ count: rendered.count, label: rendered.label }),
    }).toEqual({
      count: true,
      label: true,
      flag: true,
      big: true,
      json: '{"count":12.35,"label":"hello"}',
    });
  });

  it("records the top-level properties that held an object it rendered as a primitive", () => {
    const rendering = renderStoredValue({
      at: new Date("2024-01-02T03:04:05.678Z"),
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      label: new String("text"),
      text: "2024-01-02T03:04:05.678Z",
      nested: { at: new Date("2024-01-02T03:04:05.678Z") },
    });
    const props = rendering.value as Record<string, unknown>;
    expect(
      ["at", "label", "text", "nested"].filter((property) =>
        heldAnObjectValue(props, property),
      ),
    ).toEqual(["at"]);
    expect(heldAnObjectValue({ ...props }, "at")).toBe(false);
  });
});
