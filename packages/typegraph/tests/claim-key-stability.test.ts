/**
 * `claimKeyIsRepresentationStable`: which schema positions key every value one
 * way whether the key owner is handed a write's parse output or the row read
 * back from storage. The uniqueness claim audit judges a constraint only when
 * every field passes, so a false "stable" makes the repair call a valid claim
 * stale, and a schema it cannot walk must still terminate.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { claimKeyIsRepresentationStable } from "../src/constraints/claim-key";

type TreeNode = Readonly<{ label: string; children: readonly TreeNode[] }>;

/** A recursive object whose recursion runs through a getter, not `z.lazy()`. */
const Tree: z.ZodType<TreeNode> = z.object({
  label: z.string(),
  get children() {
    return z.array(Tree);
  },
});

describe("claimKeyIsRepresentationStable", () => {
  it.each([
    ["a string", z.string()],
    ["a date", z.date()],
    ["a nullable date", z.date().nullable()],
    ["a date or null", z.union([z.date(), z.null()])],
    ["a date or number", z.union([z.date(), z.number()])],
    ["a piped date", z.string().pipe(z.coerce.date())],
    ["a lazy date", z.lazy(() => z.date())],
    [
      "a fixed-literal default object",
      z
        .object({ zeta: z.literal("z"), a: z.literal("a") })
        .default({ a: "a", zeta: "z" }),
    ],
    [
      "objects a discriminator tells apart",
      z.union([
        z.object({ type: z.literal("a"), x: z.string() }),
        z.object({ type: z.literal("b"), y: z.string() }),
      ]),
    ],
    ["an array of dates", z.array(z.date())],
    ["a getter-recursive object", Tree],
  ])("judges %s stable", (_label, schema) => {
    expect(claimKeyIsRepresentationStable(schema)).toBe(true);
  });

  it.each([
    ["a date or string", z.union([z.date(), z.string()])],
    ["a lazy date or string", z.union([z.lazy(() => z.date()), z.string()])],
    ["a record", z.record(z.string(), z.string())],
    ["a loose object", z.looseObject({ a: z.string() })],
    ["a transform", z.string().transform((value) => value.toUpperCase())],
    ["a tuple", z.tuple([z.string(), z.number()])],
    [
      "objects no discriminator tells apart",
      z.union([
        z.object({ a: z.string(), b: z.string() }),
        z.object({ b: z.string(), a: z.string() }),
      ]),
    ],
    ["an array of date-or-string", z.array(z.union([z.date(), z.string()]))],
  ])("judges %s unstable", (_label, schema) => {
    expect(claimKeyIsRepresentationStable(schema)).toBe(false);
  });
});
