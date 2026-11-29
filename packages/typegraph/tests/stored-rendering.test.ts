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
 * primitive still renders as the primitive it holds and no method of the
 * value itself runs.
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

  it("control: still renders a boxed primitive as the primitive, running none of its own methods", () => {
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const boxedNumber = new Number(5);
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const boxedText = new String("text");
    // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
    const boxedFlag = new Boolean(false);
    let ownCalls = 0;
    for (const boxed of [boxedNumber, boxedText, boxedFlag]) {
      for (const name of ["valueOf", "toString"]) {
        Object.defineProperty(boxed, name, {
          value: () => {
            ownCalls += 1;
            return "caller";
          },
        });
      }
    }
    const rendering = renderStoredValue({
      count: boxedNumber,
      label: boxedText,
      nested: { flag: boxedFlag },
    });
    expect({ ownCalls, rendered: rendering.value }).toEqual({
      ownCalls: 0,
      rendered: { count: 5, label: "text", nested: { flag: false } },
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
    ).toEqual(["at", "label"]);
    expect(heldAnObjectValue({ ...props }, "at")).toBe(false);
  });
});
