/**
 * `claimKeyIsRepresentationStable`: which schema positions key every value one
 * way whether the key owner is handed a write's parse output or the row read
 * back from storage. The uniqueness claim audit judges a constraint only when
 * every field passes, so a false "stable" makes the audit call a valid claim
 * stale. The judgement is an allowlist: a shape it does not name is unstable,
 * and a schema it cannot walk must still terminate. `kindSchemaCanRewriteValues`
 * says which kind schemas make every constraint of the kind unaudited.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  claimKeyIsRepresentationStable,
  kindSchemaCanRewriteValues,
} from "../src/constraints/claim-key";

type TreeNode = Readonly<{ label: string; children: readonly TreeNode[] }>;

/** A recursive object whose recursion runs through a getter, not `z.lazy()`. */
const Tree: z.ZodType<TreeNode> = z.object({
  label: z.string(),
  get children() {
    return z.array(Tree);
  },
});

type Nested = string | readonly Nested[];
/** A recursive array through `z.lazy()`. */
const NestedStrings: z.ZodType<Nested> = z.lazy(() =>
  z.union([z.string(), z.array(NestedStrings)]),
);

describe("claimKeyIsRepresentationStable", () => {
  it.each([
    ["a string", z.string()],
    ["an email", z.email()],
    ["a uuid", z.uuid()],
    ["an int", z.int()],
    [
      "a string under every non-rewriting check",
      z
        .string()
        .min(1)
        .max(64)
        .length(8)
        .regex(/a/)
        .startsWith("a")
        .endsWith("a")
        .includes("a")
        .lowercase()
        .uppercase()
        .check(z.describe("d"), z.meta({ id: "m" })),
    ],
    [
      "a number under every non-rewriting check",
      z.number().int().min(0).max(9).gt(-1).lt(10).multipleOf(1),
    ],
    ["an array with a length check", z.array(z.number()).min(1).max(3)],
    ["a number", z.number()],
    ["a boolean", z.boolean()],
    ["a literal", z.literal(["a", 1, true])],
    ["an enum", z.enum(["a", "b"])],
    ["a date", z.date()],
    ["a coerced date", z.coerce.date()],
    ["a nullable date", z.date().nullable()],
    ["an optional, read-only date", z.date().optional().readonly()],
    ["a date or null", z.union([z.date(), z.null()])],
    ["a date or number", z.union([z.date(), z.number()])],
    [
      "a nested date-or-number union",
      z.union([z.union([z.date(), z.number()]), z.boolean()]),
    ],
    [
      "a date beside a union of number and boolean",
      z.union([z.date(), z.union([z.number(), z.boolean()])]),
    ],
    ["a date with a prefault", z.date().prefault(new Date(0))],
    ["an array of dates", z.array(z.date())],
    ["an array of date-or-string", z.array(z.union([z.date(), z.string()]))],
    ["an array of arrays", z.array(z.array(z.number()))],
    [
      "a number with a prefault factory",
      z.number().prefault(() => Number.POSITIVE_INFINITY),
    ],
  ])("judges %s stable", (_label, schema) => {
    expect(claimKeyIsRepresentationStable(schema)).toBe(true);
  });

  it.each([
    ["a date or string", z.union([z.date(), z.string()])],
    ["a date or enum", z.union([z.date(), z.enum(["a"])])],
    [
      "a nested date union beside a string",
      z.union([z.union([z.date(), z.number()]), z.string()]),
    ],
    // The walk filters a valueless branch only at the union it walks, so a
    // nested one lets its whole branch hold stored ISO text as text.
    [
      "a date beside a nested union holding null",
      z.union([z.date(), z.union([z.null(), z.number()])]),
    ],
    [
      "a date union beside a nested union holding an optional null",
      z.union([
        z.union([z.date(), z.coerce.date().optional()]),
        z.union([z.null().optional(), z.number()]),
      ]),
    ],
    [
      "a date union with an overwrite",
      z.union([z.date(), z.number()]).overwrite((value) => value),
    ],
    ["a lazy date", z.lazy(() => z.date())],
    ["a lazy recursive array", NestedStrings],
    ["a piped date", z.string().pipe(z.coerce.date())],
    ["a date with a catch", z.date().catch(new Date(0))],
    ["a bigint", z.bigint()],
    ["a record", z.record(z.string(), z.string())],
    ["an object", z.object({ a: z.string() })],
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
    ["an array of objects", z.array(z.object({ a: z.string() }))],
    [
      "a string default holding an object",
      z.string().default({ a: "x" } as unknown as string),
    ],
    ["a loose object", z.looseObject({ a: z.string() })],
    // A default create keys `Infinity`; JSON stores `null`.
    [
      "a nullable number with a non-finite default",
      z.number().nullable().default(Number.POSITIVE_INFINITY),
    ],
    ["a number with a NaN default", z.number().default(Number.NaN)],
    [
      "an array of numbers with a non-finite default",
      z.array(z.number()).default([Number.NEGATIVE_INFINITY]),
    ],
    // The default is returned unparsed: a create keys the string unquoted,
    // the stored row reads it back as a date, quoted.
    [
      "a date with a string default",
      z.date().default("2024-01-02T03:04:05.000Z" as unknown as Date),
    ],
    ["a number with an overwrite", z.number().overwrite((value) => value / 0)],
    // A check is judged by what it is proven not to do: an overwrite
    // rewrites, whichever type it returns.
    ["a trimmed, lower-cased string", z.string().trim().toLowerCase()],
    ["a url, whose check rewrites the text", z.url()],
    [
      "a custom string format",
      z.string().check(z.stringFormat("code", (value) => value.length > 0)),
    ],
    ["a refined string", z.string().refine((value) => value.length > 0)],
    [
      "a number with a check that assigns its value",
      z.number().check((ctx) => {
        ctx.value = Number.POSITIVE_INFINITY;
      }),
    ],
    [
      "a nullable number with a superRefine that assigns its value",
      z
        .number()
        .nullable()
        .superRefine((_value, ctx) => {
          ctx.value = Number.POSITIVE_INFINITY;
        }),
    ],
    [
      "a number with a check inside optional, nullable and readonly",
      z
        .number()
        .check((ctx) => {
          ctx.value = Number.POSITIVE_INFINITY;
        })
        .optional()
        .nullable()
        .readonly(),
    ],
    [
      "a branded number with a check",
      z
        .number()
        .refine(() => true)
        .brand<"Gate">(),
    ],
    [
      "a union one branch of which carries a check",
      z.union([z.string(), z.number().refine(() => true)]),
    ],
    [
      "a union carrying a check",
      z.union([z.string(), z.number()]).refine(() => true),
    ],
    [
      "an array whose element carries a check",
      z.array(z.number().refine(() => true)),
    ],
    ["an array carrying a check", z.array(z.number()).refine(() => true)],
    [
      "an array with a property check",
      z.array(z.number()).check(z.property("length", z.number())),
    ],
    [
      "an optional number with an overwrite on the wrapper",
      z
        .number()
        .optional()
        .overwrite(() => Number.POSITIVE_INFINITY),
    ],
    [
      "a number whose default factory throws",
      z.number().default(() => {
        throw new Error("no request context");
      }),
    ],
    // A stated default and a factory are indistinguishable without calling
    // the factory, so no default is judged stable.
    ["a string with a default", z.string().default("x")],
    ["an array with a default", z.array(z.string()).default(["a"])],
    ["a number with a finite default", z.number().default(1)],
    [
      "a nullable date with a null default",
      // eslint-disable-next-line unicorn/no-null -- a JSON null is a value a key holds
      z.date().nullable().default(null),
    ],
    ["a date with a date default", z.date().default(new Date(0))],
    ["a string with a default factory", z.string().default(() => "x")],
    ["an array of defaults", z.array(z.string().default("x"))],
    [
      "a date or a defaulted number",
      z.union([z.date(), z.number().default(1)]),
    ],
    ["a transform", z.string().transform((value) => value.toUpperCase())],
    ["a tuple", z.tuple([z.string(), z.number()])],
    ["an unknown", z.unknown()],
    ["a getter-recursive object", Tree],
  ])("judges %s unstable", (_label, schema) => {
    expect(claimKeyIsRepresentationStable(schema)).toBe(false);
  });
});

describe("kindSchemaCanRewriteValues", () => {
  const props = z.object({ gate: z.number().nullable() });
  const rewritten = { gate: Number.POSITIVE_INFINITY };

  it.each([
    ["an object", props],
    ["a described object", props.describe("props")],
    ["an object with metadata", props.meta({ title: "props" })],
    ["a strict object", props.strict()],
    ["a loose object", props.loose()],
    ["an object with a catchall", props.catchall(z.string())],
    ["an extended object", props.extend({ code: z.string() })],
  ])("judges %s not to rewrite its values", (_label, schema) => {
    expect(kindSchemaCanRewriteValues(schema)).toBe(false);
  });

  it.each([
    ["an overwrite", props.overwrite(() => rewritten)],
    [
      "a refinement that mutates its argument",
      props.refine((value) => {
        value.gate = rewritten.gate;
        return true;
      }),
    ],
    [
      "a super-refinement that replaces the value",
      props.superRefine((_value, ctx) => {
        ctx.value = rewritten;
      }),
    ],
    [
      "a check that replaces the value",
      props.check((ctx) => {
        ctx.value = rewritten;
      }),
    ],
  ])(
    "judges %s to rewrite its values, as its parse shows",
    (_label, schema) => {
      expect({
        rewrites: kindSchemaCanRewriteValues(schema),
        parsed: schema.parse({ gate: 0 }),
      }).toEqual({ rewrites: true, parsed: rewritten });
    },
  );

  it("judges a refinement that leaves its values alone to rewrite them too", () => {
    // Which values a callback touches is code, not structure.
    expect(kindSchemaCanRewriteValues(props.refine(() => true))).toBe(true);
  });
});
