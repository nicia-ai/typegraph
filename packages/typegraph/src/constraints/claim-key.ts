/**
 * The canonical rendering of a value a uniqueness key is derived from.
 *
 * A claim key is the text of the constraint's field values
 * ({@link uniqueKeyValueText}). The same stored value reaches the key owner in
 * two renderings: as a write's parse output, where a `z.date()` value is a
 * `Date` and a `z.object()` value has whatever key order the parse produced,
 * and as the row reads back from storage, where the same date is its ISO text
 * and PostgreSQL's `jsonb` has reordered the object's keys. Keyed as given,
 * the two renderings produce different keys for one value, and a claim one
 * path takes is invisible to a probe another path makes.
 *
 * {@link claimKeyValue} maps both renderings to one, by the schema's
 * structure alone. It is applied by the key owner itself
 * (`uniqueConstraintKey` and `uniqueFieldsKey` in `./index`), to every value
 * on every path, so no caller chooses between a "validated" and a "stored"
 * reading. It is idempotent, and on a parse output whose objects already
 * follow their shapes it returns its input unchanged.
 *
 * At each position the schema reaches:
 *
 *  - **a date** (`z.date()`, `z.coerce.date()`, a refined date): a `Date` is
 *    kept, and stored timestamp text ({@link isPortableTimestamp}, exactly the
 *    text the store writes for a `Date`) becomes that `Date`. A `Date` and its
 *    stored text therefore render identically: at a top-level field as the
 *    JSON-quoted ISO text (`"\"2024-01-02T03:04:05.000Z\""`), which is what a
 *    create has always keyed, and nested inside an object or array as the ISO
 *    text inside that value's JSON.
 *  - **an object** (`z.object()`): rebuilt with its declared keys in the
 *    shape's order and its undeclared keys after them in their given order,
 *    then each declared value walked through its property schema.
 *  - **an array** (`z.array()`): each element walked through the element
 *    schema.
 *
 * The walk reaches a position through the transparent wrappers
 * (`.optional()`, `.nullable()`, `.default()`, `.prefault()`, `.catch()`,
 * `.readonly()`, `.nonoptional()`), through `z.lazy()` (a lazy schema that
 * resolves back to itself without descending into the value stops the walk
 * there), and through the output side of a pipe whose output is a plain
 * schema (`z.string().pipe(z.coerce.date())`, `z.preprocess()`, a codec),
 * because a key is derived from a parse's output. It stops, leaving the value
 * as given, at:
 *
 *  - a pipe whose output is a transform (`.transform()`): the output's
 *    structure is the function's, which no schema states;
 *  - an `.overwrite()` check, for the same reason;
 *  - a union whose branches disagree: each branch that can hold the value is
 *    walked, and the value is canonicalised only when every such branch
 *    renders it to the same key text. A `z.null()`, `z.undefined()`,
 *    `z.void()` or `z.never()` branch holds only values the walk returns as
 *    given, so it has no say. Neither has a branch that structurally cannot
 *    hold the value ({@link branchExcludes}): a primitive of another type
 *    (`z.number()` for a string), a non-array for `z.array()`, a non-object
 *    for `z.object()`, or an object whose required `z.literal()` /
 *    `z.enum()` property is missing or holds another value (a discriminator).
 *    When every branch is excluded, every branch with a say is walked, as if
 *    none were. `z.union([z.date(), z.null()])` and
 *    `z.union([z.date(), z.number()])` are therefore read as a date.
 *    `z.union([z.date(), z.string()])` disagrees on ISO text (one branch
 *    reads a date, the other a string), so that text keys as given, as does an
 *    object under a union of shapes whose key orders differ and that no
 *    discriminator tells apart;
 *  - a record, tuple, intersection, map or set, and every undeclared property.
 *
 * Nothing is parsed: no transform, refinement or coercion runs, because a
 * schema whose parse does not reproduce its own output (a transform that
 * appends to its input) would key a value the row does not hold.
 *
 * The walk is linear in the value. One derivation walks each value at each
 * schema at most once ({@link WalkMemo}): a union whose branches share a
 * recursive property schema walks that property's value once, not once per
 * branch per level, which would be exponential in the depth.
 */
import { type z } from "zod";

import { objectSchemaShape } from "../core/kind-schema";
import {
  checksCannotRewriteValue,
  hasOverwriteCheck,
  unwrapTransparentWrappers,
} from "../core/schema-wrappers";
import { isPortableTimestamp } from "../utils/date";
import { isPlainObject } from "../utils/object";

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
 *
 * `heldAnObject` states that the value is a stored rendering's primitive for
 * a field whose value was an object (`heldAnObjectValue` in
 * `utils/stored-rendering`: a `Date` rendered as its ISO text): it is keyed
 * as its JSON text, the text the object itself keys as, so a write keys its
 * rendering exactly as it would have keyed the object. A boxed primitive is
 * not rendered, so it keys as its JSON text, through its own coercion, as it
 * always has.
 *
 * The value is a stored rendering or a row read back (or the walk's own
 * `Date` revived from stored text, {@link claimKeyValue}), so no caller's
 * `Date` is serialised here.
 */
export function uniqueKeyValueText(
  value: unknown,
  heldAnObject = false,
): string {
  return (
    heldAnObject ? jsonText(value)
    : typeof value === "string" ? value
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
export function claimKeyValue(schema: z.ZodType, value: unknown): unknown {
  return walkValue(schema, value, new Set(), new Map());
}

/**
 * What one key position may hold, as {@link claimKeyIsRepresentationStable}
 * judges it: a scalar of one JSON type, a date, an array, or no value at all
 * (`null` / `undefined`).
 */
type KeyLeaf = "string" | "number" | "boolean" | "date" | "array" | "valueless";

type StabilityDef = WalkedSchemaDef & Readonly<{ innerType?: z.ZodType }>;

/**
 * The wrappers whose output is their inner schema's output: `.prefault()`
 * parses its default through the inner schema, so it holds nothing the inner
 * schema does not, whatever a prefault factory returns. `.default()` and
 * `.catch()` are not among them: each returns its value unparsed.
 */
const PARSING_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "optional",
  "nullable",
  "readonly",
  "nonoptional",
  "prefault",
]);

/**
 * THE leaf a value a schema states outright (a literal's or enum's member) is
 * held as, or `undefined` when it is held otherwise
 * than it keys: a non-finite number (keyed as `Infinity` / `NaN`, stored by
 * JSON as `null`), an object at any depth (returned unparsed, its undeclared
 * keys in an order `jsonb` need not keep), a bigint, a symbol or a function.
 * A `Date` is a date, and an array is an array when every element is one of
 * these leaves.
 */
function statedValueLeaf(value: unknown): KeyLeaf | undefined {
  if (value === null || value === undefined) return "valueless";
  if (typeof value === "string") return "string";
  if (typeof value === "number") {
    return Number.isFinite(value) ? "number" : undefined;
  }
  if (typeof value === "boolean") return "boolean";
  if (value instanceof Date) return "date";
  if (Array.isArray(value)) {
    return value.every((element) => statedValueLeaf(element) !== undefined) ?
        "array"
      : undefined;
  }
  return undefined;
}

/** The leaves each schema node a judge has walked answers. */
type LeavesMemo = Map<z.ZodType, readonly KeyLeaf[] | undefined>;

/**
 * The leaves a schema's every output is one of, or `undefined` when it can
 * hold anything else. This is an ALLOWLIST: a schema type it does not name
 * (an object, a record, a tuple, an intersection, a map or set, a pipe, a
 * transform, a lazy schema, a `.default()`, a `.catch()`, a bigint,
 * `z.any()`, a custom schema, …) answers `undefined`, so a type a later Zod release adds is
 * unstable until someone proves otherwise.
 */
function keyLeaves(
  schema: z.ZodType,
  memo: LeavesMemo,
): readonly KeyLeaf[] | undefined {
  if (memo.has(schema)) return memo.get(schema);
  const leaves = walkKeyLeaves(schema, memo);
  memo.set(schema, leaves);
  return leaves;
}

/** {@link keyLeaves} of one schema node, its children read through `memo`. */
function walkKeyLeaves(
  schema: z.ZodType,
  memo: LeavesMemo,
): readonly KeyLeaf[] | undefined {
  // A check that can rewrite the value, on this node at any depth (a field, a
  // wrapper around it, a union branch, an array element), makes the node's
  // output something no leaf states: a nullable number's `.check()` can
  // return `Infinity`, which keys as such and stores as `null`. The key walk
  // peels wrappers off without reading their checks, so each wrapper is
  // asked too (`z.number().optional().superRefine(…)`).
  if (!checksCannotRewriteValue(schema)) return undefined;
  const def = schema.def as StabilityDef;
  const schemaType: string = schema.type;
  if (PARSING_WRAPPER_TYPES.has(schemaType)) {
    return def.innerType === undefined ?
        undefined
      : keyLeaves(def.innerType, memo);
  }
  switch (schemaType) {
    // A `.default()` is not judged, and its value is never read. Zod holds a
    // stated value and a factory behind one getter that calls the factory, so
    // nothing short of calling it tells the two apart, and one call proves
    // nothing about another: a nullable number's factory can return
    // `Infinity` (keyed as such, stored as `null`) at a create and `0` when
    // an audit asks. The default is returned unparsed, so the inner schema
    // bounds nothing either. `.prefault()` parses its value and is judged.
    case "default": {
      return undefined;
    }
    case "string":
    case "boolean": {
      return [schemaType];
    }
    case "number": {
      return ["number"];
    }
    case "date": {
      return ["date"];
    }
    case "literal":
    case "enum": {
      const values =
        schemaType === "literal" ?
          (def.values ?? [])
        : Object.values(def.entries ?? {});
      const leaves = values.map((value) => statedValueLeaf(value));
      return leaves.every((leaf) => leaf !== undefined) ? leaves : undefined;
    }
    case "null":
    case "undefined":
    case "void":
    case "never": {
      return ["valueless"];
    }
    case "array": {
      // Inside an array a value keys as JSON text, where a `Date` and its
      // stored ISO text render identically.
      return (
          def.element !== undefined &&
            keyLeaves(def.element, memo) !== undefined
        ) ?
          ["array"]
        : undefined;
    }
    case "union": {
      const branches = (def.options ?? []).map((option) =>
        keyLeaves(option, memo),
      );
      return branches.every((leaves) => leaves !== undefined) ?
          branches.flat()
        : undefined;
    }
    default: {
      return undefined;
    }
  }
}

/**
 * Whether the walk's {@link branchExcludes} certainly rules stored ISO text
 * out of a union branch: a number, a boolean, an array, a literal or enum
 * holding no string, or a union every option of which does. A `null` /
 * `undefined` option inside such a union does NOT rule it out: the walk
 * filters a valueless branch only at the union it is walking, so one nested a
 * level deeper lets the whole branch hold the text and key it as given.
 */
function excludesIsoText(schema: z.ZodType): boolean {
  const unwrapped = unwrapTransparentWrappers(schema);
  if (hasOverwriteCheck(unwrapped)) return false;
  const def = unwrapped.def as StabilityDef;
  const schemaType: string = unwrapped.type;
  switch (schemaType) {
    case "number":
    case "boolean":
    case "array": {
      return true;
    }
    case "literal":
    case "enum": {
      const values =
        schemaType === "literal" ?
          (def.values ?? [])
        : Object.values(def.entries ?? {});
      return values.every((value) => typeof value !== "string");
    }
    case "union": {
      const options = def.options ?? [];
      return (
        options.length > 0 && options.every((option) => excludesIsoText(option))
      );
    }
    default: {
      return false;
    }
  }
}

/**
 * Whether a union holding a date reads that date's stored ISO text back as a
 * date: every branch with a say that holds no date must rule the text out
 * ({@link excludesIsoText}), and a branch that holds one must itself be a date
 * or such a union. Otherwise the walk ({@link walkUnion}) renders the text two
 * ways, finds the branches disagree, and keys it as given (unquoted), where a
 * create keys the `Date` (quoted).
 */
function datesKeyStably(schema: z.ZodType, memo: LeavesMemo): boolean {
  const def = schema.def as StabilityDef;
  const schemaType: string = schema.type;
  if (PARSING_WRAPPER_TYPES.has(schemaType)) {
    return def.innerType === undefined || datesKeyStably(def.innerType, memo);
  }
  if (schemaType !== "union") return true;
  return (def.options ?? []).every((option) => {
    const unwrapped = unwrapTransparentWrappers(option);
    if (VALUELESS_TYPES.has(unwrapped.type)) return true;
    const holdsDate = keyLeaves(option, memo)?.includes("date") === true;
    return holdsDate ? datesKeyStably(option, memo) : excludesIsoText(option);
  });
}

/**
 * Whether every value a unique field's schema holds keys to ONE key whichever
 * rendering reaches the key owner: a write's parse output, or the row read
 * back from storage (SQLite's JSON text, PostgreSQL's `jsonb`).
 *
 * Stable by construction, not by exclusion: only a field whose every output is
 * a string, a finite number, a boolean, a date, `null` / `undefined`, or an
 * array of such values (nested arrays included) passes, reached through
 * `.optional()`, `.nullable()`, `.readonly()`, `.nonoptional()`,
 * `.prefault()`, and unions of such schemas, except a union in which a date sits beside a branch that
 * holds strings, or beside one the walk cannot rule stored ISO text out of
 * ({@link datesKeyStably}): stored ISO text then reads two ways. A scalar keys as its
 * own text, an array as its JSON text, and a top-level date as its quoted ISO
 * text, which its stored text maps back to.
 *
 * A schema node carrying a check not proven to return the value it was
 * handed ({@link checksCannotRewriteValue}) is unstable, at any depth and on
 * any wrapper: an `.overwrite()` (`.trim()` included), a `.refine()`, a
 * `.superRefine()`, a `.check(fn)`, a `z.url()` format. Their output is
 * unchecked code, and a number's can be non-finite. A `.default()` at any depth is unstable,
 * stated value and factory alike, and its value is never read: Zod cannot
 * tell the two apart without calling the factory, and one call does not
 * bound another (see {@link walkKeyLeaves}). Everything else is unstable,
 * and `tests/property/claim-key-stability.test.ts` holds every stable shape
 * to the claim, through real storage on every lane. An object in particular
 * never passes: its key's bytes follow the declared order of its fields,
 * which the persisted schema hash does not record (two Stores declaring one
 * object in two orders share a hash and key it two ways).
 *
 * A caller that derives a holder's key from its stored row and compares it
 * with the key a create claimed may only judge a constraint whose fields all
 * pass, of a kind whose object schema cannot rewrite them
 * ({@link claimKeysAreRepresentationStable}): elsewhere a create's claim and
 * the stored row's key legitimately differ.
 */
export function claimKeyIsRepresentationStable(schema: z.ZodType): boolean {
  return createClaimKeyStabilityJudge()(schema);
}

/** {@link claimKeyIsRepresentationStable}, over a judge's shared memo. */
export type ClaimKeyStabilityJudge = (schema: z.ZodType) => boolean;

/**
 * A {@link claimKeyIsRepresentationStable} that judges each schema node once
 * for its lifetime, however many fields, constraints or kinds share it. It
 * runs no user code: it reads no default, and calls no factory, refinement,
 * transform or lazy getter it does not already resolve for the key walk.
 */
export function createClaimKeyStabilityJudge(): ClaimKeyStabilityJudge {
  const memo: LeavesMemo = new Map();
  return (schema) => {
    const leaves = keyLeaves(schema, memo);
    if (leaves === undefined) return false;
    if (!leaves.includes("date")) return true;
    return !leaves.includes("string") && datesKeyStably(schema, memo);
  };
}

/**
 * Whether a kind's object schema carries a check that can rewrite the values
 * a parse returns. Its fields' schemas then do not state what a create
 * stores: an object-level `.overwrite()` replaces the parsed object, and a
 * custom check is handed it and can mutate it in place (`.refine()`) or
 * replace it (`.superRefine()` and `.check()` through their context's
 * `value`), so a nullable number can become `Infinity`, which a create reads
 * as set and JSON stores as `null`.
 *
 * An ALLOWLIST, the one {@link checksCannotRewriteValue} owns for every
 * schema node: an object is proven not to rewrite only when every check it
 * carries is one that returns its value unchanged. Zod records every check
 * above as `"overwrite"` or `"custom"`, neither of which is proven, and a
 * check type a later release adds rewrites until someone proves otherwise.
 * No refinement is proven harmless, a no-op `.refine(() => true)` included:
 * which values its callback touches is code, not structure. `.describe()`,
 * `.meta()`, `.strict()`, `.strip()`, `.loose()` and `.catchall()`
 * add no check. A `.transform()`, `.pipe()` or `z.preprocess()` on the object
 * is a pipe, which `defineNode` refuses (`assertKindSchemaIsObject`).
 */
export function kindSchemaCanRewriteValues(schema: z.ZodType): boolean {
  return !checksCannotRewriteValue(schema);
}

/**
 * THE judgement of whether a kind's claim keys over `fields` are the keys its
 * stored rows derive: the kind's object schema cannot rewrite its values
 * ({@link kindSchemaCanRewriteValues}), and every field is declared by it and
 * keys every value one way ({@link claimKeyIsRepresentationStable}, through
 * `isStable`).
 */
export function claimKeysAreRepresentationStable(
  isStable: ClaimKeyStabilityJudge,
  kindSchema: z.ZodType,
  fields: readonly string[],
): boolean {
  if (kindSchemaCanRewriteValues(kindSchema)) return false;
  const shape = objectSchemaShape(kindSchema);
  if (shape === undefined) return false;
  return fields.every((field) => {
    const fieldSchema = Object.hasOwn(shape, field) ? shape[field] : undefined;
    return fieldSchema !== undefined && isStable(fieldSchema);
  });
}
