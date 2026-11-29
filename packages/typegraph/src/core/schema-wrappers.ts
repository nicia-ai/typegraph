import { type z } from "zod";

/**
 * The schema wrappers whose input is their inner schema's input and whose
 * output is their inner schema's output (or a value the wrapper states, of
 * the same type: a default, a catch value).
 */
const TRANSPARENT_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "catch",
  "readonly",
  "nonoptional",
]);

/** What a check's definition says it is. */
type CheckDef = Readonly<{ check: string; format?: string }>;

type WrapperDef = Readonly<{
  innerType?: z.ZodType;
  checks?: readonly Readonly<{ _zod: Readonly<{ def: CheckDef }> }>[];
  /** Set when the schema is itself a check (`z.email()`, `z.url()`, `z.int()`). */
  check?: string;
  format?: string;
}>;

/**
 * The check kinds (`def.check`) Zod 4 builds whose check function only reads
 * the value and records issues, so a parse through them returns the value it
 * was handed. Each was read in Zod 4.6.5's `core/checks`, where the one check
 * that assigns its payload's value is `"overwrite"`:
 *
 *  - `"less_than"`, `"greater_than"`, `"multiple_of"` (`.min()`, `.max()`,
 *    `.gt()`, `.positive()`, `.multipleOf()`, …): compare the value with a
 *    stated bound;
 *  - `"number_format"`, `"bigint_format"` (`.int()`, `.safe()`, `z.int32()`,
 *    …): test the value's range and integrality;
 *  - `"min_length"`, `"max_length"`, `"length_equals"`, `"min_size"`,
 *    `"max_size"`, `"size_equals"` (`.min()` / `.length()` on a string or
 *    array, `.size()` on a set or file): read the value's `length` / `size`;
 *  - `"mime_type"`: reads a file's `type`;
 *  - `"describe"`, `"meta"` (`.check(z.describe())`, `.check(z.meta())`):
 *    register metadata and run nothing at parse.
 *
 * `"string_format"` is safe only for the formats in
 * {@link NON_REWRITING_STRING_FORMATS}. Everything else can rewrite: an
 * `"overwrite"` (`.trim()`, `.toLowerCase()`, `.normalize()`,
 * `.overwrite()`) assigns its function's result; a `"custom"` check
 * (`.refine()`, `.superRefine()`, `.check(fn)`) is handed the value, which it
 * can mutate in place or replace through its context's `value`; a
 * `"property"` / `"properties"` check parses a property through a nested
 * schema whose own checks are handed that property; and a check kind a later
 * Zod release adds rewrites until someone proves otherwise.
 */
const NON_REWRITING_CHECKS: ReadonlySet<string> = new Set([
  "less_than",
  "greater_than",
  "multiple_of",
  "number_format",
  "bigint_format",
  "min_length",
  "max_length",
  "length_equals",
  "min_size",
  "max_size",
  "size_equals",
  "mime_type",
  "describe",
  "meta",
]);

/**
 * The `"string_format"` formats whose check returns the string it was handed:
 * every format Zod 4.6.5 builds except `"url"`, whose check replaces the value
 * with its trimmed (or, under `normalize`, its normalized) text. A
 * `z.stringFormat()` of a format named here calls its function on the string,
 * a primitive it cannot rewrite; one of a format named otherwise is unproven,
 * as is any format a later release adds.
 */
const NON_REWRITING_STRING_FORMATS: ReadonlySet<string> = new Set([
  "base64",
  "base64url",
  "cidrv4",
  "cidrv6",
  "credit_card",
  "cuid",
  "cuid2",
  "date",
  "datetime",
  "duration",
  "e164",
  "email",
  "emoji",
  "ends_with",
  "guid",
  "iban",
  "includes",
  "ipv4",
  "ipv6",
  "jwt",
  "ksuid",
  "lowercase",
  "mac",
  "nanoid",
  "regex",
  "starts_with",
  "time",
  "ulid",
  "uppercase",
  "uuid",
  "xid",
]);

/**
 * THE judgement of whether every check a schema node carries is proven to
 * return the value it was handed: each is a check kind in
 * {@link NON_REWRITING_CHECKS}, or a `"string_format"` of a format in
 * {@link NON_REWRITING_STRING_FORMATS}. An ALLOWLIST: a check of any other
 * kind (an `.overwrite()`, a refinement, a `.check(fn)`, one a later Zod
 * release adds) may rewrite the value, so the schema's structure does not
 * state the parse output. A schema that is itself a check (`z.email()`,
 * `z.url()`, `z.int()`), which Zod runs before the checks it carries, is
 * judged as one. Reads this node's own checks only; a caller walking a schema
 * asks it of every node it walks, wrappers included.
 */
export function checksCannotRewriteValue(schema: z.ZodType): boolean {
  const def = schema.def as WrapperDef;
  const own: readonly CheckDef[] =
    def.check === undefined ? []
    : def.format === undefined ? [{ check: def.check }]
    : [{ check: def.check, format: def.format }];
  const carried = (def.checks ?? []).map((check) => check._zod.def);
  return [...own, ...carried].every((check) =>
    check.check === "string_format" ?
      check.format !== undefined &&
      NON_REWRITING_STRING_FORMATS.has(check.format)
    : NON_REWRITING_CHECKS.has(check.check),
  );
}

/**
 * Whether a schema carries an `.overwrite()` check: one that replaces the
 * value on every parse, so neither its input nor its output is stated by the
 * schema's structure.
 */
export function hasOverwriteCheck(schema: z.ZodType): boolean {
  const checks = (schema.def as WrapperDef).checks ?? [];
  return checks.some((check) => check._zod.def.check === "overwrite");
}

/**
 * `schema` with every transparent wrapper (`.optional()`, `.nullable()`,
 * `.default()`, `.prefault()`, `.catch()`, `.readonly()`, `.nonoptional()`)
 * peeled off.
 */
export function unwrapTransparentWrappers(schema: z.ZodType): z.ZodType {
  const inner = (schema.def as WrapperDef).innerType;
  return TRANSPARENT_WRAPPER_TYPES.has(schema.type) && inner !== undefined ?
      unwrapTransparentWrappers(inner)
    : schema;
}
