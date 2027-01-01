import {
  ConfigurationError,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  implies,
  inverseOf,
  subClassOf,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { GraphAlgorithmConvergenceError } from "@nicia-ai/typegraph/errors";
import {
  type PageRankScore,
  type WeaklyConnectedComponentMembership,
} from "@nicia-ai/typegraph/store";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  type BloodCsrTestMutationHook,
  createBloodCsrAccelerator,
  withBloodCsr,
} from "../src";

// Ontology-rich test graph exercising subClassOf, implies, inverseOf, and sameAs identity
const Entity = defineNode("Entity", {
  schema: z.object({ label: z.string() }),
});
const Person = defineNode("Person", {
  schema: z.object({ label: z.string() }),
});
const Engineer = defineNode("Engineer", {
  schema: z.object({ label: z.string() }),
});
const Org = defineNode("Org", {
  schema: z.object({ label: z.string() }),
});

const knows = defineEdge("knows", {
  schema: z.object({ weight: z.number() }),
});
const mentors = defineEdge("mentors", {
  schema: z.object({ weight: z.number() }),
});
const manages = defineEdge("manages", {
  schema: z.object({ weight: z.number() }),
});
const reportsTo = defineEdge("reportsTo", {
  schema: z.object({ weight: z.number() }),
});

const SemanticGraph = defineGraph({
  id: "blood_csr_semantic_oracle",
  nodes: {
    Entity: { type: Entity },
    Person: { type: Person },
    Engineer: { type: Engineer },
    Org: { type: Org },
  },
  edges: {
    knows: { type: knows, from: [Entity, Org], to: [Entity, Org] },
    mentors: { type: mentors, from: [Entity], to: [Entity] },
    manages: { type: manages, from: [Entity], to: [Entity] },
    reportsTo: { type: reportsTo, from: [Entity], to: [Entity] },
  },
  ontology: [
    subClassOf(Person, Entity),
    subClassOf(Engineer, Person),
    implies(mentors, knows),
    implies(manages, knows),
    inverseOf(reportsTo, manages),
  ],
  identity: { sameIdAcrossKinds: "ignore" },
});

type NodeKindName = "Entity" | "Person" | "Engineer" | "Org";
type EdgeKindName = "knows" | "mentors" | "manages" | "reportsTo";

type GeneratedNodeSpec = Readonly<{
  id: string;
  kind: NodeKindName;
}>;

type GeneratedEdgeSpec = Readonly<{
  id: string;
  kind: EdgeKindName;
  fromIdx: number;
  toIdx: number;
  weight: number;
}>;

type GeneratedGraphSpec = Readonly<{
  nodes: readonly GeneratedNodeSpec[];
  edges: readonly GeneratedEdgeSpec[];
  sameAsPairs: readonly (readonly [number, number])[];
  deleteNodeIdx: number | undefined;
  deleteEdgeIdx: number | undefined;
}>;

const NODE_KINDS: readonly NodeKindName[] = [
  "Entity",
  "Person",
  "Engineer",
  "Org",
];
const EDGE_KINDS: readonly EdgeKindName[] = [
  "knows",
  "mentors",
  "manages",
  "reportsTo",
];

const graphSpecArbitrary: fc.Arbitrary<GeneratedGraphSpec> = fc
  .integer({ min: 3, max: 9 })
  .chain((nodeCount) => {
    const nodesArb = fc.array(fc.constantFrom(...NODE_KINDS), {
      minLength: nodeCount,
      maxLength: nodeCount,
    });
    const edgesArb = fc.array(
      fc.record({
        kind: fc.constantFrom(...EDGE_KINDS),
        fromIdx: fc.integer({ min: 0, max: nodeCount - 1 }),
        toIdx: fc.integer({ min: 0, max: nodeCount - 1 }),
        weight: fc.integer({ min: 1, max: 15 }),
      }),
      { minLength: 1, maxLength: 16 },
    );
    const sameAsArb = fc.array(
      fc.tuple(
        fc.integer({ min: 0, max: nodeCount - 1 }),
        fc.integer({ min: 0, max: nodeCount - 1 }),
      ),
      { minLength: 0, maxLength: 3 },
    );
    const delNodeArb = fc.option(fc.integer({ min: 0, max: nodeCount - 1 }), {
      nil: undefined,
    });
    const delEdgeArb = fc.option(fc.integer({ min: 0, max: 15 }), {
      nil: undefined,
    });

    return fc
      .tuple(nodesArb, edgesArb, sameAsArb, delNodeArb, delEdgeArb)
      .map(
        ([kinds, rawEdges, sameAsPairs, deleteNodeIndex, deleteEdgeIndex]) => {
          const nodes: GeneratedNodeSpec[] = kinds.map((kind, index) => ({
            id: `n${index}`,
            kind,
          }));
          const edges: GeneratedEdgeSpec[] = [];
          for (const [index, raw] of rawEdges.entries()) {
            const fromNode = nodes[raw.fromIdx];
            const toNode = nodes[raw.toIdx];
            if (fromNode === undefined || toNode === undefined) continue;
            // Respect declared endpoint constraints: mentors/manages/reportsTo require Entity subtype
            const effectiveKind: EdgeKindName =
              fromNode.kind === "Org" || toNode.kind === "Org" ?
                "knows"
              : raw.kind;
            edges.push({
              id: `e${index}`,
              kind: effectiveKind,
              fromIdx: raw.fromIdx,
              toIdx: raw.toIdx,
              weight: raw.weight,
            });
          }
          return {
            nodes,
            edges,
            sameAsPairs,
            deleteNodeIdx: deleteNodeIndex,
            deleteEdgeIdx: deleteEdgeIndex,
          };
        },
      );
  });

async function populateGeneratedGraph(
  spec: GeneratedGraphSpec,
  mutationHook?: BloodCsrTestMutationHook,
) {
  const { backend } = createLocalSqliteBackend();
  await backend.bootstrapTables?.();
  const baseStore = createStore(SemanticGraph, backend);
  const { store: fastStore, accelerator } = withBloodCsr(baseStore, {
    __testMutationHook: mutationHook,
  });

  const createdNodes: { id: string; kind: NodeKindName }[] = [];
  for (const node of spec.nodes) {
    switch (node.kind) {
      case "Entity": {
        await baseStore.nodes.Entity.create(
          { label: node.id },
          { id: node.id },
        );
        break;
      }
      case "Person": {
        await baseStore.nodes.Person.create(
          { label: node.id },
          { id: node.id },
        );
        break;
      }
      case "Engineer": {
        await baseStore.nodes.Engineer.create(
          { label: node.id },
          { id: node.id },
        );
        break;
      }
      case "Org": {
        await baseStore.nodes.Org.create({ label: node.id }, { id: node.id });
        break;
      }
    }
    createdNodes.push(node);
  }

  const createdEdges: { id: string; kind: EdgeKindName }[] = [];
  for (const edge of spec.edges) {
    const from = createdNodes[edge.fromIdx];
    const to = createdNodes[edge.toIdx];
    if (from === undefined || to === undefined) continue;
    const fromRef = { kind: from.kind, id: from.id } as never;
    const toRef = { kind: to.kind, id: to.id } as never;
    switch (edge.kind) {
      case "knows": {
        await baseStore.edges.knows.create(
          fromRef,
          toRef,
          { weight: edge.weight },
          { id: edge.id },
        );
        break;
      }
      case "mentors": {
        await baseStore.edges.mentors.create(
          fromRef,
          toRef,
          { weight: edge.weight },
          { id: edge.id },
        );
        break;
      }
      case "manages": {
        await baseStore.edges.manages.create(
          fromRef,
          toRef,
          { weight: edge.weight },
          { id: edge.id },
        );
        break;
      }
      case "reportsTo": {
        await baseStore.edges.reportsTo.create(
          fromRef,
          toRef,
          { weight: edge.weight },
          { id: edge.id },
        );
        break;
      }
    }
    createdEdges.push({ id: edge.id, kind: edge.kind });
  }

  for (const [leftIndex, rightIndex] of spec.sameAsPairs) {
    if (leftIndex === rightIndex) continue;
    const left = createdNodes[leftIndex];
    const right = createdNodes[rightIndex];
    if (left === undefined || right === undefined) continue;
    try {
      await baseStore.identity.assertSame(
        { kind: left.kind, id: left.id },
        { kind: right.kind, id: right.id },
      );
    } catch {
      // Duplicate or redundant assertion in generated pair — skip cleanly
    }
  }

  async function deleteEdgeByKind(
    kind: EdgeKindName,
    id: string,
  ): Promise<void> {
    switch (kind) {
      case "knows": {
        await baseStore.edges.knows.delete(id as never);
        break;
      }
      case "mentors": {
        await baseStore.edges.mentors.delete(id as never);
        break;
      }
      case "manages": {
        await baseStore.edges.manages.delete(id as never);
        break;
      }
      case "reportsTo": {
        await baseStore.edges.reportsTo.delete(id as never);
        break;
      }
    }
  }

  async function deleteNodeByKind(
    kind: NodeKindName,
    id: string,
  ): Promise<void> {
    switch (kind) {
      case "Entity": {
        await baseStore.nodes.Entity.delete(id as never);
        break;
      }
      case "Person": {
        await baseStore.nodes.Person.delete(id as never);
        break;
      }
      case "Engineer": {
        await baseStore.nodes.Engineer.delete(id as never);
        break;
      }
      case "Org": {
        await baseStore.nodes.Org.delete(id as never);
        break;
      }
    }
  }

  // Exercise soft-deletes & updates (and cascade edge cleanup)
  if (
    spec.deleteEdgeIdx !== undefined &&
    spec.deleteEdgeIdx < createdEdges.length
  ) {
    const victim = createdEdges[spec.deleteEdgeIdx];
    if (victim !== undefined) {
      await deleteEdgeByKind(victim.kind, victim.id);
    }
  }

  if (
    spec.deleteNodeIdx !== undefined &&
    spec.deleteNodeIdx < createdNodes.length
  ) {
    const victim = createdNodes[spec.deleteNodeIdx];
    if (victim !== undefined) {
      // Soft-delete edges incident to victim first so graph has no dangling edges
      for (const edgeSpec of spec.edges) {
        if (
          edgeSpec.fromIdx === spec.deleteNodeIdx ||
          edgeSpec.toIdx === spec.deleteNodeIdx
        ) {
          try {
            await deleteEdgeByKind(edgeSpec.kind, edgeSpec.id);
          } catch {
            // Already deleted
          }
        }
      }
      try {
        await deleteNodeByKind(victim.kind, victim.id);
      } catch {
        // Ignore restricted deletes if any
      }
    }
  }

  return { backend, baseStore, fastStore, accelerator, createdNodes };
}

function expectPageRankParity(
  fast: readonly PageRankScore[],
  slow: readonly PageRankScore[],
): void {
  expect(fast.length).toBe(slow.length);
  for (const [index, slowRow] of slow.entries()) {
    const fastRow = fast[index];
    expect(fastRow?.id).toBe(slowRow.id);
    expect(fastRow?.kind).toBe(slowRow.kind);
    expect(Math.abs((fastRow?.score ?? 0) - slowRow.score)).toBeLessThan(1e-6);
  }
}

describe("Blood WASM Semantic CSR Differential Oracle", () => {
  it("matches TypeGraph portable SQL across randomized semantic graphs, ontology closures, and identity resolution", async () => {
    await fc.assert(
      fc.asyncProperty(
        graphSpecArbitrary,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("out" as const, "in" as const, "both" as const),
        async (spec, expandOntology, resolveIdentity, direction) => {
          const { backend, baseStore, fastStore, createdNodes } =
            await populateGeneratedGraph(spec);
          try {
            const source = createdNodes[0]?.id ?? "n0";
            const tgt = createdNodes.at(-1)?.id ?? "n0";
            const semantic = { expandOntology, resolveIdentity };
            const edgeList: readonly EdgeKindName[] = ["knows"];

            // 1. degree
            const slowDeg = await baseStore.algorithms.degree(source, {
              edges: edgeList,
              direction,
              ...semantic,
            });
            const fastDeg = await fastStore.algorithms.degree(source, {
              edges: edgeList,
              direction,
              ...semantic,
            });
            expect(fastDeg).toBe(slowDeg);

            // 2. reachable & neighbors & canReach
            const slowReach = await baseStore.algorithms.reachable(source, {
              edges: edgeList,
              direction,
              maxHops: 4,
              ...semantic,
            });
            const fastReach = await fastStore.algorithms.reachable(source, {
              edges: edgeList,
              direction,
              maxHops: 4,
              ...semantic,
            });
            expect(fastReach).toEqual(slowReach);

            const slowNeighbors = await baseStore.algorithms.neighbors(source, {
              edges: edgeList,
              direction,
              depth: 2,
              ...semantic,
            });
            const fastNeighbors = await fastStore.algorithms.neighbors(source, {
              edges: edgeList,
              direction,
              depth: 2,
              ...semantic,
            });
            expect(fastNeighbors).toEqual(slowNeighbors);

            const slowCanReach = await baseStore.algorithms.canReach(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                maxHops: 5,
                ...semantic,
              },
            );
            const fastCanReach = await fastStore.algorithms.canReach(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                maxHops: 5,
                ...semantic,
              },
            );
            expect(fastCanReach).toBe(slowCanReach);

            // 3. shortestPath (exact node sequence & depth parity!)
            const slowSp = await baseStore.algorithms.shortestPath(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                maxHops: 6,
                ...semantic,
              },
            );
            const fastSp = await fastStore.algorithms.shortestPath(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                maxHops: 6,
                ...semantic,
              },
            );
            expect(fastSp).toEqual(slowSp);

            // 4. weightedShortestPath (exact totalWeight & depth parity!)
            const slowWsp = await baseStore.algorithms.weightedShortestPath(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                weightProperty: "weight",
                ...semantic,
              },
            );
            const fastWsp = await fastStore.algorithms.weightedShortestPath(
              source,
              tgt,
              {
                edges: edgeList,
                direction,
                weightProperty: "weight",
                ...semantic,
              },
            );
            expect(fastWsp?.totalWeight).toBe(slowWsp?.totalWeight);
            expect(fastWsp?.depth).toBe(slowWsp?.depth);

            // 5. pageRank (unweighted + weighted + nodeKinds with subClassOf expansion)
            const prScope: readonly NodeKindName[] = ["Person"];
            const slowPr = await baseStore.algorithms.pageRank({
              edges: edgeList,
              nodeKinds: prScope,
              direction,
              ...semantic,
            });
            const fastPr = await fastStore.algorithms.pageRank({
              edges: edgeList,
              nodeKinds: prScope,
              direction,
              ...semantic,
            });
            expectPageRankParity(fastPr, slowPr);

            const slowWeightedPr = await baseStore.algorithms.pageRank({
              edges: edgeList,
              direction,
              weightProperty: "weight",
              ...semantic,
            });
            const fastWeightedPr = await fastStore.algorithms.pageRank({
              edges: edgeList,
              direction,
              weightProperty: "weight",
              ...semantic,
            });
            expectPageRankParity(fastWeightedPr, slowWeightedPr);

            // 6. personalizedPageRank (pick first visible node as seed)
            const firstVisible = slowWeightedPr[0];
            if (firstVisible !== undefined) {
              const seed = {
                id: firstVisible.id,
                kind: firstVisible.kind as NodeKindName,
                weight: 2,
              };
              const slowPpr = await baseStore.algorithms.personalizedPageRank({
                edges: edgeList,
                direction,
                seeds: [seed],
                ...semantic,
              });
              const fastPpr = await fastStore.algorithms.personalizedPageRank({
                edges: edgeList,
                direction,
                seeds: [seed],
                ...semantic,
              });
              expectPageRankParity(fastPpr, slowPpr);
            }

            // 7. weaklyConnectedComponents
            const slowWcc =
              await baseStore.algorithms.weaklyConnectedComponents({
                edges: edgeList,
                nodeKinds: ["Entity"],
                ...semantic,
              });
            const fastWcc =
              await fastStore.algorithms.weaklyConnectedComponents({
                edges: edgeList,
                nodeKinds: ["Entity"],
                ...semantic,
              });
            expect(fastWcc).toEqual(slowWcc);

            // 8. stronglyConnectedComponents
            const slowScc =
              await baseStore.algorithms.stronglyConnectedComponents({
                edges: edgeList,
                ...semantic,
              });
            const fastScc =
              await fastStore.algorithms.stronglyConnectedComponents({
                edges: edgeList,
                ...semantic,
              });
            expect(fastScc).toEqual(slowScc);

            // 9. findCycles
            const slowCycles = await baseStore.algorithms.findCycles({
              edges: edgeList,
              maxCycles: 20,
              maxLength: 6,
              ...semantic,
            });
            const fastCycles = await fastStore.algorithms.findCycles({
              edges: edgeList,
              maxCycles: 20,
              maxLength: 6,
              ...semantic,
            });
            expect(fastCycles).toEqual(slowCycles);

            // 10. labelPropagation (fixed-round deterministic CDLP)
            const slowLp = await baseStore.algorithms.labelPropagation({
              edges: edgeList,
              maxIterations: 20,
              onMaxIterations: "return",
              ...semantic,
            });
            const fastLp = await fastStore.algorithms.labelPropagation({
              edges: edgeList,
              maxIterations: 20,
              onMaxIterations: "return",
              ...semantic,
            });
            expect(fastLp).toEqual(slowLp);
          } finally {
            await backend.close();
          }
        },
      ),
      { numRuns: 20 },
    );
  }, 60_000);

  it("load-bearing mutation check: corrupting the inverseOf bitmask is caught by the differential oracle", async () => {
    // Construct a graph where `alice` reaches `bob` ONLY via `bob --reportsTo--> alice`
    // (since reportsTo inverseOf manages, and manages implies knows).
    const spec: GeneratedGraphSpec = {
      nodes: [
        { id: "alice", kind: "Person" },
        { id: "bob", kind: "Engineer" },
      ],
      edges: [
        { id: "e_rep", kind: "reportsTo", fromIdx: 1, toIdx: 0, weight: 3 },
      ],
      sameAsPairs: [],
      deleteNodeIdx: undefined,
      deleteEdgeIdx: undefined,
    };

    // Unmutated fast path matches slow SQL path
    const clean = await populateGeneratedGraph(spec);
    try {
      const slowPath = await clean.baseStore.algorithms.shortestPath(
        "alice",
        "bob",
        { edges: ["knows"], expandOntology: true },
      );
      const fastPath = await clean.fastStore.algorithms.shortestPath(
        "alice",
        "bob",
        { edges: ["knows"], expandOntology: true },
      );
      expect(slowPath?.nodes.map((node) => node.id)).toEqual(["alice", "bob"]);
      expect(fastPath).toEqual(slowPath);
    } finally {
      await clean.backend.close();
    }

    // Mutated fast path (dropping invMask) MUST diverge from slow SQL oracle!
    const mutated = await populateGeneratedGraph(spec, {
      mutateEdgeMasks: ({ fwdMask }) => ({ fwdMask, invMask: 0n }),
    });
    try {
      const slowPath = await mutated.baseStore.algorithms.shortestPath(
        "alice",
        "bob",
        { edges: ["knows"], expandOntology: true },
      );
      const mutatedFastPath = await mutated.fastStore.algorithms.shortestPath(
        "alice",
        "bob",
        { edges: ["knows"], expandOntology: true },
      );
      expect(slowPath).toBeDefined();
      expect(mutatedFastPath).toBeUndefined();
      expect(mutatedFastPath).not.toEqual(slowPath);
    } finally {
      await mutated.backend.close();
    }
  });

  it("tails incremental revisionChanges deltas without full re-hydration", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    await backend.ensureRevisionChangesJournal?.();

    const baseStore = createStore(SemanticGraph, backend, {
      revisionTracking: true,
    });
    const { store: fastStore, accelerator } = withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Person.create(
        { label: "A" },
        { id: "a" },
      );
      const b = await baseStore.nodes.Engineer.create(
        { label: "B" },
        { id: "b" },
      );
      await baseStore.edges.knows.create(a, b, { weight: 1 }, { id: "e1" });

      // First query hydrates once
      expect(
        await fastStore.algorithms.canReach("a", "b", { edges: ["knows"] }),
      ).toBe(true);
      const statsAfterHydrate = accelerator.stats();
      expect(statsAfterHydrate.hydrations).toBe(1);
      expect(statsAfterHydrate.journalReady).toBe(true);

      // Second query with no writes is an O(1) cache hit
      expect(await fastStore.algorithms.degree("a", { edges: ["knows"] })).toBe(
        1,
      );
      expect(accelerator.stats().cacheHits).toBe(1);
      expect(accelerator.stats().hydrations).toBe(1);

      // Mutate graph: add node c and edge b -> c; verify incremental deltaSync runs (no re-hydration!)
      const c = await baseStore.nodes.Person.create(
        { label: "C" },
        { id: "c" },
      );
      await baseStore.edges.mentors.create(b, c, { weight: 2 }, { id: "e2" });

      const path = await fastStore.algorithms.shortestPath("a", "c", {
        edges: ["knows"],
        expandOntology: true,
      });
      const slowPath = await baseStore.algorithms.shortestPath("a", "c", {
        edges: ["knows"],
        expandOntology: true,
      });
      expect(path).toEqual(slowPath);
      expect(path?.nodes.map((node) => node.id)).toEqual(["a", "b", "c"]);
      expect(accelerator.stats().hydrations).toBe(1);
      expect(accelerator.stats().deltaSyncs).toBe(1);

      // Verify compact() and SIMD triangleCount
      await baseStore.edges.knows.create(c, a, { weight: 1 }, { id: "e3" });
      expect(await fastStore.algorithms.degree("c", { edges: ["knows"] })).toBe(
        1,
      );
      accelerator.compact();
      expect(
        await accelerator.triangleCount({
          edges: ["knows"],
          expandOntology: true,
        }),
      ).toBe(1);
    } finally {
      await backend.close();
    }
  });

  it("exports and cold-loads binary .tgcsr snapshots with zero SQL reads", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    const baseStore = createStore(SemanticGraph, backend);
    const { store: warmStore, accelerator: warmAccel } =
      withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Person.create(
        { label: "A" },
        { id: "a" },
      );
      const b = await baseStore.nodes.Engineer.create(
        { label: "B" },
        { id: "b" },
      );
      const bAlias = await baseStore.nodes.Person.create(
        { label: "B2" },
        { id: "b2" },
      );
      const c = await baseStore.nodes.Person.create(
        { label: "C" },
        { id: "c" },
      );
      await baseStore.edges.knows.create(a, b, { weight: 1 }, { id: "e1" });
      await baseStore.edges.knows.create(
        bAlias,
        c,
        { weight: 2 },
        { id: "e2" },
      );
      await baseStore.identity.assertSame(b, bAlias);

      const expectedWcc: readonly WeaklyConnectedComponentMembership[] =
        await warmStore.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
          resolveIdentity: true,
        });
      const expectedPath = await warmStore.algorithms.shortestPath("a", "c", {
        edges: ["knows"],
        resolveIdentity: true,
      });
      expect(expectedPath?.depth).toBe(2);

      // Verify self-contained 16-byte-aligned .tgcsr v2 magic header "TGCSR002"
      const rawCsr = warmAccel.exportCsrBytes();
      const magic = new TextDecoder().decode(rawCsr.subarray(0, 8));
      expect(magic).toBe("TGCSR002");
      expect(rawCsr.byteLength % 16).toBe(0);

      // Export snapshot directly (zero JSON envelope) and cold-load into a fresh manual-sync accelerator
      const snapshotBytes = warmAccel.exportSnapshot();
      expect(new TextDecoder().decode(snapshotBytes.subarray(0, 8))).toBe(
        "TGCSR002",
      );
      const coldAccel = createBloodCsrAccelerator(baseStore, {
        syncMode: "manual",
      });
      await coldAccel.loadSnapshot(snapshotBytes);

      const coldStore = withBloodCsr(baseStore, {
        syncMode: "manual",
      });
      await coldStore.accelerator.loadSnapshot(snapshotBytes);
      expect(coldStore.accelerator.stats().hydrations).toBe(0);

      const coldWcc =
        await coldStore.store.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
          resolveIdentity: true,
        });
      const coldPath = await coldStore.store.algorithms.shortestPath("a", "c", {
        edges: ["knows"],
        resolveIdentity: true,
      });
      expect(coldWcc).toEqual(expectedWcc);
      expect(coldPath).toEqual(expectedPath);
      expect(coldStore.accelerator.stats().hydrations).toBe(0);
    } finally {
      await backend.close();
    }
  });

  it("recovers cleanly via the WASM latch circuit breaker and falls back to SQL", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    const baseStore = createStore(SemanticGraph, backend);
    const { store: fastStore, accelerator } = withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Person.create(
        { label: "A" },
        { id: "a" },
      );
      const b = await baseStore.nodes.Person.create(
        { label: "B" },
        { id: "b" },
      );
      await baseStore.edges.knows.create(a, b, { weight: 5 }, { id: "e1" });

      // Warm up
      expect(await fastStore.algorithms.degree("a", { edges: ["knows"] })).toBe(
        1,
      );
      expect(accelerator.stats().trapRecoveries).toBe(0);

      // Force a WASM trap: must fall back seamlessly to SQL and return the right answer
      accelerator.forceTrapForTesting();
      const pathDuringTrap = await fastStore.algorithms.shortestPath("a", "b", {
        edges: ["knows"],
      });
      expect(pathDuringTrap?.nodes.map((node) => node.id)).toEqual(["a", "b"]);
      expect(accelerator.stats().trapRecoveries).toBe(1);

      // Next call cleanly re-instantiates a fresh WASM instance and succeeds
      const wccAfterRecovery =
        await fastStore.algorithms.weaklyConnectedComponents({
          edges: ["knows"],
        });
      expect(wccAfterRecovery).toHaveLength(2);
      expect(accelerator.stats().hydrations).toBe(2);
    } finally {
      await backend.close();
    }
  });

  it("refuses resolveIdentity on unsupported temporal modes and detects CDLP oscillation", async () => {
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    const baseStore = createStore(SemanticGraph, backend);
    const { store: fastStore } = withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Person.create(
        { label: "A" },
        { id: "a" },
      );
      const b = await baseStore.nodes.Person.create(
        { label: "B" },
        { id: "b" },
      );
      await baseStore.edges.knows.create(a, b, { weight: 1 }, { id: "e1" });

      // Refusal contract: resolveIdentity on asOf, includeTombstones, or includeEnded throws ConfigurationError
      await expect(
        baseStore.algorithms.reachable("a", {
          edges: ["knows"],
          temporalMode: "asOf",
          asOf: "2025-01-01T00:00:00.000Z",
          resolveIdentity: true,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      await expect(
        fastStore.algorithms.reachable("a", {
          edges: ["knows"],
          temporalMode: "asOf",
          asOf: "2025-01-01T00:00:00.000Z",
          resolveIdentity: true,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      await expect(
        baseStore.algorithms.reachable("a", {
          edges: ["knows"],
          temporalMode: "includeTombstones",
          resolveIdentity: true,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      await expect(
        fastStore.algorithms.reachable("a", {
          edges: ["knows"],
          temporalMode: "includeEnded",
          resolveIdentity: true,
        }),
      ).rejects.toBeInstanceOf(ConfigurationError);

      // Bipartite 2-node graph oscillates in synchronous CDLP -> throws GraphAlgorithmConvergenceError
      await expect(
        baseStore.algorithms.labelPropagation({
          edges: ["knows"],
          onMaxIterations: "throw",
        }),
      ).rejects.toBeInstanceOf(GraphAlgorithmConvergenceError);

      await expect(
        fastStore.algorithms.labelPropagation({
          edges: ["knows"],
          onMaxIterations: "throw",
        }),
      ).rejects.toBeInstanceOf(GraphAlgorithmConvergenceError);
    } finally {
      await backend.close();
    }
  });

  it("invalidates cached CSR in auto mode without a journal when an edge validTo expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:00.000Z"));
    const { backend } = createLocalSqliteBackend();
    await backend.bootstrapTables?.();
    const baseStore = createStore(SemanticGraph, backend);
    const { store: fastStore, accelerator } = withBloodCsr(baseStore);

    try {
      const a = await baseStore.nodes.Person.create(
        { label: "A" },
        { id: "a" },
      );
      const b = await baseStore.nodes.Person.create(
        { label: "B" },
        { id: "b" },
      );
      await baseStore.edges.knows.create(
        a,
        b,
        { weight: 1 },
        { id: "e_expiring", validTo: "2026-06-01T00:01:00.000Z" },
      );

      // Before expiry: edge is visible and CSR hydrates once
      expect(
        await fastStore.algorithms.canReach("a", "b", { edges: ["knows"] }),
      ).toBe(true);
      expect(accelerator.stats().hydrations).toBe(1);

      // Still before expiry: O(1) fingerprint cache hit
      vi.setSystemTime(new Date("2026-06-01T00:00:30.000Z"));
      expect(
        await fastStore.algorithms.canReach("a", "b", { edges: ["knows"] }),
      ).toBe(true);
      expect(accelerator.stats().hydrations).toBe(1);
      expect(accelerator.stats().cacheHits).toBe(1);

      // Advance clock past validTo with NO database writes: fingerprint detects expiry and re-hydrates
      vi.setSystemTime(new Date("2026-06-01T00:02:00.000Z"));
      expect(
        await fastStore.algorithms.canReach("a", "b", { edges: ["knows"] }),
      ).toBe(false);
      expect(
        await baseStore.algorithms.canReach("a", "b", { edges: ["knows"] }),
      ).toBe(false);
      expect(accelerator.stats().hydrations).toBe(2);
    } finally {
      vi.useRealTimers();
      await backend.close();
    }
  });
});
