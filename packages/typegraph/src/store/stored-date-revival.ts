/**
 * Stored date text and the `Date` a kind's schema accepts: the one owner of
 * both directions.
 *
 * The store persists props as JSON, so a `z.date()` property's `Date` is
 * written as its `toISOString()` text and read back as that text. A path that
 * runs STORED props through the kind's schema again — an update merging its
 * patch over the current row, a set update checking its after-images,
 * `validateStore` — would otherwise hand `z.date()` a string, which it refuses:
 * an update that never touched the date property failed validation.
 *
 * {@link reviveStoredDates} is the one decision every such path makes. It
 * replaces a value with `new Date(value)` exactly when both hold:
 *
 *  - the schema at the value's position accepts only a `Date`: a `z.date()`
 *    (including `z.coerce.date()` and a refined `z.date()`), reached from the
 *    props object through `.optional()`, `.nullable()`, `.default()`,
 *    `.prefault()`, `.catch()`, `.readonly()` and `.nonoptional()` wrappers,
 *    the shape of a nested `z.object()`, or the element of a `z.array()`,
 *    with no `.overwrite()` check on the schema under those wrappers, and no
 *    `.overwrite()` check on a root `.readonly()` kind-schema wrapper (such as
 *    `z.object(...).readonly().overwrite(...)` or a stacked `.readonly()` root
 *    chain — one rewrites the whole props object on every parse, just like
 *    `z.object(...).overwrite(...)`). An `.overwrite()` on a nested wrapper is
 *    not consulted: the revived value is parsed through it, matching pre-PR
 *    behavior for nested wrappers (such as sorting a nested
 *    `z.array(z.date()).readonly().overwrite(...)`); a rewriting nested
 *    wrapper still changes an untouched date on every update, which is the
 *    deferred update-validation design, not this one;
 *  - the stored value is portable timestamp text ({@link isPortableTimestamp}):
 *    exactly the text the store writes for a `Date` it accepts (canonical UTC
 *    ISO in the years 0001 to 9999), so the revived `Date` serializes back to
 *    the same bytes and passes the store's own date-storability check.
 *
 * Every other value is returned as stored: a non-canonical string (which
 * `z.date()` still refuses, as before), a value under a union, record, tuple,
 * intersection, lazy schema or pipe (`z.date().transform(…)` included — what a
 * transform's output re-parses to is the deferred update-validation design,
 * not this one), and every property the schema does not declare. Nothing else
 * about validation changes: the caller still parses the result through the
 * complete kind schema, and a caller's own input is never passed here.
 *
 * This is an INPUT-side decision, deliberately not the query compiler's field
 * typing (`schemaIntrospectorFor`), which follows a pipe to its output to
 * decide where a stored value compares as a date: `z.string().pipe(z.coerce.date())`
 * is a date there, but its input is a string that a revived `Date` would fail.
 *
 * The same decision serves every document that carries props in their stored
 * form: an interchange document `exportGraph` wrote, which `importGraph`
 * revives before parsing it through the kind's schema, and a graph merge's
 * planned writes, which carry the props the branch read.
 *
 * The opposite direction — a validated `Date` to the stored text — is the
 * stored rendering (`storedRendering` in `utils/stored-rendering`), which
 * every write applies once to its validated props.
 * {@link encodeStoredDatesFor} applies it for a write that hands the backend
 * JSON rather than props (the set-update patch and the `compareAndSet`
 * expectation), and refuses a `Date` whose text would not read back as one.
 *
 * The materialized graph read uses the output-side plan below. Collection
 * reads return stored props, with dates represented as text.
 */
import { type z } from "zod";

import { objectSchemaShape } from "../core/kind-schema";
import {
  hasOverwriteCheck,
  hasOverwriteCheckInWrapperChain,
  unwrapTransparentWrappers,
} from "../core/schema-wrappers";
import {
  type FieldTypeInfo,
  kindShapeTypeInfo,
} from "../query/schema-introspector";
import { isPortableTimestamp } from "../utils/date";
import { isPlainObject } from "../utils/object";
import {
  type PropsDateValue,
  renderStoredValue,
} from "../utils/stored-rendering";

type SchemaDef = Readonly<{ element?: z.ZodType }>;

function reviveObject(
  shape: Readonly<Record<string, z.ZodType>>,
  value: Record<string, unknown>,
): Record<string, unknown> {
  const entries = Object.entries(value).map(([key, element]) => {
    const propertySchema = Object.hasOwn(shape, key) ? shape[key] : undefined;
    return [
      key,
      propertySchema === undefined ? element : (
        reviveStoredDatesInner(propertySchema, element)
      ),
    ] as const;
  });
  const changed = entries.some(([key, element]) => element !== value[key]);
  // `Object.fromEntries` defines own data properties, so a stored
  // `__proto__` key stays a property rather than reaching the setter.
  return changed ? Object.fromEntries(entries) : value;
}

function reviveStoredDatesInner(schema: z.ZodType, value: unknown): unknown {
  const unwrapped = unwrapTransparentWrappers(schema);
  // A schema that rewrites its value on every parse — on the date itself or on
  // an object or array holding it — would rewrite a revived stored value, so
  // nothing at or below it is revived and the re-parse refuses as before.
  if (hasOverwriteCheck(unwrapped)) return value;
  const def = unwrapped.def as SchemaDef;
  if (unwrapped.type === "date") {
    return decodeStoredDate(value);
  }
  const shape = objectSchemaShape(unwrapped);
  if (shape !== undefined) {
    return isPlainObject(value) ? reviveObject(shape, value) : value;
  }
  if (unwrapped.type === "array") {
    const element = def.element;
    if (element === undefined || !Array.isArray(value)) return value;
    const items = value as readonly unknown[];
    const revived = items.map((item) => reviveStoredDatesInner(element, item));
    return revived.some((item, index) => item !== items[index]) ? revived : (
        value
      );
  }
  return value;
}

/**
 * `value`, as stored for a position whose schema is `schema`, with every
 * stored date text that position's schema accepts only as a `Date` revived
 * to that `Date`. Returns `value` itself when nothing is revived.
 */
export function reviveStoredDates(schema: z.ZodType, value: unknown): unknown {
  // Root kind schemas newly accept `.readonly()` wrappers; an `.overwrite()`
  // attached to that root wrapper chain (such as `.readonly().overwrite(...)`
  // or stacked `.readonly()` chains) runs over every re-parse of the props
  // object just like `z.object(...).overwrite(...)`, so refuse revival at the
  // root while keeping nested wrapper recursion identical to plain schemas.
  if (
    objectSchemaShape(schema) !== undefined &&
    hasOverwriteCheckInWrapperChain(schema)
  ) {
    return value;
  }
  return reviveStoredDatesInner(schema, value);
}

/**
 * A kind's stored props with their stored date text revived
 * ({@link reviveStoredDates}), ready to be parsed through the kind's schema
 * again. Returns `props` itself when nothing is revived.
 */
export function reviveStoredDateProps(
  schema: z.ZodType,
  props: Record<string, unknown>,
): Record<string, unknown> {
  return reviveStoredDates(schema, props) as Record<string, unknown>;
}

/** A value encoded for storage, or the first `Date` it would not read back. */
export type StoredDateEncoding =
  | Readonly<{ kind: "encoded"; value: unknown }>
  | Readonly<{ kind: "unstorable"; unstorable: PropsDateValue }>
  | Readonly<{ kind: "not-revivable"; path: string }>;

/** The value at `segments` below `root`, read from own data only. */
function valueAt(
  root: unknown,
  segments: readonly (string | number)[],
): unknown {
  let current = root;
  for (const segment of segments) {
    if (
      typeof current !== "object" ||
      current === null ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

/**
 * `value`, as a kind's schema output it, encoded for a write that hands the
 * backend JSON: its stored rendering (`renderStoredValue`, read once, the
 * encoding every write stores). Refused when a `Date` in it cannot be stored
 * (`unstorable`, the rendering's own decision), or does not sit where
 * {@link reviveStoredDates} reads the stored text back as that `Date`
 * (`not-revivable`, with the path of the first such `Date`). Anywhere else (a
 * union, a record, `z.any()`, an `.overwrite()`) the stored text would be
 * read back as a string, so the row would hold a value the schema
 * distinguishes from the `Date` that was written. Both decisions are taken
 * from the one rendering, at the positions it rendered a `Date` at, so the
 * caller's value is never read again (a getter could answer differently).
 */
export function encodeStoredDatesFor(
  schema: z.ZodType,
  value: unknown,
  path: string,
): StoredDateEncoding {
  const rendering = renderStoredValue(value);
  if (rendering.unstorableDate !== undefined) {
    return { kind: "unstorable", unstorable: rendering.unstorableDate };
  }
  if (rendering.datePositions.length === 0) {
    return { kind: "encoded", value: rendering.value };
  }
  const revived = reviveStoredDates(schema, rendering.value);
  const unrevived = rendering.datePositions.find(
    (position) => !(valueAt(revived, position.segments) instanceof Date),
  );
  if (unrevived === undefined) {
    return { kind: "encoded", value: rendering.value };
  }
  const prefixed =
    path === "" ? unrevived.path
    : unrevived.path.startsWith("[") ? `${path}${unrevived.path}`
    : `${path}.${unrevived.path}`;
  return { kind: "not-revivable", path: prefixed };
}

/**
 * A stored value at a position whose schema output is a `Date`, as a read
 * returns it: portable timestamp text ({@link isPortableTimestamp}) becomes the
 * `Date` it encodes, a `Date` (a driver's `timestamptz`, or a custom backend
 * that already decoded) passes through, and every other value is returned
 * exactly as stored.
 */
function decodeStoredDate(value: unknown): unknown {
  return typeof value === "string" && isPortableTimestamp(value) ?
      new Date(value)
    : value;
}

/**
 * The positions under a value that lead to a date, compiled from its field
 * typing: the date itself, the declared keys of an object that lead to one,
 * the element of an array, or the value of a record. A value with no date
 * position has no plan.
 */
export type StoredReadPlan =
  | Readonly<{ form: "date" }>
  | Readonly<{
      form: "object";
      keys: readonly (readonly [key: string, plan: StoredReadPlan])[];
    }>
  | Readonly<{ form: "array"; element: StoredReadPlan }>
  | Readonly<{ form: "record"; value: StoredReadPlan }>;

const DATE_PLAN: StoredReadPlan = Object.freeze({ form: "date" });

function storedReadPlan(info: FieldTypeInfo): StoredReadPlan | undefined {
  switch (info.valueType) {
    case "date": {
      return DATE_PLAN;
    }
    case "array": {
      const element =
        info.elementTypeInfo === undefined ?
          undefined
        : storedReadPlan(info.elementTypeInfo);
      return element === undefined ? undefined : (
          Object.freeze({ form: "array", element })
        );
    }
    case "object": {
      if (info.shape !== undefined) return shapeReadPlan(info.shape);
      const value =
        info.recordValueType === undefined ?
          undefined
        : storedReadPlan(info.recordValueType);
      return value === undefined ? undefined : (
          Object.freeze({ form: "record", value })
        );
    }
    case "boolean":
    case "embedding":
    case "number":
    case "string":
    case "unknown": {
      return undefined;
    }
  }
}

function shapeReadPlan(
  shape: Readonly<Record<string, FieldTypeInfo>>,
): StoredReadPlan | undefined {
  const keys = Object.entries(shape).flatMap(([key, info]) => {
    const plan = storedReadPlan(info);
    return plan === undefined ? [] : [[key, plan] as const];
  });
  return keys.length === 0 ?
      undefined
    : Object.freeze({ form: "object", keys: Object.freeze(keys) });
}

function decodeObjectPositions(
  keys: readonly (readonly [string, StoredReadPlan])[],
  value: Record<string, unknown>,
): Record<string, unknown> {
  const changed: (readonly [string, unknown])[] = [];
  for (const [key, plan] of keys) {
    if (!Object.hasOwn(value, key)) continue;
    const element = value[key];
    const next = decodeStoredValue(plan, element);
    if (next !== element) changed.push([key, next]);
  }
  if (changed.length === 0) return value;
  // Copied, never mutated: `value` may be an object a driver or a custom
  // backend handed over. `Object.fromEntries` and the spread define own data
  // properties, so a stored `__proto__` key stays a property rather than
  // reaching the setter, and every key keeps its stored position.
  return { ...value, ...Object.fromEntries(changed) };
}

function decodeRecordPositions(
  plan: StoredReadPlan,
  value: Record<string, unknown>,
): Record<string, unknown> {
  return decodeObjectPositions(
    Object.keys(value).map((key) => [key, plan] as const),
    value,
  );
}

/**
 * `value`, as stored at a position whose read plan is `plan`, with every
 * date position decoded ({@link decodeStoredDate}). Returns `value` itself
 * when there is no plan or nothing changed, and never mutates it.
 */
function decodeStoredValue(
  plan: StoredReadPlan | undefined,
  value: unknown,
): unknown {
  if (plan === undefined) return value;
  switch (plan.form) {
    case "date": {
      return decodeStoredDate(value);
    }
    case "array": {
      if (!Array.isArray(value)) return value;
      const items = value as readonly unknown[];
      const decoded = items.map((item) =>
        decodeStoredValue(plan.element, item),
      );
      return decoded.some((item, index) => item !== items[index]) ? decoded : (
          value
        );
    }
    case "object": {
      return isPlainObject(value) ?
          decodeObjectPositions(plan.keys, value)
        : value;
    }
    case "record": {
      return isPlainObject(value) ?
          decodeRecordPositions(plan.value, value)
        : value;
    }
  }
}

/** The decoder plan for the date positions declared in a kind's output. */
export function storedPropsReadPlan(
  schema: z.ZodType,
): StoredReadPlan | undefined {
  const shape = kindShapeTypeInfo(schema);
  return shape === undefined ? undefined : shapeReadPlan(shape);
}

/** Decode a row's stored props without re-running its Zod schema. */
export function decodeStoredProps(
  plan: StoredReadPlan | undefined,
  props: Record<string, unknown>,
): Record<string, unknown> {
  return decodeStoredValue(plan, props) as Record<string, unknown>;
}
