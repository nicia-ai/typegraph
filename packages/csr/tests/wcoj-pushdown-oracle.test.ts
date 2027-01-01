import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  expr,
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createPostgresCsr, withCsr } from "../src";

const WASM_PATH = path.resolve(
  import.meta.dirname,
  "../wasm/semantic_csr.wasm",
);

const Entity = defineNode("Entity", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const Engineer = defineNode("Engineer", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const knows = defineEdge("knows", { schema: z.object({}) });
const mentors = defineEdge("mentors", { schema: z.object({}) });
const mentoredBy = defineEdge("mentoredBy", { schema: z.object({}) });

const WcojGraph = defineGraph({
  id: "csr-wcoj-oracle",
  nodes: {
    Entity: { type: Entity },
    Person: { type: Person },
    Engineer: { type: Engineer },
  },
  edges: {
    knows: {
      type: knows,
      from: [Entity, Person, Engineer],
      to: [Entity, Person, Engineer],
    },
    mentors: {
      type: mentors,
      from: [Entity, Person, Engineer],
      to: [Entity, Person, Engineer],
    },
    mentoredBy: {
      type: mentoredBy,
      from: [Entity, Person, Engineer],
      to: [Entity, Person, Engineer],
    },
  },
  ontology: [
    subClassOf(Person, Entity),
    subClassOf(Engineer, Person),
    implies(mentors, knows),
    inverseOf(mentoredBy, mentors),
  ],
});

function sortCanonical<T>(rows: readonly T[]): readonly T[] {
  return [...rows].toSorted((left, right) => {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return (
      a < b ? -1
      : a > b ? 1
      : 0
    );
  });
}

let wasmBytes: Uint8Array;

describe("WCOJ / Leapfrog Triejoin cyclic & diamond store.query() pushdown", () => {
  beforeAll(async () => {
    wasmBytes = new Uint8Array(await readFile(WASM_PATH));
  });

  it("fast-check differential oracle matches SQL row-for-row on directed triangles, diamonds, parallel edges, inverseOf, subClassOf, orderBy, and limit/offset", async () => {
    const graphArb = fc.record({
      nodeCount: fc.integer({ min: 4, max: 7 }),
      edges: fc.array(
        fc.record({
          from: fc.integer({ min: 0, max: 6 }),
          to: fc.integer({ min: 0, max: 6 }),
          kindIdx: fc.integer({ min: 0, max: 2 }),
        }),
        { minLength: 6, maxLength: 18 },
      ),
      limit: fc.constantFrom<number | undefined>(undefined, 4),
      offset: fc.constantFrom<number | undefined>(undefined, 1),
    });

    await fc.assert(
      fc.asyncProperty(graphArb, async (scenario) => {
        const { backend } = createLocalSqliteBackend();
        await backend.bootstrapTables?.();
        try {
          const [baseStore] = await createStoreWithSchema(WcojGraph, backend);
          const { store: fastStore, accelerator } = withCsr(baseStore, {
            wasmBytes,
            syncMode: "manual",
          });

          const nodes: Readonly<{
            id: string;
            kind: "Person" | "Engineer";
          }>[] = [];
          for (let index = 0; index < scenario.nodeCount; index++) {
            const kind = index % 2 === 0 ? "Person" : "Engineer";
            const id = `n${index}`;
            const props = { name: `Node_${index}`, score: (index * 3) % 7 };
            if (kind === "Person") {
              await baseStore.nodes.Person.create(props, { id });
            } else {
              await baseStore.nodes.Engineer.create(props, { id });
            }
            nodes.push({ id, kind });
          }

          const edgeKinds = ["knows", "mentors", "mentoredBy"] as const;
          for (const edge of scenario.edges) {
            const from = nodes[edge.from % scenario.nodeCount];
            const to = nodes[edge.to % scenario.nodeCount];
            if (from === undefined || to === undefined) continue;
            const kind = edgeKinds[edge.kindIdx] ?? "knows";
            if (kind === "knows") {
              await baseStore.edges.knows.create(from, to, {});
            } else if (kind === "mentors") {
              await baseStore.edges.mentors.create(from, to, {});
            } else {
              await baseStore.edges.mentoredBy.create(from, to, {});
            }
          }

          await accelerator.sync();
          const executeSpy = vi.spyOn(backend, "execute");

          // 1. Directed triangle (a -> b -> c -> a2 WHERE a2.id == a.id) with ontology expansion
          const buildTriangle = (s: typeof baseStore) => {
            let q = s
              .query()
              .from("Person", "a")
              .traverse("knows", "e1", { expand: "all" })
              .to("Person", "b")
              .traverse("knows", "e2", { expand: "all" })
              .to("Person", "c")
              .traverse("knows", "e3", { expand: "all" })
              .to("Person", "a2")
              .where((ctx) => expr.eq(ctx.a2.id, ctx.a.id))
              .select((ctx) => ({
                a: ctx.a.id,
                b: ctx.b.id,
                c: ctx.c.id,
                a2: ctx.a2.id,
                bScore: ctx.b.score,
              }))
              .orderBy("a", "id", "asc")
              .orderBy("b", "id", "asc")
              .orderBy("c", "id", "asc");
            if (scenario.offset !== undefined) q = q.offset(scenario.offset);
            if (scenario.limit !== undefined) q = q.limit(scenario.limit);
            return q;
          };

          const sqlTriangles = await buildTriangle(baseStore).execute();
          executeSpy.mockClear();
          const csrTriangles = await buildTriangle(fastStore).execute();
          // Load-bearing check: WCOJ issued <= 1 flat SQL hydration SELECT (0 when empty)!
          expect(executeSpy.mock.calls.length).toBeLessThanOrEqual(1);
          expect(csrTriangles).toEqual(sqlTriangles);

          // 2. Diamond pattern (a -> b -> d1 AND a -> c -> d2 WHERE d1.id == d2.id AND b.id != c.id)
          const seedId = nodes[0]?.id ?? "n0";
          const buildDiamond = (s: typeof baseStore) =>
            s
              .query()
              .from("Person", "a")
              .whereNode("a", (a) => a.id.eq(seedId))
              .traverse("knows", "e1", { expand: "all" })
              .to("Person", "b")
              .traverse("knows", "e2", { expand: "all" })
              .to("Person", "d1")
              .traverse("knows", "e3", { from: "a", expand: "all" })
              .to("Person", "c")
              .traverse("knows", "e4", { from: "c", expand: "all" })
              .to("Person", "d2")
              .where((ctx) =>
                expr.and(
                  expr.eq(ctx.d1.id, ctx.d2.id),
                  expr.neq(ctx.b.id, ctx.c.id),
                ),
              )
              .select((ctx) => ({
                a: ctx.a.id,
                b: ctx.b.id,
                c: ctx.c.id,
                d: ctx.d1.id,
                dName: ctx.d2.name,
              }));

          const sqlDiamonds = await buildDiamond(baseStore).execute();
          executeSpy.mockClear();
          const csrDiamonds = await buildDiamond(fastStore).execute();
          expect(executeSpy.mock.calls.length).toBeLessThanOrEqual(1);
          expect(sortCanonical(csrDiamonds)).toEqual(
            sortCanonical(sqlDiamonds),
          );
        } finally {
          await backend.close();
        }
      }),
      { numRuns: 20 },
    );
  }, 60_000);

  it("accelerates cyclic triangles and ReBAC diamond joins on PGlite including batchOnce() and asOf temporal filtering", async () => {
    const pgStore = await createLocalPgliteStore(WcojGraph, { vector: false });
    try {
      const T0 = "2024-01-01T00:00:00.000Z";
      const T1 = "2024-06-01T00:00:00.000Z";
      const T2 = "2025-01-01T00:00:00.000Z";

      await pgStore.nodes.Person.create(
        { name: "Alice", score: 10 },
        { id: "a", validFrom: T0 },
      );
      await pgStore.nodes.Engineer.create(
        { name: "Bob", score: 20 },
        { id: "b", validFrom: T0 },
      );
      await pgStore.nodes.Engineer.create(
        { name: "Carol", score: 30 },
        { id: "c", validFrom: T0 },
      );
      await pgStore.nodes.Person.create(
        { name: "Dave", score: 40 },
        { id: "d", validFrom: T0 },
      );

      // Triangle a -> b -> c -> a active at T1, c -> a expires at T2!
      await pgStore.edges.knows.create(
        { kind: "Person", id: "a" },
        { kind: "Engineer", id: "b" },
        {},
        { validFrom: T0 },
      );
      // Parallel edge a -> b to prove exact SQL JOIN multiplicity!
      await pgStore.edges.knows.create(
        { kind: "Person", id: "a" },
        { kind: "Engineer", id: "b" },
        {},
        { validFrom: T0 },
      );
      await pgStore.edges.mentoredBy.create(
        { kind: "Engineer", id: "c" },
        { kind: "Engineer", id: "b" },
        {},
        { validFrom: T0 },
      );
      await pgStore.edges.knows.create(
        { kind: "Engineer", id: "c" },
        { kind: "Person", id: "a" },
        {},
        { validFrom: T0, validTo: T2 },
      );
      // ReBAC-like shortcut: a -> d AND b -> d
      await pgStore.edges.knows.create(
        { kind: "Person", id: "a" },
        { kind: "Person", id: "d" },
        {},
        { validFrom: T0 },
      );
      await pgStore.edges.knows.create(
        { kind: "Engineer", id: "b" },
        { kind: "Person", id: "d" },
        {},
        { validFrom: T0 },
      );

      const pgCsr = createPostgresCsr(pgStore, {
        wasmBytes,
        temporalIndex: true,
        syncMode: "manual",
      });
      await pgCsr.accelerator.sync();

      // 1. Triangle at T1 has multiplicity 2 (parallel edge a->b + inverseOf mentoredBy); at T2 has 0!
      const buildTri = (s: typeof pgStore, asOf: string) =>
        s
          .query()
          .from("Person", "a")
          .whereNode("a", (a) => a.id.eq("a"))
          .traverse("knows", "e1", { expand: "all" })
          .to("Person", "b")
          .traverse("knows", "e2", { expand: "all" })
          .to("Person", "c")
          .traverse("knows", "e3", { expand: "all" })
          .to("Person", "a2")
          .where((ctx) => expr.eq(ctx.a2.id, ctx.a.id))
          .temporal("asOf", asOf)
          .select((ctx) => ({ a: ctx.a.id, b: ctx.b.id, c: ctx.c.id }));

      const sqlT1 = await buildTri(pgStore, T1).execute();
      const csrT1 = await buildTri(pgCsr.store, T1).execute();
      expect(csrT1).toEqual(sqlT1);
      expect(csrT1).toHaveLength(2);

      const sqlT2 = await buildTri(pgStore, T2).execute();
      const csrT2 = await buildTri(pgCsr.store, T2).execute();
      expect(csrT2).toEqual(sqlT2);
      expect(csrT2).toHaveLength(0);

      // 2. batchOnce() combining WCOJ triangle + ReBAC shortcut pattern in 1 flat SQL query!
      const batch = await pgCsr.store.batchOnce(() => [
        pgCsr.store
          .query()
          .from("Person", "a")
          .whereNode("a", (a) => a.id.eq("a"))
          .traverse("knows", "e1", { expand: "all" })
          .to("Person", "b")
          .traverse("knows", "e2", { expand: "all" })
          .to("Person", "d1")
          .traverse("knows", "e3", { from: "a", expand: "all" })
          .to("Person", "d2")
          .where((ctx) => expr.eq(ctx.d1.id, ctx.d2.id))
          .select((ctx) => ({ b: ctx.b.id, d: ctx.d1.id })),
        pgCsr.store
          .query()
          .from("Person", "a")
          .whereNode("a", (a) => a.id.eq("a"))
          .traverse("knows", "e1", { expand: "all" })
          .recursive({ maxHops: 2 })
          .to("Person", "t")
          .select((ctx) => ctx.t.id),
      ]);
      expect(batch[0]).toHaveLength(2); // 2 parallel a->b edges reaching shared d
      expect(batch[0].every((row) => row.d === "d")).toBe(true);
      expect(batch[1].length).toBeGreaterThan(0);
    } finally {
      await pgStore.close();
    }
  }, 30_000);
});
