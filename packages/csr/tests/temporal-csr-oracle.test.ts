import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  ConfigurationError,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  implies,
  inverseOf,
  subClassOf,
  ValidationError,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createCsrAccelerator, parseRequiredAsOfMicros, withCsr } from "../src";

const WASM_PATH = path.resolve(
  import.meta.dirname,
  "../wasm/semantic_csr.wasm",
);
const DIMS = 16;

const Entity = defineNode("Entity", {
  schema: z.object({
    name: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const Engineer = defineNode("Engineer", {
  schema: z.object({
    name: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number() }),
});

const mentors = defineEdge("mentors", {
  schema: z.object({ weight: z.number() }),
});

const mentoredBy = defineEdge("mentoredBy", {
  schema: z.object({ weight: z.number() }),
});

const TemporalGraph = defineGraph({
  id: "csr-bitemporal-oracle",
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

const TIMESTAMPS = [
  "2024-01-01T00:00:00.000Z",
  "2024-06-01T00:00:00.000Z",
  "2025-01-01T00:00:00.000Z",
  "2025-06-01T00:00:00.000Z",
  "2026-01-01T00:00:00.000Z",
  "2028-01-01T00:00:00.000Z",
] as const;

function basisVec(axis: number, secondary?: number): number[] {
  const vec = Array.from({ length: DIMS }, () => 0);
  vec[axis % DIMS] = 1;
  if (secondary !== undefined) vec[secondary % DIMS] = 0.5;
  return vec;
}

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

describe("Bitemporal valid-time SIMD time-travel CSR + compareAt(t1, t2)", () => {
  beforeAll(async () => {
    wasmBytes = new Uint8Array(await readFile(WASM_PATH));
  });

  it("fast-check differential oracle matches SQL at every asOf timestamp across overlapping, expiring, and future validFrom/validTo windows", async () => {
    const scenarioArb = fc.record({
      nodeWindows: fc.array(
        fc.record({
          fromIdx: fc.integer({ min: 0, max: 3 }),
          toIdx: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
        }),
        { minLength: 5, maxLength: 7 },
      ),
      edges: fc.array(
        fc.record({
          from: fc.integer({ min: 0, max: 6 }),
          to: fc.integer({ min: 0, max: 6 }),
          kindIdx: fc.integer({ min: 0, max: 2 }),
          weight: fc.integer({ min: 1, max: 9 }),
          fromIdx: fc.integer({ min: 0, max: 3 }),
          toIdx: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }),
        }),
        { minLength: 4, maxLength: 14 },
      ),
      probeIdx: fc.integer({ min: 0, max: 5 }),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const { backend } = createLocalSqliteBackend();
        await backend.bootstrapTables?.();
        try {
          const [baseStore] = await createStoreWithSchema(
            TemporalGraph,
            backend,
            { revisionTracking: true },
          );
          const { store: fastStore, accelerator } = withCsr(baseStore, {
            wasmBytes,
            temporalIndex: true,
          });

          const nodeReferences: Readonly<{
            id: string;
            kind: "Person" | "Engineer";
          }>[] = [];
          for (const [index, win] of scenario.nodeWindows.entries()) {
            const kind = index % 2 === 0 ? "Person" : "Engineer";
            const id = `n${index}`;
            const validFrom = TIMESTAMPS[win.fromIdx] ?? TIMESTAMPS[0];
            const validTo =
              win.toIdx !== undefined && win.toIdx > win.fromIdx ?
                TIMESTAMPS[win.toIdx]
              : undefined;
            const options = {
              id,
              validFrom,
              ...(validTo === undefined ? {} : { validTo }),
            };
            if (kind === "Person") {
              await baseStore.nodes.Person.create(
                { name: `Node ${index}` },
                options,
              );
            } else {
              await baseStore.nodes.Engineer.create(
                { name: `Node ${index}` },
                options,
              );
            }
            nodeReferences.push({ id, kind });
          }

          const edgeKinds = ["knows", "mentors", "mentoredBy"] as const;
          for (const edge of scenario.edges) {
            const from = nodeReferences[edge.from % nodeReferences.length];
            const to = nodeReferences[edge.to % nodeReferences.length];
            if (from === undefined || to === undefined) continue;
            const validFrom = TIMESTAMPS[edge.fromIdx] ?? TIMESTAMPS[0];
            const validTo =
              edge.toIdx !== undefined && edge.toIdx > edge.fromIdx ?
                TIMESTAMPS[edge.toIdx]
              : undefined;
            const options = {
              validFrom,
              ...(validTo === undefined ? {} : { validTo }),
            };
            const edgeKind = edgeKinds[edge.kindIdx] ?? "knows";
            if (edgeKind === "knows") {
              await baseStore.edges.knows.create(
                from,
                to,
                { weight: edge.weight },
                options,
              );
            } else if (edgeKind === "mentors") {
              await baseStore.edges.mentors.create(
                from,
                to,
                { weight: edge.weight },
                options,
              );
            } else {
              await baseStore.edges.mentoredBy.create(
                from,
                to,
                { weight: edge.weight },
                options,
              );
            }
          }

          // Probe exact boundary timestamps (validFrom inclusive, validTo exclusive!)
          const asOf = TIMESTAMPS[scenario.probeIdx] ?? TIMESTAMPS[2];
          const source = nodeReferences[0] ?? {
            id: "n0",
            kind: "Person" as const,
          };
          const destination = nodeReferences.at(-1) ?? source;
          const temporalOptions = {
            temporalMode: "asOf" as const,
            asOf,
            expandOntology: true,
          };

          // 1. degree
          expect(
            await fastStore.algorithms.degree(source, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.degree(source, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          );

          // 2. reachable & neighbors
          expect(
            await fastStore.algorithms.reachable(source, {
              edges: ["knows"],
              maxHops: 4,
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.reachable(source, {
              edges: ["knows"],
              maxHops: 4,
              ...temporalOptions,
            }),
          );
          expect(
            await fastStore.algorithms.neighbors(source, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.neighbors(source, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          );

          // 3. canReach, shortestPath, weightedShortestPath
          expect(
            await fastStore.algorithms.canReach(source, destination, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.canReach(source, destination, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          );
          expect(
            await fastStore.algorithms.shortestPath(source, destination, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.shortestPath(source, destination, {
              edges: ["knows"],
              ...temporalOptions,
            }),
          );
          expect(
            await fastStore.algorithms.weightedShortestPath(
              source,
              destination,
              {
                edges: ["knows"],
                weightProperty: "weight",
                ...temporalOptions,
              },
            ),
          ).toEqual(
            await baseStore.algorithms.weightedShortestPath(
              source,
              destination,
              {
                edges: ["knows"],
                weightProperty: "weight",
                ...temporalOptions,
              },
            ),
          );

          // 4. WCC, SCC, PageRank, findCycles
          expect(
            await fastStore.algorithms.weaklyConnectedComponents({
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.weaklyConnectedComponents({
              edges: ["knows"],
              ...temporalOptions,
            }),
          );
          expect(
            await fastStore.algorithms.stronglyConnectedComponents({
              edges: ["knows"],
              ...temporalOptions,
            }),
          ).toEqual(
            await baseStore.algorithms.stronglyConnectedComponents({
              edges: ["knows"],
              ...temporalOptions,
            }),
          );
          const sqlPr = await baseStore.algorithms.pageRank({
            edges: ["knows"],
            ...temporalOptions,
          });
          const csrPr = await fastStore.algorithms.pageRank({
            edges: ["knows"],
            ...temporalOptions,
          });
          expect(csrPr.length).toBe(sqlPr.length);
          for (const [index, row] of sqlPr.entries()) {
            expect(csrPr[index]?.id).toBe(row.id);
            expect(csrPr[index]?.kind).toBe(row.kind);
            expect(
              Math.abs((csrPr[index]?.score ?? 0) - row.score),
            ).toBeLessThan(1e-5);
          }

          // 5. store.query().temporal("asOf", asOf) recursive pushdown parity
          const buildQuery = (s: typeof baseStore) =>
            s
              .query()
              .from("Person", "p")
              .whereNode("p", (p) => p.id.eq(source.id))
              .traverse("knows", "e", { expand: "all" })
              .recursive({ maxHops: 2, depth: "hops" })
              .to("Person", "f")
              .temporal("asOf", asOf)
              .select((ctx) => ({
                id: ctx.f.id,
                kind: ctx.f.kind,
                hops: ctx.hops,
              }))
              .orderBy("f", "id", "asc");
          expect(sortCanonical(await buildQuery(fastStore).execute())).toEqual(
            sortCanonical(await buildQuery(baseStore).execute()),
          );

          // Confirm CSR actually executed inside WASM (hydrated once, served via cacheHits)
          expect(accelerator.stats().hydrations).toBe(1);
          expect(accelerator.stats().cacheHits).toBeGreaterThanOrEqual(5);
        } finally {
          await backend.close();
        }
      }),
      { numRuns: 15 },
    );
  }, 60_000);

  it("runs asOf vectorSearch, asOf hybridGraphRag, zero-SQL compareAt(t1, t2) with cluster merge/split attribution, snapshot persistence, and refuses resolveIdentity+asOf", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    try {
      const [baseStore] = await createStoreWithSchema(TemporalGraph, backend, {
        revisionTracking: true,
      });

      const T0 = "2024-01-01T00:00:00.000Z";
      const T1 = "2024-06-01T00:00:00.000Z";
      const T2 = "2025-01-01T00:00:00.000Z";
      const T3 = "2025-06-01T00:00:00.000Z";

      // At T1:
      //   Cluster A: {a1, a2} linked by a1->a2 (valid [T0, T3))
      //   Cluster B: {b1, b2} linked by b1->b2 (valid [T0, T2) -> EXPIRES at T2 -> SPLIT!)
      //   Cluster C: {c1} isolated at T1; bridge a2->c1 valid [T2, ∞) -> MERGES A & C at T2!
      //   Node d_future valid [T2, ∞) with vector aligned to axis 0 -> appears at T2!
      await baseStore.nodes.Person.create(
        { name: "A1", vec: basisVec(0) },
        { id: "a1", validFrom: T0 },
      );
      await baseStore.nodes.Engineer.create(
        { name: "A2", vec: basisVec(1, 0) },
        { id: "a2", validFrom: T0 },
      );
      await baseStore.nodes.Person.create(
        { name: "B1", vec: basisVec(2) },
        { id: "b1", validFrom: T0 },
      );
      await baseStore.nodes.Person.create(
        { name: "B2", vec: basisVec(3) },
        { id: "b2", validFrom: T0 },
      );
      await baseStore.nodes.Engineer.create(
        { name: "C1", vec: basisVec(4) },
        { id: "c1", validFrom: T0 },
      );
      await baseStore.nodes.Person.create(
        { name: "FutureDoc", vec: basisVec(0) },
        { id: "d_future", validFrom: T2 },
      );

      await baseStore.edges.knows.create(
        { kind: "Person", id: "a1" },
        { kind: "Engineer", id: "a2" },
        { weight: 1 },
        { id: "e_a1_a2", validFrom: T0, validTo: T3 },
      );
      await baseStore.edges.knows.create(
        { kind: "Person", id: "b1" },
        { kind: "Person", id: "b2" },
        { weight: 1 },
        { id: "e_b1_b2", validFrom: T0, validTo: T2 },
      );
      await baseStore.edges.knows.create(
        { kind: "Engineer", id: "a2" },
        { kind: "Engineer", id: "c1" },
        { weight: 1 },
        { id: "e_a2_c1", validFrom: T2 },
      );

      const { store: fastStore, accelerator } = withCsr(baseStore, {
        wasmBytes,
        temporalIndex: true,
      });

      // 1. asOf vectorSearch: d_future invisible at T1, visible at T2!
      const vecT1 = await accelerator.vectorSearch({
        query: basisVec(0),
        k: 5,
        temporalMode: "asOf",
        asOf: T1,
      });
      expect(vecT1.map((h) => h.id)).not.toContain("d_future");
      expect(vecT1[0]?.id).toBe("a1");

      const vecT2 = await accelerator.vectorSearch({
        query: basisVec(0),
        k: 5,
        temporalMode: "asOf",
        asOf: T2,
      });
      expect(vecT2.slice(0, 2).map((h) => h.id)).toEqual(["a1", "d_future"]);

      // 2. asOf hybridGraphRag: at T1 c1 is unreachable from a1; at T2 a1->a2->c1 is active!
      const ragT1 = await accelerator.hybridGraphRag({
        query: basisVec(0),
        vectorSeedK: 1,
        edges: ["knows"],
        direction: "out",
        expandOntology: true,
        temporalMode: "asOf",
        asOf: T1,
        topK: 5,
        hydrate: true,
      });
      expect(ragT1.results.map((r) => r.id)).toEqual(["a1", "a2"]);
      expect(ragT1.subgraph.hydratedNodes?.map((n) => n.id)).not.toContain(
        "c1",
      );

      const ragT2 = await accelerator.hybridGraphRag({
        query: basisVec(0),
        vectorSeedK: 1,
        edges: ["knows"],
        direction: "out",
        expandOntology: true,
        temporalMode: "asOf",
        asOf: T2,
        topK: 5,
        hydrate: true,
      });
      expect(ragT2.results.map((r) => r.id)).toContain("c1");

      // 3. Persist temporal .tgcsr v2 snapshot -> cold load -> run compareAt(T1, T2) with 0 SQL!
      const snap = accelerator.exportSnapshot();
      const executeSpy = vi.spyOn(backend, "execute");
      const coldAccel = createCsrAccelerator(baseStore, {
        wasmBytes,
        syncMode: "manual",
        temporalIndex: true,
      });
      await coldAccel.loadSnapshot(snap);
      executeSpy.mockClear();

      const diff = await coldAccel.compareAt(T1, T2, {
        mode: "pagerank",
        edges: ["knows"],
        expandOntology: true,
        topK: 10,
      });
      // ZERO SQL queries issued during dual-instant WASM compareAt!
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(diff.mode).toBe("pagerank");
      expect(diff.addedNodes).toBe(1); // d_future
      expect(diff.removedNodes).toBe(0);
      expect(diff.addedEdges).toBe(1); // e_a2_c1
      expect(diff.removedEdges).toBe(1); // e_b1_b2 expired at T2
      expect(diff.addedNodeSamples.map((n) => n.id)).toEqual(["d_future"]);
      expect(diff.addedEdgeSamples.map((edge) => edge.id)).toEqual(["e_a2_c1"]);
      expect(diff.removedEdgeSamples.map((edge) => edge.id)).toEqual([
        "e_b1_b2",
      ]);
      expect(diff.topMovers.length).toBeGreaterThan(0);
      // Verify topMovers sorted descending by |delta|
      for (let index = 1; index < diff.topMovers.length; index++) {
        const previous = diff.topMovers[index - 1];
        const current = diff.topMovers[index];
        expect(Math.abs(previous?.delta ?? 0)).toBeGreaterThanOrEqual(
          Math.abs(current?.delta ?? 0),
        );
      }
      // Cluster events:
      //   At T1: {a1, a2}, {b1, b2}, {c1} -> 3 components
      //   At T2: {a1, a2, c1} (MERGED!), {b1}, {b2} (SPLIT!), {d_future} -> 4 components
      expect(diff.clusterEvents.componentCountT1).toBe(3);
      expect(diff.clusterEvents.componentCountT2).toBe(4);
      expect(diff.clusterEvents.mergedComponents).toHaveLength(1);
      expect(diff.clusterEvents.mergedComponents[0]?.t2Size).toBe(3);
      expect(diff.clusterEvents.splitComponents).toHaveLength(1);
      expect(diff.clusterEvents.splitComponents[0]?.t1Size).toBe(2);
      expect(diff.timingMs).toBeGreaterThanOrEqual(0);

      // 4. resolveIdentity: true + asOf MUST still throw ConfigurationError everywhere
      await expect(
        fastStore.algorithms.pageRank({
          edges: ["knows"],
          temporalMode: "asOf",
          asOf: T1,
          resolveIdentity: true,
        }),
      ).rejects.toThrow(ConfigurationError);
      await expect(
        accelerator.vectorSearch({
          query: basisVec(0),
          k: 3,
          temporalMode: "asOf",
          asOf: T1,
          resolveIdentity: true,
        }),
      ).rejects.toThrow(ConfigurationError);

      // 5. compareAt() on non-temporal CSR throws ConfigurationError
      const nonTemporal = createCsrAccelerator(baseStore, { wasmBytes });
      await expect(
        nonTemporal.compareAt(T1, T2, { edges: ["knows"] }),
      ).rejects.toThrow(ConfigurationError);

      // 6. Lossy sub-microsecond timestamp returns undefined in parser and falls back to SQL's exact ValidationError
      const subMicroAsOf = "2024-06-01T00:00:00.1234567Z";
      expect(parseRequiredAsOfMicros(subMicroAsOf)).toBeUndefined();
      await expect(
        fastStore.algorithms.degree("a1", {
          edges: ["knows"],
          temporalMode: "asOf",
          asOf: subMicroAsOf,
        }),
      ).rejects.toThrow(ValidationError);
      await expect(
        baseStore.algorithms.degree("a1", {
          edges: ["knows"],
          temporalMode: "asOf",
          asOf: subMicroAsOf,
        }),
      ).rejects.toThrow(ValidationError);
    } finally {
      await backend.close();
    }
  });
});
