import {
  ConfigurationError,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { InvalidEdgeWeightError } from "@nicia-ai/typegraph/errors";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type {
  BloodCsrStatusError,
  R2SnapshotBucket,
  WorkersCacheLike,
} from "../src";
import {
  createBloodCsrAccelerator,
  loadSnapshotFromCacheOrR2,
  saveSnapshotToR2AndCache,
  STATUS_INVALID_SNAPSHOT,
  withBloodCsr,
} from "../src";
import { compareCodePoints } from "../src/schema-discovery";

const DIMS = 20; // Deliberately non-multiple of 16 -> stride 32 padding!

const Document = defineNode("Document", {
  schema: z.object({
    title: z.string(),
    body: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const ResearchPaper = defineNode("ResearchPaper", {
  schema: z.object({
    title: z.string(),
    body: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const Concept = defineNode("Concept", {
  schema: z.object({
    label: z.string(),
  }),
});

const cites = defineEdge("cites", {
  schema: z.object({
    cost: z.number().optional(),
  }),
});

const citedBy = defineEdge("citedBy", {
  schema: z.object({
    cost: z.number().optional(),
  }),
});

const mentions = defineEdge("mentions", {
  schema: z.object({
    cost: z.number().optional(),
  }),
});

const RagGraph = defineGraph({
  id: "blood-csr-rag-test",
  nodes: {
    Document: { type: Document },
    ResearchPaper: { type: ResearchPaper },
    Concept: { type: Concept },
  },
  edges: {
    cites: {
      type: cites,
      from: [Document, ResearchPaper],
      to: [Document, ResearchPaper],
    },
    citedBy: {
      type: citedBy,
      from: [Document, ResearchPaper],
      to: [Document, ResearchPaper],
    },
    mentions: {
      type: mentions,
      from: [Document, ResearchPaper],
      to: [Document, ResearchPaper, Concept],
    },
  },
  ontology: [
    subClassOf(ResearchPaper, Document),
    inverseOf(citedBy, cites),
    implies(cites, mentions),
  ],
  identity: { sameIdAcrossKinds: "ignore" },
});

function makeBasisVector(
  dims: number,
  components: readonly (readonly [number, number])[],
): number[] {
  const out = Array.from({ length: dims }, () => 0);
  for (const [index, value] of components) {
    out[index] = value;
  }
  return out;
}

function exactCosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [index, element] of a.entries()) {
    const vb = b[index] ?? 0;
    dot += element * vb;
    na += element * element;
    nb += vb * vb;
  }
  if (na === 0 || nb === 0) return Number.NaN;
  return dot / Math.sqrt(na * nb);
}

function exactL2(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (const [index, element] of a.entries()) {
    const diff = element - (b[index] ?? 0);
    sum += diff * diff;
  }
  return Math.sqrt(sum);
}

function exactDot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (const [index, element] of a.entries()) {
    sum += element * (b[index] ?? 0);
  }
  return sum;
}

describe("Blood CSR v2: Zero-V8-Mirror, Columnar Weights, SQ8 SIMD128 Vectors & Hybrid GraphRAG", () => {
  it("scores cosine, L2, and inner_product via SIMD128 SQ8 with exact zero-norm exclusion, ontology expansion, identity collapse, and delta updates", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();

    const [baseStore] = await createStoreWithSchema(RagGraph, backend, {
      revisionTracking: true,
    });
    const { accelerator } = withBloodCsr(baseStore);

    try {
      const vDocument1 = makeBasisVector(DIMS, [
        [0, 1],
        [1, 0],
      ]);
      const vDocument2 = makeBasisVector(DIMS, [
        [0, 0.8],
        [1, 0.6],
      ]);
      const vPaper1 = makeBasisVector(DIMS, [
        [0, 0.9],
        [2, 0.4359],
      ]);
      const vAlias = makeBasisVector(DIMS, [
        [0, 0.95],
        [3, 0.3122],
      ]);
      const vZero = makeBasisVector(DIMS, []);

      const document1 = await baseStore.nodes.Document.create(
        { title: "Doc 1", body: "Intro", vec: vDocument1 },
        { id: "doc1" },
      );
      await baseStore.nodes.Document.create(
        { title: "Doc 2", body: "Related", vec: vDocument2 },
        { id: "doc2" },
      );
      await baseStore.nodes.ResearchPaper.create(
        { title: "Paper 1", body: "Subclass hit", vec: vPaper1 },
        { id: "paper1" },
      );
      const documentAlias = await baseStore.nodes.Document.create(
        { title: "Doc 1 Alias", body: "Mirror", vec: vAlias },
        { id: "doc1_alias" },
      );
      await baseStore.nodes.Document.create(
        { title: "Zero Vec", body: "Zero norm", vec: vZero },
        { id: "doc_zero" },
      );
      await baseStore.nodes.Concept.create(
        { label: "GraphRAG" },
        { id: "concept_rag" },
      );

      // Link doc1_alias sameAs doc1
      await baseStore.identity.assertSame(documentAlias, document1);

      const query = makeBasisVector(DIMS, [[0, 1]]);

      // 1. Cosine without ontology expansion: only Document kind (excludes ResearchPaper!)
      //    Zero-norm doc_zero MUST be excluded from cosine!
      const cosDocumentsOnly = await accelerator.vectorSearch({
        query,
        k: 10,
        metric: "cosine",
        nodeKinds: ["Document"],
        expandOntology: false,
      });
      expect(cosDocumentsOnly.map((hit) => hit.id)).toEqual([
        "doc1",
        "doc1_alias",
        "doc2",
      ]);
      expect(cosDocumentsOnly.some((hit) => hit.id === "doc_zero")).toBe(false);
      expect(cosDocumentsOnly.some((hit) => hit.id === "paper1")).toBe(false);
      expect(
        Math.abs(
          (cosDocumentsOnly[0]?.score ?? 0) - exactCosine(query, vDocument1),
        ),
      ).toBeLessThan(0.02);
      expect(
        Math.abs(
          (cosDocumentsOnly[2]?.score ?? 0) - exactCosine(query, vDocument2),
        ),
      ).toBeLessThan(0.02);

      // 2. Cosine WITH ontology expansion: Document includes ResearchPaper!
      const cosExpanded = await accelerator.vectorSearch({
        query,
        k: 10,
        metric: "cosine",
        nodeKinds: ["Document"],
        expandOntology: true,
      });
      expect(cosExpanded.map((hit) => hit.id)).toEqual([
        "doc1",
        "doc1_alias",
        "paper1",
        "doc2",
      ]);

      // 3. Cosine WITH identity collapse: doc1_alias merges into canonical doc1 (keeping best score!)
      const cosResolved = await accelerator.vectorSearch({
        query,
        k: 10,
        metric: "cosine",
        nodeKinds: ["Document"],
        expandOntology: true,
        resolveIdentity: true,
      });
      expect(cosResolved.map((hit) => hit.id)).toEqual([
        "doc1",
        "paper1",
        "doc2",
      ]);

      // 4. Zero-norm query MUST return empty results for cosine
      const zeroCos = await accelerator.vectorSearch({
        query: vZero,
        k: 10,
        metric: "cosine",
      });
      expect(zeroCos).toEqual([]);

      // 5. L2 distance INCLUDES zero-norm doc_zero (distance 1.0) and filters with minScore (<=)
      const l2Hits = await accelerator.vectorSearch({
        query,
        k: 10,
        metric: "l2",
        minScore: 1.05,
      });
      expect(l2Hits.map((hit) => hit.id)).toEqual([
        "doc1",
        "doc1_alias",
        "paper1",
        "doc2",
        "doc_zero",
      ]);
      expect(
        Math.abs((l2Hits[3]?.score ?? 0) - exactL2(query, vDocument2)),
      ).toBeLessThan(0.04);
      expect(
        Math.abs((l2Hits[4]?.score ?? 0) - exactL2(query, vZero)),
      ).toBeLessThan(0.01);

      // 6. Inner product respects minScore (>=) and matches exact dot product within SQ8 tolerance
      const scaledQuery = makeBasisVector(DIMS, [
        [0, 3],
        [1, 2],
      ]);
      const ipHits = await accelerator.vectorSearch({
        query: scaledQuery,
        k: 2,
        metric: "inner_product",
        minScore: 2.5,
      });
      expect(ipHits).toHaveLength(2);
      expect(ipHits[0]?.id).toBe("doc2"); // 3*0.8 + 2*0.6 = 3.6
      expect(
        Math.abs((ipHits[0]?.score ?? 0) - exactDot(scaledQuery, vDocument2)),
      ).toBeLessThan(0.08);

      // 7. Incremental revisionChanges delta sync updates SQ8 vectors without re-hydrating!
      const statsBefore = accelerator.stats();
      expect(statsBefore.hydrations).toBe(1);
      expect(statsBefore.vectorBytes).toBeGreaterThan(0);

      const vPaper2 = makeBasisVector(DIMS, [
        [0, 0.99],
        [4, 0.14],
      ]);
      await baseStore.nodes.ResearchPaper.create(
        { title: "Paper 2", body: "Added via delta", vec: vPaper2 },
        { id: "paper2" },
      );

      const afterDelta = await accelerator.vectorSearch({
        query,
        k: 3,
        metric: "cosine",
        nodeKinds: ["Document"],
        expandOntology: true,
        resolveIdentity: true,
      });
      expect(afterDelta.map((hit) => hit.id)).toEqual([
        "doc1",
        "paper2",
        "paper1",
      ]);
      const statsAfter = accelerator.stats();
      expect(statsAfter.hydrations).toBe(1);
      expect(statsAfter.deltaSyncs).toBeGreaterThanOrEqual(1);

      // 8. Input validation errors
      await expect(
        accelerator.vectorSearch({ query: [1, 2, 3], k: 5 }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      await expect(
        accelerator.vectorSearch({
          query: makeBasisVector(DIMS, [[0, Number.NaN]]),
          k: 5,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);
    } finally {
      await backend.close();
    }
  });

  it("executes fused single-call hybridGraphRag with multi-hop PPR, witness paths, single-batch SQL hydration, and 0-SQL TGCSR002 cold-load", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    await rawBackend.bootstrapTables?.();

    const executeSpy = vi.spyOn(rawBackend, "execute");
    const [baseStore] = await createStoreWithSchema(RagGraph, rawBackend);
    const { accelerator } = withBloodCsr(baseStore);

    try {
      // Multi-hop knowledge graph:
      // paper_seed (vec = [1, 0, ...])
      //   <--citedBy-- paper_hop1 (vec = [0, 1, ...] orthogonal to query!)
      //                  --cites--> doc_hop2 (no embedding!)
      //                               --mentions--> concept_target (no embedding!)
      // paper_isolated (vec = [0, 0, 1, ...] orthogonal and disconnected)
      const paperSeed = await baseStore.nodes.ResearchPaper.create(
        {
          title: "Seed Paper",
          body: "SIMD128 Quantized CSR",
          vec: makeBasisVector(DIMS, [[0, 1]]),
        },
        { id: "paper_seed" },
      );
      const paperHop1 = await baseStore.nodes.ResearchPaper.create(
        {
          title: "Hop 1 Paper",
          body: "Cites seed via inverseOf citedBy",
          vec: makeBasisVector(DIMS, [[1, 1]]),
        },
        { id: "paper_hop1" },
      );
      const documentHop2 = await baseStore.nodes.Document.create(
        {
          title: "Hop 2 Doc",
          body: "No embedding, only reachable structurally",
        },
        { id: "doc_hop2" },
      );
      const conceptTarget = await baseStore.nodes.Concept.create(
        { label: "Witness Path Concept" },
        { id: "concept_target" },
      );
      await baseStore.nodes.ResearchPaper.create(
        {
          title: "Isolated",
          body: "Unrelated topic",
          vec: makeBasisVector(DIMS, [[2, 1]]),
        },
        { id: "paper_isolated" },
      );

      // paper_hop1 --citedBy--> paper_seed (inverseOf cites => logical paper_seed --cites--> paper_hop1!)
      await baseStore.edges.citedBy.create(
        paperHop1,
        paperSeed,
        { cost: 1 },
        { id: "e_cited_by" },
      );
      await baseStore.edges.cites.create(
        paperHop1,
        documentHop2,
        { cost: 2 },
        { id: "e_cites" },
      );
      await baseStore.edges.mentions.create(
        documentHop2,
        conceptTarget,
        { cost: 1 },
        { id: "e_mentions" },
      );

      const query = makeBasisVector(DIMS, [[0, 1]]);

      // Warm up CSR once
      const warmRag = await accelerator.hybridGraphRag({
        query,
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        fusion: "rrf",
        topK: 4,
        maxBridgeHops: 3,
        hydrate: true,
      });

      // Stage 2 PPR discovers paper_hop1, doc_hop2, and concept_target purely through
      // semantic ontology traversal (inverseOf(citedBy, cites) + implies(cites, mentions))!
      const rankedIds = warmRag.results.map((entry) => entry.id);
      expect(rankedIds[0]).toBe("paper_seed");
      expect(rankedIds).toContain("paper_hop1");
      expect(rankedIds).toContain("doc_hop2");
      expect(rankedIds).toContain("concept_target");
      expect(rankedIds).not.toContain("paper_isolated");

      // Seed carries vectorScore; multi-hop structural discoveries do not
      expect(warmRag.results[0]?.vectorScore).toBeGreaterThan(0.95);
      expect(warmRag.results[0]?.seedWeight).toBeCloseTo(1, 6);

      // Stage 3 extracts induced subgraph and witness paths back to paper_seed
      expect(warmRag.subgraph.nodes.map((node) => node.id)).toContain(
        "concept_target",
      );
      expect(warmRag.subgraph.edges.map((edge) => edge.id).toSorted()).toEqual([
        "e_cited_by",
        "e_cites",
        "e_mentions",
      ]);
      const conceptPath = warmRag.paths.find(
        (path) => path.target.id === "concept_target",
      );
      expect(conceptPath?.nodes.map((node) => node.id)).toEqual([
        "paper_seed",
        "paper_hop1",
        "doc_hop2",
        "concept_target",
      ]);

      // Hydrated full TypeGraph Node & Edge entities carry props at top level!
      expect(warmRag.results[0]?.node).toMatchObject({
        id: "paper_seed",
        kind: "ResearchPaper",
        title: "Seed Paper",
      });
      expect(warmRag.subgraph.hydratedNodes).toHaveLength(4);
      expect(warmRag.subgraph.hydratedEdges).toHaveLength(3);

      // Export self-contained 16-byte-aligned .tgcsr v2 snapshot ("TGCSR002")
      const snapshot = accelerator.exportSnapshot();
      expect(new TextDecoder().decode(snapshot.subarray(0, 8))).toBe(
        "TGCSR002",
      );
      expect(snapshot.byteLength % 16).toBe(0);

      // Cold-load into a fresh manual-sync accelerator and assert ZERO SQL queries!
      const { store: coldStore, accelerator: coldAccel } = withBloodCsr(
        baseStore,
        { syncMode: "manual" },
      );
      await coldAccel.loadSnapshot(snapshot);

      executeSpy.mockClear();

      // 1. hybridGraphRag({ hydrate: false }) runs with ZERO SQL queries!
      const coldRagZeroSql = await coldAccel.hybridGraphRag({
        query,
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        fusion: "weighted_sum",
        topK: 4,
        maxBridgeHops: 3,
        hydrate: false,
      });
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(coldRagZeroSql.results.map((entry) => entry.id)).toEqual(
        rankedIds,
      );
      expect(coldRagZeroSql.paths).toEqual(warmRag.paths);
      expect(coldRagZeroSql.subgraph.hydratedNodes).toBeUndefined();

      // 2. vectorSearch on cold-loaded snapshot runs with ZERO SQL queries!
      const coldVec = await coldAccel.vectorSearch({
        query,
        k: 2,
      });
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(coldVec[0]?.id).toBe("paper_seed");

      // 3. weightedShortestPath on schema-declared `cost` column runs with ZERO SQL queries!
      const coldWeighted = await coldStore.algorithms.weightedShortestPath(
        "paper_seed",
        "concept_target",
        {
          edges: ["mentions"],
          expandOntology: true,
          weightProperty: "cost",
        },
      );
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(coldWeighted?.totalWeight).toBe(4);
      expect(coldWeighted?.nodes.map((node) => node.id)).toEqual([
        "paper_seed",
        "paper_hop1",
        "doc_hop2",
        "concept_target",
      ]);

      // 4. hybridGraphRag({ hydrate: true }) on cold-loaded snapshot issues EXACTLY 1 SQL statement
      //    (single fused UNION ALL statement hydrating both nodes and edges in 1 RTT!)
      executeSpy.mockClear();
      const coldRagHydrated = await coldAccel.hybridGraphRag({
        query,
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        topK: 4,
        maxBridgeHops: 3,
        hydrate: true,
      });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(coldRagHydrated.subgraph.hydratedNodes).toHaveLength(4);
      expect(coldRagHydrated.subgraph.hydratedEdges).toHaveLength(3);

      // Exact full-graph PPR mode (approxEpsilon: 0) matches default ACL Forward Push rankings
      const coldRagExact = await coldAccel.hybridGraphRag({
        query,
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        approxEpsilon: 0,
        topK: 4,
        maxBridgeHops: 3,
        hydrate: false,
      });
      expect(coldRagExact.results.map((entry) => entry.id)).toEqual(rankedIds);

      // Standalone O(1/ε) localPersonalizedPageRank matches exact personalizedPageRank
      const exactPpr = await coldStore.algorithms.personalizedPageRank({
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        seeds: [{ id: "paper_seed", kind: "ResearchPaper", weight: 1 }],
      });
      const localPpr = await coldAccel.localPersonalizedPageRank({
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        approxEpsilon: 1e-6,
        seeds: [{ id: "paper_seed", kind: "ResearchPaper", weight: 1 }],
      });
      expect(localPpr.map((row) => row.id)).toEqual(
        exactPpr.filter((row) => row.score > 1e-6).map((row) => row.id),
      );
      for (const localRow of localPpr) {
        const match = exactPpr.find((row) => row.id === localRow.id);
        expect(Math.abs(localRow.score - (match?.score ?? 0))).toBeLessThan(
          1e-3,
        );
      }

      // Cloudflare R2 + Workers Cache API snapshot adapter (miss -> R2 -> PoP cache hit)
      const r2Storage = new Map<string, Uint8Array>();
      const popCache = new Map<string, Response>();
      let r2Gets = 0;
      const mockBucket: R2SnapshotBucket = {
        get(key) {
          r2Gets += 1;
          const stored = r2Storage.get(key);
          if (stored === undefined) return Promise.resolve(undefined);
          return Promise.resolve({
            arrayBuffer() {
              const copy = new Uint8Array(stored.byteLength);
              copy.set(stored);
              return Promise.resolve(copy.buffer);
            },
          });
        },
        put(key, value) {
          const bytes =
            value instanceof ArrayBuffer ?
              new Uint8Array(value)
            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
          r2Storage.set(key, new Uint8Array(bytes));
          return Promise.resolve();
        },
      };
      const mockCache: WorkersCacheLike = {
        match(request) {
          const key = typeof request === "string" ? request : request.url;
          return Promise.resolve(popCache.get(key)?.clone());
        },
        put(request, response) {
          const key = typeof request === "string" ? request : request.url;
          popCache.set(key, response.clone());
          return Promise.resolve();
        },
      };

      const saved = await saveSnapshotToR2AndCache(accelerator, {
        bucket: mockBucket,
        key: "graphs/rag-v2.tgcsr",
      });
      expect(saved.byteLength).toBe(snapshot.byteLength);

      const r2Accel = createBloodCsrAccelerator(baseStore, {
        syncMode: "manual",
      });
      const fromR2 = await loadSnapshotFromCacheOrR2(r2Accel, {
        bucket: mockBucket,
        cache: mockCache,
        key: "graphs/rag-v2.tgcsr",
      });
      expect(fromR2).toEqual({
        loaded: true,
        source: "r2",
        byteLength: snapshot.byteLength,
      });
      expect(r2Gets).toBe(1);

      // Second load hits the PoP Cache API without touching R2!
      const cacheAccel = createBloodCsrAccelerator(baseStore, {
        syncMode: "manual",
      });
      const fromCache = await loadSnapshotFromCacheOrR2(cacheAccel, {
        bucket: mockBucket,
        cache: mockCache,
        key: "graphs/rag-v2.tgcsr",
      });
      expect(fromCache).toEqual({
        loaded: true,
        source: "cache",
        byteLength: snapshot.byteLength,
      });
      expect(r2Gets).toBe(1);

      executeSpy.mockClear();
      const cachedRag = await cacheAccel.hybridGraphRag({
        query,
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["mentions"],
        direction: "out",
        expandOntology: true,
        topK: 4,
        maxBridgeHops: 3,
        hydrate: false,
      });
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(cachedRag.results.map((entry) => entry.id)).toEqual(rankedIds);

      // 5. Malformed .tgcsr v2 snapshot is refused cleanly without trapping WASM
      await expect(
        coldAccel.loadSnapshot(snapshot.subarray(0, 48)),
      ).rejects.toMatchObject({
        name: "BloodCsrStatusError",
        status: STATUS_INVALID_SNAPSHOT,
      } satisfies Partial<BloodCsrStatusError>);

      const wrongMagic = new Uint8Array(snapshot);
      wrongMagic[7] = "1".codePointAt(0) ?? 49;
      await expect(coldAccel.loadSnapshot(wrongMagic)).rejects.toMatchObject({
        name: "BloodCsrStatusError",
        status: STATUS_INVALID_SNAPSHOT,
      } satisfies Partial<BloodCsrStatusError>);
    } finally {
      await rawBackend.close();
    }
  });

  it("audits WASM columnar edge weights with exact InvalidEdgeWeightError parity and supports lazy SQL fallback for undeclared dynamic weight properties", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();

    const DynamicEdge = defineEdge("link", {
      schema: z.looseObject({
        declaredCost: z.number().optional(),
      }),
    });
    const Node = defineNode("Node", {
      schema: z.object({ name: z.string() }),
    });
    const WeightGraph = defineGraph({
      id: "blood-csr-weight-audit",
      nodes: { Node: { type: Node } },
      edges: { link: { type: DynamicEdge, from: [Node], to: [Node] } },
    });

    const baseStore = createStore(WeightGraph, backend);
    const { store: fastStore } = withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Node.create({ name: "A" }, { id: "a" });
      const b = await baseStore.nodes.Node.create({ name: "B" }, { id: "b" });
      const c = await baseStore.nodes.Node.create({ name: "C" }, { id: "c" });

      // e_b has negative declaredCost; e_a has missing declaredCost -> code-point order picks e_a first!
      await baseStore.edges.link.create(
        a,
        b,
        { dynamicWeight: 2.5 },
        {
          id: "e_a",
        },
      );
      await baseStore.edges.link.create(
        b,
        c,
        { declaredCost: -3, dynamicWeight: 1.5 },
        { id: "e_b" },
      );

      // Missing declaredCost without defaultWeight -> fails on e_a (first in code-point order)
      let sqlErr: unknown;
      let csrErr: unknown;
      try {
        await baseStore.algorithms.weightedShortestPath("a", "c", {
          edges: ["link"],
          weightProperty: "declaredCost",
        });
      } catch (error) {
        sqlErr = error;
      }
      try {
        await fastStore.algorithms.weightedShortestPath("a", "c", {
          edges: ["link"],
          weightProperty: "declaredCost",
        });
      } catch (error) {
        csrErr = error;
      }
      expect(sqlErr).toBeInstanceOf(InvalidEdgeWeightError);
      expect(csrErr).toBeInstanceOf(InvalidEdgeWeightError);
      expect((csrErr as InvalidEdgeWeightError).details).toMatchObject({
        edgeId: "e_a",
        edgeKind: "link",
        property: "declaredCost",
        reason: "missing",
      });

      // With defaultWeight: 5 -> e_a gets 5, e_b fails on negative!
      let csrNegErr: unknown;
      try {
        await fastStore.algorithms.weightedShortestPath("a", "c", {
          edges: ["link"],
          weightProperty: "declaredCost",
          defaultWeight: 5,
        });
      } catch (error) {
        csrNegErr = error;
      }
      expect(csrNegErr).toBeInstanceOf(InvalidEdgeWeightError);
      expect((csrNegErr as InvalidEdgeWeightError).details).toMatchObject({
        edgeId: "e_b",
        edgeKind: "link",
        property: "declaredCost",
        reason: "negative",
      });

      // Undeclared dynamic weightProperty ("dynamicWeight") falls back lazily to SQL and succeeds!
      const dynamicSql = await baseStore.algorithms.weightedShortestPath(
        "a",
        "c",
        {
          edges: ["link"],
          weightProperty: "dynamicWeight",
        },
      );
      const dynamicCsr = await fastStore.algorithms.weightedShortestPath(
        "a",
        "c",
        {
          edges: ["link"],
          weightProperty: "dynamicWeight",
        },
      );
      expect(dynamicCsr).toEqual(dynamicSql);
      expect(dynamicCsr?.totalWeight).toBe(4);
    } finally {
      await backend.close();
    }
  });

  it("refuses unknown/ambiguous/conflicting vectorField declarations, mismatched per-call field selectors, and >64-kind standalone calls with ConfigurationError", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();

    try {
      // 1. Unknown vectorField on createBloodCsrAccelerator
      const [ragStore] = await createStoreWithSchema(RagGraph, backend);
      expect(() =>
        createBloodCsrAccelerator(ragStore, { vectorField: "nonexistent" }),
      ).toThrow(ConfigurationError);

      // 2. Conflicting dimensions across node kinds for the same embedding field
      const KindA = defineNode("KindA", {
        schema: z.object({ vec: embedding(16).optional() }),
      });
      const KindB = defineNode("KindB", {
        schema: z.object({ vec: embedding(32).optional() }),
      });
      const related = defineEdge("related", { schema: z.object({}) });
      const ConflictDimGraph = defineGraph({
        id: "blood-csr-conflict-dims",
        nodes: { KindA: { type: KindA }, KindB: { type: KindB } },
        edges: {
          related: { type: related, from: [KindA, KindB], to: [KindA, KindB] },
        },
      });
      const conflictDimStore = createStore(ConflictDimGraph, backend);
      expect(() => createBloodCsrAccelerator(conflictDimStore)).toThrow(
        /conflicting dimensions.*KindA\(16\).*KindB\(32\)/,
      );

      // 3. Multiple distinct embedding fields without vectorField override
      const MultiVecDocument = defineNode("MultiVecDoc", {
        schema: z.object({
          titleVec: embedding(16).optional(),
          bodyVec: embedding(16).optional(),
        }),
      });
      const MultiVecGraph = defineGraph({
        id: "blood-csr-multi-vec",
        nodes: { MultiVecDoc: { type: MultiVecDocument } },
        edges: {
          related: {
            type: related,
            from: [MultiVecDocument],
            to: [MultiVecDocument],
          },
        },
      });
      const [multiVecStore] = await createStoreWithSchema(
        MultiVecGraph,
        backend,
      );
      expect(() => createBloodCsrAccelerator(multiVecStore)).toThrow(
        ConfigurationError,
      );

      // Selecting an explicit vectorField works, while mismatched per-call field/vectorField refuses
      const multiAccel = createBloodCsrAccelerator(multiVecStore, {
        vectorField: "titleVec",
      });
      await multiVecStore.nodes.MultiVecDoc.create(
        { titleVec: makeBasisVector(16, [[0, 1]]) },
        { id: "m1" },
      );
      const validHits = await multiAccel.vectorSearch({
        query: makeBasisVector(16, [[0, 1]]),
        field: "titleVec",
        k: 5,
      });
      expect(validHits.map((hit) => hit.id)).toEqual(["m1"]);

      await expect(
        multiAccel.vectorSearch({
          query: makeBasisVector(16, [[0, 1]]),
          field: "bodyVec",
          k: 5,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      await expect(
        multiAccel.hybridGraphRag({
          query: makeBasisVector(16, [[0, 1]]),
          vectorField: "bodyVec",
          edges: ["related"],
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      // 4. Conflicting metrics across node kinds refuse when per-query metric is omitted,
      //    and succeed when an explicit per-query metric is provided
      const CosNode = defineNode("CosNode", {
        schema: z.object({
          vec: embedding(16, { metric: "cosine" }).optional(),
        }),
      });
      const L2Node = defineNode("L2Node", {
        schema: z.object({ vec: embedding(16, { metric: "l2" }).optional() }),
      });
      const ConflictMetricGraph = defineGraph({
        id: "blood-csr-conflict-metrics",
        nodes: { CosNode: { type: CosNode }, L2Node: { type: L2Node } },
        edges: {
          related: {
            type: related,
            from: [CosNode, L2Node],
            to: [CosNode, L2Node],
          },
        },
      });
      const [conflictMetricStore] = await createStoreWithSchema(
        ConflictMetricGraph,
        backend,
      );
      await conflictMetricStore.nodes.CosNode.create(
        { vec: makeBasisVector(16, [[0, 1]]) },
        { id: "c1" },
      );
      const metricAccel = createBloodCsrAccelerator(conflictMetricStore);
      await expect(
        metricAccel.vectorSearch({
          query: makeBasisVector(16, [[0, 1]]),
          k: 5,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      const explicitMetricHits = await metricAccel.vectorSearch({
        query: makeBasisVector(16, [[0, 1]]),
        metric: "cosine",
        k: 5,
      });
      expect(explicitMetricHits.map((hit) => hit.id)).toEqual(["c1"]);

      // 5. >64 node kinds refuses standalone vectorSearch, hybridGraphRag, and triangleCount
      const manyNodeDefs: Record<
        string,
        { type: ReturnType<typeof defineNode> }
      > = {};
      const firstNode = defineNode("K00", {
        schema: z.object({ vec: embedding(16).optional() }),
      });
      manyNodeDefs["K00"] = { type: firstNode };
      for (let index = 1; index < 65; index++) {
        const name = `K${String(index).padStart(2, "0")}`;
        manyNodeDefs[name] = {
          type: defineNode(name, { schema: z.object({}) }),
        };
      }
      const BigGraph = defineGraph({
        id: "blood-csr-65-kinds",
        nodes: manyNodeDefs,
        edges: {
          related: { type: related, from: [firstNode], to: [firstNode] },
        },
      });
      const bigStore = createStore(BigGraph, backend);
      const bigAccel = createBloodCsrAccelerator(bigStore);

      await expect(
        bigAccel.vectorSearch({
          query: makeBasisVector(16, [[0, 1]]),
          k: 5,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      await expect(
        bigAccel.hybridGraphRag({
          query: makeBasisVector(16, [[0, 1]]),
          edges: ["related"],
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);
      await expect(
        bigAccel.triangleCount({ edges: ["related"] }),
      ).rejects.toBeInstanceOf(ConfigurationError);
    } finally {
      await backend.close();
    }
  });

  it("orders astral Unicode IDs by true Unicode code-point order matching Blood UTF-8 and SQL BINARY", async () => {
    // U+FF00 (UTF-8: EF BC 80) < U+10000 (UTF-8: F0 90 80 80),
    // whereas UTF-16 code units compare 0xFF00 > 0xD800.
    expect(compareCodePoints("\uFF00", "\u{10000}")).toBe(-1);
    expect(compareCodePoints("\u{10000}", "\uFF00")).toBe(1);
    expect(compareCodePoints("\u{10000}", "\u{10000}")).toBe(0);

    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    const Item = defineNode("Item", { schema: z.object({}) });
    const link = defineEdge("link", { schema: z.object({}) });
    const AstralGraph = defineGraph({
      id: "blood-csr-astral-order",
      nodes: { Item: { type: Item } },
      edges: { link: { type: link, from: [Item], to: [Item] } },
    });
    const baseStore = createStore(AstralGraph, backend);
    const { store: fastStore } = withBloodCsr(baseStore);

    try {
      await baseStore.nodes.Item.create({}, { id: "\u{10000}" });
      await baseStore.nodes.Item.create({}, { id: "\uFF00" });

      // Equal-score PageRank tie-break must order "\uFF00" before "\u{10000}" on both SQL and WASM
      const sqlPr = await baseStore.algorithms.pageRank({ edges: ["link"] });
      const csrPr = await fastStore.algorithms.pageRank({ edges: ["link"] });
      expect(sqlPr.map((row) => row.id)).toEqual(["\uFF00", "\u{10000}"]);
      expect(csrPr.map((row) => row.id)).toEqual(["\uFF00", "\u{10000}"]);
    } finally {
      await backend.close();
    }
  });

  it("achieves >97% recall@10 with two-stage BQ1 (u64x2.popcount) + SQ8 (i8x16.sdot) on clustered 384-dim embeddings and honors zero-norm exclusion", async () => {
    const DIMS_384 = 384;
    const EmbedDocument = defineNode("EmbedDocument", {
      schema: z.object({
        title: z.string(),
        vec: embedding(DIMS_384, { metric: "cosine" }),
      }),
    });
    const linked = defineEdge("linked", { schema: z.object({}) });
    const EmbedGraph = defineGraph({
      id: "bq1-sq8-recall-graph",
      nodes: { EmbedDocument: { type: EmbedDocument } },
      edges: {
        linked: { type: linked, from: [EmbedDocument], to: [EmbedDocument] },
      },
    });

    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    try {
      const [store] = await createStoreWithSchema(EmbedGraph, backend);

      let seed = 0x12_34_56_78;
      function nextRand(): number {
        seed = (seed + 0x6d_2b_79_f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      }
      function normalize(values: number[]): number[] {
        let sumSq = 0;
        for (const v of values) sumSq += v * v;
        const inv = 1 / Math.sqrt(sumSq);
        return values.map((v) => v * inv);
      }

      const centroids = Array.from({ length: 16 }, () =>
        normalize(Array.from({ length: DIMS_384 }, () => nextRand() * 2 - 1)),
      );
      const DOC_COUNT = 600;
      const allVectors: Readonly<{ id: string; vec: number[] }>[] = [];

      for (let index = 0; index < DOC_COUNT; index++) {
        const centroid = centroids[index % centroids.length] ?? [];
        // Multi-scale cluster spread so cosine similarities vary realistically within each cluster
        const jitterScale = 0.08 + ((index >> 4) % 10) * 0.06;
        const vec = normalize(
          centroid.map((c) => c + (nextRand() * 2 - 1) * jitterScale),
        );
        const id = `doc_${String(index).padStart(4, "0")}`;
        await store.nodes.EmbedDocument.create(
          { title: `Doc ${index}`, vec },
          { id },
        );
        allVectors.push({ id, vec });
      }
      // Zero-norm vector MUST be excluded from cosine under prefilter: "binary"
      await store.nodes.EmbedDocument.create(
        {
          title: "Zero",
          vec: Array.from({ length: DIMS_384 }, () => 0),
        },
        { id: "doc_zero" },
      );

      const { accelerator } = withBloodCsr(store);
      await accelerator.sync();

      let totalRecall = 0;
      const QUERIES = 10;
      for (let qi = 0; qi < QUERIES; qi++) {
        const centroid = centroids[qi] ?? [];
        const query = normalize(
          centroid.map((c) => c + (nextRand() * 2 - 1) * 0.15),
        );

        const exactTop10 = new Set(
          allVectors
            .map((item) => {
              let dot = 0;
              for (let d = 0; d < DIMS_384; d++) {
                dot += (query[d] ?? 0) * (item.vec[d] ?? 0);
              }
              return { id: item.id, score: dot };
            })
            .toSorted((a, b) => b.score - a.score)
            .slice(0, 10)
            .map((item) => item.id),
        );

        const bq1Hits = await accelerator.vectorSearch({
          query,
          k: 10,
          prefilter: "binary",
          oversample: 16,
        });
        expect(bq1Hits).toHaveLength(10);
        expect(bq1Hits.some((hit) => hit.id === "doc_zero")).toBe(false);

        let overlap = 0;
        for (const hit of bq1Hits) {
          if (exactTop10.has(hit.id)) overlap += 1;
        }
        totalRecall += overlap / 10;
      }

      const avgRecall = totalRecall / QUERIES;
      expect(avgRecall).toBeGreaterThanOrEqual(0.97);

      // Verify BQ1 survives .tgcsr v2 snapshot export -> cold load identically
      const snapshot = accelerator.exportSnapshot();
      const cold = createBloodCsrAccelerator(store, { syncMode: "manual" });
      await cold.loadSnapshot(snapshot);
      const q0 = centroids[0] ?? [];
      const warmHits = await accelerator.vectorSearch({
        query: q0,
        k: 10,
        prefilter: "binary",
        oversample: 16,
      });
      const coldHits = await cold.vectorSearch({
        query: q0,
        k: 10,
        prefilter: "binary",
        oversample: 16,
      });
      expect(coldHits).toEqual(warmHits);
    } finally {
      await backend.close();
    }
  });
});
