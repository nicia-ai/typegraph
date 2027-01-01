import { readFile } from "node:fs/promises";
import path from "node:path";

import {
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
import { createLocalPgliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/postgres/pglite";
import { UnsupportedBackendCapabilityError } from "@nicia-ai/typegraph/errors";
import { createLocalPgliteStore } from "@nicia-ai/typegraph/postgres/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createNeonBloodCsr,
  createPostgresBloodCsr,
  type R2SnapshotBucket,
  type WorkersCacheLike,
} from "../src";

const WASM_PATH = path.resolve(import.meta.dirname, "../wasm/blood_csr.wasm");

const DIMS = 16;

const Document = defineNode("Document", {
  schema: z.object({
    title: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const ResearchPaper = defineNode("ResearchPaper", {
  schema: z.object({
    title: z.string(),
    vec: embedding(DIMS, { metric: "cosine" }).optional(),
  }),
});

const cites = defineEdge("cites", {
  schema: z.object({ weight: z.number() }),
});

const citedBy = defineEdge("citedBy", {
  schema: z.object({ weight: z.number() }),
});

const references = defineEdge("references", {
  schema: z.object({ weight: z.number() }),
});

const PgSemanticGraph = defineGraph({
  id: "pg-neon-blood-csr-graph",
  nodes: {
    Document: { type: Document },
    ResearchPaper: { type: ResearchPaper },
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
    references: {
      type: references,
      from: [Document, ResearchPaper],
      to: [Document, ResearchPaper],
    },
  },
  ontology: [
    subClassOf(ResearchPaper, Document),
    inverseOf(citedBy, cites),
    implies(cites, references),
  ],
});

function basisVector(axis: number, secondary?: number): number[] {
  const vec = Array.from({ length: DIMS }, () => 0);
  vec[axis % DIMS] = 1;
  if (secondary !== undefined) vec[secondary % DIMS] = 0.5;
  return vec;
}

function createInMemoryR2AndCache(): Readonly<{
  r2: R2SnapshotBucket;
  cache: WorkersCacheLike;
  counts: { r2Gets: number; r2Puts: number; cacheHits: number };
}> {
  const r2Store = new Map<string, Uint8Array>();
  const cacheStore = new Map<string, Response>();
  const counts = { r2Gets: 0, r2Puts: 0, cacheHits: 0 };

  const r2: R2SnapshotBucket = {
    get(key) {
      counts.r2Gets += 1;
      const bytes = r2Store.get(key);
      if (bytes === undefined) return Promise.resolve(undefined);
      return Promise.resolve({
        arrayBuffer: () =>
          Promise.resolve(
            bytes.buffer.slice(
              bytes.byteOffset,
              bytes.byteOffset + bytes.byteLength,
            ) as ArrayBuffer,
          ),
      });
    },
    put(key, value) {
      counts.r2Puts += 1;
      const view =
        value instanceof Uint8Array ? value
        : value instanceof ArrayBuffer ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      r2Store.set(key, new Uint8Array(view));
      return Promise.resolve();
    },
  };

  const cache: WorkersCacheLike = {
    match(request) {
      const key = typeof request === "string" ? request : request.url;
      const hit = cacheStore.get(key);
      if (hit !== undefined) {
        counts.cacheHits += 1;
        return Promise.resolve(hit.clone());
      }
      return Promise.resolve(undefined);
    },
    put(request, response) {
      const key = typeof request === "string" ? request : request.url;
      cacheStore.set(key, response.clone());
      return Promise.resolve();
    },
  };

  return { r2, cache, counts };
}

let wasmBytes: Uint8Array;

describe("PostgreSQL, PGlite, & Neon Blood CSR platform wrappers", () => {
  beforeAll(async () => {
    wasmBytes = new Uint8Array(await readFile(WASM_PATH));
  });

  it("persists and cold-loads .tgcsr v2 via PostgreSQL BYTEA hex encoding on real PGlite and executes hybridGraphRag + store.query() pushdown", async () => {
    const baseStore = await createLocalPgliteStore(PgSemanticGraph, {
      vector: false,
    });
    try {
      await baseStore.nodes.Document.create(
        { title: "Seed Doc", vec: basisVector(0) },
        { id: "d0" },
      );
      await baseStore.nodes.ResearchPaper.create(
        { title: "Bridge Paper", vec: basisVector(1, 0) },
        { id: "p1" },
      );
      await baseStore.nodes.ResearchPaper.create(
        { title: "Target Paper", vec: basisVector(2) },
        { id: "p2" },
      );
      await baseStore.edges.cites.create(
        { kind: "Document", id: "d0" },
        { kind: "ResearchPaper", id: "p1" },
        { weight: 2 },
      );
      await baseStore.edges.citedBy.create(
        { kind: "ResearchPaper", id: "p2" },
        { kind: "ResearchPaper", id: "p1" },
        { weight: 3 },
      );

      // 1. Hydrate & persist snapshot into PostgreSQL BYTEA table
      const writer = createPostgresBloodCsr(baseStore, {
        wasmBytes,
        persistTable: "_test_blood_csr_snaps",
      });
      // Missing table before ensureSnapshotTable returns loaded: false gracefully
      const missing = await writer.loadSnapshotFromPostgres();
      expect(missing.loaded).toBe(false);

      await writer.ensureSnapshotTable();
      const saved = await writer.saveSnapshotToPostgres();
      expect(saved.bytes).toBeGreaterThan(64);

      // 2. Brand-new cold instance loads directly from Postgres BYTEA in manual mode
      const cold = createPostgresBloodCsr(baseStore, {
        wasmBytes,
        syncMode: "manual",
        persistTable: "_test_blood_csr_snaps",
      });
      const loaded = await cold.loadSnapshotFromPostgres();
      expect(loaded.loaded).toBe(true);
      expect(loaded.bytes).toBe(saved.bytes);
      expect(cold.accelerator.stats().nodeCount).toBe(3);

      // 3. Hybrid GraphRAG (inverseOf + subClassOf + SQ8 vectors + 1-RTT UNION ALL hydration)
      const rag = await cold.accelerator.hybridGraphRag({
        query: basisVector(0),
        vectorSeedK: 1,
        edges: ["cites"],
        direction: "out",
        expandOntology: true,
        topK: 3,
        maxBridgeHops: 2,
        hydrate: true,
      });
      expect(rag.results.map((r) => r.id)).toEqual(["d0", "p1", "p2"]);
      expect(rag.subgraph.hydratedNodes?.length).toBe(3);

      // 4. store.query() recursive pushdown matches SQL on PGlite
      const pushed = await cold.store
        .query()
        .from("Document", "d")
        .whereNode("d", (d) => d.id.eq("d0"))
        .traverse("cites", "e", { expand: "all" })
        .recursive({ maxHops: 2, depth: "hops" })
        .to("Document", "t")
        .select((ctx) => ({ id: ctx.t.id, title: ctx.t.title, hops: ctx.hops }))
        .orderBy("t", "id", "asc")
        .execute();
      expect(pushed).toEqual([
        { id: "p1", title: "Bridge Paper", hops: 1 },
        { id: "p2", title: "Target Paper", hops: 2 },
      ]);

      await cold.deleteSnapshotFromPostgres();
      const afterDelete = await cold.loadSnapshotFromPostgres();
      expect(afterDelete.loaded).toBe(false);
    } finally {
      await baseStore.close();
    }
  }, 30_000);

  it("unlocks all whole-graph analytics, vectorSearch, and hybridGraphRag on a transactionless neon-http simulated backend where raw SQL refuses", async () => {
    const { backend: rawPgliteBackend } = await createLocalPgliteBackend({
      vector: false,
    });
    try {
      // Simulate neon-http: interactiveTransactions=false, graphAnalytics.supported=false
      const neonHttpCapabilities = {
        ...rawPgliteBackend.capabilities,
        execution: {
          ...rawPgliteBackend.capabilities.execution,
          interactiveTransactions: false,
        },
        graphAnalytics: {
          supported: false as const,
          reason:
            "Simulated neon-http driver does not support session-scoped temp tables.",
        },
      };
      const neonHttpBackend = new Proxy(rawPgliteBackend, {
        get(target, property) {
          if (property === "capabilities") return neonHttpCapabilities;
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value === "function") {
            return (...args: readonly unknown[]) =>
              Reflect.apply(
                value as (...inner: readonly unknown[]) => unknown,
                target,
                args,
              );
          }
          return value;
        },
      });

      // Seed data using the full PGlite backend (simulating migrations/writer),
      // then attach the transactionless neon-http reader backend.
      const [seedStore] = await createStoreWithSchema(
        PgSemanticGraph,
        rawPgliteBackend,
      );
      await seedStore.nodes.Document.create(
        { title: "Alpha", vec: basisVector(0) },
        { id: "n0" },
      );
      await seedStore.nodes.ResearchPaper.create(
        { title: "Beta", vec: basisVector(1) },
        { id: "n1" },
      );
      await seedStore.nodes.ResearchPaper.create(
        { title: "Gamma", vec: basisVector(2) },
        { id: "n2" },
      );
      await seedStore.edges.cites.create(
        { kind: "Document", id: "n0" },
        { kind: "ResearchPaper", id: "n1" },
        { weight: 1 },
      );
      await seedStore.edges.cites.create(
        { kind: "ResearchPaper", id: "n1" },
        { kind: "ResearchPaper", id: "n2" },
        { weight: 2 },
      );
      await seedStore.edges.cites.create(
        { kind: "ResearchPaper", id: "n2" },
        { kind: "Document", id: "n0" },
        { weight: 1 },
      );

      const rawStore = createStore(PgSemanticGraph, neonHttpBackend);

      // 1. Raw neon-http store MUST refuse all four temp-table graphAnalytics algorithms
      await expect(
        rawStore.algorithms.pageRank({ edges: ["cites"] }),
      ).rejects.toThrow(UnsupportedBackendCapabilityError);
      await expect(
        rawStore.algorithms.personalizedPageRank({
          edges: ["cites"],
          seeds: [{ id: "n0", kind: "Document", weight: 1 }],
        }),
      ).rejects.toThrow(UnsupportedBackendCapabilityError);
      await expect(
        rawStore.algorithms.weaklyConnectedComponents({ edges: ["cites"] }),
      ).rejects.toThrow(UnsupportedBackendCapabilityError);
      await expect(
        rawStore.algorithms.labelPropagation({ edges: ["cites"] }),
      ).rejects.toThrow(UnsupportedBackendCapabilityError);

      // 2. createNeonBloodCsr unlocks ALL of them + vectorSearch + hybridGraphRag + R2/Cache!
      const { r2, cache, counts } = createInMemoryR2AndCache();
      const neon = createNeonBloodCsr(rawStore, {
        wasmBytes,
        r2,
        cache,
      });

      const pr = await neon.store.algorithms.pageRank({
        edges: ["cites"],
        expandOntology: true,
      });
      expect(pr).toHaveLength(3);

      const ppr = await neon.store.algorithms.personalizedPageRank({
        edges: ["cites"],
        expandOntology: true,
        seeds: [{ id: "n0", kind: "Document", weight: 1 }],
      });
      expect(ppr[0]?.id).toBe("n0");

      const wcc = await neon.store.algorithms.weaklyConnectedComponents({
        edges: ["cites"],
      });
      expect(wcc).toHaveLength(3);
      expect(new Set(wcc.map((entry) => entry.componentId)).size).toBe(1);

      const cdlp = await neon.store.algorithms.labelPropagation({
        edges: ["cites"],
      });
      expect(cdlp).toHaveLength(3);

      const vecHits = await neon.accelerator.vectorSearch({
        query: basisVector(1),
        k: 2,
        nodeKinds: ["Document"],
        expandOntology: true,
      });
      expect(vecHits[0]?.id).toBe("n1");

      const rag = await neon.accelerator.hybridGraphRag({
        query: basisVector(0),
        vectorSeedK: 1,
        edges: ["cites"],
        expandOntology: true,
        topK: 3,
        hydrate: true,
      });
      expect(rag.results).toHaveLength(3);
      expect(rag.subgraph.hydratedNodes).toHaveLength(3);

      // Verify R2 + Cache API save/load helper on createNeonBloodCsr
      await neon.saveSnapshot();
      expect(counts.r2Puts).toBe(1);

      const coldNeon = createNeonBloodCsr(rawStore, {
        wasmBytes,
        r2,
        cache,
        syncMode: "manual",
      });
      const loaded = await coldNeon.loadSnapshot();
      expect("source" in loaded && loaded.source).toBe("cache");
      expect(counts.cacheHits).toBe(1);
      expect(counts.r2Gets).toBe(0);
    } finally {
      await rawPgliteBackend.close();
    }
  }, 30_000);
});
