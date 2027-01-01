/**
 * Real Cloudflare Durable Objects SQLite (`workerd`) proof for
 * `@nicia-ai/typegraph-csr`.
 *
 * Proves inside genuine `workerd` Durable Object storage:
 * 1. Plain DO SQLite refuses whole-graph analytics (`personalizedPageRank`,
 *    `weaklyConnectedComponents`, `pageRank`, `labelPropagation`) with
 *    `UNSUPPORTED_BACKEND_CAPABILITY` because `CREATE TEMP TABLE` is banned.
 * 2. Wrapping the DO store with Blood WASM Semantic CSR executes all of those
 *    algorithms + semantic ontology `shortestPath` (`expandOntology: true`)
 *    in sub-millisecond WASM inside `workerd`!
 * 3. `.exportSnapshot()` -> DO SQLite `BLOB` table -> `.loadSnapshot()` cold-start
 *    hydration works end-to-end inside a Durable Object.
 * 4. Latch circuit-breaker automatically recovers by re-instantiating WASM once
 *    when SQL lacks `graphAnalytics`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  embedding,
  expr,
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import {
  createSqliteBackend,
  tables as defaultTables,
} from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

import { createDurableObjectCsr, withCsr } from "../../src";
import csrWasm from "../../wasm/semantic_csr.wasm";
import type { SemanticCsrDO } from "./worker";

const Entity = defineNode("Entity", {
  schema: z.object({ name: z.string() }),
});
const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const Engineer = defineNode("Engineer", {
  schema: z.object({ name: z.string() }),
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

const DoSemanticGraph = defineGraph({
  id: "do-blood-csr-graph",
  nodes: {
    Entity: { type: Entity },
    Person: { type: Person },
    Engineer: { type: Engineer },
  },
  edges: {
    knows: { type: knows, from: [Entity], to: [Entity] },
    mentors: { type: mentors, from: [Entity], to: [Entity] },
    mentoredBy: { type: mentoredBy, from: [Entity], to: [Entity] },
  },
  ontology: [
    subClassOf(Person, Entity),
    subClassOf(Engineer, Person),
    implies(mentors, knows),
    inverseOf(mentoredBy, mentors),
  ],
});

function inDurableObject<T>(
  name: string,
  fn: (storage: DurableObjectStorage) => Promise<T>,
): Promise<T> {
  const stub = env.CSR_DO.get(env.CSR_DO.idFromName(name));
  return runInDurableObject(
    stub,
    async (_instance: SemanticCsrDO, state: DurableObjectState) =>
      fn(state.storage),
  );
}

describe("Cloudflare Durable Objects workerd + Blood WASM Semantic CSR", () => {
  it("unlocks PageRank, PPR, WCC, CDLP, and semantic ontology traversals where raw DO SQLite refuses graphAnalytics", async () => {
    await inDurableObject("do-blood-csr-analytics", async (storage) => {
      const db = drizzle(storage);
      const backend = createSqliteBackend(db, { tables: defaultTables });
      const [rawStore] = await createAdapterStoreWithSchema(
        DoSemanticGraph,
        backend,
      );

      // Seed a small semantic knowledge graph:
      // alice (Person) --knows--> bob (Engineer)
      // carol (Engineer) --mentoredBy--> bob (inverseOf mentors -> logical bob -> carol!)
      // carol (Engineer) --knows--> alice (Person) (closes a semantic triangle!)
      // dave (Person) isolated singleton
      const alice = await rawStore.nodes.Person.create(
        { name: "Alice" },
        { id: "alice" },
      );
      const bob = await rawStore.nodes.Engineer.create(
        { name: "Bob" },
        { id: "bob" },
      );
      const carol = await rawStore.nodes.Engineer.create(
        { name: "Carol" },
        { id: "carol" },
      );
      await rawStore.nodes.Person.create({ name: "Dave" }, { id: "dave" });

      await rawStore.edges.knows.create(
        alice,
        bob,
        { weight: 1 },
        { id: "e1" },
      );
      await rawStore.edges.mentoredBy.create(
        carol,
        bob,
        { weight: 2 },
        { id: "e2" },
      );
      await rawStore.edges.knows.create(
        carol,
        alice,
        { weight: 1 },
        { id: "e3" },
      );

      // 1. Confirm raw DO SQLite refuses whole-graph analytics (CREATE TEMP TABLE is banned)
      expect(backend.capabilities.graphAnalytics?.supported).toBe(false);
      let pprError: unknown;
      try {
        await rawStore.algorithms.personalizedPageRank({
          edges: ["knows"],
          seeds: [{ id: "alice", kind: "Person" }],
        });
      } catch (error) {
        pprError = error;
      }
      expect(pprError).toMatchObject({
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
        details: { capability: "graphAnalytics", supported: false },
      });

      let wccError: unknown;
      try {
        await rawStore.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
        });
      } catch (error) {
        wccError = error;
      }
      expect(wccError).toMatchObject({
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
        details: { capability: "graphAnalytics", supported: false },
      });

      // 2. Attach Blood WASM Semantic CSR accelerator using static workerd WebAssembly.Module
      const { store: fastStore, accelerator } = withCsr(rawStore, {
        wasmModule: csrWasm,
      });

      // Semantic shortestPath with expandOntology: alice -> bob -> carol via inverseOf(mentoredBy, mentors) + implies(mentors, knows)
      const semanticPath = await fastStore.algorithms.shortestPath(
        "alice",
        "carol",
        { edges: ["knows"], expandOntology: true },
      );
      expect(semanticPath?.nodes.map((node) => node.id)).toEqual([
        "alice",
        "bob",
        "carol",
      ]);

      // Personalized PageRank in sub-millisecond WASM inside workerd
      const pprStart = performance.now();
      const ppr = await fastStore.algorithms.personalizedPageRank({
        edges: ["knows"],
        expandOntology: true,
        seeds: [{ id: "alice", kind: "Person", weight: 1 }],
      });
      const pprMs = performance.now() - pprStart;
      expect(ppr).toHaveLength(4);
      expect(ppr[0]?.id).toBe("alice");
      expect(pprMs).toBeLessThan(50);

      // Global PageRank with subClassOf expansion over Person (includes Engineer!)
      const pr = await fastStore.algorithms.pageRank({
        edges: ["knows"],
        nodeKinds: ["Person"],
        expandOntology: true,
      });
      expect(pr).toHaveLength(4);
      const totalScore = pr.reduce((sum, entry) => sum + entry.score, 0);
      expect(Math.abs(totalScore - 1)).toBeLessThan(1e-6);

      // Weakly Connected Components: {alice, bob, carol} size 3 + {dave} size 1
      const wcc = await fastStore.algorithms.weaklyConnectedComponents({
        edges: ["knows"],
        expandOntology: true,
      });
      expect(wcc).toHaveLength(4);
      expect(wcc.filter((row) => row.componentId === "alice")).toHaveLength(3);
      expect(wcc.filter((row) => row.componentId === "dave")).toHaveLength(1);

      // Deterministic CDLP on the semantic triangle converges cleanly
      const cdlp = await fastStore.algorithms.labelPropagation({
        edges: ["knows"],
        expandOntology: true,
      });
      expect(cdlp).toHaveLength(4);
      expect(
        cdlp
          .filter((row) => row.id !== "dave")
          .every((row) => row.labelId === "alice"),
      ).toBe(true);

      // SIMD128 triangle count finds the semantic triangle {alice, bob, carol}
      expect(
        await accelerator.triangleCount({
          edges: ["knows"],
          expandOntology: true,
        }),
      ).toBe(1);

      // 3. Persist .tgcsr snapshot into DO SQLite BLOB table & cold-start hydrate
      await db.run(
        sql.raw(
          "CREATE TABLE csr_snapshots (graph_id TEXT PRIMARY KEY, payload BLOB NOT NULL)",
        ),
      );
      const exported = accelerator.exportSnapshot();
      storage.sql.exec(
        "INSERT INTO csr_snapshots (graph_id, payload) VALUES (?, ?)",
        DoSemanticGraph.id,
        exported,
      );

      const loadedRow = storage.sql
        .exec(
          "SELECT payload FROM csr_snapshots WHERE graph_id = ?",
          DoSemanticGraph.id,
        )
        .one();
      const loadedBytes = new Uint8Array(loadedRow["payload"] as ArrayBuffer);

      const { store: coldStore, accelerator: coldAccel } = withCsr(rawStore, {
        wasmModule: csrWasm,
        syncMode: "manual",
      });
      await coldAccel.loadSnapshot(loadedBytes);

      const coldPpr = await coldStore.algorithms.personalizedPageRank({
        edges: ["knows"],
        expandOntology: true,
        seeds: [{ id: "alice", kind: "Person", weight: 1 }],
      });
      expect(coldPpr).toEqual(ppr);
      expect(coldAccel.stats().hydrations).toBe(0);

      // 4. Circuit-breaker recovery when DO SQLite lacks graphAnalytics fallback
      accelerator.forceTrapForTesting();
      const recoveredWcc = await fastStore.algorithms.weaklyConnectedComponents(
        {
          edges: ["knows"],
          expandOntology: true,
        },
      );
      expect(recoveredWcc).toEqual(wcc);
      expect(accelerator.stats().trapRecoveries).toBe(1);
    });
  });

  it("runs SIMD128 SQ8 vectorSearch and fused single-call hybridGraphRag with TGCSR002 cold-load inside workerd DO storage", async () => {
    await inDurableObject("do-blood-csr-graph-rag", async (storage) => {
      const DIMS = 16;
      const Doc = defineNode("Doc", {
        schema: z.object({
          title: z.string(),
          vec: embedding(DIMS, { metric: "cosine" }).optional(),
        }),
      });
      const Paper = defineNode("Paper", {
        schema: z.object({
          title: z.string(),
          vec: embedding(DIMS, { metric: "cosine" }).optional(),
        }),
      });
      const Topic = defineNode("Topic", {
        schema: z.object({ name: z.string() }),
      });
      const cites = defineEdge("cites", { schema: z.object({}) });
      const citedBy = defineEdge("citedBy", { schema: z.object({}) });
      const covers = defineEdge("covers", { schema: z.object({}) });

      const DoRagGraph = defineGraph({
        id: "do-blood-csr-rag",
        nodes: {
          Doc: { type: Doc },
          Paper: { type: Paper },
          Topic: { type: Topic },
        },
        edges: {
          cites: { type: cites, from: [Doc, Paper], to: [Doc, Paper] },
          citedBy: { type: citedBy, from: [Doc, Paper], to: [Doc, Paper] },
          covers: { type: covers, from: [Doc, Paper], to: [Doc, Paper, Topic] },
        },
        ontology: [
          subClassOf(Paper, Doc),
          inverseOf(citedBy, cites),
          implies(cites, covers),
        ],
      });

      const db = drizzle(storage);
      const backend = createSqliteBackend(db, { tables: defaultTables });
      const [rawStore] = await createAdapterStoreWithSchema(
        DoRagGraph,
        backend,
      );

      const makeVec = (idx: number): number[] =>
        Array.from({ length: DIMS }, (_, i) => (i === idx ? 1 : 0));

      const p1 = await rawStore.nodes.Paper.create(
        { title: "SIMD128 Quantized GraphRAG", vec: makeVec(0) as never },
        { id: "p1" },
      );
      const p2 = await rawStore.nodes.Paper.create(
        { title: "Zero-V8-Heap CSR Snapshots", vec: makeVec(1) as never },
        { id: "p2" },
      );
      const t1 = await rawStore.nodes.Topic.create(
        { name: "Edge AI Memory" },
        { id: "t1" },
      );
      await rawStore.nodes.Doc.create(
        { title: "Unrelated Note", vec: makeVec(2) as never },
        { id: "d_other" },
      );

      // p2 --citedBy--> p1 (inverseOf cites -> logical p1 -> p2 -> t1!)
      await rawStore.edges.citedBy.create(p2, p1, {}, { id: "e_cb" });
      await rawStore.edges.covers.create(p2, t1, {}, { id: "e_cov" });

      const { accelerator } = withCsr(rawStore, {
        wasmModule: csrWasm,
      });

      // 1. SIMD128 SQ8 vectorSearch with ontology expansion inside workerd
      const vecHits = await accelerator.vectorSearch({
        query: makeVec(0),
        k: 2,
        nodeKinds: ["Doc"],
        expandOntology: true,
      });
      expect(vecHits[0]?.id).toBe("p1");
      expect(vecHits[0]?.score).toBeGreaterThan(0.99);

      // 2. Fused single-call hybridGraphRag with batched DO SQLite entity hydration
      const warmRag = await accelerator.hybridGraphRag({
        query: makeVec(0),
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["covers"],
        direction: "out",
        expandOntology: true,
        topK: 3,
        maxBridgeHops: 2,
        hydrate: true,
      });
      expect(warmRag.results.map((r) => r.id)).toEqual(["p1", "p2", "t1"]);
      expect(warmRag.results[0]?.node).toMatchObject({
        id: "p1",
        kind: "Paper",
        title: "SIMD128 Quantized GraphRAG",
      });
      expect(warmRag.paths).toHaveLength(2);
      const topicPath = warmRag.paths.find((p) => p.target.id === "t1");
      expect(topicPath?.nodes.map((n) => n.id)).toEqual(["p1", "p2", "t1"]);

      // 3. Persist self-contained 16-byte-aligned "TGCSR002" binary snapshot into DO SQLite BLOB
      const exported = accelerator.exportSnapshot();
      expect(new TextDecoder().decode(exported.subarray(0, 8))).toBe(
        "TGCSR002",
      );
      expect(exported.byteLength % 16).toBe(0);

      await db.run(
        sql.raw(
          "CREATE TABLE rag_snapshots (graph_id TEXT PRIMARY KEY, payload BLOB NOT NULL)",
        ),
      );
      storage.sql.exec(
        "INSERT INTO rag_snapshots (graph_id, payload) VALUES (?, ?)",
        DoRagGraph.id,
        exported,
      );
      const loadedRow = storage.sql
        .exec(
          "SELECT payload FROM rag_snapshots WHERE graph_id = ?",
          DoRagGraph.id,
        )
        .one();
      const loadedBytes = new Uint8Array(loadedRow["payload"] as ArrayBuffer);

      // 4. Cold-load "TGCSR002" snapshot in manual sync mode and run hybridGraphRag
      const { accelerator: coldAccel } = withCsr(rawStore, {
        wasmModule: csrWasm,
        syncMode: "manual",
      });
      await coldAccel.loadSnapshot(loadedBytes);
      expect(coldAccel.stats().hydrations).toBe(0);
      expect(coldAccel.stats().vectorBytes).toBeGreaterThan(0);

      const coldRag = await coldAccel.hybridGraphRag({
        query: makeVec(0),
        vectorSeedK: 1,
        minScore: 0.9,
        edges: ["covers"],
        direction: "out",
        expandOntology: true,
        topK: 3,
        maxBridgeHops: 2,
        hydrate: false,
      });
      expect(coldRag.results.map((r) => r.id)).toEqual(["p1", "p2", "t1"]);
      expect(coldRag.paths).toEqual(warmRag.paths);
      expect(coldAccel.stats().hydrations).toBe(0);
    });
  });

  it("createDurableObjectCsr provides turnkey chunked persistence, write-through dirty tracking, onAlarm(), cold-start auto-load, and store.query() pushdown in workerd", async () => {
    await inDurableObject("do-blood-csr-turnkey", async (storage) => {
      const db = drizzle(storage);
      const backend = createSqliteBackend(db, { tables: defaultTables });
      const [rawStore] = await createAdapterStoreWithSchema(
        DoSemanticGraph,
        backend,
      );

      const alice = await rawStore.nodes.Person.create(
        { name: "Alice" },
        { id: "alice" },
      );
      const bob = await rawStore.nodes.Engineer.create(
        { name: "Bob" },
        { id: "bob" },
      );
      await rawStore.edges.knows.create(alice, bob, { weight: 1 });

      // 1. 3-line turnkey setup with opt-in alarmDelayMs
      let scheduledAlarmTime: number | Date | undefined;
      const trackedStorage = {
        sql: storage.sql,
        transactionSync: <T>(cb: () => T): T => storage.transactionSync(cb),
        setAlarm: async (when: number | Date): Promise<void> => {
          scheduledAlarmTime = when;
        },
      };

      const doCsr = createDurableObjectCsr(rawStore, trackedStorage, {
        wasmModule: csrWasm,
        alarmDelayMs: 5000,
      });

      // First read auto-hydrates (no snapshot yet) and runs recursive store.query() pushdown
      const initialReach = await doCsr.store
        .query()
        .from("Person", "p")
        .whereNode("p", (p) => p.id.eq("alice"))
        .traverse("knows", "e", { expand: "all" })
        .recursive({ maxHops: 2, depth: "hops" })
        .to("Person", "f")
        .select((ctx) => ({ id: ctx.f.id, hops: ctx.hops }))
        .orderBy("f", "id", "asc")
        .execute();
      expect(initialReach).toEqual([{ id: "bob", hops: 1 }]);
      expect(doCsr.accelerator.stats().nodeCount).toBe(2);

      // 2. Write-through dirty tracking on store.nodes.*.create + store.edges.*.create
      const carol = await doCsr.store.nodes.Engineer.create(
        { name: "Carol" },
        { id: "carol" },
      );
      await doCsr.store.edges.mentoredBy.create(carol, bob, { weight: 2 });
      expect(scheduledAlarmTime).toBeDefined();

      // Next read sees Carol via dirty-flag sync without manual invalidate()!
      const updatedReach = await doCsr.store
        .query()
        .from("Person", "p")
        .whereNode("p", (p) => p.id.eq("alice"))
        .traverse("knows", "e", { expand: "all" })
        .recursive({ maxHops: 3, depth: "hops" })
        .to("Person", "f")
        .select((ctx) => ({ id: ctx.f.id, hops: ctx.hops }))
        .orderBy("f", "id", "asc")
        .execute();
      expect(updatedReach).toEqual([
        { id: "bob", hops: 1 },
        { id: "carol", hops: 2 },
      ]);

      // 3. Flush snapshot to chunked DO SQLite table via onAlarm()
      const alarmResult = await doCsr.onAlarm();
      expect(alarmResult.persisted).toBe(true);
      expect(alarmResult.bytes).toBeGreaterThan(64);
      expect(alarmResult.chunks).toBeGreaterThanOrEqual(1);

      // Clean onAlarm() is a no-op
      const cleanAlarm = await doCsr.onAlarm();
      expect(cleanAlarm.persisted).toBe(false);

      // 4. Cold-start a brand-new Durable Object instance: auto-loads from _typegraph_csr_chunks!
      const coldCsr = createDurableObjectCsr(rawStore, storage, {
        wasmModule: csrWasm,
      });
      const readyInfo = await coldCsr.ready();
      expect(readyInfo.source).toBe("snapshot");
      expect(readyInfo.bytes).toBe(alarmResult.bytes);
      expect(coldCsr.accelerator.stats().hydrations).toBe(0);
      expect(coldCsr.accelerator.stats().nodeCount).toBe(3);

      const coldPpr = await coldCsr.store.algorithms.personalizedPageRank({
        edges: ["knows"],
        expandOntology: true,
        seeds: [{ id: "alice", kind: "Person", weight: 1 }],
      });
      expect(coldPpr.map((entry) => entry.id)).toContain("carol");
      expect(coldCsr.accelerator.stats().hydrations).toBe(0);
    });
  });

  it("supports bitemporal asOf hybridGraphRag, compareAt(t1, t2), temporal .tgcsr persistence, and WCOJ triangle pushdown inside workerd", async () => {
    await inDurableObject("do-csr-temporal-wcoj", async (storage) => {
      const DIMS = 16;
      const Doc = defineNode("Doc", {
        schema: z.object({
          title: z.string(),
          vec: embedding(DIMS, { metric: "cosine" }).optional(),
        }),
      });
      const links = defineEdge("links", { schema: z.object({}) });
      const TemporalDoGraph = defineGraph({
        id: "do-temporal-wcoj-graph",
        nodes: { Doc: { type: Doc } },
        edges: { links: { type: links, from: [Doc], to: [Doc] } },
      });

      const db = drizzle(storage);
      const backend = createSqliteBackend(db, { tables: defaultTables });
      const [rawStore] = await createAdapterStoreWithSchema(
        TemporalDoGraph,
        backend,
      );

      const T0 = "2024-01-01T00:00:00.000Z";
      const T1 = "2024-06-01T00:00:00.000Z";
      const T2 = "2025-01-01T00:00:00.000Z";
      const makeVec = (axis: number): number[] => {
        const vec = Array.from({ length: DIMS }, () => 0);
        vec[axis] = 1;
        return vec;
      };

      const d0 = await rawStore.nodes.Doc.create(
        { title: "Seed", vec: makeVec(0) },
        { id: "d0", validFrom: T0 },
      );
      const d1 = await rawStore.nodes.Doc.create(
        { title: "Hop1", vec: makeVec(1) },
        { id: "d1", validFrom: T0 },
      );
      const d2 = await rawStore.nodes.Doc.create(
        { title: "Hop2", vec: makeVec(2) },
        { id: "d2", validFrom: T0 },
      );
      await rawStore.edges.links.create(d0, d1, {}, { validFrom: T0 });
      await rawStore.edges.links.create(d1, d2, {}, { validFrom: T0 });
      // Closing triangle edge d2 -> d0 only becomes valid at T2!
      await rawStore.edges.links.create(d2, d0, {}, { validFrom: T2 });

      const doCsr = createDurableObjectCsr(rawStore, storage, {
        wasmModule: csrWasm,
        temporalIndex: true,
      });

      // 1. asOf hybridGraphRag at T1 vs T2
      const ragT1 = await doCsr.accelerator.hybridGraphRag({
        query: makeVec(0),
        vectorSeedK: 1,
        edges: ["links"],
        direction: "out",
        temporalMode: "asOf",
        asOf: T1,
        topK: 3,
        hydrate: true,
      });
      expect(ragT1.results.map((r) => r.id)).toEqual(["d0", "d1", "d2"]);

      // 2. Persist temporal .tgcsr v2 snapshot into DO SQLite & cold-load!
      const saved = await doCsr.persist();
      expect(saved.bytes).toBeGreaterThan(64);

      const coldCsr = createDurableObjectCsr(rawStore, storage, {
        wasmModule: csrWasm,
        temporalIndex: true,
      });
      const ready = await coldCsr.ready();
      expect(ready.source).toBe("snapshot");
      expect(coldCsr.accelerator.stats().hydrations).toBe(0);

      // 3. compareAt(T1, T2) detects the new closing edge d2 -> d0 with 0 SQL!
      const diff = await coldCsr.accelerator.compareAt(T1, T2, {
        mode: "pagerank",
        edges: ["links"],
        topK: 3,
      });
      expect(diff.addedEdges).toBe(1);
      expect(diff.removedEdges).toBe(0);
      expect(diff.topMovers).toHaveLength(3);
      expect(coldCsr.accelerator.stats().hydrations).toBe(0);

      // 4. WCOJ triangle store.query() pushdown at T1 (0 triangles) vs T2 (1 triangle from d0)!
      const buildTri = (asOf: string) =>
        coldCsr.store
          .query()
          .from("Doc", "a")
          .whereNode("a", (a) => a.id.eq("d0"))
          .traverse("links", "e1")
          .to("Doc", "b")
          .traverse("links", "e2")
          .to("Doc", "c")
          .traverse("links", "e3")
          .to("Doc", "a2")
          .where((ctx) => expr.eq(ctx.a2.id, ctx.a.id))
          .temporal("asOf", asOf)
          .select((ctx) => ({ a: ctx.a.id, b: ctx.b.id, c: ctx.c.id }));

      expect(await buildTri(T1).execute()).toEqual([]);
      expect(await buildTri(T2).execute()).toEqual([
        { a: "d0", b: "d1", c: "d2" },
      ]);
    });
  });
});
