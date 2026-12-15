import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  CardinalityError,
  partOf,
  StaleVersionError,
  ValidationError,
} from "../src";
import {
  AtomicEdgeBatchEndpointRefusalError,
  type AtomicEdgeBatchExecutor,
  markBundledRootAtomicEdgeBatch,
  markBundledRootAtomicMutationPrograms,
  resolveBundledRootAtomicEdgeBatch,
} from "../src/backend/capabilities/atomic-mutation-program";
import { markBundledRootAutocommitEligible } from "../src/backend/capabilities/autocommit-single-statement";
import { deriveBackend } from "../src/backend/derive-backend";
import { edgeMatchIdentityUniqueIndexName } from "../src/backend/drizzle/ddl";
import { detectLibsqlTransactionMode } from "../src/backend/drizzle/execution/libsql-client";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend } from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import {
  DatabaseOperationError,
  EdgeMatchIdentityConflictError,
} from "../src/errors-entry";
import { buildKindRegistry } from "../src/registry";
import { migrateSchema } from "../src/schema";
import type { Store } from "../src/store";
import { createStoreWithSchema, createVerifiedStore } from "../src/store";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  resolveAtomicEdgeBatchExecutor,
  resolveAtomicEdgeDeleteBatchExecutor,
} from "../src/store/operations/atomic-mutation-program";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});
const worksAt = defineEdge("worksAt", {
  schema: z.object({ role: z.string() }),
});
const consultsFor = defineEdge("consultsFor", {
  schema: z.object({ role: z.string() }),
});
const graph = defineGraph({
  id: "atomic-generated-edge-batch",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: { worksAt: { type: worksAt, from: [Person], to: [Company] } },
});
const deleteRollbackGraph = defineGraph({
  id: "atomic-edge-delete-multi-chunk",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: { type: worksAt, from: [Person], to: [Company] },
    consultsFor: { type: consultsFor, from: [Person], to: [Company] },
  },
});
const cardinalityGraph = defineGraph({
  id: "atomic-generated-edge-batch-cardinality",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "one",
    },
  },
});
const uniqueCardinalityGraph = defineGraph({
  id: "atomic-generated-edge-batch-unique-cardinality",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "unique",
    },
  },
});
const oneActiveCardinalityGraph = defineGraph({
  id: "atomic-generated-edge-batch-one-active-cardinality",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "oneActive",
    },
  },
});
const matchIdentityGraph = defineGraph({
  id: "atomic-generated-edge-batch-identity",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      matchIdentity: { name: "role", fields: ["role"] },
    },
  },
});
const constrainedMatchIdentityGraph = defineGraph({
  id: "atomic-generated-edge-batch-cardinality-identity",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    worksAt: {
      type: worksAt,
      from: [Person],
      to: [Company],
      cardinality: "one",
      matchIdentity: { name: "role", fields: ["role"] },
    },
  },
});
const evolvedGraph = defineGraph({
  id: graph.id,
  nodes: {
    Person: {
      type: defineNode("Person", {
        schema: z.object({ name: z.string(), nickname: z.string().optional() }),
      }),
    },
    Company: { type: Company },
  },
  edges: { worksAt: { type: worksAt, from: [Person], to: [Company] } },
});
const evolvedCardinalityGraph = defineGraph({
  id: cardinalityGraph.id,
  nodes: {
    Person: {
      type: defineNode("Person", {
        schema: z.object({ name: z.string(), nickname: z.string().optional() }),
      }),
    },
    Company: { type: Company },
  },
  edges: cardinalityGraph.edges,
});

async function createEndpoints(store: Store<typeof graph>) {
  const from = await store.nodes.Person.create({ name: "Alice" });
  const to = await store.nodes.Company.create({ name: "Acme" });
  return { from, to };
}

async function createChunkedLibsqlBackend(
  client: Parameters<typeof createLibsqlBackend>[0],
) {
  const initialized = await createLibsqlBackend(client);
  await initialized.backend.close();
  return createSqliteBackend(initialized.db, {
    capabilities: { maxBindParameters: 100 },
    executionProfile: {
      isSync: false,
      transactionMode: await detectLibsqlTransactionMode(client),
    },
  });
}

function declareAtomicBatchForTest(backend: GraphBackend): void {
  Object.defineProperty(backend, "capabilities", {
    configurable: true,
    enumerable: true,
    value: {
      ...backend.capabilities,
      execution: {
        ...backend.capabilities.execution,
        atomicBatch: "root",
      },
    },
  });
}

describe("generated edge batch store consumer", () => {
  it("selects edge delete only for a valid exact-root input", () => {
    const backend = {
      capabilities: {
        execution: { interactiveTransactions: false, atomicBatch: "root" },
      },
    } as GraphBackend;
    markBundledRootAutocommitEligible(backend);
    markBundledRootAtomicMutationPrograms(backend, {
      deleteEdges: (deleteInput) =>
        Promise.resolve({
          affectedCount: deleteInput.ids.length,
          schemaFenceMatched: true,
        }),
    });
    const common = {
      graph,
      registry: buildKindRegistry(graph),
      expectedKind: "worksAt",
      ids: ["edge-1"],
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
    } as const;

    expect(
      resolveAtomicEdgeDeleteBatchExecutor({ ...common, backend }),
    ).toBeDefined();
    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        ...common,
        backend,
        ids: [],
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        ...common,
        backend,
        expectedKind: "Unknown",
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        ...common,
        backend,
        historyEnabled: true,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        ...common,
        backend,
        revisionTrackingEnabled: true,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        ...common,
        backend: deriveBackend(backend, {}),
      }),
    ).toBeUndefined();
  });

  it("declines a composition edge kind realizing a required-existence part", () => {
    // `assertCompositionExistencePreserved` reads the part row under the
    // held write lock — a decision this read-free fused command cannot
    // express, so a required-existence composition edge kind must take the
    // portable delete path. Built directly against a marked-eligible root:
    // the store's ordinary edge-delete paths never reach this resolver for
    // ANY composition edge kind in the first place (`compositionAcyclicRelation`
    // already excludes it), so only a direct call proves this guard adds
    // anything beyond that exclusion.
    const AedPart = defineNode("AedPart", { schema: z.object({}) });
    const AedWhole = defineNode("AedWhole", { schema: z.object({}) });
    const aedPartOf = defineEdge("aedPartOf", { schema: z.object({}) });
    const requiredGraph = defineGraph({
      id: "atomic-generated-edge-batch-composition-required-delete",
      nodes: { AedPart: { type: AedPart }, AedWhole: { type: AedWhole } },
      edges: {
        aedPartOf: {
          type: aedPartOf,
          from: [AedPart],
          to: [AedWhole],
          cardinality: "one",
        },
      },
      ontology: [
        partOf(AedPart, AedWhole, { via: aedPartOf, existence: "required" }),
      ],
    });

    const backend = {
      capabilities: {
        execution: { interactiveTransactions: false, atomicBatch: "root" },
      },
    } as GraphBackend;
    markBundledRootAutocommitEligible(backend);
    markBundledRootAtomicMutationPrograms(backend, {
      deleteEdges: (deleteInput) =>
        Promise.resolve({
          affectedCount: deleteInput.ids.length,
          schemaFenceMatched: true,
        }),
    });

    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        backend,
        graph: requiredGraph,
        registry: buildKindRegistry(requiredGraph),
        expectedKind: "aedPartOf",
        ids: ["edge-1"],
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeUndefined();
  });
  // MUTATION CHECK: delete the
  // `compositionEdgeHasRequiredExistencePart(...)` guard in
  // `resolveAtomicEdgeDeleteBatchExecutor`
  // (src/store/operations/atomic-mutation-program.ts). This assertion then
  // fails.

  it("accepts a composition edge kind whose part is optional-existence", () => {
    const AedOptPart = defineNode("AedOptPart", { schema: z.object({}) });
    const AedOptWhole = defineNode("AedOptWhole", { schema: z.object({}) });
    const aedOptPartOf = defineEdge("aedOptPartOf", { schema: z.object({}) });
    const optionalGraph = defineGraph({
      id: "atomic-generated-edge-batch-composition-optional-delete",
      nodes: {
        AedOptPart: { type: AedOptPart },
        AedOptWhole: { type: AedOptWhole },
      },
      edges: {
        aedOptPartOf: {
          type: aedOptPartOf,
          from: [AedOptPart],
          to: [AedOptWhole],
          cardinality: "one",
        },
      },
      ontology: [partOf(AedOptPart, AedOptWhole, { via: aedOptPartOf })],
    });

    const backend = {
      capabilities: {
        execution: { interactiveTransactions: false, atomicBatch: "root" },
      },
    } as GraphBackend;
    markBundledRootAutocommitEligible(backend);
    markBundledRootAtomicMutationPrograms(backend, {
      deleteEdges: (deleteInput) =>
        Promise.resolve({
          affectedCount: deleteInput.ids.length,
          schemaFenceMatched: true,
        }),
    });

    expect(
      resolveAtomicEdgeDeleteBatchExecutor({
        backend,
        graph: optionalGraph,
        registry: buildKindRegistry(optionalGraph),
        expectedKind: "aedOptPartOf",
        ids: ["edge-1"],
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeDefined();
  });

  it("selects the atomic executor only for the exact marked root", async () => {
    const backend = {
      capabilities: {
        execution: { interactiveTransactions: false, atomicBatch: "root" },
      },
    } as GraphBackend;
    const executor = vi.fn(() =>
      Promise.resolve(1),
    ) as unknown as AtomicEdgeBatchExecutor;
    markBundledRootAutocommitEligible(backend);
    markBundledRootAtomicEdgeBatch(backend, executor);
    const registeredExecutor = resolveBundledRootAtomicEdgeBatch(backend);
    expect(registeredExecutor).not.toBe(executor);

    const input = {
      kind: "worksAt",
      fromKind: "Person",
      fromId: "person-1",
      toKind: "Company",
      toId: "company-1",
      props: { role: "Engineer" },
    } as const;
    expect(
      resolveAtomicEdgeBatchExecutor({
        backend,
        graph,
        registry: buildKindRegistry(graph),
        inputs: [input],
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBe(registeredExecutor);
    expect(
      resolveAtomicEdgeBatchExecutor({
        backend: deriveBackend(backend, {}),
        graph,
        registry: buildKindRegistry(graph),
        inputs: [input],
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeUndefined();

    const { backend: realBackend } = createLocalSqliteBackend();
    try {
      declareAtomicBatchForTest(realBackend);
      markBundledRootAutocommitEligible(realBackend);
      markBundledRootAtomicEdgeBatch(realBackend, executor);
      await realBackend.transaction(async (transactionBackend) => {
        expect(
          resolveAtomicEdgeBatchExecutor({
            backend: enterOperation(openTransactionSession(transactionBackend))
              .backend,
            graph,
            registry: buildKindRegistry(graph),
            inputs: [input],
            schemaVersion: 1,
            historyEnabled: false,
            revisionTrackingEnabled: false,
          }),
        ).toBeUndefined();
        return transactionBackend
          .getNode(graph.id, "Person", "person-1")
          .then(() => void 0);
      });
    } finally {
      await realBackend.close();
    }
  });

  it("excludes a composition edge kind even when the mark and the registration would otherwise be eligible", () => {
    // A composition edge kind declares exactly ONE ordinary cardinality
    // axis, same as `cardinalityGraph` below — the `length > 1` two-axis
    // exclusion alone cannot see the SECOND claim `compositionClaim` adds.
    // No separate exclusion is needed: `compositionAcyclicRelation`
    // (src/store/acyclicity.ts) folds EVERY composition-realizing edge kind
    // into the composition relation's union the moment any `partOf`/`hasPart` pair exists, so
    // `edgeKindIsInAcyclicRelation` already answers `true` here — the exact
    // mechanism `tests/backends/integration/composition-fence.ts`'s
    // acyclicity cases already mutation-check.
    const AmpPart = defineNode("AmpPart", { schema: z.object({}) });
    const AmpWhole = defineNode("AmpWhole", { schema: z.object({}) });
    const ampPartOf = defineEdge("ampPartOf", { schema: z.object({}) });
    const compositionGraph = defineGraph({
      id: "atomic-generated-edge-batch-composition",
      nodes: { AmpPart: { type: AmpPart }, AmpWhole: { type: AmpWhole } },
      edges: {
        ampPartOf: {
          type: ampPartOf,
          from: [AmpPart],
          to: [AmpWhole],
          cardinality: "one",
        },
      },
      ontology: [partOf(AmpPart, AmpWhole, { via: ampPartOf })],
    });

    const backend = {
      capabilities: {
        execution: { interactiveTransactions: false, atomicBatch: "root" },
      },
    } as GraphBackend;
    const executor = vi.fn(() =>
      Promise.resolve(1),
    ) as unknown as AtomicEdgeBatchExecutor;
    markBundledRootAutocommitEligible(backend);
    declareAtomicBatchForTest(backend);
    markBundledRootAtomicEdgeBatch(backend, executor);

    expect(
      resolveAtomicEdgeBatchExecutor({
        backend,
        graph: compositionGraph,
        registry: buildKindRegistry(compositionGraph),
        inputs: [
          {
            kind: "ampPartOf",
            fromKind: "AmpPart",
            fromId: "part-1",
            toKind: "AmpWhole",
            toId: "whole-1",
            props: {},
          },
        ],
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeUndefined();
  });
  // MUTATION CHECK (verified, reverted): narrow `compositionAcyclicRelation`
  // (src/store/acyclicity.ts) to return `undefined` unconditionally. This
  // test then resolves the marked executor instead of `undefined` — the
  // same mutation `tests/backends/integration/composition-fence.ts`'s
  // "refuses a cross-kind cycle" case already reverts.

  it.each([
    ["one cardinality", cardinalityGraph],
    ["unique cardinality", uniqueCardinalityGraph],
    ["oneActive cardinality", oneActiveCardinalityGraph],
    ["durable match identity", matchIdentityGraph],
  ] as const)(
    "selects the atomic executor for %s",
    (_label, constrainedGraph) => {
      const backend = {
        capabilities: {
          execution: { interactiveTransactions: false, atomicBatch: "root" },
        },
      } as GraphBackend;
      const executor = vi.fn(() =>
        Promise.resolve(1),
      ) as unknown as AtomicEdgeBatchExecutor;
      markBundledRootAutocommitEligible(backend);
      declareAtomicBatchForTest(backend);
      markBundledRootAtomicEdgeBatch(backend, executor);
      const registeredExecutor = resolveBundledRootAtomicEdgeBatch(backend);
      expect(registeredExecutor).not.toBe(executor);

      expect(
        resolveAtomicEdgeBatchExecutor({
          backend,
          graph: constrainedGraph,
          registry: buildKindRegistry(constrainedGraph),
          inputs: [
            {
              kind: "worksAt",
              fromKind: "Person",
              fromId: "person-1",
              toKind: "Company",
              toId: "company-1",
              props: { role: "Engineer" },
            },
          ],
          schemaVersion: 1,
          historyEnabled: false,
          revisionTrackingEnabled: false,
        }),
      ).toBe(registeredExecutor);
    },
  );

  it("uses one real libSQL exchange for bulkInsert and returns no edge payload", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-batch-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
          { from, to, props: { role: "Architect" } },
        ]),
      ).resolves.toBeUndefined();

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(2);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("assembles bulkCreate rows in input order through one libSQL exchange", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-create-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const batch = vi.spyOn(client, "batch");

      const edges = await store.edges.worksAt.bulkCreate([
        { from: bob, to: acme, props: { role: "Designer" } },
        { from: alice, to: acme, props: { role: "Engineer" } },
      ]);

      expect(batch).toHaveBeenCalledOnce();
      expect(edges.map((edge) => edge.role)).toEqual(["Designer", "Engineer"]);
      expect(edges.map((edge) => edge.fromId)).toEqual([bob.id, alice.id]);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("executes a cardinality-constrained batch in one libSQL exchange", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-edge-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      const batch = vi.spyOn(client, "batch");

      await store.edges.worksAt.bulkInsert([
        { from, to, props: { role: "Engineer" } },
      ]);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("returns rows from a cardinality-constrained bulkCreate program", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-create-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      const batch = vi.spyOn(client, "batch");

      const edges = await store.edges.worksAt.bulkCreate([
        { from: bob, to: beta, props: { role: "Designer" } },
        { from: alice, to: acme, props: { role: "Engineer" } },
      ]);

      expect(batch).toHaveBeenCalledOnce();
      expect(edges.map((edge) => edge.role)).toEqual(["Designer", "Engineer"]);
      expect(edges.map((edge) => edge.fromId)).toEqual([bob.id, alice.id]);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("combines durable match identity and cardinality in one native program", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-identity-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(
        constrainedMatchIdentityGraph,
        backend,
      );
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      const batch = vi.spyOn(client, "batch");

      const edges = await store.edges.worksAt.bulkCreate([
        { from: alice, to: acme, props: { role: "Engineer" } },
        { from: bob, to: beta, props: { role: "Designer" } },
      ]);

      expect(batch).toHaveBeenCalledOnce();
      expect(edges.map((edge) => edge.role)).toEqual(["Engineer", "Designer"]);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back nonconflicting rows when a cardinality claim refuses", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const alice = await store.nodes.Person.create({ name: "Alice" });
      const bob = await store.nodes.Person.create({ name: "Bob" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      await store.edges.worksAt.create(alice, acme, { role: "Incumbent" });
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from: bob, to: beta, props: { role: "Would succeed" } },
          { from: alice, to: beta, props: { role: "Conflicts" } },
        ]),
      ).rejects.toBeInstanceOf(CardinalityError);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("refuses duplicate cardinality axes before native dispatch", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-input-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to: acme, props: { role: "First" } },
          { from, to: beta, props: { role: "Second" } },
        ]),
      ).rejects.toBeInstanceOf(CardinalityError);

      expect(batch).not.toHaveBeenCalled();
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("takes over a stale cardinality claim inside the native program", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-takeover-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      const stale = await store.edges.worksAt.create(from, acme, {
        role: "Former",
      });
      await store.edges.worksAt.delete(stale.id);
      const batch = vi.spyOn(client, "batch");

      await store.edges.worksAt.bulkInsert([
        { from, to: beta, props: { role: "Current" } },
      ]);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("refuses a claimless legacy incumbent and rolls the attempted edge back", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-legacy-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const acme = await store.nodes.Company.create({ name: "Acme" });
      const beta = await store.nodes.Company.create({ name: "Beta" });
      await backend.insertEdge({
        graphId: cardinalityGraph.id,
        id: "legacy-edge",
        kind: "worksAt",
        fromKind: from.kind,
        fromId: from.id,
        toKind: acme.kind,
        toId: acme.id,
        props: { role: "Legacy" },
      });
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to: beta, props: { role: "Conflicts" } },
        ]),
      ).rejects.toBeInstanceOf(CardinalityError);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("preserves the typed precondition when native claim storage is missing", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-storage-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      await client.execute("DROP TABLE typegraph_edge_claims");
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
        ]),
      ).rejects.toMatchObject({
        details: { code: "EDGE_CLAIM_RELATION_MISSING" },
      });

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back a durable batch when one match identity conflicts", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-durable-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(matchIdentityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      await store.edges.worksAt.create(from, to, { role: "Existing" });
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "New" } },
          { from, to, props: { role: "Existing" } },
        ]),
      ).rejects.toBeInstanceOf(EdgeMatchIdentityConflictError);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("fails closed when a native root has lost its durable identity arbiter", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-durable-storage-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(matchIdentityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      await store.edges.worksAt.create(from, to, { role: "Existing" });
      await client.execute(
        `DROP INDEX "${edgeMatchIdentityUniqueIndexName("typegraph_edges")}"`,
      );
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([{ from, to, props: { role: "New" } }]),
      ).rejects.toMatchObject({
        details: { code: "EDGE_MATCH_IDENTITY_STORAGE_UNAVAILABLE" },
      });

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("assembles bulkCreate rows in input order across native chunks", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-create-chunks-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const backend = await createChunkedLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const batch = vi.spyOn(client, "batch");
      const items = Array.from({ length: 20 }, (_, index) => ({
        id: `ordered-edge-${19 - index}`,
        from,
        to,
        props: { role: `Role ${index}` },
      }));

      const edges = await store.edges.worksAt.bulkCreate(items);

      expect(batch).toHaveBeenCalledOnce();
      expect(batch.mock.calls[0]?.[0].length).toBeGreaterThan(1);
      expect(edges.map((edge) => edge.id)).toEqual(
        items.map((item) => item.id),
      );
      expect(edges.map((edge) => edge.role)).toEqual(
        items.map((item) => item.props.role),
      );
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back bulkCreate rows when a later native chunk fails", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-create-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const backend = await createChunkedLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      await client.execute(`
        CREATE TRIGGER fail_create_chunk_2
        BEFORE INSERT ON typegraph_edges
        WHEN NEW.id = 'create-edge-19'
        BEGIN
          SELECT RAISE(ABORT, 'chunk 2 failure');
        END
      `);
      const batch = vi.spyOn(client, "batch");
      const items = Array.from({ length: 20 }, (_, index) => ({
        id: `create-edge-${index}`,
        from,
        to,
        props: { role: `Role ${index}` },
      }));

      await expect(store.edges.worksAt.bulkCreate(items)).rejects.toThrow();

      expect(batch).toHaveBeenCalledOnce();
      expect(batch.mock.calls[0]?.[0].length).toBeGreaterThan(1);
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back an earlier libSQL chunk when a later chunk fails", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const backend = await createChunkedLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      await client.execute(`
        CREATE TRIGGER fail_insert_chunk_2
        BEFORE INSERT ON typegraph_edges
        WHEN NEW.id = 'edge-79'
        BEGIN
          SELECT RAISE(ABORT, 'chunk 2 failure');
        END
      `);
      const batch = vi.spyOn(client, "batch");
      const items = Array.from({ length: 80 }, (_, index) => ({
        id: `edge-${index}`,
        from,
        to,
        props: { role: `Role ${index}` },
      }));

      await expect(store.edges.worksAt.bulkInsert(items)).rejects.toThrow();

      expect(batch).toHaveBeenCalledOnce();
      expect(batch.mock.calls[0]?.[0].length).toBeGreaterThan(1);
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back earlier constrained chunks when a later claim refuses", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-chunk-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const backend = await createChunkedLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const people = await store.nodes.Person.bulkCreate(
        Array.from({ length: 40 }, (_, index) => ({
          props: { name: `Person ${index}` },
        })),
      );
      const companies = await store.nodes.Company.bulkCreate(
        Array.from({ length: 41 }, (_, index) => ({
          props: { name: `Company ${index}` },
        })),
      );
      const conflictingPerson = people[39];
      const incumbentCompany = companies[40];
      if (conflictingPerson === undefined || incumbentCompany === undefined) {
        throw new Error(
          "Expected generated endpoints for chunk rollback test.",
        );
      }
      await store.edges.worksAt.create(conflictingPerson, incumbentCompany, {
        role: "Incumbent",
      });
      const batch = vi.spyOn(client, "batch");
      const items = people.map((from, index) => ({
        id: `constrained-edge-${index}`,
        from,
        to: companies[index] ?? incumbentCompany,
        props: { role: `Role ${index}` },
      }));

      await expect(
        store.edges.worksAt.bulkInsert(items),
      ).rejects.toBeInstanceOf(CardinalityError);

      expect(batch).toHaveBeenCalledOnce();
      expect(batch.mock.calls[0]?.[0].length).toBeGreaterThan(4);
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back an earlier libSQL chunk when a later chunk misses an endpoint", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-endpoint-rollback-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const backend = await createChunkedLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const batch = vi.spyOn(client, "batch");
      const items = Array.from({ length: 80 }, (_, index) => ({
        id: `endpoint-edge-${index}`,
        from,
        to:
          index === 79 ?
            ({ kind: "Company", id: "missing-target" } as const)
          : to,
        props: { role: `Role ${index}` },
      }));

      await expect(store.edges.worksAt.bulkInsert(items)).rejects.toMatchObject(
        {
          details: {
            endpoint: "to",
            nodeId: "missing-target",
          },
        },
      );

      expect(batch).toHaveBeenCalledOnce();
      expect(batch.mock.calls[0]?.[0].length).toBeGreaterThan(1);
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("preserves source-before-target missing-endpoint diagnostics", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      await expect(
        store.edges.worksAt.bulkInsert([
          {
            from: { kind: "Person", id: "missing-source" },
            to: { kind: "Company", id: "missing-target" },
            props: { role: "Unknown" },
          },
        ]),
      ).rejects.toMatchObject({
        details: { endpoint: "from", nodeId: "missing-source" },
      });
    } finally {
      await backend.close();
    }
  });

  it("does not replace an unrelated executor failure with endpoint diagnostics", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-driver-failure-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const driverFailure = new Error("connection closed");
      const executor = vi.fn(() =>
        Promise.reject(driverFailure),
      ) as unknown as AtomicEdgeBatchExecutor;
      markBundledRootAtomicEdgeBatch(backend, executor);

      await expect(
        store.edges.worksAt.bulkInsert([
          {
            from: { kind: "Person", id: "missing-source" },
            to: { kind: "Company", id: "missing-target" },
            props: { role: "Unknown" },
          },
        ]),
      ).rejects.toBe(driverFailure);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("uses set reads and a typed terminal for a stale endpoint refusal", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-stale-refusal-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    const getNodes = vi.spyOn(backend, "getNodes");
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const driverFailure = new Error("stale endpoint refusal");
      const executor = vi.fn(() => {
        getNodes.mockClear();
        return Promise.reject(
          new AtomicEdgeBatchEndpointRefusalError(driverFailure),
        );
      }) as unknown as AtomicEdgeBatchExecutor;
      markBundledRootAtomicEdgeBatch(backend, executor);

      const caught = await store.edges.worksAt
        .bulkInsert(
          Array.from({ length: 80 }, (_, index) => ({
            id: `stale-refusal-${index}`,
            from,
            to,
            props: { role: `Role ${index}` },
          })),
        )
        .catch((error: unknown) => error);

      expect(caught).toBeInstanceOf(DatabaseOperationError);
      expect(caught).not.toBe(driverFailure);
      expect(caught).toMatchObject({ cause: driverFailure });
      expect(getNodes).toHaveBeenCalledTimes(2);
      expect(getNodes.mock.calls).toEqual(
        expect.arrayContaining([
          [graph.id, "Person", [from.id]],
          [graph.id, "Company", [to.id]],
        ]),
      );
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("diagnoses missing endpoints beyond the scalar fallback's first window", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-scalar-window-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [schemaStore] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(schemaStore);
      Object.defineProperty(backend, "getNodes", {
        configurable: true,
        value: undefined,
      });
      const executor = vi.fn(() => Promise.resolve(0));
      markBundledRootAtomicEdgeBatch(
        backend,
        executor as unknown as AtomicEdgeBatchExecutor,
      );
      const getNode = vi.spyOn(backend, "getNode");
      const [store] = await createVerifiedStore(graph, backend);
      const items = Array.from({ length: 40 }, (_, index) => ({
        id: `scalar-window-${index}`,
        from,
        to:
          index === 39 ?
            ({ kind: "Company", id: "missing-target" } as const)
          : to,
        props: { role: `Role ${index}` },
      }));

      await expect(store.edges.worksAt.bulkInsert(items)).rejects.toMatchObject(
        {
          details: { endpoint: "to", nodeId: "missing-target" },
        },
      );

      expect(executor).toHaveBeenCalledOnce();
      expect(getNode).toHaveBeenCalledWith(
        graph.id,
        "Company",
        "missing-target",
      );
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("does not persist a native batch when its schema fence is stale", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      await migrateSchema(backend, evolvedGraph, 1);

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
        ]),
      ).rejects.toThrow(StaleVersionError);
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
    }
  });

  it("does not delete a native batch when its schema fence is stale", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-delete-stale-fence-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const edge = await store.edges.worksAt.create(from, to, {
        role: "Engineer",
      });
      await migrateSchema(backend, evolvedGraph, 1);

      await expect(
        store.edges.worksAt.bulkDelete([edge.id]),
      ).rejects.toBeInstanceOf(StaleVersionError);
      await expect(store.edges.worksAt.getById(edge.id)).resolves.toMatchObject(
        { id: edge.id, meta: { deletedAt: undefined } },
      );
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("keeps missing and already-deleted edge ids as successful no-ops", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-delete-noop-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const edge = await store.edges.worksAt.create(from, to, {
        role: "Engineer",
      });
      await store.edges.worksAt.delete(edge.id);
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkDelete([
          edge.id,
          "missing-edge-id" as typeof edge.id,
        ]),
      ).resolves.toBeUndefined();
      expect(batch).toHaveBeenCalledOnce();
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back earlier edge-delete chunks when a later identity refuses", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-edge-delete-chunks-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const installed = await createLibsqlBackend(client);
    const backend = createSqliteBackend(installed.db, {
      capabilities: { maxBindParameters: 9 },
      executionProfile: {
        isSync: false,
        transactionMode: await detectLibsqlTransactionMode(client),
      },
    });
    try {
      const [store] = await createStoreWithSchema(deleteRollbackGraph, backend);
      const person = await store.nodes.Person.create({ name: "Alice" });
      const company = await store.nodes.Company.create({ name: "Acme" });
      const first = await store.edges.worksAt.create(
        person,
        company,
        { role: "First" },
        { id: "delete-edge-first" },
      );
      const second = await store.edges.worksAt.create(
        person,
        company,
        { role: "Second" },
        { id: "delete-edge-second" },
      );
      const foreign = await store.edges.consultsFor.create(
        person,
        company,
        { role: "Foreign" },
        { id: "delete-edge-foreign" },
      );

      await expect(
        store.edges.worksAt.bulkDelete([
          first.id,
          second.id,
          foreign.id as never,
        ]),
      ).rejects.toBeInstanceOf(ValidationError);

      for (const id of [first.id, second.id]) {
        await expect(store.edges.worksAt.getById(id)).resolves.toMatchObject({
          id,
          meta: { deletedAt: undefined },
        });
      }
    } finally {
      await installed.backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("leaves no cardinality claim when a native schema fence is stale", async () => {
    const temporaryDirectory = mkdtempSync(
      path.join(tmpdir(), "typegraph-atomic-cardinality-stale-fence-"),
    );
    const client = createClient({
      url: `file:${path.join(temporaryDirectory, "graph.db")}`,
    });
    const { backend } = await createLibsqlBackend(client);
    try {
      const [store] = await createStoreWithSchema(cardinalityGraph, backend);
      const from = await store.nodes.Person.create({ name: "Alice" });
      const to = await store.nodes.Company.create({ name: "Acme" });
      await migrateSchema(backend, evolvedCardinalityGraph, 1);
      const batch = vi.spyOn(client, "batch");

      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
        ]),
      ).rejects.toBeInstanceOf(StaleVersionError);

      expect(batch).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
      const claims = await client.execute(
        "SELECT COUNT(*) AS count FROM typegraph_edge_claims",
      );
      expect(claims.rows[0]?.["count"]).toBe(0);
    } finally {
      await backend.close();
      client.close();
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  });

  it("rolls back the whole edge batch when a duplicate id fails", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);

      await expect(
        store.edges.worksAt.bulkInsert([
          { id: "duplicate-edge", from, to, props: { role: "Engineer" } },
          { id: "duplicate-edge", from, to, props: { role: "Manager" } },
        ]),
      ).rejects.toThrow();
      await expect(store.edges.worksAt.count()).resolves.toBe(0);
    } finally {
      await backend.close();
    }
  });

  it("uses the ordinary transaction path inside a transaction-scoped store", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const { from, to } = await createEndpoints(store);
      const transaction = vi.spyOn(backend, "transaction");

      await store.transaction(async (tx) => {
        await tx.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
        ]);
      });

      expect(transaction).toHaveBeenCalledOnce();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
    }
  });

  it("refuses the native edge program on a derived backend", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      const derived = deriveBackend(backend, {});
      const [store] = await createStoreWithSchema(graph, derived);
      const { from, to } = await createEndpoints(store);
      await expect(
        store.edges.worksAt.bulkInsert([
          { from, to, props: { role: "Engineer" } },
        ]),
      ).resolves.toBeUndefined();
      await expect(store.edges.worksAt.count()).resolves.toBe(1);
    } finally {
      await backend.close();
    }
  });
});
