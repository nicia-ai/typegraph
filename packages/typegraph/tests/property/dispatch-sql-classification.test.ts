/**
 * `classifyDispatchSql` decides each physical statement's dispatch kind
 * (read, control or effect) from its leading keyword. These properties check
 * it against an independent statement of that rule: skip leading characters
 * at or below the space, take the leading run of ASCII letters, upper-case
 * it, and look it up.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  classifyDispatchSql,
  type DispatchKind,
} from "../../src/backend/transaction-gate";
import { propertyRuns } from "./run-budget";

const CONTROL_WORDS = new Set([
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
]);

const KEYWORDS = [
  "SELECT",
  ...CONTROL_WORDS,
  "INSERT",
  "UPDATE",
  "DELETE",
  "WITH",
  "SELECTED",
  "SAVE",
  "BEGINS",
  "COMMITTED",
  "ROLL",
  "RELEASED",
  "REPLACE",
  "SET",
  "S",
  "B",
  "C",
  "R",
] as const;

function referenceKind(sqlText: string): DispatchKind {
  let start = 0;
  while (start < sqlText.length && (sqlText.codePointAt(start) ?? 0) <= 32) {
    start += 1;
  }
  const word = /^[A-Za-z]*/u.exec(sqlText.slice(start))?.[0] ?? "";
  const upper = word.toUpperCase();
  if (upper === "SELECT") return "read";
  return CONTROL_WORDS.has(upper) ? "control" : "effect";
}

function randomCase(word: string, flips: readonly boolean[]): string {
  return Array.from({ length: word.length }, (_, index) =>
    flips[index] === true ?
      word.charAt(index).toLowerCase()
    : word.charAt(index),
  ).join("");
}

const leadingSpace = fc
  .array(fc.constantFrom(" ", "\t", "\n", "\r", "\u0000"), { maxLength: 4 })
  .map((characters) => characters.join(""));

const tail = fc.oneof(
  fc.constant(""),
  fc.constantFrom(" ", "(", ";", "_", "1", "x", "é", "\u{1F600}"),
  fc.string({ maxLength: 12 }),
);

const keywordStatement = fc
  .tuple(
    leadingSpace,
    fc.constantFrom(...KEYWORDS),
    fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
    tail,
  )
  .map(
    ([space, keyword, flips, rest]) =>
      `${space}${randomCase(keyword, flips)}${rest}`,
  );

describe("classifyDispatchSql", () => {
  it("classifies a statement by its leading keyword, as the reference rule does", () => {
    fc.assert(
      fc.property(keywordStatement, (sqlText) => {
        expect(classifyDispatchSql(sqlText)).toBe(referenceKind(sqlText));
      }),
      { numRuns: propertyRuns({ ci: 5000, local: 5000 }) },
    );
  });

  it("agrees with the reference rule on arbitrary text", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 24 }), (sqlText) => {
        expect(classifyDispatchSql(sqlText)).toBe(referenceKind(sqlText));
      }),
      { numRuns: propertyRuns({ ci: 5000, local: 5000 }) },
    );
  });

  it("classifies the statements TypeGraph sends", () => {
    expect(
      [
        "SELECT * FROM t",
        "  select 1",
        "BEGIN IMMEDIATE",
        "COMMIT",
        "ROLLBACK TO SAVEPOINT sp",
        'SAVEPOINT "sp"',
        "RELEASE sp",
        'INSERT INTO "t" VALUES (?)',
        "UPDATE t SET x = ?",
        "DELETE FROM t",
        "WITH x AS (SELECT 1) SELECT * FROM x",
        "",
      ].map((sqlText) => classifyDispatchSql(sqlText)),
    ).toEqual([
      "read",
      "read",
      "control",
      "control",
      "control",
      "control",
      "control",
      "effect",
      "effect",
      "effect",
      "effect",
      "effect",
    ]);
  });
});
