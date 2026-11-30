import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { getDialect } from "../src/query/dialect";
import {
  decimalTextsDenoteOneValue,
  isRepresentableNumericText,
} from "../src/query/dialect/numeric-conversion";

describe("isRepresentableNumericText", () => {
  // Every case was checked against PostgreSQL 18's numeric input (PGlite):
  // the accepted ones cast, the refused ones raise 22P02 or 22003.
  it("accepts decimal text within NUMERIC's 131072 integer and 16383 fraction digits", () => {
    const accepted = [
      "0",
      "-0",
      "0.000",
      "1",
      "-12.5",
      "1e39",
      "1e9999",
      "-1e-400",
      `1${"0".repeat(131_071)}`,
      `0.${"0".repeat(16_382)}1`,
      "1e131071",
      "1e-16383",
      "12.5e131070",
      `0.${"0".repeat(16_383)}`,
      `1.${"0".repeat(16_383)}`,
      "0e-16383",
      "0.00e-16381",
      "1.5e-16382",
      "0e200000",
      "0e999999999",
      "1e+5",
    ];
    expect(
      accepted.filter((text) => !isRepresentableNumericText(text)),
    ).toEqual([]);
  });

  it("refuses text past either bound, counting every written fraction digit, and text that is not decimal", () => {
    const refused = [
      `1${"0".repeat(131_072)}`,
      `0.${"0".repeat(16_383)}1`,
      "1e131072",
      "1e-16384",
      "1e200000",
      "-1e-20000",
      // A scale counts every written fraction digit, a zero's and trailing
      // zeros included, less the exponent.
      `0.${"0".repeat(20_000)}`,
      `0.${"0".repeat(16_384)}`,
      `1.${"0".repeat(16_384)}`,
      "0e-20000",
      "0e-16384",
      "0.00e-16382",
      "1.5e-16383",
      "15e-16384",
      "0.1e131073",
      "10e131071",
      // The input bounds an exponent before it reads the digits.
      "0e1073741824",
      "0e99999999999999999999",
      "NaN",
      "Infinity",
      " 1",
      "1 ",
      "0x10",
      "",
      "-",
      ".",
    ];
    expect(refused.filter((text) => isRepresentableNumericText(text))).toEqual(
      [],
    );
  });
});

describe("decimalTextsDenoteOneValue", () => {
  it("equates the spellings of one decimal value and nothing else", () => {
    const equal: readonly (readonly [string, string])[] = [
      ["1", "1.0"],
      ["1", "1.000e0"],
      ["1e+21", "1000000000000000000000"],
      ["1.5e-7", "0.00000015"],
      ["-0.5", "-.50"],
      ["0", "0.000"],
      ["0", "-0"],
      ["120", "1.2e2"],
    ];
    const different: readonly (readonly [string, string])[] = [
      ["9223372036854775808", "9223372036854775807"],
      ["0.1", "0.1000000000000000055511151231257827"],
      ["1", "-1"],
      ["10", "1"],
      ["Infinity", "Infinity"],
      ["NaN", "NaN"],
      ["", ""],
    ];
    expect(
      equal.filter(([left, right]) => !decimalTextsDenoteOneValue(left, right)),
    ).toEqual([]);
    expect(
      different.filter(([left, right]) =>
        decimalTextsDenoteOneValue(left, right),
      ),
    ).toEqual([]);
  });

  it("equates a double's shortest text with a respelling, and not with its neighbour's", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (double) => {
          const text = String(double);
          const [mantissa = "", exponent = "0"] = text.split("e");
          // A trailing fraction zero and a written exponent change no value.
          const respelled = `${mantissa}${mantissa.includes(".") ? "0" : ".0"}e${exponent}`;
          const neighbour = String(
            double === Number.MAX_VALUE ?
              -Number.MAX_VALUE
            : double + Math.max(Math.abs(double) * Number.EPSILON, 5e-324),
          );
          expect({
            respelled: decimalTextsDenoteOneValue(text, respelled),
            neighbour: decimalTextsDenoteOneValue(text, neighbour),
          }).toEqual({ respelled: true, neighbour: false });
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("numberCursorKey.carries", () => {
  it("accepts a key a cursor's number binds exactly and refuses one it does not, per dialect", () => {
    const postgres = getDialect("postgres").numberCursorKey.carries;
    const sqlite = getDialect("sqlite").numberCursorKey.carries;
    // PostgreSQL binds the shortest decimal text, compared as numeric.
    expect([
      postgres(0, "0"),
      postgres(1, "1.0"),
      postgres(0.30000000000000004, "0.30000000000000004"),
      postgres(10 ** 17 + 16, "100000000000000020"),
      postgres(2 ** 63, "9223372036854775807"),
      postgres(0.1, "0.1000000000000000055511151231257827"),
      postgres(Number.POSITIVE_INFINITY, `1${"0".repeat(400)}`),
    ]).toEqual([true, true, true, true, false, false, false]);
    // SQLite binds the double, compared with the INTEGER exactly.
    expect([
      sqlite(0, "0"),
      sqlite(5, "5"),
      sqlite(-(2 ** 53), "-9007199254740992"),
      sqlite(2 ** 63, "9223372036854775807"),
      sqlite(10 ** 17 + 16, "100000000000000020"),
      sqlite(1.5, "1"),
    ]).toEqual([true, true, true, false, false, false]);
  });
});
