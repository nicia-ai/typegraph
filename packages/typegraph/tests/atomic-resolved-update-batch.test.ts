import { createClient } from "@libsql/client";
import { eq, type SQL, sql as drizzleSql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  markBundledRootAtomicMutationPrograms,
  resolveBundledRootAtomicMutationPrograms,
} from "../src/backend/capabilities/atomic-mutation-program";
import {
  buildAssertAtomicEdgeMutationPostimages,
  buildAtomicEdgeResolvedUpdateBatch,
  buildInsertEdgesBatchReturningWithSchemaFence,
  buildReadAtomicEdgeMutationPostimages,
} from "../src/backend/drizzle/operations/edges";
import {
  buildAssertAtomicNodeMutationPostimages,
  buildAtomicNodeBatchWithSchemaFence,
  buildAtomicNodeResolvedUpdateBatch,
  buildReadAtomicNodeMutationPostimages,
} from "../src/backend/drizzle/operations/nodes";
import { NODE_ROW_LOCK_CLAUSES } from "../src/backend/drizzle/operations/strategy";
import { tables as sqliteTables } from "../src/backend/drizzle/schema/sqlite";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import type { GraphBackend } from "../src/backend/types";
import { rowPropsToJsonText, rowPropsToObject } from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import { CompilerInvariantError, DatabaseOperationError } from "../src/errors";
import { disjointWith, partOf } from "../src/ontology";
import { buildKindRegistry } from "../src/registry";
import { createStoreWithSchema, createVerifiedStore } from "../src/store";
import {
  resolveAtomicEdgeResolvedMutationSetExecutor,
  resolveAtomicEdgeResolvedUpdateBatchExecutor,
  resolveAtomicNodeResolvedMutationSetExecutor,
  resolveAtomicNodeResolvedUpdateBatchExecutor,
} from "../src/store/operations/atomic-mutation-program";
import { atomicResolvedUpdateAttemptBudget } from "../src/store/operations/write-executor";
import {
  ResolvedMutationSetMoved,
  runResolvedMutationSetConverging,
} from "../src/store/resolved-mutation-set";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const relates = defineEdge("relates", {
  schema: z.object({ label: z.string() }),
});
const durableRelates = defineEdge("durableRelates", {
  schema: z.object({ label: z.string() }),
});
const graph = defineGraph({
  id: "atomic-resolved-update-batch",
  nodes: { Person: { type: Person } },
  edges: {
    relates: { type: relates, from: [Person], to: [Person] },
  },
});
const durableGraph = defineGraph({
  id: "atomic-resolved-update-batch-durable",
  nodes: { Person: { type: Person } },
  edges: {
    durableRelates: {
      type: durableRelates,
      from: [Person],
      to: [Person],
      matchIdentity: { name: "label", fields: ["label"] },
    },
  },
});
const Rival = defineNode("Rival", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const disjointGraph = defineGraph({
  id: "atomic-resolved-update-batch-disjoint",
  nodes: { Person: { type: Person }, Rival: { type: Rival } },
  edges: {},
  ontology: [disjointWith(Person, Rival)],
});

describe("atomic resolved update batches", () => {
  const clients: ReturnType<typeof createClient>[] = [];

  afterEach(() => {
    for (const client of clients) client.close();
    clients.length = 0;
  });

  async function fixture() {
    const client = createClient({ url: "file::memory:" });
    clients.push(client);
    const { backend, db } = await createLibsqlBackend(client);
    const [store] = await createStoreWithSchema(graph, backend);
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(backend),
    );
    return { backend, client, db, profile, store };
  }

  it("gives a transactionless singleton two additional attempts", async () => {
    const { db } = await fixture();
    const transactionless = createSqliteBackend(db, {
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    expect(atomicResolvedUpdateAttemptBudget(transactionless, 1, 2)).toBe(4);
    expect(atomicResolvedUpdateAttemptBudget(transactionless, 2, 2)).toBe(2);
  });

  it("tries the program once where a transaction can lock the rows", async () => {
    const { backend } = await fixture();
    expect(atomicResolvedUpdateAttemptBudget(backend, 1, 2)).toBe(1);
    expect(atomicResolvedUpdateAttemptBudget(backend, 2, 2)).toBe(1);
  });

  it("updates distinct nodes as one guarded set", async () => {
    const { backend, profile, store } = await fixture();
    const nodes = await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
      { id: "b", props: { name: "B", score: 2 } },
    ]);
    const before = await requireDefined(backend.getNodes)(
      graph.id,
      Person.kind,
      nodes.map((node) => node.id),
    );
    const executor = requireDefined(profile.updateNodes);
    const rows = await executor({
      entries: before.map((row) => ({
        graphId: graph.id,
        kind: row.kind,
        id: row.id,
        props: { ...rowPropsToObject(row.props), score: 10 },
        expectedVersion: row.version,
        expectedProps: rowPropsToJsonText(row.props),
      })),
      schemaFence: { graphId: graph.id, expectedVersion: 1 },
    });

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.version)).toEqual([2, 2]);
    expect(rows.map((row) => rowPropsToObject(row.props)["score"])).toEqual([
      10, 10,
    ]);
  });

  it("updates node and edge sets beyond D1 statement ceilings", async () => {
    const { client, db, store } = await fixture();
    const nodes = await store.nodes.Person.bulkCreate(
      Array.from({ length: 18 }, (_value, index) => ({
        id: `node-${index}`,
        props: { name: `Node ${index}`, score: index },
      })),
    );
    const [from, to] = nodes;
    const edges = await store.edges.relates.bulkCreate(
      Array.from({ length: 7 }, (_value, index) => ({
        id: `edge-${index}`,
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: `Edge ${index}` },
      })),
    );
    const budgetedBackend = createSqliteBackend(db, {
      capabilities: { maxBindParameters: 100 },
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const [root] = await createVerifiedStore(graph, budgetedBackend);
    const batch = vi.spyOn(client, "batch");

    const updatedNodes = await root.nodes.Person.bulkUpsertById(
      nodes.map((node) => ({
        id: node.id,
        props: { name: node.name, score: node.score + 100 },
      })),
    );
    const updatedEdges = await root.edges.relates.bulkUpsertById(
      edges.map((edge) => ({
        id: edge.id,
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: `${edge.label} updated` },
      })),
    );

    expect(updatedNodes.map((node) => node.score)).toEqual(
      Array.from({ length: 18 }, (_value, index) => index + 100),
    );
    expect(updatedEdges.map((edge) => edge.label)).toEqual(
      Array.from({ length: 7 }, (_value, index) => `Edge ${index} updated`),
    );
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("rolls every node update chunk back when a later preimage moved", async () => {
    const { backend, db, store } = await fixture();
    await store.nodes.Person.bulkCreate(
      Array.from({ length: 18 }, (_value, index) => ({
        id: `node-${index}`,
        props: { name: `Node ${index}`, score: index },
      })),
    );
    const before = await requireDefined(backend.getNodes)(
      graph.id,
      Person.kind,
      Array.from({ length: 18 }, (_value, index) => `node-${index}`),
    );
    await store.nodes.Person.update("node-17" as never, { score: 999 });
    const budgetedBackend = createSqliteBackend(db, {
      capabilities: { maxBindParameters: 100 },
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const executor = requireDefined(
      resolveBundledRootAtomicMutationPrograms(budgetedBackend)?.updateNodes,
    );

    await expect(
      executor({
        entries: before.map((row) => ({
          graphId: graph.id,
          kind: row.kind,
          id: row.id,
          props: { ...rowPropsToObject(row.props), score: 100 },
          expectedVersion: row.version,
          expectedProps: rowPropsToJsonText(row.props),
        })),
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).resolves.toEqual([]);
    await expect(
      store.nodes.Person.getById("node-0" as never),
    ).resolves.toMatchObject({ score: 0 });
    await expect(
      store.nodes.Person.getById("node-17" as never),
    ).resolves.toMatchObject({ score: 999 });
  });

  it("rolls every edge update chunk back when a later preimage moved", async () => {
    const { backend, db, store } = await fixture();
    const [from, to] = await store.nodes.Person.bulkCreate([
      { id: "from", props: { name: "From", score: 1 } },
      { id: "to", props: { name: "To", score: 2 } },
    ]);
    await store.edges.relates.bulkCreate(
      Array.from({ length: 7 }, (_value, index) => ({
        id: `edge-${index}`,
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: `Edge ${index}` },
      })),
    );
    const before = await Promise.all(
      Array.from({ length: 7 }, (_value, index) =>
        backend.getEdge(graph.id, `edge-${index}`),
      ),
    );
    await store.edges.relates.update("edge-6" as never, {
      label: "Concurrent",
    });
    const budgetedBackend = createSqliteBackend(db, {
      capabilities: { maxBindParameters: 100 },
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const executor = requireDefined(
      resolveBundledRootAtomicMutationPrograms(budgetedBackend)?.updateEdges,
    );

    await expect(
      executor({
        entries: before.map((row) => ({
          existing: requireDefined(row),
          props: { label: "Resolved" },
        })),
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).resolves.toEqual([]);
    await expect(
      store.edges.relates.getById("edge-0" as never),
    ).resolves.toMatchObject({ label: "Edge 0" });
    await expect(
      store.edges.relates.getById("edge-6" as never),
    ).resolves.toMatchObject({ label: "Concurrent" });
  });

  it("routes update-only disjoint kinds through the atomic family", async () => {
    const client = createClient({ url: "file::memory:" });
    clients.push(client);
    const installed = await createLibsqlBackend(client);
    const [store] = await createStoreWithSchema(
      disjointGraph,
      installed.backend,
    );
    const person = await store.nodes.Person.create(
      { name: "Before", score: 1 },
      { id: "person" },
    );
    const transactionlessBackend = createSqliteBackend(installed.db, {
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const [transactionlessStore] = await createVerifiedStore(
      disjointGraph,
      transactionlessBackend,
    );
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(transactionlessBackend),
    );
    const updateNodes = vi.fn(requireDefined(profile.updateNodes));
    const observedUpdateNodes = Object.assign(updateNodes, {
      maxEntries: requireDefined(profile.updateNodes).maxEntries,
    });
    markBundledRootAtomicMutationPrograms(transactionlessBackend, {
      ...profile,
      updateNodes: observedUpdateNodes,
    });

    const [updated] = await transactionlessStore.nodes.Person.bulkUpsertById([
      { id: person.id, props: { name: "After", score: 2 } },
    ]);

    expect(updateNodes).toHaveBeenCalledOnce();
    expect(updated).toMatchObject({ name: "After", score: 2 });
  });

  it("updates no node when one preimage moved", async () => {
    const { backend, profile, store } = await fixture();
    await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
      { id: "b", props: { name: "B", score: 2 } },
    ]);
    const before = await requireDefined(backend.getNodes)(
      graph.id,
      Person.kind,
      ["a", "b"],
    );
    await store.nodes.Person.update("a" as never, { score: 3 });

    const rows = await requireDefined(profile.updateNodes)({
      entries: before.map((row) => ({
        graphId: graph.id,
        kind: row.kind,
        id: row.id,
        props: { ...rowPropsToObject(row.props), score: 10 },
        expectedVersion: row.version,
        expectedProps: rowPropsToJsonText(row.props),
      })),
      schemaFence: { graphId: graph.id, expectedVersion: 1 },
    });

    expect(rows).toEqual([]);
    expect(await store.nodes.Person.getById("a" as never)).toMatchObject({
      score: 3,
    });
    expect(await store.nodes.Person.getById("b" as never)).toMatchObject({
      score: 2,
    });
  });

  // What a hard delete and same-millisecond recreate leaves: the version the
  // set read, every timestamp, and other props. The guard compares both.
  it("updates no node when one preimage holds other props at the same version", async () => {
    const { backend, db, profile, store } = await fixture();
    await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
      { id: "b", props: { name: "B", score: 2 } },
    ]);
    const before = await requireDefined(backend.getNodes)(
      graph.id,
      Person.kind,
      ["a", "b"],
    );
    await db
      .update(sqliteTables.nodes)
      .set({ props: JSON.stringify({ name: "A", score: 3 }) })
      .where(eq(sqliteTables.nodes.id, "a"));

    const rows = await requireDefined(profile.updateNodes)({
      entries: before.map((row) => ({
        graphId: graph.id,
        kind: row.kind,
        id: row.id,
        props: { ...rowPropsToObject(row.props), score: 10 },
        expectedVersion: row.version,
        expectedProps: rowPropsToJsonText(row.props),
      })),
      schemaFence: { graphId: graph.id, expectedVersion: 1 },
    });

    expect(rows).toEqual([]);
    expect(await backend.getNode(graph.id, Person.kind, "a")).toMatchObject({
      version: 1,
    });
    expect(await store.nodes.Person.getById("a" as never)).toMatchObject({
      score: 3,
    });
    expect(await store.nodes.Person.getById("b" as never)).toMatchObject({
      score: 2,
    });
  });

  it("refuses a resolved node set that is not bound to its fence", async () => {
    const { backend, profile, store } = await fixture();
    await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
    ]);
    const row = requireDefined(
      await backend.getNode(graph.id, Person.kind, "a"),
    );

    await expect(
      requireDefined(profile.updateNodes)({
        entries: [
          {
            graphId: "another-graph",
            kind: row.kind,
            id: row.id,
            props: rowPropsToObject(row.props),
            expectedVersion: row.version,
            expectedProps: rowPropsToJsonText(row.props),
          },
        ],
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(CompilerInvariantError);
  });

  it("refuses a resolved edge set with mixed kinds at the executor seam", async () => {
    const { backend, profile, store } = await fixture();
    const [from, to] = await store.nodes.Person.bulkCreate([
      { id: "from", props: { name: "From", score: 1 } },
      { id: "to", props: { name: "To", score: 2 } },
    ]);
    const edges = await store.edges.relates.bulkCreate([
      {
        id: "a",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "A" },
      },
      {
        id: "b",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "B" },
      },
    ]);
    const rows = await requireDefined(backend.getEdges)(
      graph.id,
      edges.map((edge) => edge.id),
    );
    const first = requireDefined(rows[0]);
    const second = requireDefined(rows[1]);

    await expect(
      requireDefined(profile.updateEdges)({
        entries: [
          { existing: first, props: { label: "resolved" } },
          {
            existing: { ...second, kind: "another-kind" },
            props: { label: "resolved" },
          },
        ],
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(CompilerInvariantError);
  });

  it("updates no edge when one preimage moved", async () => {
    const { backend, profile, store } = await fixture();
    const [from, to] = await store.nodes.Person.bulkCreate([
      { id: "from", props: { name: "From", score: 1 } },
      { id: "to", props: { name: "To", score: 2 } },
    ]);
    const edges = await store.edges.relates.bulkCreate([
      {
        id: "a",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "A" },
      },
      {
        id: "b",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "B" },
      },
    ]);
    const before = await requireDefined(backend.getEdges)(
      graph.id,
      edges.map((edge) => edge.id),
    );
    await store.edges.relates.update("a" as never, { label: "moved" });

    const rows = await requireDefined(profile.updateEdges)({
      entries: before.map((existing) => ({
        existing,
        props: { label: "resolved" },
      })),
      schemaFence: { graphId: graph.id, expectedVersion: 1 },
    });

    expect(rows).toEqual([]);
    expect(await store.edges.relates.getById("a" as never)).toMatchObject({
      label: "moved",
    });
    expect(await store.edges.relates.getById("b" as never)).toMatchObject({
      label: "B",
    });
  });

  it("asserts stored NULL edge validity bounds in the preimage guard", async () => {
    const { backend, db, profile, store } = await fixture();
    const [from, to] = await store.nodes.Person.bulkCreate([
      { id: "from", props: { name: "From", score: 1 } },
      { id: "to", props: { name: "To", score: 2 } },
    ]);
    const edges = await store.edges.relates.bulkCreate([
      {
        id: "a",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "A" },
      },
      {
        id: "b",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "B" },
      },
    ]);
    await db
      .update(sqliteTables.edges)
      .set({ validFrom: drizzleSql`NULL` })
      .where(eq(sqliteTables.edges.id, "a"));
    const beforeFrom = requireDefined(
      await backend.getEdge(graph.id, requireDefined(edges[0]).id),
    );
    const beforeTo = requireDefined(
      await backend.getEdge(graph.id, requireDefined(edges[1]).id),
    );
    await db
      .update(sqliteTables.edges)
      .set({ validFrom: "2026-08-27T00:00:00.000Z" })
      .where(eq(sqliteTables.edges.id, "a"));

    await expect(
      requireDefined(profile.updateEdges)({
        entries: [{ existing: beforeFrom, props: { label: "resolved" } }],
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).resolves.toEqual([]);

    await db
      .update(sqliteTables.edges)
      .set({ validTo: "2026-08-28T00:00:00.000Z" })
      .where(eq(sqliteTables.edges.id, "b"));
    await expect(
      requireDefined(profile.updateEdges)({
        entries: [{ existing: beforeTo, props: { label: "resolved" } }],
        schemaFence: { graphId: graph.id, expectedVersion: 1 },
      }),
    ).resolves.toEqual([]);
  });

  it("chunks beyond D1 statement ceilings and refuses durable match identity", async () => {
    const { db } = await fixture();
    const budgetedBackend = createSqliteBackend(db, {
      capabilities: { maxBindParameters: 100 },
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(budgetedBackend),
    );
    // A member binds its id three times, its new props and its preimage's
    // version and stored props: 14 per statement under 100 binds, 31 × 14 + 1.
    expect(requireDefined(profile.updateNodes).maxEntries).toBe(435);
    expect(requireDefined(profile.updateEdges).maxEntries).toBe(187);
    expect(requireDefined(profile.mutateNodes).maxEntries).toBe(435);
    expect(requireDefined(profile.mutateEdges).maxEntries).toEqual({
      durableConvergence: 7,
      resolvedSet: 187,
    });

    const common = {
      backend: budgetedBackend,
      graph,
      registry: buildKindRegistry(graph),
      schemaVersion: 1,
      historyEnabled: false,
      revisionTrackingEnabled: false,
    } as const;
    const nodeInput = {
      ...common,
      kind: Person.kind,
      identityEnabled: false,
      registry: buildKindRegistry(graph),
    } as const;
    expect(
      resolveAtomicNodeResolvedUpdateBatchExecutor({
        ...nodeInput,
        entryCount: 17,
      }),
    ).toBe(profile.updateNodes);
    expect(
      resolveAtomicNodeResolvedUpdateBatchExecutor({
        ...nodeInput,
        entryCount: 513,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeResolvedUpdateBatchExecutor({
        ...common,
        kind: relates.kind,
        entryCount: 6,
      }),
    ).toBe(profile.updateEdges);
    expect(
      resolveAtomicEdgeResolvedUpdateBatchExecutor({
        ...common,
        kind: relates.kind,
        entryCount: 188,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeResolvedUpdateBatchExecutor({
        ...common,
        graph: durableGraph,
        kind: durableRelates.kind,
        entryCount: 1,
      }),
    ).toBeUndefined();
    const nodeCreate = {
      kind: Person.kind,
      id: "new",
      props: { name: "New", score: 1 },
    } as const;
    const nodeCreateWithoutId = {
      kind: nodeCreate.kind,
      props: nodeCreate.props,
    };
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        ...nodeInput,
        creates: [nodeCreate],
        updateCount: 16,
      }),
    ).toBe(profile.mutateNodes);
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        ...nodeInput,
        creates: [nodeCreate],
        updateCount: 512,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        ...nodeInput,
        creates: [nodeCreateWithoutId],
        updateCount: 1,
      }),
    ).toBeUndefined();
    const edgeCreate = {
      kind: relates.kind,
      id: "new",
      fromKind: Person.kind,
      fromId: "from",
      toKind: Person.kind,
      toId: "to",
      props: { label: "New" },
    } as const;
    const edgeCreateWithoutId = {
      kind: edgeCreate.kind,
      fromKind: edgeCreate.fromKind,
      fromId: edgeCreate.fromId,
      toKind: edgeCreate.toKind,
      toId: edgeCreate.toId,
      props: edgeCreate.props,
    };
    expect(
      resolveAtomicEdgeResolvedMutationSetExecutor({
        ...common,
        kind: relates.kind,
        creates: [edgeCreate],
        updateCount: 5,
      }),
    ).toBe(profile.mutateEdges);
    expect(
      resolveAtomicEdgeResolvedMutationSetExecutor({
        ...common,
        kind: relates.kind,
        creates: [edgeCreate],
        updateCount: 187,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeResolvedMutationSetExecutor({
        ...common,
        kind: relates.kind,
        creates: [edgeCreateWithoutId],
        updateCount: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveAtomicEdgeResolvedMutationSetExecutor({
        ...common,
        graph: durableGraph,
        kind: durableRelates.kind,
        creates: [{ ...edgeCreate, kind: durableRelates.kind }],
        updateCount: 1,
      }),
    ).toBeUndefined();
  });

  it("retries only movement raised by the exact bundled executor", async () => {
    const { backend } = await fixture();
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(backend),
    );
    const owner = requireDefined(profile.mutateNodes);
    const foreignExecutor = Object.assign(vi.fn(), {
      maxEntries: owner.maxEntries,
    }) satisfies typeof owner;
    const run = vi.fn(() =>
      Promise.reject(new ResolvedMutationSetMoved("node", foreignExecutor)),
    );

    await expect(
      runResolvedMutationSetConverging("node", backend, run),
    ).rejects.toBeInstanceOf(ResolvedMutationSetMoved);
    expect(run).toHaveBeenCalledOnce();
  });

  it("keeps every mixed-set statement within the pinned D1 ceilings", () => {
    const timestamp = "2026-08-27T00:00:00.000Z";
    const schemaFence = { graphId: graph.id, expectedVersion: 1 } as const;
    const nodeCreates = [
      {
        idSource: "caller" as const,
        params: {
          graphId: graph.id,
          kind: Person.kind,
          id: "new-node",
          props: { name: "New", score: 1 },
        },
      },
    ];
    const nodeUpdates = Array.from({ length: 13 }, (_, index) => ({
      graphId: graph.id,
      kind: Person.kind,
      id: `node-${index}`,
      props: { name: `Node ${index}`, score: index },
      expectedVersion: 1,
      expectedProps: JSON.stringify({ name: `Node ${index}`, score: 0 }),
    }));
    const edgeCreates = [
      {
        graphId: graph.id,
        kind: relates.kind,
        id: "new-edge",
        fromKind: Person.kind,
        fromId: "from",
        toKind: Person.kind,
        toId: "to",
        props: { label: "New" },
      },
    ];
    const edgeUpdates = Array.from({ length: 5 }, (_, index) => ({
      existing: {
        graph_id: graph.id,
        kind: relates.kind,
        id: `edge-${index}`,
        from_kind: Person.kind,
        from_id: "from",
        to_kind: Person.kind,
        to_id: "to",
        props: { label: `Before ${index}` },
        valid_from: undefined,
        valid_to: undefined,
        created_at: timestamp,
        updated_at: timestamp,
        deleted_at: undefined,
      },
      props: { label: `After ${index}` },
    }));
    const nodeUpdateOnlyChunk = [
      ...nodeUpdates,
      {
        graphId: graph.id,
        kind: Person.kind,
        id: "node-13",
        props: { name: "Node 13", score: 13 },
        expectedVersion: 1,
        expectedProps: JSON.stringify({ name: "Node 13", score: 0 }),
      },
    ];
    const edgeUpdateOnlyChunk = Array.from({ length: 6 }, (_, index) => ({
      existing: {
        graph_id: graph.id,
        kind: relates.kind,
        id: `edge-full-${index}`,
        from_kind: Person.kind,
        from_id: "from",
        to_kind: Person.kind,
        to_id: "to",
        props: { label: `Before ${index}` },
        match_identity_name: "external",
        match_identity_key: `key-${index}`,
        valid_from: timestamp,
        valid_to: "2026-08-28T00:00:00.000Z",
        created_at: timestamp,
        updated_at: timestamp,
        deleted_at: undefined,
      },
      props: { label: `After ${index}` },
    }));
    const statements: readonly SQL[] = [
      buildAtomicNodeBatchWithSchemaFence(
        sqliteTables,
        "sqlite",
        nodeCreates,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
        "rows",
      ),
      buildAtomicNodeResolvedUpdateBatch(
        sqliteTables,
        nodeUpdates,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
      ),
      buildAssertAtomicNodeMutationPostimages(
        sqliteTables,
        "sqlite",
        nodeCreates,
        nodeUpdates,
        timestamp,
        schemaFence,
      ),
      buildReadAtomicNodeMutationPostimages(
        sqliteTables,
        "sqlite",
        graph.id,
        Person.kind,
        [
          ...nodeCreates.map((entry) => entry.params.id),
          ...nodeUpdates.map((entry) => entry.id),
        ],
        schemaFence,
      ),
      buildInsertEdgesBatchReturningWithSchemaFence(
        sqliteTables,
        "sqlite",
        edgeCreates,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
        NODE_ROW_LOCK_CLAUSES.sqlite.edgeEndpoint,
      ),
      buildAtomicEdgeResolvedUpdateBatch(
        sqliteTables,
        "sqlite",
        edgeUpdates,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
      ),
      buildAssertAtomicEdgeMutationPostimages(
        sqliteTables,
        edgeCreates,
        edgeUpdates,
        timestamp,
        schemaFence,
      ),
      buildReadAtomicEdgeMutationPostimages(
        sqliteTables,
        graph.id,
        [
          ...edgeCreates.map((entry) => entry.id),
          ...edgeUpdates.map((entry) => entry.existing.id),
        ],
        schemaFence,
      ),
      buildAtomicNodeResolvedUpdateBatch(
        sqliteTables,
        nodeUpdateOnlyChunk,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
      ),
      buildAssertAtomicNodeMutationPostimages(
        sqliteTables,
        "sqlite",
        [],
        nodeUpdateOnlyChunk,
        timestamp,
        schemaFence,
      ),
      buildAtomicEdgeResolvedUpdateBatch(
        sqliteTables,
        "sqlite",
        edgeUpdateOnlyChunk,
        timestamp,
        schemaFence,
        drizzleSql.empty(),
      ),
      buildAssertAtomicEdgeMutationPostimages(
        sqliteTables,
        [],
        edgeUpdateOnlyChunk,
        timestamp,
        schemaFence,
      ),
    ];
    const dialect = new SQLiteSyncDialect();
    const parameterCounts = statements.map(
      (statement) => dialect.sqlToQuery(statement).params.length,
    );

    // Every statement is independently chunked. These exact counts pin each
    // widest D1-sized slot (14 nodes or 6 edges), so the shared chunk formula
    // cannot silently become too wide.
    expect(parameterCounts.slice(1, 4)).toEqual([60, 91, 18]);
    expect(parameterCounts.slice(5, 8)).toEqual([60, 62, 9]);
    expect(parameterCounts.slice(8)).toEqual([64, 92, 83, 65]);
    for (const parameterCount of parameterCounts) {
      expect(parameterCount).toBeLessThanOrEqual(100);
    }
  });

  it("re-resolves the complete node set after a moved preimage", async () => {
    const { db, store } = await fixture();
    const nodes = await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
      { id: "b", props: { name: "B", score: 2 } },
    ]);
    const transactionlessBackend = createSqliteBackend(db, {
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const [transactionlessStore] = await createVerifiedStore(
      graph,
      transactionlessBackend,
    );
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(transactionlessBackend),
    );
    const original = requireDefined(profile.updateNodes);
    let attempts = 0;
    const run = vi.fn(async (input: Parameters<typeof original>[0]) => {
      attempts += 1;
      if (attempts === 1) return [];
      return original(input);
    });
    const retrying = Object.assign(run, {
      maxEntries: original.maxEntries,
    }) satisfies typeof original;
    markBundledRootAtomicMutationPrograms(transactionlessBackend, {
      ...profile,
      updateNodes: retrying,
    });

    const updated = await transactionlessStore.nodes.Person.bulkUpsertById(
      nodes.map((node) => ({
        id: node.id,
        props: { name: node.name, score: 10 },
      })),
    );

    expect(retrying).toHaveBeenCalledTimes(2);
    expect(updated.map((node) => node.score)).toEqual([10, 10]);
  });

  it("re-resolves the complete edge set after a moved preimage", async () => {
    const { db, store } = await fixture();
    const [from, to] = await store.nodes.Person.bulkCreate([
      { id: "from", props: { name: "From", score: 1 } },
      { id: "to", props: { name: "To", score: 2 } },
    ]);
    const edges = await store.edges.relates.bulkCreate([
      {
        id: "a",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "A" },
      },
      {
        id: "b",
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: "B" },
      },
    ]);
    const transactionlessBackend = createSqliteBackend(db, {
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const [transactionlessStore] = await createVerifiedStore(
      graph,
      transactionlessBackend,
    );
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(transactionlessBackend),
    );
    const original = requireDefined(profile.updateEdges);
    let attempts = 0;
    const run = vi.fn(async (input: Parameters<typeof original>[0]) => {
      attempts += 1;
      if (attempts === 1) return [];
      return original(input);
    });
    const retrying = Object.assign(run, {
      maxEntries: original.maxEntries,
    }) satisfies typeof original;
    markBundledRootAtomicMutationPrograms(transactionlessBackend, {
      ...profile,
      updateEdges: retrying,
    });

    const updated = await transactionlessStore.edges.relates.bulkUpsertById(
      edges.map((edge) => ({
        id: edge.id,
        from: requireDefined(from),
        to: requireDefined(to),
        props: { label: `${edge.label} updated` },
      })),
    );

    expect(retrying).toHaveBeenCalledTimes(2);
    expect(updated.map((edge) => edge.label)).toEqual([
      "A updated",
      "B updated",
    ]);
  });

  it("fails closed when the resolved node set never stabilizes", async () => {
    const { db, store } = await fixture();
    const nodes = await store.nodes.Person.bulkCreate([
      { id: "a", props: { name: "A", score: 1 } },
      { id: "b", props: { name: "B", score: 2 } },
    ]);
    const transactionlessBackend = createSqliteBackend(db, {
      executionProfile: { isSync: false, transactionMode: "none" },
    });
    const [transactionlessStore] = await createVerifiedStore(
      graph,
      transactionlessBackend,
    );
    const profile = requireDefined(
      resolveBundledRootAtomicMutationPrograms(transactionlessBackend),
    );
    const original = requireDefined(profile.updateNodes);
    const refusing = Object.assign(
      vi.fn(() => Promise.resolve([])),
      {
        maxEntries: original.maxEntries,
      },
    ) satisfies typeof original;
    markBundledRootAtomicMutationPrograms(transactionlessBackend, {
      ...profile,
      updateNodes: refusing,
    });

    await expect(
      transactionlessStore.nodes.Person.bulkUpsertById(
        nodes.map((node) => ({
          id: node.id,
          props: { name: node.name, score: 10 },
        })),
      ),
    ).rejects.toBeInstanceOf(DatabaseOperationError);
    expect(refusing).toHaveBeenCalledTimes(2);
    await expect(
      transactionlessStore.nodes.Person.getByIds(nodes.map((node) => node.id)),
    ).resolves.toEqual(nodes);
  });
});

function markedAtomicMutationSetBackend(): GraphBackend {
  const backend = {
    capabilities: { execution: { atomicBatch: "root" } },
  } as GraphBackend;
  markBundledRootAtomicMutationPrograms(backend, {
    mutateNodes: Object.assign(
      () => Promise.resolve({ created: [], updated: [] }),
      { maxEntries: 512 },
    ),
  });
  return backend;
}

describe("resolveAtomicNodeResolvedMutationSetExecutor: composition gate", () => {
  const ArmPart = defineNode("ArmPart", { schema: z.object({}) });
  const ArmWhole = defineNode("ArmWhole", { schema: z.object({}) });
  const armPartOf = defineEdge("armPartOf", { schema: z.object({}) });

  const requiredGraph = defineGraph({
    id: "atomic-resolved-mutation-set-composition-required",
    nodes: { ArmPart: { type: ArmPart }, ArmWhole: { type: ArmWhole } },
    edges: {
      armPartOf: {
        type: armPartOf,
        from: [ArmPart],
        to: [ArmWhole],
        cardinality: "one",
      },
    },
    ontology: [
      partOf(ArmPart, ArmWhole, { via: armPartOf, existence: "required" }),
    ],
  });
  const optionalGraph = defineGraph({
    id: "atomic-resolved-mutation-set-composition-optional",
    nodes: requiredGraph.nodes,
    edges: requiredGraph.edges,
    ontology: [partOf(ArmPart, ArmWhole, { via: armPartOf })],
  });

  it("declines a required-existence create even with no `partOf`", () => {
    const backend = markedAtomicMutationSetBackend();
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        backend,
        graph: requiredGraph,
        registry: buildKindRegistry(requiredGraph),
        kind: "ArmPart",
        creates: [{ kind: "ArmPart", id: "part-1", props: {} }],
        updateCount: 0,
        identityEnabled: false,
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeUndefined();
  });

  it("declines an optional-existence create that states `partOf`", () => {
    const backend = markedAtomicMutationSetBackend();
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        backend,
        graph: optionalGraph,
        registry: buildKindRegistry(optionalGraph),
        kind: "ArmPart",
        creates: [
          {
            kind: "ArmPart",
            id: "part-1",
            props: {},
            partOf: { whole: { kind: "ArmWhole", id: "whole-1" } },
          },
        ],
        updateCount: 0,
        identityEnabled: false,
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeUndefined();
  });
  // MUTATION CHECK (both cases above): delete the
  // `item.partOf !== undefined || ... === "required"` guard in
  // `resolveAtomicNodeResolvedMutationSetExecutor`
  // (src/store/operations/atomic-mutation-program.ts). Both assertions then
  // fail (`toBeDefined()` instead).

  it("accepts an optional-existence create with no `partOf`", () => {
    const backend = markedAtomicMutationSetBackend();
    expect(
      resolveAtomicNodeResolvedMutationSetExecutor({
        backend,
        graph: optionalGraph,
        registry: buildKindRegistry(optionalGraph),
        kind: "ArmPart",
        creates: [{ kind: "ArmPart", id: "part-1", props: {} }],
        updateCount: 0,
        identityEnabled: false,
        schemaVersion: 1,
        historyEnabled: false,
        revisionTrackingEnabled: false,
      }),
    ).toBeDefined();
  });
});
