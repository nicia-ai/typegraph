/**
 * TEST ORACLE — vendored from the uniqueness-key derivation on `main` at
 * 5d11f1c340c3 (`src/constraints/claim-key.ts`, and `renderUniqueKey` /
 * `uniqueFieldsKey` from `src/constraints/index.ts`), unchanged but for its
 * imports and the `main` prefix on its exported names.
 *
 * It states the claim key every earlier release took for a create: the key
 * owner applied to the schema's OUTPUT, where a `Date` is a `Date` and a key
 * renders it through `JSON.stringify`. A claim a store wrote before this
 * release holds exactly this key, so a test seeds legacy claims with it and
 * compares the key the current store takes for the same input against it.
 * Do not "fix" it: it is a record of what was written, not of what should be.
 */
import { type z } from "zod";

import { objectSchemaShape } from "../../src/core/kind-schema";
import {
  hasOverwriteCheck,
  unwrapTransparentWrappers,
} from "../../src/core/schema-wrappers";
import { type Collation } from "../../src/core/types";
import { uniqueCollationFoldsCase } from "../../src/core/unique-constraint-options";
import { isPortableTimestamp } from "../../src/utils/date";
import { isPlainObject, readOwnProperty } from "../../src/utils/object";

const UNIQUE_KEY_SEPARATOR = "\u001E";
const UNIQUE_KEY_NULL_MARKER = "\u001F";

type WalkedSchemaDef = Readonly<{
  element?: z.ZodType;
  entries?: Readonly<Record<string, unknown>>;
  getter?: () => z.ZodType;
  out?: z.ZodType;
  options?: readonly z.ZodType[];
  values?: readonly unknown[];
}>;

/**
 * One key derivation's walked values: per schema (with its transparent
 * wrappers peeled off, which the walk does not distinguish), per value, the
 * value's canonical rendering. A value is walked at a schema at most once, so
 * a value two union branches both descend into, through the same property
 * schema, is walked once. Recorded only for a walk entered with no lazy schema
 * already resolved at its position, the one state in which the rendering
 * depends on nothing but the schema and the value.
 */
type WalkMemo = Map<z.ZodType, Map<unknown, unknown>>;

/**
 * The text one field value contributes to a unique key, before collation:
 * a string as itself, a number or boolean as its `toString()`, anything else
 * (a `Date`, an object, an array) as its JSON text.
 */
function uniqueKeyValueText(value: unknown): string {
  return (
    typeof value === "string" ? value
    : typeof value === "number" || typeof value === "boolean" ? value.toString()
    : jsonText(value)
  );
}

/** `JSON.stringify`, which answers `undefined` for a function or symbol. */
function jsonText(value: unknown): string {
  const text: unknown = JSON.stringify(value);
  return typeof text === "string" ? text : "";
}

/**
 * The schema types that hold only `null` / `undefined` (or nothing), values
 * the walk returns as given: a union branch of one of them has no say in how
 * the union's value is read.
 */
const VALUELESS_TYPES: ReadonlySet<string> = new Set([
  "null",
  "undefined",
  "void",
  "never",
]);

/**
 * Whether a value at a position whose schema is `schema` structurally cannot
 * be one `schema` holds: the schema's type, or a required literal property
 * of an object schema, rules it out. `false` whenever that is not certain —
 * `null` and `undefined` (which a wrapper admits), a schema the walk does
 * not interpret, a transform's output — so excluding a branch never drops one
 * that holds the value. Bounded by the schema, not the value: an object's
 * properties are read one level deep and only at a literal or enum.
 */
function branchExcludes(
  schema: z.ZodType,
  value: unknown,
  lazySeen: ReadonlySet<z.ZodType>,
): boolean {
  if (value === null || value === undefined) return false;
  const unwrapped = unwrapTransparentWrappers(schema);
  if (hasOverwriteCheck(unwrapped)) return false;
  const def = unwrapped.def as WalkedSchemaDef;
  const schemaType: string = unwrapped.type;
  switch (schemaType) {
    case "string":
    case "number":
    case "boolean": {
      return typeof value !== schemaType;
    }
    case "date": {
      return !(value instanceof Date) && typeof value !== "string";
    }
    case "literal":
    case "enum": {
      const allowed =
        schemaType === "literal" ?
          def.values
        : Object.values(def.entries ?? {});
      return allowed !== undefined && !allowed.includes(value);
    }
    case "array": {
      return !Array.isArray(value);
    }
    case "lazy": {
      if (def.getter === undefined || lazySeen.has(unwrapped)) return false;
      return branchExcludes(
        def.getter(),
        value,
        new Set([...lazySeen, unwrapped]),
      );
    }
    case "pipe": {
      const out = def.out;
      return out !== undefined && out.type !== "transform" ?
          branchExcludes(out, value, lazySeen)
        : false;
    }
    case "union": {
      const options = def.options ?? [];
      return (
        options.length > 0 &&
        options.every((option) => branchExcludes(option, value, lazySeen))
      );
    }
    default: {
      const shape = objectSchemaShape(unwrapped);
      if (shape === undefined) return false;
      if (!isPlainObject(value)) return true;
      return Object.entries(shape).some(
        ([key, propertySchema]) =>
          (propertySchema.type === "literal" ||
            propertySchema.type === "enum") &&
          (!Object.hasOwn(value, key) ||
            branchExcludes(propertySchema, value[key], new Set())),
      );
    }
  }
}

function walkObject(
  shape: Readonly<Record<string, z.ZodType>>,
  value: Record<string, unknown>,
  memo: WalkMemo,
): Record<string, unknown> {
  const declared = Object.keys(shape).filter((key) =>
    Object.hasOwn(value, key),
  );
  const undeclared = Object.keys(value).filter(
    (key) => !Object.hasOwn(shape, key),
  );
  const entries = [...declared, ...undeclared].map((key) => {
    const element = value[key];
    const propertySchema = Object.hasOwn(shape, key) ? shape[key] : undefined;
    return [
      key,
      propertySchema === undefined ? element : (
        walkValue(propertySchema, element, new Set(), memo)
      ),
    ] as const;
  });
  const givenKeys = Object.keys(value);
  const changed = entries.some(
    ([key, element], index) =>
      element !== value[key] || key !== givenKeys[index],
  );
  // `Object.fromEntries` defines own data properties, so a `__proto__` key
  // stays a property rather than reaching the setter.
  return changed ? Object.fromEntries(entries) : value;
}

function walkUnion(
  options: readonly z.ZodType[],
  value: unknown,
  lazySeen: ReadonlySet<z.ZodType>,
  memo: WalkMemo,
): unknown {
  const withSay = options.filter(
    (option) => !VALUELESS_TYPES.has(unwrapTransparentWrappers(option).type),
  );
  const holding = withSay.filter(
    (option) => !branchExcludes(option, value, lazySeen),
  );
  const [first, ...rest] = (holding.length === 0 ? withSay : holding).map(
    (option) => walkValue(option, value, lazySeen, memo),
  );
  if (first === undefined) return value;
  const text = uniqueKeyValueText(first);
  return rest.every((candidate) => uniqueKeyValueText(candidate) === text) ?
      first
    : value;
}

/**
 * Walks one value through its schema. `lazySeen` holds the lazy schemas
 * resolved at THIS value position since the walk last descended into the
 * value; it is what stops a lazy schema that resolves back to itself. A
 * descent into an object property or array element starts a fresh set, so a
 * recursive schema is walked as deep as the value is.
 */
function walkValue(
  schema: z.ZodType,
  value: unknown,
  lazySeen: ReadonlySet<z.ZodType>,
  memo: WalkMemo,
): unknown {
  const unwrapped = unwrapTransparentWrappers(schema);
  if (lazySeen.size > 0) return walkUnwrapped(unwrapped, value, lazySeen, memo);
  const walked = memo.get(unwrapped);
  if (walked?.has(value) === true) return walked.get(value);
  const result = walkUnwrapped(unwrapped, value, lazySeen, memo);
  // Read again: the walk of a recursive schema records deeper values under
  // this same schema, so the map it filled is the one to extend.
  const recorded = memo.get(unwrapped);
  if (recorded === undefined) memo.set(unwrapped, new Map([[value, result]]));
  else recorded.set(value, result);
  return result;
}

/** {@link walkValue} at a schema whose transparent wrappers are peeled off. */
function walkUnwrapped(
  unwrapped: z.ZodType,
  value: unknown,
  lazySeen: ReadonlySet<z.ZodType>,
  memo: WalkMemo,
): unknown {
  if (hasOverwriteCheck(unwrapped)) return value;
  const def = unwrapped.def as WalkedSchemaDef;
  // Widened to `string`: the walk handles a handful of schema types and
  // passes every other one through, so it is not a switch over all of them.
  const schemaType: string = unwrapped.type;
  switch (schemaType) {
    case "date": {
      return typeof value === "string" && isPortableTimestamp(value) ?
          new Date(value)
        : value;
    }
    case "lazy": {
      if (def.getter === undefined || lazySeen.has(unwrapped)) return value;
      return walkValue(
        def.getter(),
        value,
        new Set([...lazySeen, unwrapped]),
        memo,
      );
    }
    case "pipe": {
      const out = def.out;
      return out === undefined || out.type === "transform" ?
          value
        : walkValue(out, value, lazySeen, memo);
    }
    case "union": {
      return def.options === undefined ?
          value
        : walkUnion(def.options, value, lazySeen, memo);
    }
    case "array": {
      const element = def.element;
      if (element === undefined || !Array.isArray(value)) return value;
      const items = value as readonly unknown[];
      const walked = items.map((item) =>
        walkValue(element, item, new Set(), memo),
      );
      return walked.some((item, index) => item !== items[index]) ? walked : (
          value
        );
    }
    default: {
      const shape = objectSchemaShape(unwrapped);
      return shape !== undefined && isPlainObject(value) ?
          walkObject(shape, value, memo)
        : value;
    }
  }
}

/**
 * `value`, held at a position whose schema is `schema`, in the canonical
 * rendering a uniqueness key is derived from (see the module comment).
 * Returns `value` itself when it is already canonical.
 */
function claimKeyValue(schema: z.ZodType, value: unknown): unknown {
  return walkValue(schema, value, new Set(), new Map());
}

function renderUniqueKey(
  values: readonly unknown[],
  collation: Collation,
): string {
  return values
    .map((value) => {
      if (value === undefined || value === null) {
        return UNIQUE_KEY_NULL_MARKER;
      }
      const text = uniqueKeyValueText(value);
      return uniqueCollationFoldsCase(collation) ? text.toLowerCase() : text;
    })
    .join(UNIQUE_KEY_SEPARATOR);
}

/**
 * `uniqueFieldsKey` as `main` derived it. Applied to a create's schema
 * output, it is the key that create claimed.
 */
export function mainUniqueFieldsKey(
  schema: z.ZodType,
  props: Record<string, unknown>,
  fields: readonly string[],
  collation: Collation,
): string {
  const shape = objectSchemaShape(schema);
  return renderUniqueKey(
    fields.map((field) => {
      const value = readOwnProperty(props, field);
      const fieldSchema =
        shape !== undefined && Object.hasOwn(shape, field) ?
          shape[field]
        : undefined;
      return fieldSchema === undefined || value === undefined ?
          value
        : claimKeyValue(fieldSchema, value);
    }),
    collation,
  );
}
