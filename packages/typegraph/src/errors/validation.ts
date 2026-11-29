/**
 * Contextual Validation Utilities
 *
 * Provides Zod validation wrappers that include full context about
 * which entity (node/edge) and operation (create/update) failed.
 *
 * @example
 * ```typescript
 * const props = validateNodeProps(schema, input, {
 *   kind: "Person",
 *   operation: "create",
 * });
 * ```
 */

import { type ZodError, type ZodType } from "zod";

import type { KindEntity } from "../core/types";
import {
  CANONICAL_DATE_OPERAND_EXPECTATION,
  describeDateOperand,
} from "../utils/date";
import {
  findUnstorableDate,
  type PropsDateValue,
  renderStoredValue,
} from "../utils/stored-rendering";
import { ValidationError, type ValidationIssue } from "./index";

// ============================================================
// Types
// ============================================================

/**
 * Context for validation operations.
 */
export type ValidationContext = Readonly<{
  /** Type of entity being validated */
  entityType: KindEntity;
  /** Kind/type name of the entity */
  kind: string;
  /** Operation being performed */
  operation: "create" | "update";
  /** Entity ID (for updates) */
  id?: string;
}>;

// ============================================================
// Validation Functions
// ============================================================

/**
 * The code an option object's unrecognized key is reported under — Zod's
 * own code for the same fault, so a caller routing on `issue.code` reads one
 * spelling whether the refusal came from a schema or an option surface.
 */
const UNRECOGNIZED_OPTION_KEY_CODE = "unrecognized_keys";

/**
 * THE issue list for an option object's keys that `acceptedKeys` does not
 * name, one issue per key at `${path}.${key}`. Every option surface that
 * refuses rather than ignores an unknown key (a composition attachment, a
 * `reparent`, `parts()` / `wholes()`, `subgraph({ composition })`) builds its
 * `ValidationError` from this, so a typo is reported the same way on each.
 */
export function unrecognizedOptionKeyIssues(
  value: Readonly<Record<string, unknown>>,
  path: string,
  acceptedKeys: readonly string[],
): readonly ValidationIssue[] {
  return Object.keys(value)
    .filter((key) => !acceptedKeys.includes(key))
    .map((key) => ({
      path: `${path}.${key}`,
      message: `Unknown key. Accepted keys: ${acceptedKeys.join(", ")}.`,
      code: UNRECOGNIZED_OPTION_KEY_CODE,
    }));
}

/**
 * Converts Zod issues to ValidationIssue format.
 */
export function zodIssuesToValidationIssues(
  error: ZodError,
): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
    code: issue.code,
  }));
}

/**
 * Builds a descriptive location string for error messages.
 */
function buildLocationString(context: ValidationContext): string {
  if (context.id) {
    return `${context.kind}/${context.id}`;
  }
  return `new ${context.kind}`;
}

/**
 * The issue a props value raises when it holds a `Date` no backend can store
 * as a date — one outside the years 0001 to 9999 (`findUnstorableDate`,
 * deciding through `canonicalDateOperandText` like every date operand) — or
 * `undefined` when it holds none. The one decision every write that stores
 * props makes: the store's own writes ({@link validateProps}) and
 * `importGraph`, on the props each import strategy persists.
 */
export function unstorableDateIssue(
  props: unknown,
): ValidationIssue | undefined {
  const unstorable = findUnstorableDate(props);
  return unstorable === undefined ? undefined : (
      unstorableDateIssueOf(unstorable)
    );
}

/**
 * Validates props with full context for error messages.
 *
 * Props the schema accepts must also be storable on every backend: a `Date`
 * anywhere in them is written as the ISO text of the instant it holds (its
 * stored rendering, which the store's writes take through
 * {@link validateStoredProps}; the props returned here are the schema's own
 * output, untouched), so an invalid one or one outside the
 * years 0001 to 9999 is refused (`findUnstorableDate`, deciding through
 * `canonicalDateOperandText` like every date operand). PostgreSQL could not
 * cast such a stored value to `timestamptz`, so it broke every later date
 * predicate, ordering or typed read of the property there.
 *
 * @param schema - Zod schema to validate against
 * @param props - Properties to validate
 * @param context - Context about the entity and operation
 * @returns Validated and transformed props
 * @throws ValidationError with full context if validation fails
 *
 * @example
 * ```typescript
 * const validatedProps = validateProps(personSchema, input, {
 *   entityType: "node",
 *   kind: "Person",
 *   operation: "create",
 * });
 * ```
 */
export function validateProps<T>(
  schema: ZodType<T>,
  props: unknown,
  context: ValidationContext,
): T {
  const parsed = parseProps(schema, props, context);
  const unstorable = unstorableDateIssue(parsed);
  if (unstorable !== undefined) throwUnstorableDate(unstorable, context);
  return parsed;
}

/**
 * The schema's output for `props`, or the `ValidationError` naming its
 * issues.
 */
function parseProps<T>(
  schema: ZodType<T>,
  props: unknown,
  context: ValidationContext,
): T {
  const result = schema.safeParse(props);
  if (result.success) return result.data;
  throw new ValidationError(
    `Invalid ${context.entityType} props for ${buildLocationString(context)}: ${result.error.message}`,
    {
      entityType: context.entityType,
      kind: context.kind,
      operation: context.operation,
      ...(context.id !== undefined && { id: context.id }),
      issues: zodIssuesToValidationIssues(result.error),
    },
    { cause: result.error },
  );
}

/**
 * The schema's output for a node kind's props, refused only as the schema
 * refuses them: no storability walk. For a write that decides storability
 * itself, from the one stored rendering it writes (a set update, through
 * `encodeStoredDatesFor`), refusing with {@link throwUnstorableDate}.
 */
export function parseNodeProps(
  schema: ZodType,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): Record<string, unknown> {
  return parseProps(schema, props, {
    entityType: "node",
    ...context,
  }) as Record<string, unknown>;
}

/**
 * Throws the `ValidationError` every write refuses an unstorable `Date` with
 * (the one {@link validateProps} and {@link validateStoredProps} throw).
 */
export function throwUnstorableDate(
  unstorable: ValidationIssue,
  context: ValidationContext,
): never {
  throw new ValidationError(
    `Invalid ${context.entityType} props for ${buildLocationString(context)}: ${unstorable.path}: ${unstorable.message}`,
    {
      entityType: context.entityType,
      kind: context.kind,
      operation: context.operation,
      ...(context.id !== undefined && { id: context.id }),
      issues: [unstorable],
    },
    {
      suggestion:
        "A Date outside the years 0001 to 9999 cannot be stored as a date on every backend.",
    },
  );
}

/**
 * The issue an unstorable `Date` the stored rendering met (`renderStoredValue`)
 * is refused with.
 */
export function unstorableDateIssueOf(
  unstorable: PropsDateValue,
): ValidationIssue {
  return {
    path: unstorable.path,
    message: `Expected ${CANONICAL_DATE_OPERAND_EXPECTATION}, got ${describeDateOperand(unstorable.value)}`,
  };
}

/**
 * THE validation every store write applies to the props it stores: the
 * schema's parse ({@link validateProps}'s, with the same refusals), then the
 * output's stored rendering (`renderStoredValue`), returned in place of the
 * output. Every `Date` in it is the canonical ISO text of the instant it held,
 * read once, so storage writes, the uniqueness claim is keyed from, sidecars
 * and history record one representation, and no caller code (a `Date`'s own
 * `toJSON`) runs after validation. A `Date` no backend can store (an invalid
 * one, or one outside the years 0001 to 9999) is refused here, from the same
 * read, before any statement.
 */
function validateStoredProps(
  schema: ZodType,
  props: unknown,
  context: ValidationContext,
): Record<string, unknown> {
  return parseStoredProps(schema, props, context).stored;
}

/**
 * A store write's validated props in both forms one parse gives:
 * `stored`, the stored rendering every write stores and every key is derived
 * from ({@link validateStoredProps}), and `output`, the schema's own output it
 * was rendered from.
 */
export type ParsedStoredProps = Readonly<{
  output: Record<string, unknown>;
  stored: Record<string, unknown>;
}>;

function parseStoredProps(
  schema: ZodType,
  props: unknown,
  context: ValidationContext,
): ParsedStoredProps {
  const output = parseProps(schema, props, context) as Record<string, unknown>;
  const rendering = renderStoredValue(output);
  if (rendering.unstorableDate !== undefined) {
    throwUnstorableDate(
      unstorableDateIssueOf(rendering.unstorableDate),
      context,
    );
  }
  return { output, stored: rendering.value as Record<string, unknown> };
}

/**
 * {@link parseStoredProps} for a node kind's props, for a write that also
 * hands them on as the input of an update: a get-or-create whose match owes
 * an update re-parses the props through the kind's schema, which reads the
 * schema's output (a `z.lazy()` date, a piped date) as the caller's input
 * was read, where the stored text would be refused.
 */
export function parseStoredNodeProps(
  schema: ZodType,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): ParsedStoredProps {
  return parseStoredProps(schema, props, { entityType: "node", ...context });
}

/** {@link parseStoredNodeProps} for an edge kind's props. */
export function parseStoredEdgeProps(
  schema: ZodType,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): ParsedStoredProps {
  return parseStoredProps(schema, props, { entityType: "edge", ...context });
}

/** {@link validateStoredProps} for a node kind's props. */
export function validateStoredNodeProps(
  schema: ZodType,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): Record<string, unknown> {
  return validateStoredProps(schema, props, { entityType: "node", ...context });
}

/** {@link validateStoredProps} for an edge kind's props. */
export function validateStoredEdgeProps(
  schema: ZodType,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): Record<string, unknown> {
  return validateStoredProps(schema, props, { entityType: "edge", ...context });
}

/**
 * Validates node props with full context.
 *
 * Convenience wrapper around validateProps for node operations.
 *
 * @example
 * ```typescript
 * const props = validateNodeProps(schema, input, {
 *   kind: "Person",
 *   operation: "create",
 * });
 * ```
 */
export function validateNodeProps<T>(
  schema: ZodType<T>,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): T {
  return validateProps(schema, props, {
    entityType: "node",
    ...context,
  });
}

/**
 * Validates edge props with full context.
 *
 * Convenience wrapper around validateProps for edge operations.
 *
 * @example
 * ```typescript
 * const props = validateEdgeProps(schema, input, {
 *   kind: "worksAt",
 *   operation: "create",
 * });
 * ```
 */
export function validateEdgeProps<T>(
  schema: ZodType<T>,
  props: unknown,
  context: Readonly<{
    kind: string;
    operation: "create" | "update";
    id?: string;
  }>,
): T {
  return validateProps(schema, props, {
    entityType: "edge",
    ...context,
  });
}

/**
 * Wraps a Zod error with TypeGraph context.
 *
 * Use this when you've already caught a ZodError and want to
 * convert it to a ValidationError with context.
 *
 * @example
 * ```typescript
 * try {
 *   schema.parse(input);
 * } catch (error) {
 *   if (error instanceof ZodError) {
 *     throw wrapZodError(error, {
 *       entityType: "node",
 *       kind: "Person",
 *       operation: "create",
 *     });
 *   }
 *   throw error;
 * }
 * ```
 */
export function wrapZodError(
  error: ZodError,
  context: ValidationContext,
): ValidationError {
  const issues = zodIssuesToValidationIssues(error);
  const location = buildLocationString(context);

  return new ValidationError(
    `Validation failed for ${context.entityType} ${location}: ${error.message}`,
    {
      entityType: context.entityType,
      kind: context.kind,
      operation: context.operation,
      ...(context.id !== undefined && { id: context.id }),
      issues,
    },
    { cause: error },
  );
}

/**
 * Creates a simple ValidationError without Zod context.
 *
 * Use this for custom validation rules that aren't part of a Zod schema.
 *
 * @example
 * ```typescript
 * if (startDate > endDate) {
 *   throw createValidationError(
 *     "Start date must be before end date",
 *     [{ path: "startDate", message: "Must be before endDate" }],
 *     { entityType: "edge", kind: "employment", operation: "create" }
 *   );
 * }
 * ```
 */
export function createValidationError(
  message: string,
  issues: ValidationIssue[],
  context?: Partial<ValidationContext>,
): ValidationError {
  return new ValidationError(message, {
    ...(context?.entityType !== undefined && {
      entityType: context.entityType,
    }),
    ...(context?.kind !== undefined && { kind: context.kind }),
    ...(context?.operation !== undefined && { operation: context.operation }),
    ...(context?.id !== undefined && { id: context.id }),
    issues,
  });
}
