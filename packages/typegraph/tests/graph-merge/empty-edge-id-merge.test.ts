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
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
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
import { isErr, unwrap } from "../../src/graph-merge/result";
import { asBranchId, type GraphBranch } from "../../src/graph-merge/types";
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
});
