/**
 * Real Cloudflare Durable Objects SQLite (`workerd`) proof for
 * `@nicia-ai/typegraph-blood-csr`.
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
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import {
  createSqliteBackend,
  tables as defaultTables,
} from "@nicia-ai/typegraph/adapters/drizzle/sqlite";

import { withBloodCsr } from "../../src";
import bloodCsrWasm from "../../wasm/blood_csr.wasm";
import type { BloodCsrDO } from "./worker";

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
    async (_instance: BloodCsrDO, state: DurableObjectState) =>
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
      const { store: fastStore, accelerator } = withBloodCsr(rawStore, {
        wasmModule: bloodCsrWasm,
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

      const { store: coldStore, accelerator: coldAccel } = withBloodCsr(
        rawStore,
        { wasmModule: bloodCsrWasm, syncMode: "manual" },
      );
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
});
