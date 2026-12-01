/**
 * Legacy empty-ID edges in graph-merge:
 *
 * - A branch-only legacy edge with `id: ""` cannot be created on the target
 *   (the target's create guard refuses `id: ""`), and wire merge plans cannot
 *   serialize empty IDs. Planning surfaces this immediately as a typed
 *   `InvalidMergePlanError` with concrete recovery instructions rather than
 *   aborting mid-commit.
 * - Following the documented recovery path on the branch (recreate with a
 *   non-empty ID, delete/hardDelete the empty-ID edge) lets `planMerge()` +
 *   `applyMergePlan()` and `merge()` succeed.
 * - An inherited legacy `id: ""` edge already present on the target remains
 *   updatable in place via direct `merge()`, while `planMerge()` surfaces a
 *   typed `InvalidMergePlanError` rather than a raw schema-validation error.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CardinalityError,
  CompositionExistenceError,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
  ValidationError,
} from "../../src";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import { rowPropsToObject } from "../../src/backend/types";
import { branch } from "../../src/graph-merge/branch";
import {
  InvalidMergePlanError,
  MERGE_ERROR_CODES,
} from "../../src/graph-merge/errors";
import {
  applyMergePlan,
  merge,
  mergeIncremental,
  planMerge,
  planMergeIncremental,
} from "../../src/graph-merge/merge";
import { emptyEdgeIdArtifactConflict } from "../../src/graph-merge/plan-structure";
import { isErr, unwrap } from "../../src/graph-merge/result";
import { asBranchId, type GraphBranch } from "../../src/graph-merge/types";
import { exportGraph, importGraph } from "../../src/interchange";
import { storeBackend } from "../../src/store/runtime-port";
import { requireDefined } from "../../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const knows = defineEdge("knows", {
  schema: z.object({ since: z.string() }),
});

const graph = defineGraph({
  id: "empty_edge_id_merge",
  nodes: { Person: { type: Person } },
  edges: {
    knows: { type: knows, from: [Person], to: [Person] },
  },
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

function openBackend() {
  const { backend } = createLocalSqliteBackend();
  cleanups.push(() => backend.close());
  return backend;
}

async function seedTargetAndBranchWithEmptyIdEdge(options?: {
  alsoOnTarget?: boolean;
}) {
  const targetBackend = openBackend();
  const [target] = await createStoreWithSchema(graph, targetBackend, {
    history: true,
  });
  const alice = await target.nodes.Person.create(
    { name: "Alice" },
    { id: "alice" },
  );
  const bob = await target.nodes.Person.create({ name: "Bob" }, { id: "bob" });

  if (options?.alsoOnTarget === true) {
    await targetBackend.insertEdge({
      graphId: target.graphId,
      id: "",
      kind: "knows",
      fromKind: "Person",
      fromId: alice.id,
      toKind: "Person",
      toId: bob.id,
      props: { since: "2020" },
    });
  }

  const forked = unwrap(
    await branch(target, () => Promise.resolve(openBackend()), {
      id: asBranchId("branch-legacy"),
    }),
  );
  // Strip `forkRevision` so diffAgainstBase performs a full enumeration of the
  // branch store (including the directly-inserted legacy row, which has no
  // recorded-history delta entry).
  const source: GraphBranch<typeof graph> = {
    id: forked.id,
    base: forked.base,
    store: forked.store,
    close: () => forked.close(),
  };

  // Seed a legacy empty-ID edge directly on the branch backend (or mutate it
  // if it was inherited from target).
  const branchBackend = storeBackend(source.store);
  if (options?.alsoOnTarget === true) {
    const existing = await branchBackend.getEdge(source.store.graphId, "");
    if (existing === undefined) {
      await branchBackend.insertEdge({
        graphId: source.store.graphId,
        id: "",
        kind: "knows",
        fromKind: "Person",
        fromId: alice.id,
        toKind: "Person",
        toId: bob.id,
        props: { since: "2025" },
      });
    } else {
      await source.store.edges.knows.bulkUpsertById([
        {
          id: "",
          from: alice,
          to: bob,
          props: { since: "2025" },
        },
      ]);
    }
  } else {
    // Also add a normal node edit on the branch to prove planning refusal
    // leaves the target completely untouched (zero partial commit).
    await source.store.nodes.Person.create({ name: "Carol" }, { id: "carol" });
    await branchBackend.insertEdge({
      graphId: source.store.graphId,
      id: "",
      kind: "knows",
      fromKind: "Person",
      fromId: alice.id,
      toKind: "Person",
      toId: bob.id,
      props: { since: "2020" },
    });
  }

  return { target, targetBackend, source, alice, bob };
}

function expectEmptyEdgeIdPlanError(error: unknown): void {
  expect(error).toBeInstanceOf(InvalidMergePlanError);
  const planError = error as InvalidMergePlanError;
  expect(planError.code).toBe(MERGE_ERROR_CODES.planInvalid);
  expect(planError.cause).toBeInstanceOf(ValidationError);
  expect(planError.details).toMatchObject({
    reason: "emptyEdgeId",
    edge: {
      edgeId: "",
      edgeKind: "knows",
      fromKind: "Person",
      fromId: "alice",
      toKind: "Person",
      toId: "bob",
    },
  });
  expect(planError.suggestion).toMatch(/edges\.knows\.find\(\)/);
  expect(planError.suggestion).toMatch(/edges\.knows\.create\(/);
  expect(planError.suggestion).toMatch(/hardDelete/);
}

describe("legacy empty-ID edges in graph-merge", () => {
  it("refuses a branch-only empty-ID edge during planning for planMerge and merge without mutating target", async () => {
    const { target, source } = await seedTargetAndBranchWithEmptyIdEdge();

    const planned = await planMerge(target, [source]);
    expect(isErr(planned)).toBe(true);
    if (isErr(planned)) {
      expectEmptyEdgeIdPlanError(planned.error);
    }

    const merged = await merge(target, [source]);
    expect(isErr(merged)).toBe(true);
    if (isErr(merged)) {
      expectEmptyEdgeIdPlanError(merged.error);
    }

    // Target must remain untouched (neither the branch's new Carol node nor
    // any empty-ID edge landed).
    expect(await target.nodes.Person.count()).toBe(2);
    expect(await target.edges.knows.count()).toBe(0);
  });

  it("refuses a branch-only empty-ID edge during planning for planMergeIncremental and mergeIncremental", async () => {
    const [forkPoint] = await createStoreWithSchema(graph, openBackend(), {
      history: true,
    });
    const alice = await forkPoint.nodes.Person.create(
      { name: "Alice" },
      { id: "alice" },
    );
    const bob = await forkPoint.nodes.Person.create(
      { name: "Bob" },
      { id: "bob" },
    );
    const targetClone = unwrap(
      await branch(forkPoint, () => Promise.resolve(openBackend()), {
        id: asBranchId("target-live"),
      }),
    );
    const target = targetClone.store;
    // Advance target independently after the fork point.
    await target.nodes.Person.create({ name: "Dave" }, { id: "dave" });

    const forked = unwrap(
      await branch(forkPoint, () => Promise.resolve(openBackend()), {
        id: asBranchId("branch-legacy"),
      }),
    );
    const source: GraphBranch<typeof graph> = {
      id: forked.id,
      base: forked.base,
      store: forked.store,
      close: () => forked.close(),
    };
    await source.store.nodes.Person.create({ name: "Carol" }, { id: "carol" });
    await storeBackend(source.store).insertEdge({
      graphId: source.store.graphId,
      id: "",
      kind: "knows",
      fromKind: "Person",
      fromId: alice.id,
      toKind: "Person",
      toId: bob.id,
      props: { since: "2020" },
    });

    const planned = await planMergeIncremental({
      forkPoint,
      target,
      branches: [source],
    });
    expect(isErr(planned)).toBe(true);
    if (isErr(planned)) {
      expectEmptyEdgeIdPlanError(planned.error);
    }

    const merged = await mergeIncremental({
      forkPoint,
      target,
      branches: [source],
    });
    expect(isErr(merged)).toBe(true);
    if (isErr(merged)) {
      expectEmptyEdgeIdPlanError(merged.error);
    }

    expect(await target.nodes.Person.count()).toBe(3);
    expect(await target.edges.knows.count()).toBe(0);
  });

  it("recovers cleanly when the branch re-keys the legacy empty-ID edge using hardDelete", async () => {
    const { target, source, alice, bob } =
      await seedTargetAndBranchWithEmptyIdEdge();

    // Verify planning refuses before recovery
    const initialPlan = await planMerge(target, [source]);
    expect(isErr(initialPlan)).toBe(true);

    // Execute the documented recovery path using only the public Store API
    const branchEdges = await source.store.edges.knows.find({
      from: alice,
      to: bob,
    });
    const legacy = requireDefined(branchEdges.find((edge) => edge.id === ""));
    const recreated = await source.store.edges.knows.create(
      alice,
      bob,
      { since: legacy.since },
      { id: "edge:rekeyed-hard" },
    );
    await source.store.edges.knows.hardDelete(legacy.id);

    // Now planMerge + applyMergePlan succeeds cleanly
    const plan = unwrap(await planMerge(target, [source]));
    const report = unwrap(await applyMergePlan(target, plan));
    expect(report.merged.edges).toBe(1);
    expect(report.merged.nodes).toBe(1);

    const landed = await target.edges.knows.getById(recreated.id);
    expect(landed?.since).toBe("2020");
    expect(await target.edges.knows.count()).toBe(1);
  });

  it("recovers cleanly when the branch re-keys the legacy empty-ID edge using soft delete", async () => {
    const { target, source, alice, bob } =
      await seedTargetAndBranchWithEmptyIdEdge();

    const branchEdges = await source.store.edges.knows.find({
      from: alice,
      to: bob,
    });
    const legacy = requireDefined(branchEdges.find((edge) => edge.id === ""));
    const recreated = await source.store.edges.knows.create(
      alice,
      bob,
      { since: legacy.since },
      { id: "edge:rekeyed-soft" },
    );
    await source.store.edges.knows.delete(legacy.id);

    const report = unwrap(await merge(target, [source]));
    expect(report.merged.edges).toBe(1);

    const landed = await target.edges.knows.getById(recreated.id);
    expect(landed?.since).toBe("2020");
    expect(await target.edges.knows.count()).toBe(1);
  });

  it("still allows direct merge() to update a pre-existing target legacy empty-ID edge in place while planMerge() returns a typed InvalidMergePlanError", async () => {
    const { target, targetBackend, source } =
      await seedTargetAndBranchWithEmptyIdEdge({ alsoOnTarget: true });

    // Serialized merge plan artifacts cannot represent id: "", so planMerge()
    // returns a typed InvalidMergePlanError (not a raw schema parse failure).
    const planned = await planMerge(target, [source]);
    expect(isErr(planned)).toBe(true);
    if (isErr(planned)) {
      expectEmptyEdgeIdPlanError(planned.error);
    }

    // Direct merge() updates the pre-existing target row in place.
    const report = unwrap(await merge(target, [source]));
    expect(report.merged.edges).toBe(1);

    const updated = await targetBackend.getEdge(target.graphId, "");
    expect(updated).toBeDefined();
    expect(rowPropsToObject(requireDefined(updated).props)).toEqual({
      since: "2025",
    });
  });

  it("surfaces a typed InvalidMergePlanError when a branch-only empty-ID edge is dropped into review.dropped by a sibling endpoint delete", async () => {
    const {
      target,
      source: branchWithEmptyEdge,
      bob,
    } = await seedTargetAndBranchWithEmptyIdEdge();

    const siblingFork = unwrap(
      await branch(target, () => Promise.resolve(openBackend()), {
        id: asBranchId("branch-delete-bob"),
      }),
    );
    const siblingBranch: GraphBranch<typeof graph> = {
      id: siblingFork.id,
      base: siblingFork.base,
      store: siblingFork.store,
      close: () => siblingFork.close(),
    };
    await siblingBranch.store.nodes.Person.delete(bob.id);

    // No edge upsert is emitted because bob was deleted by the sibling branch,
    // so the empty-ID edge lands in review.dropped. Artifact construction must
    // still surface InvalidMergePlanError rather than a generic MergeError.
    const planned = await planMerge(target, [
      branchWithEmptyEdge,
      siblingBranch,
    ]);
    expect(isErr(planned)).toBe(true);
    if (isErr(planned)) {
      expect(planned.error).toBeInstanceOf(InvalidMergePlanError);
      expect(planned.error.code).toBe(MERGE_ERROR_CODES.planInvalid);
      expect(planned.error.cause).toBeInstanceOf(ValidationError);
      expect(planned.error.details).toMatchObject({
        reason: "emptyEdgeId",
        section: "review.dropped",
        edge: { edgeId: "" },
      });
    }
  });

  it("guides and supports transactional re-key recovery for a oneActive-constrained edge while preserving props and validity window", async () => {
    const primaryMentor = defineEdge("primaryMentor", {
      schema: z.object({ topic: z.string() }),
    });
    const constrainedGraph = defineGraph({
      id: "empty_edge_id_constrained_merge",
      nodes: { Person: { type: Person } },
      edges: {
        primaryMentor: {
          type: primaryMentor,
          from: [Person],
          to: [Person],
          cardinality: "oneActive",
        },
      },
    });

    const [target] = await createStoreWithSchema(
      constrainedGraph,
      openBackend(),
      { history: true },
    );
    const alice = await target.nodes.Person.create(
      { name: "Alice" },
      { id: "alice" },
    );
    const bob = await target.nodes.Person.create(
      { name: "Bob" },
      { id: "bob" },
    );

    const forked = unwrap(
      await branch(target, () => Promise.resolve(openBackend()), {
        id: asBranchId("branch-constrained"),
      }),
    );
    const source: GraphBranch<typeof constrainedGraph> = {
      id: forked.id,
      base: forked.base,
      store: forked.store,
      close: () => forked.close(),
    };

    const validFrom = "2024-01-15T00:00:00.000Z";
    await storeBackend(source.store).insertEdge({
      graphId: source.store.graphId,
      id: "",
      kind: "primaryMentor",
      fromKind: "Person",
      fromId: alice.id,
      toKind: "Person",
      toId: bob.id,
      props: { topic: "graphs" },
      validFrom,
    });

    const initialPlan = await planMerge(target, [source]);
    expect(isErr(initialPlan)).toBe(true);
    if (isErr(initialPlan)) {
      expect(initialPlan.error).toBeInstanceOf(InvalidMergePlanError);
      expect(initialPlan.error.suggestion).toMatch(/For unconstrained edges/);
      expect(initialPlan.error.suggestion).toMatch(
        /For constrained non-composition edges/,
      );
      expect(initialPlan.error.suggestion).toMatch(
        /excluding required composition edges/,
      );
      expect(initialPlan.error.suggestion).toMatch(
        /For required composition edges/,
      );
      expect(initialPlan.error.suggestion).toMatch(/CompositionExistenceError/);
      expect(initialPlan.error.suggestion).toMatch(/store\.transaction\(\)/);
      expect(initialPlan.error.suggestion).toMatch(
        /validFrom: edge\.meta\.validFrom \?\? null/,
      );
      expect(initialPlan.error.suggestion).toMatch(/validTo/);
    }

    // Creating before deleting fails under oneActive cardinality because the
    // legacy active row still occupies the slot.
    await expect(
      source.store.edges.primaryMentor.create(
        alice,
        bob,
        { topic: "graphs" },
        { id: "edge:too-early", validFrom },
      ),
    ).rejects.toThrow(CardinalityError);

    // Follow the documented constrained-edge recovery path in one transaction:
    // read -> delete legacy row -> recreate preserving props & validity window.
    const recreated = await source.store.transaction(async (tx) => {
      const branchEdges = await tx.edges.primaryMentor.find({
        from: alice,
        to: bob,
      });
      const legacy = requireDefined(branchEdges.find((edge) => edge.id === ""));
      await tx.edges.primaryMentor.delete(legacy.id);
      return tx.edges.primaryMentor.create(
        alice,
        bob,
        { topic: legacy.topic },
        {
          id: "edge:rekeyed-constrained",
          ...(legacy.meta.validFrom === undefined ?
            {}
          : { validFrom: legacy.meta.validFrom }),
          ...(legacy.meta.validTo === undefined ?
            {}
          : { validTo: legacy.meta.validTo }),
        },
      );
    });

    const plan = unwrap(await planMerge(target, [source]));
    const report = unwrap(await applyMergePlan(target, plan));
    expect(report.merged.edges).toBe(1);

    const landed = await target.edges.primaryMentor.getById(recreated.id);
    expect(landed?.topic).toBe("graphs");
    expect(landed?.meta.validFrom).toBe(validFrom);
    expect(landed?.meta.validTo).toBeUndefined();
  });

  it("preserves an unbounded validity start when re-keying with validFrom: edge.meta.validFrom ?? null", async () => {
    const [target] = await createStoreWithSchema(graph, openBackend(), {
      history: true,
    });
    const alice = await target.nodes.Person.create(
      { name: "Alice" },
      { id: "alice", validFrom: null },
    );
    const bob = await target.nodes.Person.create(
      { name: "Bob" },
      { id: "bob", validFrom: null },
    );

    const forked = unwrap(
      await branch(target, () => Promise.resolve(openBackend()), {
        id: asBranchId("branch-unbounded"),
      }),
    );
    const source: GraphBranch<typeof graph> = {
      id: forked.id,
      base: forked.base,
      store: forked.store,
      close: () => forked.close(),
    };
    const branchBackend = storeBackend(source.store);
    await branchBackend.insertEdge({
      graphId: source.store.graphId,
      id: "",
      kind: "knows",
      fromKind: "Person",
      fromId: alice.id,
      toKind: "Person",
      toId: bob.id,
      props: { since: "2020" },
      validFrom: null,
    });

    const branchEdges = await source.store.edges.knows.find({
      from: alice,
      to: bob,
    });
    const legacy = requireDefined(branchEdges.find((edge) => edge.id === ""));
    expect(legacy.meta.validFrom).toBeUndefined();

    const recreated = await source.store.edges.knows.create(
      alice,
      bob,
      { since: legacy.since },
      {
        id: "edge:rekeyed-unbounded",
        validFrom: legacy.meta.validFrom ?? null,
        ...(legacy.meta.validTo === undefined ?
          {}
        : { validTo: legacy.meta.validTo }),
      },
    );
    await source.store.edges.knows.hardDelete(legacy.id);

    const plan = unwrap(await planMerge(target, [source]));
    unwrap(await applyMergePlan(target, plan));

    const landed = await target.edges.knows.getById(recreated.id);
    expect(landed?.meta.validFrom).toBeUndefined();

    // Still visible in historical reads prior to the re-key timestamp.
    const historical = await target
      .asOf("2000-01-01T00:00:00.000Z")
      .edges.knows.getById(recreated.id);
    expect(historical?.since).toBe("2020");
  });

  it("keeps node conflicts in review.conflicts out of edge recovery guidance and falls back to entity-neutral wording when category is unavailable", () => {
    const emptyWrites = {
      nodeUpserts: [],
      nodeDeletes: [],
      edgeUpserts: [],
      edgeDeletes: [],
      identityAssertions: [],
      identityRetractions: [],
    };

    const nodeConflictError = emptyEdgeIdArtifactConflict(emptyWrites, {
      dropped: [],
      validityEnds: [],
      conflicts: [{ entityId: "", kind: "Person" }],
      deleteModifyConflicts: [],
      edgeKinds: new Set(["knows"]),
      nodeKinds: new Set(["Person"]),
    });
    expect(nodeConflictError).toBeInstanceOf(InvalidMergePlanError);
    expect(nodeConflictError?.message).toMatch(/node with an empty ID/);
    expect(nodeConflictError?.details).toMatchObject({
      reason: "emptyNodeId",
      section: "review.conflicts",
      node: { nodeId: "", nodeKind: "Person" },
    });
    expect(nodeConflictError?.details).not.toHaveProperty("edge");
    expect(nodeConflictError?.suggestion).toMatch(/nodes\.Person/);
    expect(nodeConflictError?.suggestion).not.toMatch(/edges\.Person/);

    const neutralDeleteModifyError = emptyEdgeIdArtifactConflict(emptyWrites, {
      dropped: [],
      validityEnds: [],
      conflicts: [],
      deleteModifyConflicts: [{ entityId: "", kind: "CustomKind" }],
    });
    expect(neutralDeleteModifyError).toBeInstanceOf(InvalidMergePlanError);
    expect(neutralDeleteModifyError?.message).toMatch(
      /record with an empty ID/,
    );
    expect(neutralDeleteModifyError?.details).toMatchObject({
      reason: "emptyEntityId",
      section: "review.deleteModifyConflicts",
      entity: { id: "", kind: "CustomKind" },
    });
    expect(neutralDeleteModifyError?.details).not.toHaveProperty("edge");
    expect(neutralDeleteModifyError?.suggestion).not.toMatch(/edges\./);
  });

  it("recovers a required composition edge via both exportGraph({ includeTemporal: true }) + importGraph (preserving branch base) and transactional hardDelete + create({ partOf })", async () => {
    const Order = defineNode("Order", {
      schema: z.object({ number: z.string() }),
    });
    const LineItem = defineNode("LineItem", {
      schema: z.object({ sku: z.string() }),
    });
    const inOrder = defineEdge("inOrder", {
      schema: z.object({ position: z.number() }),
    });
    const compositionGraph = defineGraph({
      id: "empty_edge_id_required_composition",
      nodes: {
        Order: { type: Order },
        LineItem: { type: LineItem },
      },
      edges: {
        inOrder: {
          type: inOrder,
          from: [LineItem],
          to: [Order],
          cardinality: "one",
        },
      },
      ontology: [
        partOf(LineItem, Order, { via: inOrder, existence: "required" }),
      ],
    });

    const edgeValidFrom = "2024-03-01T00:00:00.000Z";
    const partValidFrom = "2024-02-01T00:00:00.000Z";

    async function seedRequiredCompositionBranch() {
      const [target] = await createStoreWithSchema(
        compositionGraph,
        openBackend(),
        { history: true },
      );
      const order = await target.nodes.Order.create(
        { number: "ORD-1" },
        { id: "order-1" },
      );

      const forked = unwrap(
        await branch(target, () => Promise.resolve(openBackend()), {
          id: asBranchId("branch-composition"),
        }),
      );
      const source: GraphBranch<typeof compositionGraph> = {
        id: forked.id,
        base: forked.base,
        store: forked.store,
        close: () => forked.close(),
      };

      // Seed a branch-only required part attached by a legacy empty-ID edge.
      const branchBackend = storeBackend(source.store);
      await branchBackend.insertNode({
        graphId: source.store.graphId,
        kind: "LineItem",
        id: "item-1",
        props: { sku: "SKU-1" },
        validFrom: partValidFrom,
      });
      await branchBackend.insertEdge({
        graphId: source.store.graphId,
        id: "",
        kind: "inOrder",
        fromKind: "LineItem",
        fromId: "item-1",
        toKind: "Order",
        toId: order.id,
        props: { position: 1 },
        validFrom: edgeValidFrom,
      });

      return { target, source, order };
    }

    // Recipe A: exportGraph(..., { includeTemporal: true }) -> re-key empty edge ID -> importGraph -> planMerge preserving source.base
    {
      const { target, source, order } = await seedRequiredCompositionBranch();

      const initialPlan = await planMerge(target, [source]);
      expect(isErr(initialPlan)).toBe(true);
      if (isErr(initialPlan)) {
        expect(initialPlan.error).toBeInstanceOf(InvalidMergePlanError);
        expect(initialPlan.error.suggestion).toMatch(/includeTemporal: true/);
        expect(initialPlan.error.suggestion).toMatch(/partOf:/);
        expect(initialPlan.error.suggestion).not.toMatch(/attachTo/);
      }

      // Direct edge delete/hardDelete fails with CompositionExistenceError.
      const legacyEdges = await source.store.edges.inOrder.find({
        to: order,
      });
      const legacy = requireDefined(legacyEdges.find((edge) => edge.id === ""));
      await expect(
        source.store.edges.inOrder.delete(legacy.id),
      ).rejects.toThrow(CompositionExistenceError);
      await expect(
        source.store.edges.inOrder.hardDelete(legacy.id),
      ).rejects.toThrow(CompositionExistenceError);

      const exported = await exportGraph(source.store, {
        includeTemporal: true,
      });
      const rewritten = {
        ...exported,
        edges: exported.edges.map((edge) =>
          edge.id === "" ? { ...edge, id: "edge:rekeyed-export" } : edge,
        ),
      };
      const [freshStore] = await createStoreWithSchema(
        compositionGraph,
        openBackend(),
        { history: true },
      );
      const importResult = await importGraph(freshStore, rewritten, {
        onConflict: "error",
        onUnknownProperty: "error",
      });
      expect(importResult.errors).toEqual([]);

      const rekeyedBranch: GraphBranch<typeof compositionGraph> = {
        id: source.id,
        base: source.base,
        store: freshStore,
        close: () => freshStore.close(),
      };

      const plan = unwrap(await planMerge(target, [rekeyedBranch]));
      expect(plan.anchors.branches[0]?.baseVersion).toBe(source.base);
      unwrap(await applyMergePlan(target, plan));

      const landedEdges = await target.edges.inOrder.find({ to: order });
      expect(landedEdges).toHaveLength(1);
      expect(landedEdges[0]?.id).toBe("edge:rekeyed-export");
      expect(landedEdges[0]?.position).toBe(1);
      expect(landedEdges[0]?.meta.validFrom).toBe(edgeValidFrom);
      expect(landedEdges[0]?.meta.validTo).toBeUndefined();
    }

    // Recipe B: transactional hardDelete(part.id) + nodes.LineItem.create(..., { partOf }) in place on source.store
    {
      const { target, source, order } = await seedRequiredCompositionBranch();

      await source.store.transaction(async (tx) => {
        const legacyEdges = await tx.edges.inOrder.find({ to: order });
        const legacy = requireDefined(
          legacyEdges.find((edge) => edge.id === ""),
        );
        const part = requireDefined(
          await tx.nodes.LineItem.getById(legacy.fromId),
        );
        await tx.nodes.LineItem.hardDelete(part.id);
        await tx.nodes.LineItem.create(
          { sku: part.sku },
          {
            id: part.id,
            validFrom: part.meta.validFrom ?? null,
            ...(part.meta.validTo === undefined ?
              {}
            : { validTo: part.meta.validTo }),
            partOf: {
              whole: order,
              via: inOrder,
              props: { position: legacy.position },
              validFrom: legacy.meta.validFrom ?? null,
              ...(legacy.meta.validTo === undefined ?
                {}
              : { validTo: legacy.meta.validTo }),
            },
          },
        );
      });

      const plan = unwrap(await planMerge(target, [source]));
      expect(plan.anchors.branches[0]?.baseVersion).toBe(source.base);
      unwrap(await applyMergePlan(target, plan));

      const landedEdges = await target.edges.inOrder.find({ to: order });
      expect(landedEdges).toHaveLength(1);
      expect(landedEdges[0]?.id.length).toBeGreaterThan(0);
      expect(landedEdges[0]?.position).toBe(1);
      expect(landedEdges[0]?.meta.validFrom).toBe(edgeValidFrom);
      expect(landedEdges[0]?.meta.validTo).toBeUndefined();
      const landedPart = await target.nodes.LineItem.getById(
        requireDefined(landedEdges[0]).fromId,
      );
      expect(landedPart?.sku).toBe("SKU-1");
      expect(landedPart?.meta.validFrom).toBe(partValidFrom);
    }
  });
});
