import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import { ConfigurationError, defineEdge, defineNode, type Node } from "../src";

const conflictingNode = z.object({ kind: z.literal("external") });
const conflictingEdge = z.object({ fromId: z.number() });

function declareConflictingNode() {
  return defineNode("Person", { schema: conflictingNode });
}

function defineGenericNode<S extends z.ZodObject<z.ZodRawShape>>(schema: S) {
  return defineNode("Generic", { schema });
}

describe("structural fields in kind schemas", () => {
  it("refuses an otherwise impossible node declaration", () => {
    // TypeScript accepts this schema. Intersecting its kind with
    // TypeGraph's own literal made the entire public instance type never.
    expectTypeOf<Node<ReturnType<typeof declareConflictingNode>>>().toBeNever();
    expect(declareConflictingNode).toThrow(
      expect.objectContaining({
        name: ConfigurationError.name,
        code: "CONFIGURATION_ERROR",
        message: 'Node "Person" schema contains reserved property names: kind',
        suggestion:
          "Rename the conflicting properties. Reserved names (id, kind, meta) are added automatically to all nodes.",
      }),
    );
    expect(() => defineEdge("links", { schema: conflictingEdge })).toThrow(
      /reserved property names: fromId/u,
    );
  });

  it("keeps the runtime guard when the shape has been widened", () => {
    const nodeSchema: z.ZodObject<z.ZodRawShape> = z.object({
      id: z.string(),
      kind: z.string(),
      meta: z.unknown(),
    });
    const edgeSchema: z.ZodObject<z.ZodRawShape> = conflictingEdge;
    expect(() => defineNode("Person", { schema: nodeSchema })).toThrow(
      /reserved property names: id, kind, meta/u,
    );
    expect(() => defineEdge("links", { schema: edgeSchema })).toThrow(
      /reserved property names: fromId/u,
    );
  });

  it("allows nested structural names and ordinary top-level props", () => {
    const schema = z.object({
      type: z.string(),
      fromId: z.string(),
      payload: z.object({ id: z.string(), kind: z.string(), meta: z.string() }),
    });
    const Person = defineNode("Person", { schema });
    expectTypeOf<Node<typeof Person>["kind"]>().toEqualTypeOf<"Person">();
    expectTypeOf<Node<typeof Person>["type"]>().toEqualTypeOf<string>();
    expectTypeOf<Node<typeof Person>["fromId"]>().toEqualTypeOf<string>();
    expect(Person.schema).toBe(schema);
    const generic = defineGenericNode(schema);
    expect(generic.schema).toBe(schema);
    expectTypeOf<Node<typeof generic>["type"]>().toEqualTypeOf<string>();

    const edgeSchema = z.object({ type: z.string(), payload: schema });
    const edge = defineEdge("links", {
      schema: edgeSchema,
      from: [Person],
      to: { Person: [Person] },
    });
    expect(edge.schema).toBe(edgeSchema);
    expect(defineEdge("empty").schema.shape).toEqual({});
  });
});
