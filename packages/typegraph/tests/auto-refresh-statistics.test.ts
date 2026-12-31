/**
 * Auto-refresh of planner statistics after large autocommit bulk writes.
 *
 * Stale statistics after a bulk load are a whole class of planner
 * cliffs (25-200x observed): the planner keeps zero-row estimates until
 * ANALYZE runs. Collections therefore refresh statistics automatically
 * when a store's autocommit bulk writes of one kind have reached
 * AUTO_REFRESH_STATISTICS_ROW_THRESHOLD rows. Counted through a backend
 * overlay spying on refreshStatistics.
 *
 * Deliberately NOT auto-refreshed: bulk writes inside a caller-provided
 * transaction (statistics would be collected against a snapshot that
 * cannot see the uncommitted rows; callers refresh after commit).
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  disjointWith,
  searchable,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend, StatisticsRelation } from "../src/backend/types";

const THRESHOLD = 1000;

const Item = defineNode("Item", {
  schema: z.object({ name: z.string() }),
});
const relates = defineEdge("relates", { schema: z.object({}) });

function buildGraph(graphId: string) {
  return defineGraph({
    id: graphId,
    nodes: { Item: { type: Item } },
    edges: {
      relates: { type: relates, from: [Item], to: [Item] },
    },
  });
}

function withRefreshSpy(backend: GraphBackend): {
  backend: GraphBackend;
  refreshCount: () => number;
  refreshed: () => readonly (readonly StatisticsRelation[] | undefined)[];
} {
  const refreshed: (readonly StatisticsRelation[] | undefined)[] = [];
  const spied: GraphBackend = deriveBackend(backend, {
    refreshStatistics: async (relations) => {
      refreshed.push(relations);
      await backend.refreshStatistics(relations);
    },
  });
  return {
    backend: spied,
    refreshCount: () => refreshed.length,
    refreshed: () => refreshed,
  };
}

function nodeItems(count: number): { props: { name: string } }[] {
  return Array.from({ length: count }, (_, index) => ({
    props: { name: `item-${index}` },
  }));
}

describe("auto-refresh statistics after bulk writes", () => {
  it("refreshes once after an autocommit bulkCreate at the threshold", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_threshold"),
        backend,
      );

      await store.nodes.Item.bulkCreate(nodeItems(THRESHOLD));
      expect(refreshCount()).toBe(1);
    } finally {
      await rawBackend.close();
    }
  });

  it("does not refresh below the threshold", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_below"),
        backend,
      );

      await store.nodes.Item.bulkCreate(nodeItems(THRESHOLD - 1));
      expect(refreshCount()).toBe(0);

      // Another kind does not add to the first one's rows.
      const node = await store.nodes.Item.create({ name: "loop" });
      await store.edges.relates.bulkInsert([
        { from: node, to: node, props: {} },
      ]);
      expect(refreshCount()).toBe(0);
    } finally {
      await rawBackend.close();
    }
  });

  it("refreshes after a bulk edge create at the threshold", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_edges"),
        backend,
      );

      const nodes = await store.nodes.Item.bulkCreate(nodeItems(THRESHOLD));
      expect(refreshCount()).toBe(1);

      const hub = nodes[0];
      if (hub === undefined) throw new Error("seed failed");
      await store.edges.relates.bulkCreate(
        nodes.map((node) => ({
          from: { kind: "Item", id: hub.id },
          to: { kind: "Item", id: node.id },
          props: {},
        })),
      );
      expect(refreshCount()).toBe(2);
    } finally {
      await rawBackend.close();
    }
  });

  it("refreshes after autocommit bulkInsert on nodes and edges", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_insert"),
        backend,
      );

      await store.nodes.Item.create({ name: "hub" }, { id: "hub" });
      await store.nodes.Item.bulkInsert(
        Array.from({ length: THRESHOLD }, (_, index) => ({
          props: { name: `spoke-${index}` },
          id: `spoke-${index}`,
        })),
      );
      expect(refreshCount()).toBe(1);

      await store.edges.relates.bulkInsert(
        Array.from({ length: THRESHOLD }, (_, index) => ({
          from: { kind: "Item", id: "hub" },
          to: { kind: "Item", id: `spoke-${index}` },
          props: {},
        })),
      );
      expect(refreshCount()).toBe(2);

      await store.nodes.Item.bulkInsert(nodeItems(THRESHOLD / 2 - 1));
      expect(refreshCount()).toBe(2);
    } finally {
      await rawBackend.close();
    }
  });

  it("does not refresh inside a caller-provided transaction", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_txn"),
        backend,
      );

      await store.transaction(async (tx) => {
        await tx.nodes.Item.bulkCreate(nodeItems(THRESHOLD));
        await tx.nodes.Item.bulkInsert(
          nodeItems(THRESHOLD).map((item, index) => ({
            props: { name: `insert-${index}` },
          })),
        );
      });
      expect(refreshCount()).toBe(0);
    } finally {
      await rawBackend.close();
    }
  });

  it("honors a custom threshold", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_custom"),
        backend,
        { autoRefreshStatistics: 10 },
      );

      await store.nodes.Item.bulkCreate(nodeItems(10));
      expect(refreshCount()).toBe(1);
      await store.nodes.Item.bulkCreate(nodeItems(4));
      expect(refreshCount()).toBe(1);
    } finally {
      await rawBackend.close();
    }
  });

  it("can be disabled entirely", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_off"),
        backend,
        { autoRefreshStatistics: false },
      );

      await store.nodes.Item.bulkCreate(nodeItems(THRESHOLD * 2));
      expect(refreshCount()).toBe(0);
    } finally {
      await rawBackend.close();
    }
  });

  it("a refresh failure does not fail the bulk write", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const failing: GraphBackend = deriveBackend(rawBackend, {
        refreshStatistics: () => Promise.reject(new Error("refresh exploded")),
      });
      const [store] = await createStoreWithSchema(
        buildGraph("stats_failure"),
        failing,
      );

      const created = await store.nodes.Item.bulkCreate(nodeItems(THRESHOLD));
      expect(created).toHaveLength(THRESHOLD);
    } finally {
      await rawBackend.close();
    }
  });

  it("counts the rows of small bulk writes across calls", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_small_calls"),
        backend,
        { autoRefreshStatistics: 10 },
      );

      const refreshedAt: number[] = [];
      for (let written = 3; written <= 60; written += 3) {
        const before = refreshCount();
        await store.nodes.Item.bulkInsert(nodeItems(3));
        if (refreshCount() > before) refreshedAt.push(written);
      }
      expect(refreshedAt).toEqual([12, 18, 27, 42]);
    } finally {
      await rawBackend.close();
    }
  });

  it("refreshes a growing kind again only once it has grown by half", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    try {
      const { backend, refreshCount } = withRefreshSpy(rawBackend);
      const [store] = await createStoreWithSchema(
        buildGraph("stats_growth"),
        backend,
        { autoRefreshStatistics: 10 },
      );

      const refreshedAt: number[] = [];
      for (let batch = 1; batch <= 20; batch += 1) {
        const before = refreshCount();
        await store.nodes.Item.bulkInsert(nodeItems(10));
        if (refreshCount() > before) refreshedAt.push(batch * 10);
      }
      expect(refreshedAt).toEqual([10, 20, 30, 50, 80, 120, 180]);

      // Another kind, first loaded after the large one, is measured at once.
      await store.nodes.Item.create({ name: "hub" }, { id: "hub" });
      const before = refreshCount();
      await store.edges.relates.bulkInsert(
        Array.from({ length: 10 }, () => ({
          from: { kind: "Item", id: "hub" },
          to: { kind: "Item", id: "hub" },
          props: {},
        })),
      );
      expect(refreshCount()).toBe(before + 1);
    } finally {
      await rawBackend.close();
    }
  });

  it("refreshes again after a refresh that failed", async () => {
    const { backend: rawBackend } = createLocalSqliteBackend();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      // Each failed refresh warns.
    });
    try {
      let attempts = 0;
      const [store] = await createStoreWithSchema(
        buildGraph("stats_retry"),
        deriveBackend(rawBackend, {
          refreshStatistics: () => {
            attempts += 1;
            return Promise.reject(new Error("refresh exploded"));
          },
        }),
        { autoRefreshStatistics: 10 },
      );
      for (let batch = 0; batch < 4; batch += 1)
        await store.nodes.Item.bulkInsert(nodeItems(10));
      expect(attempts).toBe(4);
    } finally {
      warn.mockRestore();
      await rawBackend.close();
    }
  });

  it("names exactly the relations the write filled", async () => {
    const Tagged = defineNode("Tagged", {
      schema: z.object({ name: z.string(), body: searchable() }),
    });
    const Left = defineNode("Left", { schema: z.object({ name: z.string() }) });
    const Right = defineNode("Right", {
      schema: z.object({ name: z.string() }),
    });
    const graph = defineGraph({
      id: "stats_scope",
      nodes: {
        Item: { type: Item },
        Tagged: {
          type: Tagged,
          unique: [
            {
              name: "tagged_name",
              fields: ["name"],
              scope: "kind",
              collation: "binary",
            },
          ],
        },
        // Each reserves its ids against the other in the uniques relation.
        Left: { type: Left },
        Right: { type: Right },
      },
      edges: { relates: { type: relates, from: [Item], to: [Item] } },
      ontology: [disjointWith(Left, Right)],
    });

    for (const history of [false, true]) {
      const { backend: rawBackend } = createLocalSqliteBackend();
      try {
        const { backend, refreshed } = withRefreshSpy(rawBackend);
        const [store] = await createStoreWithSchema(graph, backend, {
          autoRefreshStatistics: 2,
          ...(history ? { history: true as const } : {}),
        });
        const items = await store.nodes.Item.bulkCreate(nodeItems(2));
        await store.nodes.Tagged.bulkCreate(
          nodeItems(2).map(({ props }) => ({ props: { ...props, body: "b" } })),
        );
        await store.nodes.Left.bulkCreate(nodeItems(2));
        await store.edges.relates.bulkCreate(
          items.map((item) => ({ from: item, to: item, props: {} })),
        );
        const recordedNodes = history ? ["recordedNodes"] : [];
        expect(refreshed()).toEqual([
          ["nodes", ...recordedNodes],
          ["nodes", "uniques", "fulltext", ...recordedNodes],
          ["nodes", "uniques", ...recordedNodes],
          ["edges", ...(history ? ["recordedEdges"] : [])],
        ]);
      } finally {
        await rawBackend.close();
      }
    }
  });
});
