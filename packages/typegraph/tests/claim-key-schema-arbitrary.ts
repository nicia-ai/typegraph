/**
 * Generated unique-field schemas, each with an arbitrary of the inputs a
 * create of it accepts, and generated kind schemas enclosing them, for the
 * properties that hold `claimKeysAreRepresentationStable` to its claim: a
 * field it calls stable, in a kind it calls stable, keys a created value and
 * that value's stored row identically.
 *
 * The grammar covers every shape the predicate admits (scalars, dates,
 * literals, enums, `null`, the parsing wrappers, arrays and unions of them,
 * in a kind object carrying no check) and the shapes nearest them that it
 * refuses (objects, stated defaults, a nullable number's default factory
 * whose result changes between calls, object defaults with undeclared keys,
 * a non-finite numeric default, a numeric `.overwrite()`, `.catch()`, pipes,
 * lazies, records, unions of a date and a string, and a kind object whose
 * `.overwrite()`, `.refine()`, `.superRefine()` or `.check()` turns a number
 * into `Infinity`, and a field-level `.check()`, `.superRefine()` or
 * `.refine()` that does so at any depth: on a leaf, on an `.optional()`,
 * `.nullable()` or `.readonly()` wrapper, on a union or one of its branches,
 * on an array or its element), so a predicate that wrongly admits one of the latter is
 * caught by the property rather than by a listed example.
 */
import fc from "fast-check";
import { z } from "zod";

import { requireDefined } from "../src/utils/presence";

/** A field schema and the create inputs it accepts. */
type GeneratedField = Readonly<{
  /** A readable rendering of the schema, for a counterexample report. */
  label: string;
  schema: z.ZodType;
  input: fc.Arbitrary<unknown>;
}>;

/** A {@link GeneratedField} that a counterexample report prints as its label. */
function field(
  label: string,
  schema: z.ZodType,
  input: fc.Arbitrary<unknown>,
): GeneratedField {
  const generated: GeneratedField &
    Readonly<{ [fc.toStringMethod]: () => string }> = {
    label,
    schema,
    input,
    [fc.toStringMethod]: () => label,
  };
  return generated;
}

/** Portable dates: years 0001 to 9999, the range the store accepts. */
const DATE_INPUT = fc
  .date({
    min: new Date("0001-01-01T00:00:00.000Z"),
    max: new Date("9999-12-31T23:59:59.999Z"),
    noInvalidDate: true,
  })
  // Whole seconds and milliseconds both occur in real data.
  .map((date) => new Date(date));

/** Text that includes ISO timestamps, so a string can collide with a date. */
const STRING_INPUT = fc.oneof(
  fc.string({ maxLength: 8 }),
  DATE_INPUT.map((date) => date.toISOString()),
);

const NUMBER_INPUT = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.integer(),
  fc.constantFrom(0, -0, 1e21, 5e-324, Number.MAX_SAFE_INTEGER + 2),
);

/**
 * A default factory whose result alternates between `Infinity` and `0`, as
 * one reading a clock or a counter can change between calls: whichever call
 * a create makes, a later one answers differently.
 */
const alternatingDefault = { calls: 0 };
function alternatingInfinityOrZero(): number {
  alternatingDefault.calls += 1;
  return alternatingDefault.calls % 2 === 1 ? Number.POSITIVE_INFINITY : 0;
}

const LEAVES: readonly GeneratedField[] = [
  field("string", z.string(), STRING_INPUT),
  field("string.trim", z.string().trim(), STRING_INPUT),
  field("number", z.number(), NUMBER_INPUT),
  field("boolean", z.boolean(), fc.boolean()),
  field("date", z.date(), DATE_INPUT),
  field("coerce.date", z.coerce.date(), DATE_INPUT),
  field(
    'literal("a",1,true)',
    z.literal(["a", 1, true]),
    fc.constantFrom("a", 1, true),
  ),
  field('enum("x","y")', z.enum(["x", "y"]), fc.constantFrom("x", "y")),
  // eslint-disable-next-line unicorn/no-null -- a JSON null is a value a key holds
  field("null", z.null(), fc.constant(null)),
  field(
    "string.default",
    z.string().default("d"),
    fc.option(STRING_INPUT, { nil: undefined }),
  ),
  field(
    "number.default(1)",
    z.number().default(1),
    fc.option(NUMBER_INPUT, { nil: undefined }),
  ),
  field(
    "number.default(Infinity)",
    z.number().default(Number.POSITIVE_INFINITY),
    fc.option(NUMBER_INPUT, { nil: undefined }),
  ),
  field(
    "number.nullable.default(() => Infinity | 0)",
    z
      .number()
      .nullable()
      .default(() => alternatingInfinityOrZero()),
    fc.constant(undefined),
  ),
  field(
    "number.overwrite(x/0)",
    z.number().overwrite((value) => value / 0),
    NUMBER_INPUT,
  ),
  field(
    "date.prefault",
    z.date().prefault(new Date("2024-01-02T03:04:05.000Z")),
    fc.option(DATE_INPUT, { nil: undefined }),
  ),
  field(
    "date.catch",
    z.date().catch(new Date("2024-01-02T03:04:05.000Z")),
    fc.oneof(DATE_INPUT, fc.constant("not a date")),
  ),
  field(
    "string.pipe(coerce.date)",
    z.string().pipe(z.coerce.date()),
    DATE_INPUT.map((date) => date.toISOString()),
  ),
  field(
    "lazy(date)",
    z.lazy(() => z.date()),
    DATE_INPUT,
  ),
  field(
    "record",
    z.record(z.string(), z.string()),
    fc.dictionary(fc.constantFrom("a", "bb", "c"), fc.string()),
  ),
  field(
    "object.default(extra keys)",
    z
      .object({ a: z.string() })
      .default({ zz: "1", a: "x", b: "2" } as unknown as { a: string }),
    fc.constant(undefined),
  ),
];

/**
 * `value` with every number replaced by `Infinity`, which JSON stores as
 * `null`: a number itself, or an array's numeric elements, in place.
 */
function infiniteNumbers(value: unknown): unknown {
  if (typeof value === "number") return Number.POSITIVE_INFINITY;
  if (Array.isArray(value) && !Object.isFrozen(value)) {
    for (const [index, element] of value.entries()) {
      if (typeof element === "number") value[index] = Number.POSITIVE_INFINITY;
    }
  }
  return value;
}

/**
 * `member` under a field-level check that rewrites its numbers to
 * `Infinity`, each way Zod lets a check do so: `.check()` and
 * `.superRefine()` through their context's value, `.refine()` by mutating
 * the array it is handed.
 */
function fieldChecked(
  member: GeneratedField,
  via: "check" | "superRefine" | "refine",
): GeneratedField {
  const label = `${member.label}.${via}(number→Infinity)`;
  switch (via) {
    case "check": {
      return field(
        label,
        member.schema.check((ctx) => {
          ctx.value = infiniteNumbers(ctx.value);
        }),
        member.input,
      );
    }
    case "superRefine": {
      return field(
        label,
        member.schema.superRefine((value, ctx) => {
          ctx.value = infiniteNumbers(value);
        }),
        member.input,
      );
    }
    case "refine": {
      return field(
        label,
        member.schema.refine((value) => {
          infiniteNumbers(value);
          return true;
        }),
        member.input,
      );
    }
  }
}

const KEY_NAMES = ["a", "bb", "c", "zz"] as const;

function objectOf(
  fields: readonly Readonly<{ name: string; field: GeneratedField }>[],
): GeneratedField {
  const shape = Object.fromEntries(
    fields.map(({ name, field: member }) => [name, member.schema]),
  );
  return field(
    `object{${fields.map(({ name, field: member }) => `${name}:${member.label}`).join(",")}}`,
    z.object(shape),
    fc.record(
      Object.fromEntries(
        fields.map(({ name, field: member }) => [name, member.input]),
      ),
    ),
  );
}

/** A field built from `depth` levels of combinators over {@link LEAVES}. */
function generatedField(depth: number): fc.Arbitrary<GeneratedField> {
  const leaf = fc.constantFrom(...LEAVES);
  if (depth === 0) return leaf;
  const inner = generatedField(depth - 1);
  return fc.oneof(
    { weight: 3, arbitrary: leaf },
    inner.map((member): GeneratedField =>
      field(
        `${member.label}.optional`,
        member.schema.optional(),
        fc.option(member.input, { nil: undefined }),
      ),
    ),
    inner.map((member): GeneratedField =>
      field(
        `${member.label}.nullable`,
        member.schema.nullable(),
        // eslint-disable-next-line unicorn/no-null -- a JSON null is a value a key holds
        fc.option(member.input, { nil: null }),
      ),
    ),
    inner.map((member): GeneratedField =>
      field(`${member.label}.readonly`, member.schema.readonly(), member.input),
    ),
    fc
      .tuple(inner, fc.constantFrom("check", "superRefine", "refine" as const))
      .map(([member, via]) => fieldChecked(member, via)),
    inner.map((member): GeneratedField =>
      field(
        `array(${member.label})`,
        z.array(member.schema),
        fc.array(member.input, { maxLength: 3 }),
      ),
    ),
    fc
      .tuple(inner, inner)
      .map(([left, right]): GeneratedField =>
        field(
          `union(${left.label}|${right.label})`,
          z.union([left.schema, right.schema]),
          fc.oneof(left.input, right.input),
        ),
      ),
    fc
      .uniqueArray(fc.constantFrom(...KEY_NAMES), {
        minLength: 1,
        maxLength: 3,
      })
      .chain((names) =>
        fc.tuple(...names.map(() => inner)).map((fields) =>
          objectOf(
            names.map((name, index) => ({
              name,
              field: requireDefined(fields[index]),
            })),
          ),
        ),
      ),
  );
}

/** A unique field's schema, up to three combinators deep. */
const GENERATED_FIELD: fc.Arbitrary<GeneratedField> = generatedField(3);

/** A generated field with one create input it accepts, parsed. */
export type GeneratedFieldValue = Readonly<{
  field: GeneratedField;
  input: unknown;
}>;

/** The kind schema a generated field `f` is declared in. */
type GeneratedKindProps = z.ZodObject<{ f: z.ZodType }>;

/** How a generated kind encloses its field. */
export type GeneratedKind = Readonly<{
  /** A readable rendering of the enclosing object, for a counterexample. */
  label: string;
  enclose: (props: GeneratedKindProps) => GeneratedKindProps;
}>;

function kind(
  label: string,
  enclose: (props: GeneratedKindProps) => GeneratedKindProps,
): GeneratedKind {
  const generated: GeneratedKind &
    Readonly<{ [fc.toStringMethod]: () => string }> = {
    label,
    enclose,
    [fc.toStringMethod]: () => label,
  };
  return generated;
}

/** `value` with a number replaced by `Infinity`, which JSON stores as `null`. */
function infiniteIfNumber(value: unknown): unknown {
  return typeof value === "number" ? Number.POSITIVE_INFINITY : value;
}

/**
 * The kind objects a field is declared in: plain ones, and ones whose
 * object-level check rewrites a numeric field, each way Zod lets a check do
 * so.
 */
const KINDS: readonly GeneratedKind[] = [
  kind("object", (props) => props),
  kind("object.describe", (props) => props.describe("generated kind")),
  kind("object.overwrite(f number→Infinity)", (props) =>
    props.overwrite((value) => ({ ...value, f: infiniteIfNumber(value.f) })),
  ),
  kind("object.refine(mutates f number→Infinity)", (props) =>
    props.refine((value) => {
      value.f = infiniteIfNumber(value.f);
      return true;
    }),
  ),
  kind("object.superRefine(ctx.value f number→Infinity)", (props) =>
    props.superRefine((value, ctx) => {
      ctx.value = { ...value, f: infiniteIfNumber(value.f) };
    }),
  ),
  kind("object.check(ctx.value f number→Infinity)", (props) =>
    props.check((ctx) => {
      ctx.value = { ...ctx.value, f: infiniteIfNumber(ctx.value.f) };
    }),
  ),
];

/** A kind object enclosing a generated field, plain more often than not. */
export const GENERATED_KIND: fc.Arbitrary<GeneratedKind> = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...KINDS.slice(0, 2)) },
  { weight: 3, arbitrary: fc.constantFrom(...KINDS.slice(2)) },
);

/** A field and one input; the input may still fail the schema's parse. */
export const GENERATED_FIELD_VALUE: fc.Arbitrary<GeneratedFieldValue> =
  GENERATED_FIELD.chain((field) =>
    field.input.map((input) => ({ field, input })),
  );

/**
 * A JSON value as PostgreSQL's `jsonb` returns it: every object's keys sorted
 * shorter first, then bytewise.
 */
export function jsonbOrdered(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((element: unknown) => jsonbOrdered(element));
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(
      ([left], [right]) =>
        left.length - right.length ||
        (left < right ? -1
        : left > right ? 1
        : 0),
    );
    return Object.fromEntries(
      entries.map(([key, element]) => [key, jsonbOrdered(element)]),
    );
  }
  return value;
}
