import { type z } from "zod";

import { ConfigurationError } from "../errors";

/**
 * Valid property schema for a node or edge kind: a Zod object, optionally
 * wrapped in `.readonly()`.
 */
export type KindSchema =
  z.ZodObject<z.ZodRawShape> | z.ZodReadonly<z.ZodObject<z.ZodRawShape>>;

/** The kind entity a property schema is declared for. */
type KindSchemaEntity = "Node" | "Edge";

const NOT_OBJECT_CODES = {
  Node: "NODE_SCHEMA_NOT_OBJECT",
  Edge: "EDGE_SCHEMA_NOT_OBJECT",
} as const satisfies Record<KindSchemaEntity, string>;

/**
 * The Zod schema type of `schema` (`"object"`, `"union"`, `"pipe"`, …), or
 * the JavaScript type of a value that is not a Zod schema at all.
 */
function receivedSchemaType(schema: unknown): string {
  if (typeof schema === "object" && schema !== null && "type" in schema) {
    const { type } = schema as Readonly<{ type: unknown }>;
    if (typeof type === "string") return type;
  }
  return schema === null ? "null" : typeof schema;
}

/**
 * Strips any outer `.readonly()` wrappers from `schema` without unwrapping
 * other wrappers (`.optional()`, `.nullable()`, `z.lazy()`, `.pipe()`, …).
 */
function unwrapReadonlySchema(schema: unknown): unknown {
  let current = schema;
  const seen = new Set<unknown>();
  while (receivedSchemaType(current) === "readonly" && !seen.has(current)) {
    seen.add(current);
    const { def } = current as Readonly<{
      def?: Readonly<{ innerType?: unknown }>;
    }>;
    if (def?.innerType === undefined) break;
    current = def.innerType;
  }
  return current;
}

/**
 * The underlying `z.ZodObject` of `schema` when `schema` is a Zod object
 * (optionally wrapped in `.readonly()` chains) with a readable shape, else
 * `undefined`.
 */
export function unwrapKindObjectSchema(
  schema: unknown,
): z.ZodObject<z.ZodRawShape> | undefined {
  const inner = unwrapReadonlySchema(schema);
  if (receivedSchemaType(inner) !== "object") return undefined;
  const { def } = inner as Readonly<{ def?: Readonly<{ shape?: unknown }> }>;
  return typeof def?.shape === "object" && def.shape !== null ?
      (inner as z.ZodObject<z.ZodRawShape>)
    : undefined;
}

/**
 * The shape of `schema` when it is a Zod object (optionally wrapped in
 * `.readonly()` chains) with a readable shape, else `undefined`: the single
 * owner of "is this a Zod object?". A kind's properties are stored, validated
 * and introspected as such an object, so `defineNode` / `defineEdge` refuse
 * anything else, and the schema introspector reads kind and nested-field
 * shapes through this same answer (treating `undefined` as an unreadable
 * shape). Objects wrapped by `.readonly()`, `.refine()` / `.superRefine()`,
 * and built with `.extend()` stay valid object schemas; a union, intersection,
 * record, a `.transform()` / `.pipe()`, or an object wrapped by `.optional()`
 * / `.nullable()` / `z.lazy()` and similar is not.
 */
export function objectSchemaShape(
  schema: unknown,
): Readonly<Record<string, z.ZodType>> | undefined {
  const objectSchema = unwrapKindObjectSchema(schema);
  if (objectSchema === undefined) return undefined;
  return objectSchema.def.shape as unknown as Readonly<
    Record<string, z.ZodType>
  >;
}

/**
 * Refuses a kind schema that is not a Zod object (optionally wrapped in
 * `.readonly()`), before anything walks its shape. The type parameter already
 * requires `KindSchema`; this is the runtime refusal for callers the type
 * checker does not reach.
 */
export function assertKindSchemaIsObject(
  entity: KindSchemaEntity,
  name: string,
  schema: unknown,
): void {
  if (objectSchemaShape(schema) !== undefined) return;
  const schemaType = receivedSchemaType(unwrapReadonlySchema(schema));
  throw new ConfigurationError(
    `${entity} "${name}" schema must be a Zod object (z.object({...})); received a ${schemaType} schema.`,
    {
      code: NOT_OBJECT_CODES[entity],
      [`${entity.toLowerCase()}Type`]: name,
      schemaType,
    },
    {
      suggestion:
        "Declare the properties as z.object({...}). Model alternatives as a property inside one object (a discriminator field, or a union-typed property), or as separate kinds; apply transforms to individual fields.",
    },
  );
}
