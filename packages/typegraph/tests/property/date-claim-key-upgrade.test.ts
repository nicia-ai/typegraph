/**
 * A create claims the uniqueness key every earlier release claimed for the
 * same input.
 *
 * Earlier releases keyed a create from the schema's output; a write now keys
 * the output's stored rendering, where each `Date` is its ISO text. For a
 * generated date-bearing field schema and a generated input, the key this
 * release's create takes equals `mainUniqueFieldsKey` of the schema's output:
 * the key derivation vendored, as an oracle, from the earlier release
 * (`tests/helpers/main-claim-key-oracle.ts`). Equal keys mean an existing
 * claim keeps refusing its duplicate after an upgrade.
 *
 * The schemas cover the date shapes the key walk reads as a date (`z.date()`,
 * `z.lazy()`, `z.preprocess()`, a union with `z.number()`), the ones it does
 * not (`.overwrite()`, a transform to a `Date`, `z.instanceof(Date)`,
 * `z.custom<Date>()`, a union with `z.string()`, `z.any()`, `z.unknown()`),
 * under `.optional()` / `.nullable()` / `.readonly()`, nested in objects and
 * arrays. The first property drives the create pipeline's key derivation
 * directly (`validateStoredNodeProps`, then `uniqueConstraintKey`, as
 * `draftNodeCreate` and the claim planner apply them); the second runs real
 * creates on SQLite and reads the claim row and the stored row.
 *
 * `z.any()` also generates values that are not a `Date` and that
 * `JSON.stringify` writes through their own, overridden coercion (boxed
 * primitives, objects with `toJSON`): those are stored and keyed exactly as
 * the earlier release stored and keyed them.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../src";
import { uniqueConstraintKey } from "../../src/constraints";
import type { UniqueConstraint } from "../../src/core/types";
import { validateStoredNodeProps } from "../../src/errors/validation";
import { createSqlSchema } from "../../src/query/compiler/schema";
import { sql } from "../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../src/query/sql-intent";
import { mainUniqueFieldsKey } from "../helpers/main-claim-key-oracle";
import { createTestBackend } from "../test-utils";
import { propertyRuns } from "./run-budget";

type Generated = Readonly<{
  label: string;
  schema: z.ZodType;
  input: fc.Arbitrary<unknown>;
}>;

const PORTABLE_DATE = fc.date({
  min: new Date("0001-01-01T00:00:00.000Z"),
  max: new Date("9999-12-31T23:59:59.999Z"),
  noInvalidDate: true,
});
const DATE_TEXT = PORTABLE_DATE.map((date) => date.toISOString());

/** Defines `method` on `target` as an own, non-enumerable function. */
function withOwnMethod<T extends object>(
  target: T,
  method: string,
  implementation: () => unknown,
): T {
  return Object.defineProperty(target, method, { value: implementation });
}

/**
 * A value that is not a `Date` and that `JSON.stringify` writes through its
 * own coercion, overridden: a boxed `Number` whose `valueOf` rounds, or whose
 * `valueOf` answers an object so `toString` decides; a boxed `String` whose
 * `toString` trims; a boxed `Boolean` whose `valueOf` (which JSON never
 * calls) lies; an object whose `toJSON` answers another value. Main stored
 * and keyed each as that coercion answers, and so must every write now.
 */
const COERCED = fc.oneof(
  fc.double({ min: -1e6, max: 1e6, noNaN: true }).map((number) =>
    withOwnMethod(
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      new Number(number),
      "valueOf",
      () => Math.round(number * 100) / 100,
    ),
  ),
  fc.integer().map((number) =>
    withOwnMethod(
      withOwnMethod(
        // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
        new Number(number),
        "valueOf",
        () => ({}),
      ),
      "toString",
      () => String(number + 1),
    ),
  ),
  fc.string().map((text) =>
    withOwnMethod(
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      new String(` ${text} `),
      "toString",
      () => text.trim(),
    ),
  ),
  fc.boolean().map((flag) =>
    withOwnMethod(
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      new Boolean(flag),
      "valueOf",
      () => !flag,
    ),
  ),
  fc
    .oneof(fc.string(), fc.integer(), fc.record({ by: fc.string() }))
    .map((serialized) => ({ ignored: "raw", toJSON: () => serialized })),
);

const UNION_LITERAL = "2024-01-02T03:04:05.678Z";

function reorderingUnion(): z.ZodType {
  return z.union([
    z
      .object({ b: z.string(), d: z.date() })
      .optional()
      .overwrite((value) =>
        value === undefined ? value : { d: value.d, b: value.b },
      ),
    z.object({ d: z.literal(UNION_LITERAL), b: z.string() }),
  ]);
}

const LEAVES: readonly Generated[] = [
  { label: "date", schema: z.date(), input: PORTABLE_DATE },
  {
    label: "date.overwrite",
    schema: z.date().overwrite((date) => date),
    input: PORTABLE_DATE,
  },
  {
    label: "string.transform(Date)",
    schema: z.string().transform((text) => new Date(text)),
    input: DATE_TEXT,
  },
  {
    label: "instanceof(Date)",
    schema: z.instanceof(Date),
    input: PORTABLE_DATE,
  },
  {
    label: "custom<Date>",
    schema: z.custom<Date>((value) => value instanceof Date),
    input: PORTABLE_DATE,
  },
  {
    label: "union(date,string)",
    schema: z.union([z.date(), z.string()]),
    input: fc.oneof(PORTABLE_DATE, DATE_TEXT, fc.string()),
  },
  {
    label: "union(date,number)",
    schema: z.union([z.date(), z.number()]),
    input: fc.oneof(PORTABLE_DATE, fc.integer()),
  },
  {
    label: "lazy(date)",
    schema: z.lazy(() => z.date()),
    input: PORTABLE_DATE,
  },
  {
    label: "preprocess(date)",
    schema: z.preprocess((value) => value, z.date()),
    input: PORTABLE_DATE,
  },
  {
    label: "any",
    schema: z.any(),
    input: fc.oneof(
      PORTABLE_DATE,
      DATE_TEXT,
      fc.integer(),
      fc.record({ at: PORTABLE_DATE }),
      fc.array(PORTABLE_DATE, { maxLength: 2 }),
      // A boxed primitive keys as its JSON text: a boxed string as quoted
      // JSON, a boxed `NaN` as `null`.
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      fc.oneof(fc.integer(), fc.constant(Number.NaN)).map((n) => new Number(n)),
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the case under test
      fc.string().map((text) => new String(text)),
      COERCED,
    ),
  },
  {
    // Branches chosen by whether `d` holds a `Date`: a nested `Date` keyed as
    // its text would admit the literal branch and key the overwrite's order.
    label: "union(object(date).optional.overwrite, object(literal))",
    schema: reorderingUnion(),
    input: fc
      .oneof(PORTABLE_DATE, fc.constant(new Date(UNION_LITERAL)))
      .map((date) => ({ d: date, b: "x" })),
  },
  {
    label: "unknown",
    schema: z.unknown(),
    input: fc.oneof(PORTABLE_DATE, DATE_TEXT),
  },
];

function wrapped(inner: Generated): fc.Arbitrary<Generated> {
  return fc.constantFrom(
    inner,
    {
      label: `${inner.label}.optional`,
      schema: inner.schema.optional(),
      input: fc.option(inner.input, { nil: undefined }),
    },
    {
      label: `${inner.label}.nullable`,

      schema: inner.schema.nullable(),
      // eslint-disable-next-line unicorn/no-null -- the `null` a nullable schema accepts
      input: fc.option(inner.input, { nil: null }),
    },
    {
      label: `${inner.label}.readonly`,
      schema: inner.schema.readonly(),
      input: inner.input,
    },
  );
}

const FIELD: fc.Arbitrary<Generated> = fc
  .constantFrom(...LEAVES)
  .chain((leaf) =>
    fc.constantFrom<Generated>(
      leaf,
      {
        label: `object(${leaf.label})`,
        schema: z.object({ at: leaf.schema, note: z.string() }),
        input: fc.record({ at: leaf.input, note: fc.string() }),
      },
      {
        label: `array(${leaf.label})`,
        schema: z.array(leaf.schema),
        input: fc.array(leaf.input, { maxLength: 3 }),
      },
    ),
  )
  .chain((field) => wrapped(field));

/** A generated field schema and one input it accepts. */
const CASE = FIELD.chain((field) =>
  field.input.map((value) => ({ field, value })),
).filter(({ field, value }) => field.schema.safeParse(value).success);

const CONSTRAINT: UniqueConstraint = {
  name: "generated_at",
  fields: ["at"],
  scope: "kind",
  collation: "binary",
};

function kindSchema(field: Generated): z.ZodObject<z.ZodRawShape> {
  return z.object({ at: field.schema });
}

/** The JSON the earlier release's backends stored for a create of `props`. */
function earlierReleaseJson(
  field: Generated,
  props: Record<string, unknown>,
): unknown {
  // eslint-disable-next-line unicorn/prefer-structured-clone -- the JSON the earlier release's backends stored
  return JSON.parse(JSON.stringify(kindSchema(field).parse(props)));
}

/** The key the earlier release claimed for a create of `props`. */
function earlierReleaseKey(
  field: Generated,
  props: Record<string, unknown>,
): string {
  const schema = kindSchema(field);
  return mainUniqueFieldsKey(
    schema,
    schema.parse(props),
    CONSTRAINT.fields,
    CONSTRAINT.collation,
  );
}

describe("a create's uniqueness key equals the earlier release's", () => {
  it("through the create pipeline's key derivation", () => {
    fc.assert(
      fc.property(CASE, ({ field, value }) => {
        const schema = kindSchema(field);
        const stored = validateStoredNodeProps(
          schema,
          { at: value },
          { kind: "Generated", operation: "create" },
        );
        expect(uniqueConstraintKey(CONSTRAINT, schema, stored)).toBe(
          earlierReleaseKey(field, { at: value }),
        );
      }),
      { numRuns: propertyRuns({ ci: 300, local: 600 }) },
    );
  });

  it("through a real create's claim row", async () => {
    await fc.assert(
      fc.asyncProperty(CASE, async ({ field, value }) => {
        const Generated = defineNode("Generated", {
          schema: kindSchema(field),
        });
        const graph = defineGraph({
          id: "date_claim_key_upgrade_property",
          nodes: { Generated: { type: Generated, unique: [CONSTRAINT] } },
          edges: {},
        });
        const backend = createTestBackend();
        const store = createStore(graph, backend);
        const created = await store.nodes.Generated.create({ at: value });
        const schema = createSqlSchema(backend.tableNames);
        const rows = await backend.execute<Readonly<{ key: string }>>(
          asCompiledRowsSql(sql`
            SELECT key FROM ${sql.identifier(schema.tables.uniques)}
            WHERE node_id = ${created.id} AND deleted_at IS NULL
          `),
        );
        const stored = await backend.execute<Readonly<{ props: string }>>(
          asCompiledRowsSql(sql`
            SELECT props FROM ${sql.identifier(schema.tables.nodes)}
            WHERE id = ${created.id}
          `),
        );
        expect({
          keys: rows.map((row) => row.key),
          stored: stored.map((row) => JSON.parse(row.props) as unknown),
        }).toEqual({
          keys: [earlierReleaseKey(field, { at: value })],
          stored: [earlierReleaseJson(field, { at: value })],
        });
      }),
      { numRuns: propertyRuns({ ci: 25, local: 60 }) },
    );
  });
});
