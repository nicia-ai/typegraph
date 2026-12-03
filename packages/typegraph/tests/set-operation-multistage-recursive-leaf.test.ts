/**
 * A set-operation leaf that pairs a variable-length traversal with another
 * traversal is refused at compile time with a typed error. The refusal is
 * dialect-independent, so it is pinned here once; that single variable-length
 * leaves still execute is covered by the cross-backend suite
 * (tests/backends/integration/set-operations.ts).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { UnsupportedPredicateError } from "../src/errors";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const knows = defineEdge("knows", {
  schema: z.object({}),
});

const graph = defineGraph({
  id: "set_operation_multistage_recursive_leaf",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

describe("set operation leaf requiring multi-stage recursive compilation", () => {
  it("refuses a leaf with a variable-length hop followed by a second traversal", async () => {
    const [store] = await createStoreWithSchema(graph, createTestBackend());

    const alice = await store.nodes.Person.create({ name: "Alice" });
    const bob = await store.nodes.Person.create({ name: "Bob" });
    await store.edges.knows.create(alice, bob, {});

    const plainQuery = store
      .query()
      .from("Person", "p")
      .select((ctx) => ctx.p.name);

    // Two traversals with a variable-length first hop: standalone, this
    // compiles through compileMultiStageRecursiveQuery; as an operand it is
    // refused at compile time, before the statement reaches the database.
    const multiStageQuery = store
      .query()
      .from("Person", "p")
      .traverse("knows", "e")
      .recursive()
      .to("Person", "friend")
      .traverse("knows", "e2")
      .to("Person", "friendOfFriend")
      .select((ctx) => ctx.friendOfFriend.name);

    const caught = await plainQuery
      .union(multiStageQuery)
      .execute()
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(UnsupportedPredicateError);
    expect((caught as UnsupportedPredicateError).message).toMatch(
      /multiple traversals/,
    );
  });
});
