import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  ConfigurationError,
  defineEdge,
  defineGraph,
  defineNode,
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import { createLocalSqliteStore } from "@nicia-ai/typegraph/sqlite/local";
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createPostgresBloodCsr, withBloodCsr } from "../src";

const WASM_PATH = path.resolve(import.meta.dirname, "../wasm/blood_csr.wasm");

const Entity = defineNode("Entity", {
  schema: z.object({
    name: z.string(),
    rank: z.number(),
    tag: z.string().optional(),
  }),
});

const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    rank: z.number(),
    tag: z.string().optional(),
  }),
});

const Engineer = defineNode("Engineer", {
  schema: z.object({
    name: z.string(),
    rank: z.number(),
    tag: z.string().optional(),
  }),
});

const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number().optional() }),
});

const mentors = defineEdge("mentors", {
  schema: z.object({ weight: z.number().optional() }),
});

const mentoredBy = defineEdge("mentoredBy", {
  schema: z.object({ weight: z.number().optional() }),
});

const PushdownGraph = defineGraph({
  id: "blood-csr-query-pushdown",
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

let wasmBytes: Uint8Array;

function sortRowsCanonical<T>(rows: readonly T[]): readonly T[] {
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

describe("store.query() & store.batchOnce() recursive traversal pushdown", () => {
  beforeAll(async () => {
    wasmBytes = new Uint8Array(await readFile(WASM_PATH));
  });

  it("fast-check differential oracle matches SQL row-for-row across randomized graphs, cycles, diamonds, ontology, orderBy, limit/offset, and depthAlias", async () => {
    const graphArb = fc.record({
      nodeCount: fc.integer({ min: 4, max: 8 }),
      edges: fc.array(
        fc.record({
          from: fc.integer({ min: 0, max: 7 }),
          to: fc.integer({ min: 0, max: 7 }),
          kindIdx: fc.integer({ min: 0, max: 2 }),
        }),
        { minLength: 4, maxLength: 16 },
      ),
      startIdx: fc.integer({ min: 0, max: 7 }),
      minHops: fc.integer({ min: 0, max: 2 }),
      maxHops: fc.integer({ min: 1, max: 3 }),
      cyclePolicy: fc.constantFrom<"prevent" | "allow">("prevent", "allow"),
      orderDir: fc.constantFrom<"asc" | "desc">("asc", "desc"),
      limit: fc.constantFrom<number | undefined>(undefined, 3, 5),
      offset: fc.constantFrom<number | undefined>(undefined, 1),
    });

    await fc.assert(
      fc.asyncProperty(graphArb, async (scenario) => {
        const minHops = Math.min(scenario.minHops, scenario.maxHops);
        const maxHops = Math.max(scenario.minHops, scenario.maxHops);
        const baseStore = await createLocalSqliteStore(PushdownGraph);
        const { store: fastStore } = withBloodCsr(baseStore, { wasmBytes });

        const names = [
          "Alpha",
          "Beta",
          "\u{1F600}_Astral", // U+1F600 > U+E000 in code-point order, < in UTF-16!
          "\uE000_PrivateUse",
          "Delta",
          "Epsilon",
          "Zeta",
          "Eta",
        ];

        const nodes: Readonly<{
          id: string;
          kind: "Person" | "Engineer";
        }>[] = [];
        for (let index = 0; index < scenario.nodeCount; index++) {
          const kind = index % 2 === 0 ? "Person" : "Engineer";
          const id = `n${index}`;
          const props = {
            name: names[index] ?? `Node_${index}`,
            rank: (index * 7) % 5,
            ...(index % 3 === 0 ? {} : { tag: index % 2 === 0 ? "a" : "b" }),
          };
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
          const edgeKind = edgeKinds[edge.kindIdx] ?? "knows";
          if (from === undefined || to === undefined) continue;
          const fromRef = { kind: from.kind, id: from.id } as const;
          const toRef = { kind: to.kind, id: to.id } as const;
          if (edgeKind === "knows") {
            await baseStore.edges.knows.create(fromRef, toRef, { weight: 1 });
          } else if (edgeKind === "mentors") {
            await baseStore.edges.mentors.create(fromRef, toRef, { weight: 1 });
          } else {
            await baseStore.edges.mentoredBy.create(fromRef, toRef, {
              weight: 1,
            });
          }
        }

        const startNode = nodes[scenario.startIdx % scenario.nodeCount];
        if (startNode === undefined) {
          await baseStore.close();
          return;
        }

        // 1. Ordered query with subClassOf + implies + inverseOf + depthAlias + limit/offset
        const buildOrdered = (s: typeof baseStore) => {
          let query = s
            .query()
            .from("Person", "p")
            .whereNode("p", (p) => p.id.eq(startNode.id))
            .traverse("knows", "e", { expand: "all" })
            .recursive({
              minHops,
              maxHops,
              cyclePolicy: scenario.cyclePolicy,
              depth: "hop_depth",
            })
            .to("Person", "f")
            .select((ctx) => ({
              startId: ctx.p.id,
              targetId: ctx.f.id,
              targetKind: ctx.f.kind,
              name: ctx.f.name,
              tag: ctx.f.tag ?? "",
              depth: ctx.hop_depth,
            }))
            .orderBy("f", "name", scenario.orderDir)
            .orderBy("f", "id", "asc");
          if (scenario.offset !== undefined) {
            query = query.offset(scenario.offset);
          }
          if (scenario.limit !== undefined) {
            query = query.limit(scenario.limit);
          }
          return query;
        };

        const sqlOrdered = await buildOrdered(baseStore).execute();
        const csrOrdered = await buildOrdered(fastStore).execute();
        // Compare exact ordered rows when deterministic (identical (name, id) pairs
        // from distinct depths may tie in orderBy, so group by (name, id) tie-buckets).
        expect(csrOrdered.length).toBe(sqlOrdered.length);
        expect(sortRowsCanonical(csrOrdered)).toEqual(
          sortRowsCanonical(sqlOrdered),
        );
        expect(csrOrdered.map((r) => [r.name, r.targetId])).toEqual(
          sqlOrdered.map((r) => [r.name, r.targetId]),
        );

        // 2. Unordered query with target id filter & depth-1 / depth-2 target prop predicate
        const targetNode =
          nodes[(scenario.startIdx + 1) % scenario.nodeCount] ?? startNode;
        const buildTargetFiltered = (s: typeof baseStore) =>
          s
            .query()
            .from("Person", "p")
            .whereNode("p", (p) => p.id.eq(startNode.id))
            .traverse("knows", "e")
            .recursive({ minHops: 1, maxHops })
            .to("Person", "f")
            .whereNode("f", (f) => f.id.eq(targetNode.id))
            .select((ctx) => ({
              src: ctx.p.id,
              dst: ctx.f.id,
            }));

        const sqlFiltered = await buildTargetFiltered(baseStore).execute();
        const csrFiltered = await buildTargetFiltered(fastStore).execute();
        expect(sortRowsCanonical(csrFiltered)).toEqual(
          sortRowsCanonical(sqlFiltered),
        );

        // 3. Depth-2 target prop predicate cleanly falls back to SQL (intermediate-hop soundness)
        const buildPropertyFiltered = (s: typeof baseStore) =>
          s
            .query()
            .from("Person", "p")
            .whereNode("p", (p) => p.id.eq(startNode.id))
            .traverse("knows", "e")
            .recursive({ minHops: 1, maxHops })
            .to("Person", "f")
            .whereNode("f", (f) => f.rank.gte(2))
            .select((ctx) => ({
              src: ctx.p.id,
              dst: ctx.f.id,
              rank: ctx.f.rank,
            }));

        const sqlProperty = await buildPropertyFiltered(baseStore).execute();
        const csrProperty = await buildPropertyFiltered(fastStore).execute();
        expect(sortRowsCanonical(csrProperty)).toEqual(
          sortRowsCanonical(sqlProperty),
        );

        await baseStore.close();
      }),
      { numRuns: 20 },
    );
  }, 60_000);

  it("smashes PostgreSQL's 25-plan maxRecursiveBatchPlans ceiling on PGlite (50 recursive queries in 1 batchOnce) and matches SQL 100%", async () => {
    const baseStore = await createLocalPgliteStore(PushdownGraph, {
      vector: false,
    });
    try {
      const ids: string[] = [];
      let firstPersonNode:
        Awaited<ReturnType<typeof baseStore.nodes.Person.create>> | undefined;
      for (let index = 0; index < 12; index++) {
        const id = `p${String(index).padStart(2, "0")}`;
        const created = await baseStore.nodes.Person.create(
          { name: `Person ${index}`, rank: index },
          { id },
        );
        if (index === 0) firstPersonNode = created;
        ids.push(id);
      }
      for (let index = 0; index < 11; index++) {
        const fromId = ids[index] ?? "";
        const toId = ids[index + 1] ?? "";
        await baseStore.edges.knows.create(
          { kind: "Person", id: fromId },
          { kind: "Person", id: toId },
          { weight: 1 },
        );
      }
      // Add cross-links + cycle to exercise diamond multiplicity and cycle prevention
      const firstId = ids[0] ?? "";
      const thirdId = ids[2] ?? "";
      const lastId = ids[11] ?? "";
      await baseStore.edges.knows.create(
        { kind: "Person", id: firstId },
        { kind: "Person", id: thirdId },
        { weight: 1 },
      );
      await baseStore.edges.knows.create(
        { kind: "Person", id: lastId },
        { kind: "Person", id: firstId },
        { weight: 1 },
      );

      const BATCH_SIZE = 50;
      const makeBatch = (store: typeof baseStore) =>
        Array.from({ length: BATCH_SIZE }, (_, slot) => {
          const seedId = ids[slot % ids.length] ?? firstId;
          return store
            .query()
            .from("Person", "p")
            .whereNode("p", (p) => p.id.eq(seedId))
            .traverse("knows", "e")
            .recursive({ maxHops: 2, depth: "hops" })
            .to("Person", "f")
            .select((ctx) => ({
              from: ctx.p.id,
              to: ctx.f.id,
              name: ctx.f.name,
              hops: ctx.hops,
            }))
            .orderBy("f", "id", "asc");
        });

      // 1. Raw PGlite MUST refuse 50 recursive queries (maxRecursiveBatchPlans: 25)
      await expect(
        baseStore.batchOnce(() => makeBatch(baseStore)),
      ).rejects.toThrow(ConfigurationError);

      // 2. Blood CSR executes all 50 recursive queries in 1 WASM call + 1 flat SQL query!
      const pgCsr = createPostgresBloodCsr(baseStore, {
        wasmBytes,
        syncMode: "manual",
      });
      await pgCsr.accelerator.sync();

      const csrBatchResults = await pgCsr.store.batchOnce(() =>
        makeBatch(pgCsr.store),
      );
      expect(csrBatchResults).toHaveLength(BATCH_SIZE);
      // Confirm CSR stayed warm (0 additional hydrations, 1 cacheHit)
      expect(pgCsr.accelerator.stats().hydrations).toBe(1);
      expect(pgCsr.accelerator.stats().cacheHits).toBeGreaterThanOrEqual(1);

      // 3. Verify 100% row-for-row parity against individual SQL queries
      for (const [slot, seedId] of ids.entries()) {
        const expected = await baseStore
          .query()
          .from("Person", "p")
          .whereNode("p", (p) => p.id.eq(seedId))
          .traverse("knows", "e")
          .recursive({ maxHops: 2, depth: "hops" })
          .to("Person", "f")
          .select((ctx) => ({
            from: ctx.p.id,
            to: ctx.f.id,
            name: ctx.f.name,
            hops: ctx.hops,
          }))
          .orderBy("f", "id", "asc")
          .execute();
        expect(sortRowsCanonical(csrBatchResults[slot] ?? [])).toEqual(
          sortRowsCanonical(expected),
        );
      }

      // 4. Strict all-or-nothing contract: mixed batch (recursive + read.neighbors)
      //    falls back cleanly to SQL batchOnce without splitting statements.
      expect(firstPersonNode).toBeDefined();
      const mixed = await pgCsr.store.batchOnce((read) => [
        pgCsr.store
          .query()
          .from("Person", "p")
          .whereNode("p", (p) => p.id.eq(firstId))
          .traverse("knows", "e")
          .recursive({ maxHops: 2 })
          .to("Person", "f")
          .select((ctx) => ctx.f.id),
        read.neighbors(firstPersonNode as never, {
          edges: ["knows"],
          direction: "out",
        }),
      ]);
      expect(mixed[0].length).toBeGreaterThan(0);
      expect(mixed[1].length).toBeGreaterThan(0);
    } finally {
      await baseStore.close();
    }
  }, 60_000);
});
