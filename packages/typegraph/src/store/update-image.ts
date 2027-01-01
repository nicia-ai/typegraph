/**
 * THE post-update image of a stored row: the one owner of what a write that
 * keeps part of a row stores.
 *
 * A row holds its schema's OUTPUT. A write that states some properties and
 * keeps the rest merges what it states over the stored row and parses the
 * whole through the kind's schema, because an object-level refinement must
 * see the complete row. That parse reads the kept values, which are output,
 * as input. The image is therefore held to one rule:
 *
 *  - ONE image. The object the schema returned is the object the caller
 *    stores, keys uniqueness claims from and records. Nothing is written back
 *    over it, so a refinement never approves a row other than the stored one.
 *  - A kept property keeps its value. If the parse would change, drop or
 *    refuse the stored value of a property the write does not state, the
 *    write is refused with a `ValidationError` whose issue names the property
 *    under `STORED_PROPERTY_NOT_PRESERVED_CODE`. Values are compared as
 *    stored (a `Date` as its ISO text, objects without regard to key order).
 *  - A DERIVED property (one an object-level `.overwrite()` computes from
 *    others) follows the same rule: a write that would move it must state it.
 *    What it states is the schema's input, so the derivation still decides
 *    the stored value.
 *  - A property the row does not hold may be filled by the schema (a
 *    `.default()`, a `.prefault()`, a `.catch()`).
 *  - A stored key the schema does not declare, left from an earlier version
 *    of it, is dropped when the schema strips it. No write can state such a
 *    key, so refusing would leave the row impossible to update.
 */
import { type z } from "zod";

import { objectSchemaShape } from "../core/kind-schema";
import { type KindEntity } from "../core/types";
import {
  STORED_PROPERTY_NOT_PRESERVED_CODE,
  ValidationError,
  type ValidationIssue,
} from "../errors";
import {
  validateStoredEdgeProps,
  validateStoredNodeProps,
} from "../errors/validation";
import { canonicalEqual } from "../schema/canonical";
import { createDataKeyedBag, hasOwnKey } from "../utils/object";
import { storedRendering } from "../utils/stored-rendering";
import { reviveStoredDateProps } from "./stored-date-revival";

type Props = Readonly<Record<string, unknown>>;

/** The row an update image is for, and how to get past its refusal. */
export type UpdateImageContext = Readonly<{
  entityType: KindEntity;
  kind: string;
  id: string;
  /** Replaces the default advice to state the refused properties. */
  suggestion?: string;
}>;

type KeptProperties = Readonly<{
  schema: z.ZodType;
  /** The row's props as stored. */
  stored: Props;
  /** The stored properties the write does not change. */
  kept: readonly string[];
  context: UpdateImageContext;
}>;

function defaultSuggestion(
  context: UpdateImageContext,
  properties: readonly string[],
): string {
  const names = properties.map((property) => `"${property}"`).join(", ");
  const windowEnd =
    context.entityType === "edge" ?
      " A reparent ends the current attachment through this same write: end it first with an edge update that states the property and validTo."
    : "";
  return `State ${names} in the update, as you would in a create, or change the schema so that its output parses to itself. A property derived from others must be stated together with them.${windowEnd}`;
}

function refuseKeptProperties(
  context: UpdateImageContext,
  issues: readonly ValidationIssue[],
  properties: readonly string[],
  cause?: unknown,
): ValidationError {
  const names = properties.map((property) => `"${property}"`).join(", ");
  const { entityType, kind, id } = context;
  return new ValidationError(
    `Cannot update ${entityType} ${kind}/${id}: its schema does not keep the stored value of ${names}, which the write does not change`,
    { entityType, kind, operation: "update", id, issues },
    {
      suggestion: context.suggestion ?? defaultSuggestion(context, properties),
      ...(cause !== undefined && { cause }),
    },
  );
}

/**
 * The refusal of an image that changes or drops a kept property, or
 * `undefined` when every kept property has its stored value in it.
 */
export function keptPropertyRefusal(
  request: KeptProperties & Readonly<{ image: Props }>,
): ValidationError | undefined {
  const { schema, stored, kept, context, image } = request;
  const shape = objectSchemaShape(schema) ?? {};
  const changed = kept.filter((property) => {
    const before = stored[property];
    if (before === undefined) return false;
    const after = hasOwnKey(image, property) ? image[property] : undefined;
    return after === undefined ?
        Object.hasOwn(shape, property)
      : !canonicalEqual(before, after);
  });
  if (changed.length === 0) return undefined;
  return refuseKeptProperties(
    context,
    changed.map((property) => ({
      path: property,
      message: "Re-validating the stored value would change it",
      code: STORED_PROPERTY_NOT_PRESERVED_CODE,
    })),
    changed,
  );
}

/**
 * The kept values as the schema reads them: dates revived, and every object
 * copied, so schema code that changes its input in place cannot reach the
 * stored props the image is compared with.
 */
function keptInput({
  schema,
  stored,
  kept,
}: Pick<KeptProperties, "schema" | "stored" | "kept">): Props {
  const input = createDataKeyedBag<unknown>();
  for (const property of kept) {
    const value = stored[property];
    input[property] =
      typeof value === "object" && value !== null ?
        storedRendering(value)
      : value;
  }
  return reviveStoredDateProps(schema, input);
}

/**
 * `error`, the schema's refusal of a merged row, as the refusal of the kept
 * properties at fault when there are any: those whose own schema refuses
 * their stored value. An issue a cross-field rule reports at a kept property
 * is not one, since that value is valid by itself.
 */
function explainParseRefusal(error: unknown, request: KeptProperties): unknown {
  if (!(error instanceof ValidationError)) return error;
  const { schema, kept, context } = request;
  const shape = objectSchemaShape(schema) ?? {};
  const input = keptInput(request);
  const refused = kept.filter(
    (property) =>
      Object.hasOwn(shape, property) &&
      input[property] !== undefined &&
      shape[property]?.safeParse(input[property]).success === false,
  );
  if (refused.length === 0) return error;
  const isRefused = (path: string): boolean =>
    refused.some(
      (property) => path === property || path.startsWith(`${property}.`),
    );
  return refuseKeptProperties(
    context,
    error.details.issues.map((issue) =>
      isRefused(issue.path) ?
        { ...issue, code: STORED_PROPERTY_NOT_PRESERVED_CODE }
      : issue,
    ),
    refused,
    error.cause,
  );
}

/**
 * The image a write leaves that states `patch` over the row `stored`: what it
 * stores and keys claims from, in its stored rendering. A key `patch` holds
 * is stated even when its value is `undefined`, which unsets the property.
 *
 * @throws ValidationError when the schema refuses the merged row, or would
 *   not keep a stored property `patch` does not state.
 */
export function resolveUpdateImage(
  request: Readonly<{
    schema: z.ZodType;
    stored: Props;
    patch: Props;
    context: UpdateImageContext;
  }>,
): Record<string, unknown> {
  const { schema, stored, patch, context } = request;
  const { entityType, kind, id } = context;
  const keptProperties: KeptProperties = {
    schema,
    stored,
    kept: Object.keys(stored).filter((property) => !hasOwnKey(patch, property)),
    context,
  };
  // Data-keyed: on an ordinary object an absent property named after an
  // `Object.prototype` member would read as the inherited function.
  const input = Object.assign(
    createDataKeyedBag<unknown>(),
    keptInput(keptProperties),
    patch,
  );
  const validate =
    entityType === "node" ? validateStoredNodeProps : validateStoredEdgeProps;
  let image: Record<string, unknown>;
  try {
    image = validate(schema, input, { kind, operation: "update", id });
  } catch (error) {
    throw explainParseRefusal(error, keptProperties);
  }
  const refusal = keptPropertyRefusal({ ...keptProperties, image });
  if (refusal !== undefined) throw refusal;
  return image;
}

/**
 * The patch that applies `props`, a complete create input, to an existing
 * row of the SAME kind: what the caller stated, and every property the schema
 * filled in on `output` stated as absent, so the update's parse fills it again
 * rather than keeping the stored value or re-reading the filled one as input.
 * The props of one kind are not input for another kind's schema; a match on a
 * sibling kind takes the validated output instead.
 */
export function patchFromCreateInput(
  props: Props,
  output: Props,
): Record<string, unknown> {
  const patch = createDataKeyedBag<unknown>();
  for (const property of Object.keys(output)) patch[property] = undefined;
  return Object.assign(patch, props);
}
