import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode, partOf } from "../../../src";
import { indexSubgraph, type QueryHookContext } from "../../../src/store-entry";
import { integrationTestGraph } from "./fixtures";
import { type IntegrationTestContext } from "./test-context";

const HookWhole = defineNode("HookWhole", {
  schema: z.object({ name: z.string() }),
});
const HookPart = defineNode("HookPart", {
  schema: z.object({ name: z.string() }),
});
const hookPartOf = defineEdge("hookPartOf", { schema: z.object({}) });

const hookCompositionGraph = defineGraph({
  id: "query_hooks_composition",
  nodes: {
    HookWhole: { type: HookWhole },
    HookPart: { type: HookPart },
  },
  edges: {
    hookPartOf: {
      type: hookPartOf,
      from: [HookPart],
      to: [HookWhole],
      cardinality: "one",
    },
  },
  ontology: [partOf(HookPart, HookWhole, { via: hookPartOf })],
});

export function registerQueryHookIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("query hooks", () => {
    it("fires once per statement a direct subgraph submits, current and recorded", async () => {
      const starts: QueryHookContext[] = [];
      const ends: QueryHookContext[] = [];
      const hooks = {
        onQueryStart: (ctx: QueryHookContext) => {
          starts.push(ctx);
        },
        onQueryEnd: (ctx: QueryHookContext) => {
          ends.push(ctx);
        },
      };
      const store = await context.createHistoryStore(integrationTestGraph, {
        hooks,
      });
      const root = await store.nodes.Person.create({ name: "Hook root" });
      const peer = await store.nodes.Person.create({ name: "Hook peer" });
      await store.edges.knows.create(root, peer, {});
      const pin = await store.recordedNow();
      if (pin === undefined) throw new Error("recorded clock was not written");

      starts.length = 0;
      ends.length = 0;
      const current = await store.subgraph(root, {
        edges: ["knows"],
        maxDepth: 1,
      });
      expect(indexSubgraph(current).node(peer)).toBeDefined();
      expect(starts).toHaveLength(1);
      expect(ends).toEqual(starts);

      starts.length = 0;
      ends.length = 0;
      const recorded = await store.asOfRecorded(pin).subgraph(root, {
        edges: ["knows"],
        maxDepth: 1,
      });
      expect(indexSubgraph(recorded).node(peer)).toBeDefined();
      expect(starts).toHaveLength(1);
      expect(ends).toEqual(starts);

      starts.length = 0;
      ends.length = 0;
      const recordedPeople = await store
        .asOfRecorded(pin)
        .query()
        .from("Person", "person")
        .select((ctx) => ctx.person.id)
        .execute();
      expect(recordedPeople).toHaveLength(2);
      expect(starts).toHaveLength(1);
      expect(ends).toEqual(starts);
    });

    it("fires once per statement a composition subgraph submits", async () => {
      const starts: QueryHookContext[] = [];
      const store = await context.createStore(hookCompositionGraph, {
        hooks: {
          onQueryStart: (ctx) => {
            starts.push(ctx);
          },
        },
      });
      const whole = await store.nodes.HookWhole.create({ name: "Whole" });
      const part = await store.nodes.HookPart.create({ name: "Part" });
      await store.edges.hookPartOf.create(part, whole, {});

      starts.length = 0;
      const unit = await store.subgraph(whole, {
        edges: [],
        composition: true,
      });

      expect(unit.nodes.map((node) => node.id).toSorted()).toEqual(
        [whole.id, part.id].toSorted(),
      );
      expect(starts).toHaveLength(1);
    });

    it("reports SQL, parameters, row count, and duration per submitted statement", async () => {
      const starts: QueryHookContext[] = [];
      const ends: Readonly<{
        ctx: QueryHookContext;
        result: Readonly<{ rowCount: number; durationMs: number }>;
      }>[] = [];
      const store = await context.createStore(integrationTestGraph, {
        hooks: {
          onQueryStart: (ctx) => {
            starts.push(ctx);
          },
          onQueryEnd: (ctx, result) => {
            ends.push({ ctx, result });
          },
        },
      });
      await store.nodes.Person.create({
        name: "Hook Alice",
        age: 30,
        email: "hook-alice@example.com",
      });

      const rows = await store
        .query()
        .from("Person", "p")
        .whereNode("p", (person) => person.name.eq("Hook Alice"))
        .select((ctx) => ctx.p)
        .execute();

      expect(rows).toHaveLength(1);
      expect(starts).toHaveLength(1);
      expect(ends).toHaveLength(1);
      expect(starts[0]?.sql).toContain("SELECT");
      expect(starts[0]?.params.length).toBeGreaterThan(0);
      expect(ends[0]?.ctx).toBe(starts[0]);
      expect(ends[0]?.result.rowCount).toBe(1);
      expect(ends[0]?.result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("fires once for each statement in a selective-projection fallback", async () => {
      const starts: QueryHookContext[] = [];
      const store = await context.createStore(integrationTestGraph, {
        hooks: {
          onQueryStart: (ctx) => {
            starts.push(ctx);
          },
        },
      });
      await store.nodes.Person.create({
        name: "Hook Adult",
        email: "adult@example.com",
      });
      await store.nodes.Person.create({ name: "Hook Child", age: 10 });

      const rows = await store
        .query()
        .from("Person", "p")
        .orderBy("p", "name", "asc")
        .select((ctx) =>
          ctx.p.name === "Hook Adult" ? ctx.p.email : ctx.p.name,
        )
        .execute();

      expect(rows).toEqual(["adult@example.com", "Hook Child"]);
      expect(starts).toHaveLength(2);
      expect(starts[0]?.operationId).not.toBe(starts[1]?.operationId);
      expect(starts[0]?.sql).not.toBe(starts[1]?.sql);
    });
  });
}
